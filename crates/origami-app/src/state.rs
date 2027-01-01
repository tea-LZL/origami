//! Tauri state: one SyncEngine + Store + reloadable Config shared by
//! all commands. Per-account sync handles and cancellation tokens live
//! here so the user can stop, remove, or reconnect individual accounts
//! without a restart.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use origami_core::config::{AccountConfig, AuthMechanism, Config, ImapConfig, OAuthConfig, Secret};
use origami_core::imap::ImapBackend;
use origami_core::oauth::{refresh_token_blocking, OAuthProvider};
use origami_core::store::Store;
use origami_core::sync::SyncEngine;
use origami_core::{Error, Result};
use tokio::sync::Mutex as AsyncMutex;
use tokio_util::sync::CancellationToken;

/// Delay between account sync loops at startup so three TLS+AUTH+full-folder
/// passes do not collide with the first paint. The first account starts at once.
const SYNC_START_STAGGER: Duration = Duration::from_secs(2);
/// How long an account removal waits for its background workers to stop before
/// abandoning the wait; the tasks are aborted first, so this only bounds a
/// task that is stuck in a blocking call.
const STOP_WAIT_BOUND: Duration = Duration::from_secs(5);

fn stagger_delay(index: usize) -> Duration {
    SYNC_START_STAGGER.saturating_mul(index as u32)
}

/// Handles for one account's background workers: the sync loop and, for OAuth
/// accounts, the periodic token refresher.
struct AccountTasks {
    cancel: CancellationToken,
    handles: Vec<tauri::async_runtime::JoinHandle<()>>,
}

impl AccountTasks {
    /// Cancel and abort both workers. Synchronous so the tray-quit path can
    /// use it.
    fn stop(&self) {
        self.cancel.cancel();
        for handle in &self.handles {
            handle.abort();
        }
    }

    /// Cancel, abort, and await the workers so the caller knows no task can
    /// write to the store after this returns.
    async fn stop_and_wait(self) {
        self.stop();
        for handle in self.handles {
            let _ = tokio::time::timeout(STOP_WAIT_BOUND, handle).await;
        }
    }
}

pub struct AppState {
    pub engine: Arc<SyncEngine>,
    pub store: Store,
    pub display_lru: Arc<Mutex<crate::display_lru::DisplayLru>>,
    config: Arc<RwLock<Config>>,
    account_tasks: Arc<Mutex<HashMap<String, AccountTasks>>>,
    pub(crate) account_errors: Arc<Mutex<HashMap<String, String>>>,
    pub(crate) syncing_accounts: Arc<Mutex<HashSet<String>>>,
    pub(crate) display_fetch_gates: DisplayFetchGates,
    pub(crate) dropped_paths: DroppedPaths,
    pub(crate) backends: BackendPool,
    /// Per-draft async locks serialize draft sync against delete/send so an
    /// in-flight upload cannot resurrect a deleted draft or race a second sync.
    draft_sync_locks: Mutex<HashMap<String, std::sync::Weak<AsyncMutex<()>>>>,
    pub startup_notice: Option<String>,
    prefetch_started: std::sync::Once,
    shutdown_done: AtomicBool,
}

/// Thunderbird's cached-connection model: keep a few authenticated IMAP
/// sessions per account instead of paying TCP+TLS+SASL on every UI command.
/// A session idle longer than [`POOLED_SESSION_PROBE_AFTER`] is verified with
/// NOOP before reuse; sessions older than [`POOLED_SESSION_TTL`] are closed.
#[derive(Default)]
pub(crate) struct BackendPool {
    accounts: Mutex<HashMap<String, Arc<AsyncMutex<Vec<PooledSession>>>>>,
}

struct PooledSession {
    backend: crate::state::ImapBackend,
    last_used: Instant,
}

const POOLED_SESSIONS_PER_ACCOUNT: usize = 3;
const POOLED_SESSION_PROBE_AFTER: Duration = Duration::from_secs(60);
const POOLED_SESSION_TTL: Duration = Duration::from_secs(10 * 60);

impl BackendPool {
    fn account(&self, account_id: &str) -> Arc<AsyncMutex<Vec<PooledSession>>> {
        self.accounts
            .lock()
            .unwrap()
            .entry(account_id.to_string())
            .or_default()
            .clone()
    }

    pub fn clear(&self, account_id: &str) {
        self.accounts.lock().unwrap().remove(account_id);
    }

    pub async fn acquire(
        &self,
        account_id: &str,
        imap: &ImapConfig,
    ) -> Result<origami_core::imap::ImapBackend> {
        let slot = self.account(account_id);
        let mut sessions = slot.lock().await;
        let now = Instant::now();
        sessions.retain(|session| now.duration_since(session.last_used) < POOLED_SESSION_TTL);

        let mut stale = false;
        if let Some(session) = sessions
            .iter_mut()
            .find(|session| !session.backend.is_busy())
        {
            let idle = now.duration_since(session.last_used);
            let backend = session.backend.clone();
            if idle <= POOLED_SESSION_PROBE_AFTER {
                session.last_used = now;
                tracing::debug!(account = %account_id, idle_ms = idle.as_millis() as u64, "reusing pooled IMAP session");
                return Ok(backend);
            }
            match origami_core::sync::with_network_timeout(backend.noop()).await {
                Ok(()) => {
                    session.last_used = now;
                    tracing::debug!(account = %account_id, idle_ms = idle.as_millis() as u64, "reused pooled IMAP session after NOOP");
                    return Ok(backend);
                }
                Err(error) => {
                    tracing::debug!(account = %account_id, %error, "dropping dead pooled IMAP session");
                    stale = true;
                }
            }
        }
        if stale {
            sessions.clear();
        }

        if sessions.len() < POOLED_SESSIONS_PER_ACCOUNT {
            let backend = origami_core::sync::with_network_timeout(
                origami_core::imap::ImapBackend::connect(account_id, imap),
            )
            .await?;
            sessions.push(PooledSession {
                backend: backend.clone(),
                last_used: now,
            });
            tracing::debug!(account = %account_id, sessions = sessions.len(), "opened pooled IMAP session");
            return Ok(backend);
        }

        // All cached sessions are busy; share the least recently used one.
        let session = sessions
            .iter_mut()
            .min_by_key(|session| session.last_used)
            .expect("pool is non-empty");
        session.last_used = now;
        Ok(session.backend.clone())
    }
}

/// Paths the OS handed us in a drag-drop event, valid for one read each.
/// The webview may only read files the user actually dropped.
#[derive(Default)]
pub(crate) struct DroppedPaths {
    paths: Mutex<HashMap<PathBuf, Instant>>,
}

const DROPPED_PATH_TTL: Duration = Duration::from_secs(60);

impl DroppedPaths {
    pub fn authorize(&self, paths: Vec<PathBuf>) {
        let now = Instant::now();
        let mut map = self.paths.lock().unwrap();
        map.retain(|_, at| now.duration_since(*at) < DROPPED_PATH_TTL);
        for path in paths {
            map.insert(path, now);
        }
    }

    /// Consume one authorization; a path can be read once.
    pub fn take(&self, path: &str) -> Option<PathBuf> {
        let now = Instant::now();
        let mut map = self.paths.lock().unwrap();
        map.retain(|_, at| now.duration_since(*at) < DROPPED_PATH_TTL);
        let path = PathBuf::from(path);
        map.remove(&path).map(|_| path)
    }
}

/// One async gate per display key. An open click and a hover prefetch for the
/// same physical message share the gate, so only one IMAP fetch runs; the
/// loser waits, then finds the freshly cached body.
#[derive(Clone, Default)]
pub struct DisplayFetchGates {
    gates: Arc<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>>,
}

impl DisplayFetchGates {
    pub fn acquire(&self, key: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.gates
            .lock()
            .unwrap()
            .entry(key.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    /// Drop the map entry once no fetch holds or waits on it.
    pub fn release(&self, key: &str, gate: &Arc<tokio::sync::Mutex<()>>) {
        if Arc::strong_count(gate) <= 2 {
            self.gates.lock().unwrap().remove(key);
        }
    }
}

impl AppState {
    pub fn new() -> Result<Self> {
        let data_dir = data_dir();
        let store = Store::open(&data_dir.join("db.sqlite3"))?;
        let startup_notice = store.recovery_notice().map(str::to_string);
        let blobs = origami_core::blob::BlobStore::open(&data_dir.join("blobs"))?;
        let engine = Arc::new(SyncEngine::new(store.clone(), blobs));
        let config = origami_core::config::load()?;
        Ok(Self {
            engine,
            store,
            display_lru: Arc::new(Mutex::new(crate::display_lru::DisplayLru::new(
                32 * 1024 * 1024,
                300,
            ))),
            config: Arc::new(RwLock::new(config)),
            account_tasks: Arc::new(Mutex::new(HashMap::new())),
            account_errors: Arc::new(Mutex::new(HashMap::new())),
            syncing_accounts: Arc::new(Mutex::new(HashSet::new())),
            display_fetch_gates: DisplayFetchGates::default(),
            dropped_paths: DroppedPaths::default(),
            backends: BackendPool::default(),
            draft_sync_locks: Mutex::new(HashMap::new()),
            startup_notice,
            prefetch_started: std::sync::Once::new(),
            shutdown_done: AtomicBool::new(false),
        })
    }

    /// Read a snapshot of the current config.
    pub fn read_config(&self) -> Config {
        self.config.read().unwrap().clone()
    }

    /// Atomically replace the config in memory after a write to disk.
    fn write_config(&self, config: Config) {
        *self.config.write().unwrap() = config;
    }

    /// Persist a config back to disk AND update the in-memory copy.
    pub fn save_config(&self, config: &Config) -> Result<()> {
        origami_core::config::save(config)?;
        self.write_config(config.clone());
        Ok(())
    }

    /// Start background sync loops for all IMAP accounts, staggered so the
    /// first screen paints while the later accounts are still connecting.
    pub fn spawn_sync_loops(&self) {
        let config = self.read_config();
        let mut index = 0;
        for (id, account) in &config.accounts {
            if account.imap.is_some() {
                self.start_account_sync_after(id.clone(), account.clone(), stagger_delay(index));
                index += 1;
            }
        }
    }

    /// Start a sync loop for one account, tracking its cancellation token.
    pub fn start_account_sync(&self, account_id: String, account: AccountConfig) {
        self.start_account_sync_after(account_id, account, Duration::ZERO);
    }

    fn start_account_sync_after(
        &self,
        account_id: String,
        account: AccountConfig,
        delay: Duration,
    ) {
        // A config id that was previously removed may be re-added; allow
        // background work to create its rows again.
        self.engine.revive_account(&account_id);
        let token = CancellationToken::new();
        let engine = self.engine.clone();
        let token_clone = token.clone();
        let aid = account_id.clone();
        let sync_account = account.clone();
        let is_oauth = account.imap.as_ref().is_some_and(|imap| {
            matches!(
                imap.auth,
                AuthMechanism::Xoauth2 | AuthMechanism::Oauthbearer
            )
        });
        let oauth = is_oauth.then(|| self.read_config().oauth);
        let initial_oauth = oauth.clone();
        let initial_account_id = account_id.clone();
        let initial_account = account.clone();
        let initial_cancel = token.clone();
        let account_errors = self.account_errors.clone();
        self.syncing_accounts
            .lock()
            .unwrap()
            .insert(account_id.clone());

        let mut handles = vec![tauri::async_runtime::spawn(async move {
            if !delay.is_zero() {
                tokio::select! {
                    _ = initial_cancel.cancelled() => return,
                    _ = tokio::time::sleep(delay) => {}
                }
            }
            if let Some(oauth) = initial_oauth {
                if let Err(error) = refresh_oauth_token(
                    &initial_account_id,
                    &initial_account,
                    &oauth,
                    &initial_cancel,
                )
                .await
                {
                    // Do not strand the account when the startup refresh hits
                    // a transient failure: start the sync loop anyway so its
                    // retry policy and the periodic refresh task can recover.
                    tracing::warn!(account = %initial_account_id, "OAuth refresh failed: {error}");
                    account_errors.lock().unwrap().insert(
                        initial_account_id.clone(),
                        format!("OAuth token expired: {error}"),
                    );
                } else {
                    account_errors.lock().unwrap().remove(&initial_account_id);
                }
            }
            engine
                .run_account_loop(aid.clone(), sync_account, token_clone)
                .await;
            // The "syncing" marker is event-driven (AccountSyncStarted /
            // Error / AccountSynced) plus stop paths; removing it here would
            // race a restarted loop's fresh marker.
        })];

        if let Some(oauth) = oauth {
            let refresh_account_id = account_id.clone();
            let refresh_account = account.clone();
            let refresh_cancel = token.clone();
            let account_errors = self.account_errors.clone();
            handles.push(tauri::async_runtime::spawn(async move {
                loop {
                    tokio::select! {
                        _ = refresh_cancel.cancelled() => return,
                        _ = tokio::time::sleep(std::time::Duration::from_secs(45 * 60)) => {}
                    }
                    if let Err(error) = refresh_oauth_token(
                        &refresh_account_id,
                        &refresh_account,
                        &oauth,
                        &refresh_cancel,
                    )
                    .await
                    {
                        tracing::warn!(account = %refresh_account_id, "OAuth refresh failed: {error}");
                        account_errors.lock().unwrap().insert(
                            refresh_account_id.clone(),
                            format!("OAuth token expired: {error}"),
                        );
                    } else {
                        account_errors.lock().unwrap().remove(&refresh_account_id);
                    }
                }
            }));
        }

        self.account_tasks.lock().unwrap().insert(
            account_id,
            AccountTasks {
                cancel: token,
                handles,
            },
        );
    }

    /// Stop the account's background workers. Cancels and aborts; a caller
    /// that must delete the account's data should use
    /// [`Self::stop_account_sync_and_wait`] instead.
    pub fn stop_account_sync(&self, account_id: &str) {
        if let Some(tasks) = self.account_tasks.lock().unwrap().remove(account_id) {
            tasks.stop();
        }
        self.syncing_accounts.lock().unwrap().remove(account_id);
        self.backends.clear(account_id);
    }

    /// Stop the account's workers and wait (bounded) for them to end, so no
    /// task can recreate the account after its data is purged.
    pub async fn stop_account_sync_and_wait(&self, account_id: &str) {
        let tasks = self.account_tasks.lock().unwrap().remove(account_id);
        if let Some(tasks) = tasks {
            tasks.stop_and_wait().await;
        }
        self.syncing_accounts.lock().unwrap().remove(account_id);
        self.backends.clear(account_id);
    }

    /// Cancel every account worker before the process exits.
    pub fn stop_all_sync(&self) {
        let ids: Vec<String> = self.account_tasks.lock().unwrap().keys().cloned().collect();
        for id in ids {
            self.stop_account_sync(&id);
        }
        self.syncing_accounts.lock().unwrap().clear();
    }

    /// One-shot graceful shutdown: stop the workers, then checkpoint the WAL so
    /// the next launch opens a clean database and skips the integrity scan.
    /// Idempotent - exit hooks can call it from more than one path.
    pub fn shutdown(&self) {
        if self.shutdown_done.swap(true, Ordering::SeqCst) {
            return;
        }
        self.stop_all_sync();
        if let Err(error) = self.store.shutdown_flush() {
            tracing::warn!("wal checkpoint on quit failed: {error}");
        }
    }

    /// Clear the error for an account.
    pub fn clear_account_error(&self, account_id: &str) {
        self.account_errors.lock().unwrap().remove(account_id);
    }

    /// Snapshot of all per-account errors.
    pub fn account_errors_snapshot(&self) -> HashMap<String, String> {
        self.account_errors.lock().unwrap().clone()
    }

    pub fn syncing_accounts_snapshot(&self) -> HashSet<String> {
        self.syncing_accounts.lock().unwrap().clone()
    }

    // -----------------------------------------------------------------
    // Backend helpers
    // -----------------------------------------------------------------

    /// Find an account by config id, or the default.
    pub fn draft_sync_lock(&self, id: &str) -> Arc<AsyncMutex<()>> {
        let mut locks = self.draft_sync_locks.lock().unwrap();
        locks.retain(|_, weak| weak.strong_count() > 0);
        if let Some(existing) = locks.get(id).and_then(std::sync::Weak::upgrade) {
            return existing;
        }
        let lock = Arc::new(AsyncMutex::new(()));
        locks.insert(id.to_string(), Arc::downgrade(&lock));
        lock
    }

    pub fn account(&self, id: Option<&str>) -> Result<(String, AccountConfig)> {
        let config = self.read_config();
        let (k, v) = account_from_config(&config, id)?;
        Ok((k.to_string(), v.clone()))
    }

    /// A pooled IMAP backend for an account config id. Reuses authenticated
    /// sessions (Thunderbird's cached-connection model) instead of dialing
    /// TCP/TLS/SASL for every UI command.
    pub async fn backend(&self, account_config_id: &str) -> Result<ImapBackend> {
        let config = self.read_config();
        let (_, account) = config
            .accounts
            .get_key_value(account_config_id)
            .map(|(k, v)| (k.as_str(), v))
            .ok_or_else(|| Error::AccountNotFound(account_config_id.to_string()))?;
        let imap = account
            .imap
            .as_ref()
            .ok_or_else(|| Error::Config(format!("account `{account_config_id}` has no IMAP")))?
            .clone();
        self.backends.acquire(account_config_id, &imap).await
    }

    /// Forget pooled sessions after a connection-level failure or config change.
    pub fn reset_backend(&self, account_config_id: &str) {
        self.backends.clear(account_config_id);
    }

    /// Resolve a folder UUID to (account_config_id, account_db_id, mailbox name).
    pub fn resolve_folder(&self, folder_id: &str) -> Result<(String, String, String)> {
        let (account_db_id, name) = self
            .store
            .folder_account_and_name(folder_id)?
            .ok_or_else(|| Error::Backend(format!("unknown folder {folder_id}")))?;
        let account_config_id = self
            .store
            .account_config_id(&account_db_id)?
            .ok_or_else(|| Error::Backend(format!("unknown account {account_db_id}")))?;
        Ok((account_config_id, account_db_id, name))
    }

    /// Start the display-prefetch workers once. Must be called from inside
    /// the Tokio runtime (async command context); `Once` keeps it idempotent.
    pub fn ensure_prefetch_workers(&self) {
        let engine = self.engine.clone();
        let store = self.store.clone();
        let config = self.config.clone();
        let account_errors = self.account_errors.clone();
        let gates = self.display_fetch_gates.clone();
        let display_lru = self.display_lru.clone();
        self.prefetch_started.call_once(|| {
            let fetch_engine = engine.clone();
            engine.prefetch_queue().run(move |key: String| {
                prefetch_display_key(
                    fetch_engine.clone(),
                    store.clone(),
                    config.clone(),
                    account_errors.clone(),
                    gates.clone(),
                    display_lru.clone(),
                    key,
                )
            });
        });
    }
}

/// Cache one prefetched display body in SQLite for every physical source and
/// warm the DisplayLru so the next open is a memory hit, not a SQLite parse.
fn cache_prefetched_display(
    engine: &SyncEngine,
    lru: &Mutex<crate::display_lru::DisplayLru>,
    sources: &[origami_core::model::EnvelopeSource],
    display: &origami_core::message::DisplayMessage,
    fallback_thread_id: &str,
) -> std::result::Result<(), String> {
    let parsed = engine
        .cache_display_message_sources(sources, display, fallback_thread_id)
        .map_err(|error| error.to_string())?;
    let mut cache = lru.lock().unwrap();
    for source in sources {
        cache.insert(
            crate::display_lru::display_key(&source.mailbox_id, source.server_uid),
            parsed.clone(),
        );
    }
    Ok(())
}

/// Fetch display MIME for one physical source and cache it. Never touches
/// flags. Writes after a `cancel_all` are dropped (generation protocol).
/// Accounts in an error state and benign misses are skipped without
/// counting toward the queue's failure streak.
async fn prefetch_display_key(
    engine: Arc<SyncEngine>,
    store: Store,
    config: Arc<RwLock<Config>>,
    account_errors: Arc<Mutex<HashMap<String, String>>>,
    gates: DisplayFetchGates,
    lru: Arc<Mutex<crate::display_lru::DisplayLru>>,
    key: String,
) -> std::result::Result<(), String> {
    let Some((folder_id, uid)) = key.rsplit_once(':') else {
        // Malformed keys are a local mistake, not a fetch failure.
        return Ok(());
    };
    let Ok(server_uid) = uid.parse::<u32>() else {
        return Ok(());
    };
    let folder_id = folder_id.to_string();
    if store
        .parsed_message_for_logical_message(&folder_id, server_uid)
        .map_err(|error| error.to_string())?
        .is_some()
    {
        return Ok(());
    }
    let Some((account_db_id, mailbox)) = store
        .folder_account_and_name(&folder_id)
        .map_err(|error| error.to_string())?
    else {
        // Folder vanished since the UI enqueued the request.
        return Ok(());
    };
    let Some(account_config_id) = store
        .account_config_id(&account_db_id)
        .map_err(|error| error.to_string())?
    else {
        return Ok(());
    };
    if account_errors
        .lock()
        .unwrap()
        .contains_key(&account_config_id)
    {
        // Account in error state: prefetch waits for recovery.
        return Ok(());
    }
    let account = {
        let config = config.read().unwrap();
        config.accounts.get(&account_config_id).cloned()
    };
    let Some(account) = account else {
        // Account removed since the UI enqueued the request.
        return Ok(());
    };
    let Some(imap) = account.imap else {
        return Ok(());
    };

    // Share one fetch with an open click for the same physical message.
    let gate = gates.acquire(&key);
    let guard = gate.lock().await;
    let result = async {
        if store
            .parsed_message_for_logical_message(&folder_id, server_uid)
            .map_err(|error| error.to_string())?
            .is_some()
        {
            return Ok(());
        }
        let generation = engine.prefetch_queue().generation();
        let backend = origami_core::sync::with_network_timeout(ImapBackend::connect(
            &account_config_id,
            &imap,
        ))
        .await
        .map_err(|error| error.to_string())?;
        let display = origami_core::sync::with_network_timeout(
            backend.fetch_display_message(&mailbox, server_uid),
        )
        .await
        .map_err(|error| error.to_string())?;
        if engine.prefetch_queue().generation() != generation {
            return Ok(());
        }
        let sources = store
            .logical_sources_for_message(&folder_id, server_uid)
            .map_err(|error| error.to_string())?;
        if sources.is_empty() {
            // Message deleted since the UI enqueued the request.
            return Ok(());
        }
        let fallback = format!("display:{folder_id}:{server_uid}");
        cache_prefetched_display(&engine, &lru, &sources, &display, &fallback)
    }
    .await;
    drop(guard);
    gates.release(&key, &gate);
    result
}

async fn refresh_oauth_token(
    account_id: &str,
    account: &AccountConfig,
    oauth: &OAuthConfig,
    cancel: &CancellationToken,
) -> Result<()> {
    let is_oauth = account.imap.as_ref().is_some_and(|imap| {
        matches!(
            imap.auth,
            AuthMechanism::Xoauth2 | AuthMechanism::Oauthbearer
        )
    }) || account.smtp.as_ref().is_some_and(|smtp| {
        matches!(
            smtp.auth,
            AuthMechanism::Xoauth2 | AuthMechanism::Oauthbearer
        )
    });
    let Some(provider) = account.oauth_provider() else {
        if is_oauth {
            return Err(Error::Config(format!(
                "OAuth provider is not configured for account `{account_id}`; set oauth_provider to google or microsoft"
            )));
        }
        return Ok(());
    };
    let refresh = Secret::Keyring {
        entry: format!("{account_id}-refresh"),
    }
    .resolve()?;
    if refresh.is_empty() {
        return Err(Error::Secret(format!(
            "missing OAuth refresh token for `{account_id}`"
        )));
    }
    let (client_id, client_secret) = match provider {
        OAuthProvider::Google => (
            oauth.google_client_id.as_deref(),
            oauth.google_client_secret.as_deref(),
        ),
        OAuthProvider::Microsoft => (
            oauth.microsoft_client_id.as_deref(),
            oauth.microsoft_client_secret.as_deref(),
        ),
    };
    let Some(client_id) = client_id else {
        return Err(Error::Config(format!(
            "no OAuth client id configured for provider `{}`",
            provider.as_str()
        )));
    };
    let tokens = refresh_token_blocking(provider, client_id, client_secret, &refresh).await?;
    if cancel.is_cancelled() {
        return Ok(());
    }
    origami_core::config::write_keyring_secret(account_id, &tokens.access_token)?;
    if let Some(new_refresh) = tokens.refresh_token {
        origami_core::config::write_keyring_secret(&format!("{account_id}-refresh"), &new_refresh)?;
    }
    Ok(())
}

/// Look up an account from a config snapshot (cheap, no locking needed
/// for callers that already hold a read lock).
pub fn account_from_config<'c>(
    config: &'c Config,
    id: Option<&str>,
) -> Result<(&'c str, &'c AccountConfig)> {
    match id {
        Some(id) => config
            .accounts
            .get_key_value(id)
            .map(|(k, v)| (k.as_str(), v))
            .ok_or_else(|| Error::AccountNotFound(id.to_string())),
        None => config
            .accounts
            .iter()
            .find(|(_, a)| a.default)
            .or_else(|| config.accounts.iter().next())
            .map(|(k, v)| (k.as_str(), v))
            .ok_or_else(|| Error::Config("no accounts configured".into())),
    }
}

/// XDG data dir for Origami (~/.local/share/origami).
pub fn data_dir() -> PathBuf {
    origami_core::config::data_dir()
}

#[cfg(test)]
mod tests {
    use super::*;
    use origami_core::model::MailboxRole;

    #[test]
    fn startup_sync_stagger_offsets_each_account() {
        assert_eq!(stagger_delay(0), std::time::Duration::ZERO);
        assert_eq!(stagger_delay(1), SYNC_START_STAGGER);
        assert_eq!(stagger_delay(2), SYNC_START_STAGGER * 2);
    }

    #[test]
    fn dropped_path_authorization_is_one_shot() {
        let dropped = DroppedPaths::default();
        dropped.authorize(vec![PathBuf::from("/tmp/dropped.pdf")]);

        assert_eq!(
            dropped.take("/tmp/dropped.pdf"),
            Some(PathBuf::from("/tmp/dropped.pdf"))
        );
        assert_eq!(dropped.take("/tmp/dropped.pdf"), None);
        assert_eq!(dropped.take("/tmp/other.pdf"), None);
    }

    #[tokio::test]
    async fn backend_pool_reuses_sessions_until_cleared() {
        use std::net::TcpListener;
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::thread;

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind test IMAP");
        let port = listener.local_addr().expect("local addr").port();
        let accepted = Arc::new(AtomicUsize::new(0));
        let accepted_server = Arc::clone(&accepted);
        thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(stream) = stream else { break };
                accepted_server.fetch_add(1, Ordering::SeqCst);
                thread::spawn(move || serve_imap(stream));
            }
        });

        let config = ImapConfig {
            host: "127.0.0.1".to_string(),
            port: Some(port),
            tls: false,
            starttls: false,
            auth: AuthMechanism::Login,
            username: "origami".to_string(),
            secret: Some(Secret::Raw {
                raw: "origami".to_string(),
            }),
        };
        let pool = BackendPool::default();

        let first = pool.acquire("acct", &config).await.expect("first connect");
        let second = pool.acquire("acct", &config).await.expect("reuse");
        assert_eq!(
            accepted.load(Ordering::SeqCst),
            1,
            "second acquire must reuse the authenticated session"
        );

        pool.clear("acct");
        drop(first);
        drop(second);
        let _third = pool.acquire("acct", &config).await.expect("reconnect");
        assert_eq!(
            accepted.load(Ordering::SeqCst),
            2,
            "cleared pool (account change) must dial again"
        );
    }

    fn serve_imap(stream: std::net::TcpStream) {
        use std::io::{BufRead, BufReader, Write};

        let mut writer = stream.try_clone().expect("clone stream");
        let mut reader = BufReader::new(stream);
        let mut reply = |line: &str| {
            let _ = writer.write_all(line.as_bytes());
            let _ = writer.write_all(b"\r\n");
            let _ = writer.flush();
        };

        reply("* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN AUTH=LOGIN] test ready");
        let mut line = String::new();
        loop {
            line.clear();
            match reader.read_line(&mut line) {
                Ok(0) => return,
                Ok(_) => {}
                Err(_) => return,
            }
            let command = line.trim_end();
            if command.is_empty() {
                continue;
            }
            let mut tokens = command.split_whitespace();
            let tag = tokens.next().unwrap_or("*").to_string();
            let verb = tokens.next().unwrap_or("").to_ascii_uppercase();
            match verb.as_str() {
                "CAPABILITY" => {
                    reply("* CAPABILITY IMAP4rev1 AUTH=PLAIN AUTH=LOGIN");
                    reply(&format!("{tag} OK CAPABILITY completed"));
                }
                "LOGIN" | "AUTHENTICATE" => reply(&format!("{tag} OK LOGIN completed")),
                "LOGOUT" => {
                    reply("* BYE logging out");
                    reply(&format!("{tag} OK LOGOUT completed"));
                    return;
                }
                _ => reply(&format!("{tag} OK {verb} completed")),
            }
        }
    }

    #[test]
    fn display_fetch_gates_share_one_gate_and_release_it() {
        let gates = DisplayFetchGates::default();
        let first = gates.acquire("folder:7");
        let second = gates.acquire("folder:7");
        assert!(Arc::ptr_eq(&first, &second));

        drop(second);
        gates.release("folder:7", &first);
        assert!(gates.gates.lock().unwrap().get("folder:7").is_none());
    }

    #[tokio::test]
    async fn benign_prefetch_misses_do_not_disable_queue() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in_memory().unwrap();
        let blobs = origami_core::blob::BlobStore::open(&dir.path().join("blobs")).unwrap();
        let engine = Arc::new(SyncEngine::new(store.clone(), blobs));
        let config = Arc::new(RwLock::new(Config::default()));

        let account = store
            .upsert_account("test", "Test", "t@example.org")
            .unwrap();
        let folder = store
            .upsert_folder(&account, "INBOX", MailboxRole::Inbox)
            .unwrap();

        // Malformed key, unknown folder, and envelope-gone are benign skips.
        for key in [
            "nope".to_string(),
            "missing-folder:7".to_string(),
            format!("{folder}:99"),
        ] {
            let result = prefetch_display_key(
                engine.clone(),
                store.clone(),
                config.clone(),
                Arc::new(Mutex::new(HashMap::new())),
                DisplayFetchGates::default(),
                Arc::new(Mutex::new(crate::display_lru::DisplayLru::new(
                    1024 * 1024,
                    8,
                ))),
                key.clone(),
            )
            .await;
            assert!(result.is_ok(), "benign miss must not be an error: {key}");
            // Mirror the worker's streak accounting for an Ok outcome.
            engine.prefetch_queue().note_success();
        }

        assert!(
            engine
                .prefetch_queue()
                .enqueue(origami_core::prefetch_queue::PrefetchRequest::new(
                    "k",
                    origami_core::prefetch_queue::PrefetchPriority::Viewport,
                )),
            "benign misses must not trip the failure kill switch"
        );
    }

    #[tokio::test]
    async fn prefetch_noop_when_account_error() {
        use origami_core::config::{ImapConfig, Secret};
        use origami_core::model::{Address, Envelope, Flag};

        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in_memory().unwrap();
        let blobs = origami_core::blob::BlobStore::open(&dir.path().join("blobs")).unwrap();
        let engine = Arc::new(SyncEngine::new(store.clone(), blobs));

        // Account points at a dead port so a real fetch attempt errors.
        let mut config = Config::default();
        config.accounts.insert(
            "test".to_string(),
            AccountConfig {
                name: "Test".into(),
                email: "t@example.org".into(),
                default: true,
                imap: Some(ImapConfig {
                    host: "127.0.0.1".into(),
                    port: Some(1),
                    tls: false,
                    starttls: false,
                    auth: AuthMechanism::Login,
                    username: "u".into(),
                    secret: Some(Secret::Raw { raw: "p".into() }),
                }),
                smtp: None,
                sieve: None,
                signature: None,
                oauth_provider: None,
            },
        );
        let config = Arc::new(RwLock::new(config));

        let account = store
            .upsert_account("test", "Test", "t@example.org")
            .unwrap();
        let folder = store
            .upsert_folder(&account, "INBOX", MailboxRole::Inbox)
            .unwrap();
        let envelope = Envelope {
            id: "msg-7".to_string(),
            mailbox_id: folder.clone(),
            subject: "warm".into(),
            from: vec![Address {
                name: None,
                addr: "a@example.org".into(),
            }],
            to: vec![],
            date: None,
            received_at: None,
            flags: vec![Flag::Seen],
            keywords: vec![],
            has_attachment: false,
            size: 10,
            server_uid: Some(7),
            message_id: Some("<warm@example.org>".into()),
            thread_id: Some("<warm@example.org>".into()),
            sources: Vec::new(),
        };
        store.upsert_envelope(&folder, &envelope).unwrap();

        let account_errors: Arc<Mutex<HashMap<String, String>>> =
            Arc::new(Mutex::new(HashMap::new()));
        account_errors
            .lock()
            .unwrap()
            .insert("test".to_string(), "IMAP down".to_string());

        for _ in 0..6 {
            let result = prefetch_display_key(
                engine.clone(),
                store.clone(),
                config.clone(),
                account_errors.clone(),
                DisplayFetchGates::default(),
                Arc::new(Mutex::new(crate::display_lru::DisplayLru::new(
                    1024 * 1024,
                    8,
                ))),
                format!("{folder}:7"),
            )
            .await;
            assert!(result.is_ok(), "error-state account must be a benign skip");
        }
        assert!(
            engine
                .prefetch_queue()
                .enqueue(origami_core::prefetch_queue::PrefetchRequest::new(
                    "k",
                    origami_core::prefetch_queue::PrefetchPriority::Viewport,
                )),
            "account-error skips must not trip the failure kill switch"
        );
    }

    #[test]
    fn cache_prefetched_display_warms_lru_for_every_given_source() {
        use origami_core::message::{DisplayMessage, DisplaySection, MimePart};
        use origami_core::model::{Envelope, EnvelopeSource, Flag};

        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in_memory().unwrap();
        let blobs = origami_core::blob::BlobStore::open(&dir.path().join("blobs")).unwrap();
        let engine = SyncEngine::new(store.clone(), blobs);
        let account = store
            .upsert_account("test", "Test", "t@example.org")
            .unwrap();
        let inbox = store
            .upsert_folder(&account, "INBOX", MailboxRole::Inbox)
            .unwrap();
        let archive = store
            .upsert_folder(&account, "Archive", MailboxRole::Archive)
            .unwrap();
        let sources = vec![
            EnvelopeSource {
                mailbox_id: inbox.clone(),
                server_uid: 7,
            },
            EnvelopeSource {
                mailbox_id: archive.clone(),
                server_uid: 7,
            },
        ];
        let envelope = Envelope {
            id: "warm".into(),
            mailbox_id: inbox.clone(),
            subject: "warm".into(),
            from: Vec::new(),
            to: Vec::new(),
            date: None,
            received_at: None,
            flags: vec![Flag::Seen],
            has_attachment: false,
            size: 10,
            server_uid: Some(7),
            message_id: Some("<warm@example.org>".into()),
            thread_id: Some("<warm@example.org>".into()),
            keywords: Vec::new(),
            sources: sources.clone(),
        };
        store.upsert_envelope(&inbox, &envelope).unwrap();
        store.upsert_envelope(&archive, &envelope).unwrap();

        let display = DisplayMessage {
            headers: b"From: Alice <alice@example.org>\r\nSubject: warm\r\n\r\n".to_vec(),
            parts: vec![MimePart {
                path: "1".into(),
                mime: "text/plain".into(),
                text: true,
                ..MimePart::default()
            }],
            attachments: Vec::new(),
            sections: vec![DisplaySection {
                path: "1".into(),
                mime_headers: b"Content-Type: text/plain; charset=utf-8\r\n\r\n".to_vec(),
                body: b"prefetched body".to_vec(),
            }],
        };
        let lru = Mutex::new(crate::display_lru::DisplayLru::new(1024 * 1024, 8));
        cache_prefetched_display(&engine, &lru, &sources, &display, "display:fallback").unwrap();

        let mut cache = lru.lock().unwrap();
        for source in &sources {
            let parsed = cache
                .get(&crate::display_lru::display_key(
                    &source.mailbox_id,
                    source.server_uid,
                ))
                .expect("prefetch must warm the LRU for every source");
            assert_eq!(parsed.text.as_deref(), Some("prefetched body"));
        }
        assert!(store.parsed_message(&inbox, 7).unwrap().is_some());
        assert!(store.parsed_message(&archive, 7).unwrap().is_some());
    }

    fn serve_display_imap(stream: std::net::TcpStream) {
        use std::io::{BufRead, BufReader, Write};

        let mut writer = stream.try_clone().expect("clone stream");
        let mut reader = BufReader::new(stream);
        macro_rules! reply {
            ($line:expr) => {{
                let line = $line;
                let _ = writer.write_all(line.as_bytes());
                let _ = writer.write_all(b"\r\n");
                let _ = writer.flush();
            }};
        }
        reply!("* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN AUTH=LOGIN] test ready");
        let mut line = String::new();
        loop {
            line.clear();
            match reader.read_line(&mut line) {
                Ok(0) => return,
                Ok(_) => {}
                Err(_) => return,
            }
            let command = line.trim_end().to_string();
            if command.is_empty() {
                continue;
            }
            let mut tokens = command.split_whitespace();
            let tag = tokens.next().unwrap_or("*").to_string();
            let mut verb = tokens.next().unwrap_or("").to_ascii_uppercase();
            let mut args: Vec<String> = tokens.map(str::to_string).collect();
            if verb == "UID" {
                verb = args
                    .first()
                    .map(|value| value.to_ascii_uppercase())
                    .unwrap_or_default();
                args.remove(0);
            }
            match verb.as_str() {
                "CAPABILITY" => {
                    reply!("* CAPABILITY IMAP4rev1 AUTH=PLAIN AUTH=LOGIN");
                    reply!(&format!("{tag} OK CAPABILITY completed"));
                }
                "LOGIN" | "AUTHENTICATE" => reply!(&format!("{tag} OK LOGIN completed")),
                "SELECT" | "EXAMINE" => {
                    reply!("* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)");
                    reply!("* 1 EXISTS");
                    reply!("* OK [UIDVALIDITY 1] UIDs valid");
                    reply!("* OK [UIDNEXT 8] Predicted next UID");
                    reply!(&format!("{tag} OK [READ-WRITE] SELECT completed"));
                }
                "FETCH" => {
                    let first_pass = args
                        .iter()
                        .any(|arg| arg.to_ascii_uppercase().contains("BODYSTRUCTURE"));
                    let header = "Subject: warm\r\n\r\n";
                    let body = "warm body";
                    let mime = "Content-Type: text/plain; charset=utf-8\r\n\r\n";
                    if first_pass {
                        let structure = format!(
                            "\"TEXT\" \"PLAIN\" (\"CHARSET\" \"UTF-8\") NIL NIL \"7BIT\" {} 1",
                            body.len()
                        );
                        let _ = write!(
                            writer,
                            "* 7 FETCH (UID 7 BODYSTRUCTURE ({structure}) BODY[HEADER] {{{}}}\r\n",
                            header.len()
                        );
                        let _ = writer.write_all(header.as_bytes());
                    } else {
                        let _ = write!(
                            writer,
                            "* 7 FETCH (UID 7 BODY[1.MIME] {{{}}}\r\n",
                            mime.len()
                        );
                        let _ = writer.write_all(mime.as_bytes());
                        let _ = write!(writer, " BODY[1] {{{}}}\r\n", body.len());
                        let _ = writer.write_all(body.as_bytes());
                    }
                    let _ = writer.write_all(b")\r\n");
                    let _ = writer.flush();
                    reply!(&format!("{tag} OK FETCH completed"));
                }
                "LOGOUT" => {
                    reply!("* BYE logging out");
                    reply!(&format!("{tag} OK LOGOUT completed"));
                    return;
                }
                _ => reply!(&format!("{tag} OK {verb} completed")),
            }
        }
    }

    #[tokio::test]
    async fn prefetch_display_key_warms_lru_for_every_logical_source() {
        use origami_core::config::{AccountConfig, ImapConfig, Secret};
        use origami_core::model::{Address, Envelope, Flag};

        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind test IMAP");
        let port = listener.local_addr().expect("local addr").port();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(stream) = stream else { break };
                std::thread::spawn(move || serve_display_imap(stream));
            }
        });

        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in_memory().unwrap();
        let blobs = origami_core::blob::BlobStore::open(&dir.path().join("blobs")).unwrap();
        let engine = Arc::new(SyncEngine::new(store.clone(), blobs));
        let mut config = Config::default();
        config.accounts.insert(
            "test".to_string(),
            AccountConfig {
                name: "Test".into(),
                email: "t@example.org".into(),
                default: true,
                imap: Some(ImapConfig {
                    host: "127.0.0.1".into(),
                    port: Some(port),
                    tls: false,
                    starttls: false,
                    auth: AuthMechanism::Login,
                    username: "origami".into(),
                    secret: Some(Secret::Raw {
                        raw: "origami".into(),
                    }),
                }),
                smtp: None,
                sieve: None,
                signature: None,
                oauth_provider: None,
            },
        );
        let config = Arc::new(RwLock::new(config));

        let account = store
            .upsert_account("test", "Test", "t@example.org")
            .unwrap();
        let inbox = store
            .upsert_folder(&account, "INBOX", MailboxRole::Inbox)
            .unwrap();
        let archive = store
            .upsert_folder(&account, "Archive", MailboxRole::Archive)
            .unwrap();
        let envelope = Envelope {
            id: "warm-inbox".into(),
            mailbox_id: inbox.clone(),
            subject: "warm".into(),
            from: vec![Address {
                name: Some("Alice".into()),
                addr: "alice@example.org".into(),
            }],
            to: Vec::new(),
            date: Some("Sat, 18 Jul 2026 10:00:00 +0000".into()),
            received_at: None,
            flags: vec![Flag::Seen],
            has_attachment: false,
            size: 9,
            server_uid: Some(7),
            message_id: Some("<warm@example.org>".into()),
            thread_id: Some("<warm@example.org>".into()),
            keywords: Vec::new(),
            sources: Vec::new(),
        };
        store.upsert_envelope(&inbox, &envelope).unwrap();
        let mut copy = envelope.clone();
        copy.id = "warm-archive".into();
        copy.mailbox_id = archive.clone();
        store.upsert_envelope(&archive, &copy).unwrap();

        let lru = Arc::new(Mutex::new(crate::display_lru::DisplayLru::new(
            1024 * 1024,
            8,
        )));
        let result = prefetch_display_key(
            engine.clone(),
            store.clone(),
            config,
            Arc::new(Mutex::new(HashMap::new())),
            DisplayFetchGates::default(),
            lru.clone(),
            format!("{inbox}:7"),
        )
        .await;
        assert!(result.is_ok(), "prefetch failed: {result:?}");

        let mut cache = lru.lock().unwrap();
        for (folder_id, label) in [(&inbox, "inbox"), (&archive, "archive")] {
            let key = crate::display_lru::display_key(folder_id, 7);
            let parsed = cache
                .get(&key)
                .unwrap_or_else(|| panic!("missing DisplayLru entry for {label} source {key}"));
            assert_eq!(parsed.text.as_deref(), Some("warm body"));
        }
        assert!(
            store.parsed_message(&inbox, 7).unwrap().is_some(),
            "inbox SQLite cache written"
        );
        assert!(
            store.parsed_message(&archive, 7).unwrap().is_some(),
            "sibling SQLite cache written"
        );
    }

    #[tokio::test]
    async fn stop_and_wait_prevents_late_account_writes() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        static WRITES: AtomicUsize = AtomicUsize::new(0);
        WRITES.store(0, Ordering::SeqCst);

        let handle = tauri::async_runtime::spawn(async {
            tokio::time::sleep(Duration::from_millis(100)).await;
            WRITES.fetch_add(1, Ordering::SeqCst);
        });
        let tasks = AccountTasks {
            cancel: CancellationToken::new(),
            handles: vec![handle],
        };

        tasks.stop_and_wait().await;
        tokio::time::sleep(Duration::from_millis(150)).await;

        assert_eq!(
            WRITES.load(Ordering::SeqCst),
            0,
            "a stopped account worker must not write after removal"
        );
    }

    #[tokio::test]
    async fn refresh_oauth_token_reports_missing_provider_for_custom_domain() {
        let account = AccountConfig {
            name: "Work".into(),
            email: "me@company.example".into(),
            default: false,
            imap: Some(ImapConfig {
                host: "imap.company.example".into(),
                port: None,
                tls: true,
                starttls: false,
                auth: AuthMechanism::Xoauth2,
                username: "me@company.example".into(),
                secret: None,
            }),
            smtp: None,
            sieve: None,
            signature: None,
            oauth_provider: None,
        };
        let cancel = CancellationToken::new();
        let error = refresh_oauth_token("work", &account, &OAuthConfig::default(), &cancel)
            .await
            .unwrap_err();
        assert!(error
            .to_string()
            .contains("OAuth provider is not configured"));
    }
}
