//! Sync engine (ADR-0003): converges the local store with the server.
//!
//! Layout:
//! - [`plan_sync`] — pure decision core (property-tested)
//! - [`SyncEngine`] — store + blobs + backend, event broadcast to the UI
//!
//! M2 implements one-shot sync (`sync_account`) plus a watcher loop
//! (`spawn_account`) that uses io-imap's QRESYNC/IDLE watch stream when
//! the server offers it, falling back to a 60 s INBOX poll otherwise (and
//! when the watch stream itself errors, e.g. io-imap's fatal read timeout).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tokio::sync::broadcast;
use tokio_util::sync::CancellationToken;

use crate::backend::MailBackend;
use crate::blob::BlobStore;
use crate::config::AccountConfig;
use crate::imap::{ImapBackend, SelectInfo};
use crate::message::{parse as parse_message, parse_display, DisplayMessage, ParsedMessage};
use crate::model::{Envelope, EnvelopeSource, Flag, MailboxRole, OutboxOp, SyncState};
use crate::rules::{Rule, RuleAction, RULE_APPLICATION_RETENTION_SECS, RULE_BACKFILL_WINDOW_SECS};
use crate::smtp::OrigamiSmtp;
use crate::store::{PrefetchCandidate, Store};
use crate::{Error, Result, SmtpSender};
use base64::Engine;

/// Events emitted to subscribers (UI in M3, CLI `--watch` today).
#[derive(Debug, Clone, serde::Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum SyncEvent {
    #[serde(rename_all = "camelCase")]
    AccountSyncStarted { account_id: String },
    #[serde(rename_all = "camelCase")]
    FolderSynced {
        account_id: String,
        folder: String,
        stats: FolderSyncStats,
    },
    #[serde(rename_all = "camelCase")]
    NewEnvelope {
        account_id: String,
        folder: String,
        envelope: Box<Envelope>,
    },
    #[serde(rename_all = "camelCase")]
    FlagsChanged {
        account_id: String,
        folder: String,
        server_uid: u32,
    },
    #[serde(rename_all = "camelCase")]
    AccountSynced { account_id: String },
    #[serde(rename_all = "camelCase")]
    OutboxChanged { account_id: String },
    /// A queued send finished (or failed) delivery.
    #[serde(rename_all = "camelCase")]
    SendFinished {
        account_id: String,
        #[serde(default)]
        entry_id: Option<i64>,
        delivered: bool,
        /// True when the outbox row is terminal and will not auto-retry.
        #[serde(default)]
        terminal: bool,
        error: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    RulesApplied {
        account_id: String,
        folder: String,
        applied: u32,
    },
    #[serde(rename_all = "camelCase")]
    Error { account_id: String, message: String },
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderSyncStats {
    pub added: u32,
    pub changed: u32,
    pub removed: u32,
}

/// Rows still eligible for a filing rule, paired with their stable logical
/// message keys used to suppress destination re-application.
type RuleCandidates = (Vec<(u32, String)>, Vec<String>);

/// Everything one arrival-rule pass needs, bundled so the evaluator stays a
/// sane number of parameters.
#[derive(Clone, Copy)]
struct ArrivalRules<'a> {
    account_config_id: &'a str,
    account_db_id: &'a str,
    folder_db_id: &'a str,
    mailbox: &'a str,
    rules: &'a [Rule],
    since: Option<i64>,
}

/// One rules pass over a folder chunk: rule applications plus the distinct
/// logical messages acted on, so label copies count once.
struct RulesOutcome {
    applied: u32,
    messages: HashSet<String>,
}

/// What to do with a folder, decided purely from stored vs. selected
/// state (ADR-0003 §1–2). Unit- and property-tested.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SyncAction {
    /// UIDVALIDITY flipped: wipe local rows, resync from scratch.
    FullResync,
    /// No usable local baseline: page the whole folder.
    InitialSync,
    /// Pull new UIDs after `after_uid`; pull flag changes with
    /// CHANGEDSINCE `changed_since` when the server offers CONDSTORE.
    Delta {
        after_uid: u32,
        changed_since: Option<u64>,
    },
    /// Nothing to do (empty folder, no baseline).
    Noop,
}

type BodyLockMap = Mutex<HashMap<(String, u32), Arc<tokio::sync::Mutex<()>>>>;

const PREFETCH_WINDOW: Duration = Duration::from_secs(7 * 24 * 60 * 60);
const PREFETCH_MAX_MESSAGES: u32 = 500;
/// Bound the `IN (?...)` list that `rule_matching_ids` compiles; SQLite caps
/// the number of bound variables per statement.
const RULE_CANDIDATE_CHUNK: usize = 500;
pub const PREFETCH_MAX_MESSAGE_SIZE: u32 = 8 * 1024 * 1024;
/// UIDs per batched display FETCH. One BODYSTRUCTURE/HEADER FETCH covers the
/// whole chunk, then one section FETCH per distinct display-path signature
/// (usually one, so two commands for a homogeneous chunk). Thunderbird's
/// chunked fetch model; replaces SELECT + two FETCHes per message.
const PREFETCH_BATCH_SIZE: usize = 25;

/// Fallback poll cadence for servers without QRESYNC (ADR-0003 §3).
const POLL_INTERVAL: Duration = Duration::from_secs(60);
/// Full-account convergence cadence: the IDLE watch timeout, reused by poll
/// mode so non-INBOX folders still converge periodically.
const FULL_SYNC_INTERVAL: Duration = Duration::from_secs(25 * 60);
/// Background convergence cadence for folders other than INBOX once IDLE wakes
/// stop running whole-account passes. At most one pass per window.
const NON_INBOX_SYNC_INTERVAL: Duration = Duration::from_secs(5 * 60);

/// Advance the per-folder UID checkpoint monotonically. `reset` is true after
/// a UIDVALIDITY change, where old UIDs are meaningless. Rule filing deletes
/// local rows, so the stored maximum can be lower than what this pass fetched;
/// the checkpoint must follow fetched UIDs, not surviving rows.
fn checkpoint_last_uid(stored: Option<SyncState>, fetched_max_uid: u32, reset: bool) -> u32 {
    if reset {
        return fetched_max_uid;
    }
    stored
        .map(|state| state.last_uid)
        .unwrap_or(0)
        .max(fetched_max_uid)
}

fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or(0)
}

/// Decide the sync action for a folder.
///
/// - `stored`: local checkpoint (`None` = never synced)
/// - `uid_validity`: server's current UIDVALIDITY (`None` = unknown → 0)
/// - `exists`: server's current message count
/// - `condstore`: server advertised CONDSTORE/QRESYNC
pub fn plan_sync(
    stored: Option<SyncState>,
    uid_validity: Option<u32>,
    exists: u32,
    condstore: bool,
) -> SyncAction {
    let server_uv = uid_validity.unwrap_or(0);
    match stored {
        None => {
            if exists == 0 {
                SyncAction::Noop
            } else {
                SyncAction::InitialSync
            }
        }
        Some(state) if state.uid_validity != server_uv => SyncAction::FullResync,
        Some(state) => {
            if state.last_uid == 0 && exists > 0 {
                SyncAction::InitialSync
            } else if exists == 0 && state.last_uid == 0 {
                SyncAction::Noop
            } else {
                SyncAction::Delta {
                    after_uid: state.last_uid,
                    changed_since: if condstore && state.highest_modseq > 0 {
                        Some(state.highest_modseq)
                    } else {
                        None
                    },
                }
            }
        }
    }
}

/// Whether a folder sync needs a change check before running.
///
/// The cheap path only receives a wake on a recent full sync, so it keeps
/// sweeping INBOX; the 25-minute timer still forces a whole-account pass even
/// when a busy INBOX keeps re-arming the watch.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WakeAction {
    /// Converge INBOX only, then re-arm the watch.
    InboxOnly,
    /// Converge the whole account (cold start or the 25-minute window).
    FullSync,
}

/// Choose the convergence scope after a watch wake.
fn wake_action(last_full_sync: Option<std::time::Instant>, now: std::time::Instant) -> WakeAction {
    match last_full_sync {
        Some(at) if now.saturating_duration_since(at) < FULL_SYNC_INTERVAL => WakeAction::InboxOnly,
        _ => WakeAction::FullSync,
    }
}

/// INBOX first so the folder the UI shows converges before the rest. A stable
/// sort keeps the server's order for everything else.
fn sort_inbox_first(mailboxes: &mut [crate::model::Mailbox]) {
    mailboxes.sort_by_key(|mailbox| (mailbox.role != MailboxRole::Inbox) as u8);
}

/// Whether a mailbox is the account's INBOX. Role mapping can miss unusual
/// server listings, so the canonical name is accepted too.
fn is_inbox(mailbox: &crate::model::Mailbox) -> bool {
    mailbox.role == MailboxRole::Inbox || mailbox.name.eq_ignore_ascii_case("INBOX")
}

/// Whether the background non-INBOX convergence is due. The first pass after a
/// full sync starts the window, so an event cannot trigger a duplicate sweep.
fn non_inbox_sync_due(last_sync: Option<std::time::Instant>, now: std::time::Instant) -> bool {
    match last_sync {
        Some(at) => now.saturating_duration_since(at) >= NON_INBOX_SYNC_INTERVAL,
        None => true,
    }
}

/// Whether an INBOX poll observed a change that needs a folder sync.
///
/// - no stored checkpoint → sync (first observation)
/// - UIDVALIDITY changed → sync (resync)
/// - server reports a modseq and it differs → sync
/// - otherwise fall back to an `EXISTS` vs local-count comparison, which also
///   covers new mail and expunges when the server reports no modseq.
pub fn inbox_needs_sync(
    stored: Option<&SyncState>,
    selected: &SelectInfo,
    local_total: u32,
) -> bool {
    let Some(state) = stored else {
        return true;
    };
    if state.uid_validity != selected.uid_validity.unwrap_or(0) {
        return true;
    }
    if let Some(modseq) = selected.highest_modseq {
        return modseq != state.highest_modseq;
    }
    selected.exists != local_total
}

/// The Sent folder name the store already knows, if any. Lets the append path
/// skip a `LIST` round trip on the common case.
fn local_sent_folder(folders: &[crate::model::Mailbox]) -> Option<String> {
    folders
        .iter()
        .find(|folder| folder.role == MailboxRole::Sent)
        .map(|folder| folder.name.clone())
}

/// Result of one blocking IDLE watch attempt.
enum WatchAttempt {
    /// The server pushed at least one event after `waited`.
    Event { waited: Duration },
    /// The watch window elapsed with no data.
    WindowElapsed { waited: Duration },
    /// Server does not advertise QRESYNC; never attempt the watch again.
    Unsupported,
    /// The stream errored (e.g. io-imap's fatal 5 s read timeout); poll instead.
    Failed,
}

/// Run the blocking QRESYNC/IDLE watch until the stream yields an event, the
/// [`FULL_SYNC_INTERVAL`] window elapses, an error occurs, or `cancel` fires.
fn watch_once(imap: &crate::config::ImapConfig, cancel: CancellationToken) -> WatchAttempt {
    let started = std::time::Instant::now();
    let stream = match ImapBackend::watch_mailbox_blocking(imap, "INBOX") {
        Ok(Some(stream)) => stream,
        Ok(None) => return WatchAttempt::Unsupported,
        Err(..) => return WatchAttempt::Failed,
    };
    let armed = std::time::Instant::now();
    tracing::debug!(
        target: "origami::timing",
        phase = "watch_armed",
        connect_ms = started.elapsed().as_millis() as u64,
        "timing"
    );
    let deadline = std::time::Instant::now() + FULL_SYNC_INTERVAL;
    loop {
        if cancel.is_cancelled() {
            let _ = stream.close();
            return WatchAttempt::Failed;
        }
        if std::time::Instant::now() >= deadline {
            let _ = stream.close();
            let waited = armed.elapsed();
            tracing::debug!(
                target: "origami::timing",
                phase = "watch_window",
                waited_ms = waited.as_millis() as u64,
                "timing"
            );
            return WatchAttempt::WindowElapsed { waited };
        }
        match stream.recv_timeout(Duration::from_secs(5)) {
            Ok(Ok(_)) => {
                let waited = armed.elapsed();
                tracing::debug!(
                    target: "origami::timing",
                    phase = "watch_event",
                    waited_ms = waited.as_millis() as u64,
                    "timing"
                );
                return WatchAttempt::Event { waited };
            }
            Ok(Err(..)) => {
                let _ = stream.close();
                return WatchAttempt::Failed;
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                return WatchAttempt::Failed;
            }
        }
    }
}

pub struct SyncEngine {
    store: Store,
    blobs: BlobStore,
    events: broadcast::Sender<SyncEvent>,
    account_locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    body_locks: BodyLockMap,
    prefetch_locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// Serializes outbox send delivery so the background flush and the sync
    /// loop's replay can never send the same queued message twice.
    send_locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    prefetch: crate::prefetch_queue::PrefetchQueue,
    /// Accounts removed from the config. Background work refuses to create
    /// their rows until the account is started again; without this, a queued
    /// prefetch task could re-create the account right after its purge.
    removed_accounts: Mutex<HashSet<String>>,
}

impl SyncEngine {
    pub fn new(store: Store, blobs: BlobStore) -> Self {
        let (events, _) = broadcast::channel(256);
        Self {
            store,
            blobs,
            events,
            account_locks: Mutex::new(HashMap::new()),
            body_locks: Mutex::new(HashMap::new()),
            prefetch_locks: Mutex::new(HashMap::new()),
            send_locks: Mutex::new(HashMap::new()),
            prefetch: crate::prefetch_queue::PrefetchQueue::new(3),
            removed_accounts: Mutex::new(HashSet::new()),
        }
    }

    fn is_removed(&self, account_config_id: &str) -> bool {
        self.removed_accounts
            .lock()
            .unwrap()
            .contains(account_config_id)
    }

    /// Clear the removal tombstone when an account is (re)started, so syncing
    /// works again after a remove + re-add of the same config id.
    pub fn revive_account(&self, account_config_id: &str) {
        self.removed_accounts
            .lock()
            .unwrap()
            .remove(account_config_id);
    }

    /// Priority queue driving UI-triggered display prefetch.
    pub fn prefetch_queue(&self) -> &crate::prefetch_queue::PrefetchQueue {
        &self.prefetch
    }

    pub fn store(&self) -> &Store {
        &self.store
    }

    pub fn blobs(&self) -> &BlobStore {
        &self.blobs
    }

    pub fn subscribe(&self) -> broadcast::Receiver<SyncEvent> {
        self.events.subscribe()
    }

    fn emit(&self, event: SyncEvent) {
        // No subscribers is normal (CLI one-shots); never an error.
        let _ = self.events.send(event);
    }

    fn emit_outbox_changed(&self, account_db_id: &str) {
        if let Ok(Some(account_id)) = self.store.account_config_id(account_db_id) {
            self.emit(SyncEvent::OutboxChanged { account_id });
        }
    }

    /// Apply enabled rules to a batch of newly inserted messages. Rules run in
    /// position order; non-filing actions are combined into one outbox write
    /// per message, and filing is applied last. A broken rule never aborts the
    /// folder sync.
    fn apply_arrival_rules(
        &self,
        arrival: ArrivalRules<'_>,
        candidates: &[(u32, String)],
    ) -> RulesOutcome {
        let ArrivalRules {
            account_config_id,
            account_db_id,
            folder_db_id,
            mailbox,
            rules,
            since,
        } = arrival;
        let mut outcome = RulesOutcome {
            applied: 0,
            messages: HashSet::new(),
        };
        if candidates.is_empty() || rules.is_empty() {
            return outcome;
        }
        let source_role = self
            .store
            .folder_identity(folder_db_id)
            .ok()
            .flatten()
            .map(|(_, _, role)| role)
            .unwrap_or(MailboxRole::Other);
        let mut remaining: Vec<(u32, String)> = candidates.to_vec();
        for rule in rules.iter().filter(|rule| rule.enabled) {
            if matches!(
                source_role,
                MailboxRole::Trash | MailboxRole::Junk | MailboxRole::Drafts | MailboxRole::Sent
            ) && !rule.names_folder()
            {
                continue;
            }
            let ids: Vec<String> = remaining.iter().map(|(_, id)| id.clone()).collect();
            let matched: HashSet<String> =
                match self.store.rule_matching_ids(&rule.match_query, &ids, since) {
                    Ok(matched) => matched.into_iter().collect(),
                    Err(error) => {
                        tracing::warn!(rule = %rule.id, %error, "rule condition failed");
                        self.emit(SyncEvent::Error {
                            account_id: account_config_id.to_string(),
                            message: format!("Rule `{}` skipped: {error}", rule.name),
                        });
                        continue;
                    }
                };
            if matched.is_empty() {
                continue;
            }
            let matched_rows: Vec<(u32, String)> = remaining
                .iter()
                .filter(|(_, id)| matched.contains(id))
                .cloned()
                .collect();
            // A filing rule records the logical message it handled. When the
            // queued move lands, the destination sync inserts a fresh local
            // row; without this guard two overlapping move rules would ping
            // the message between folders forever.
            let filing = rule.actions.iter().any(RuleAction::is_move_like);
            let (actionable, application_keys) = if filing {
                let filtered: Result<RuleCandidates> = (|| {
                    let mut rows = Vec::new();
                    let mut keys = Vec::new();
                    for (uid, id) in &matched_rows {
                        let Some(envelope) = self.store.get_envelope(folder_db_id, *uid)? else {
                            continue;
                        };
                        let key = envelope.logical_id(account_config_id);
                        if self.store.rule_applied(&rule.id, &key)? {
                            continue;
                        }
                        rows.push((*uid, id.clone()));
                        keys.push(key);
                    }
                    Ok((rows, keys))
                })();
                match filtered {
                    Ok(rows) => rows,
                    Err(error) => {
                        tracing::warn!(rule = %rule.id, %error, "rule application check failed");
                        self.emit(SyncEvent::Error {
                            account_id: account_config_id.to_string(),
                            message: format!("Rule `{}` skipped: {error}", rule.name),
                        });
                        continue;
                    }
                }
            } else {
                (matched_rows.clone(), Vec::new())
            };
            if actionable.is_empty() {
                if rule.stop {
                    remaining.retain(|(_, id)| !matched.contains(id));
                }
                continue;
            }
            match self.apply_rule_actions(account_db_id, folder_db_id, mailbox, rule, &actionable) {
                Ok(filed) => {
                    outcome.applied = outcome.applied.saturating_add(actionable.len() as u32);
                    for (uid, id) in &actionable {
                        // Copies of one message in different folders share a
                        // logical id; the run-now count is per message, not
                        // per folder row.
                        let logical = self
                            .store
                            .get_envelope(folder_db_id, *uid)
                            .ok()
                            .flatten()
                            .map(|envelope| envelope.logical_id(account_config_id))
                            .unwrap_or_else(|| format!("{folder_db_id}\u{0}{id}"));
                        outcome.messages.insert(logical);
                    }
                    if filing && filed {
                        for key in &application_keys {
                            if let Err(error) = self.store.record_rule_application(&rule.id, key) {
                                tracing::warn!(rule = %rule.id, %error, "rule application record failed");
                                self.emit(SyncEvent::Error {
                                    account_id: account_config_id.to_string(),
                                    message: format!(
                                        "Rule `{}` filed mail but could not record it: {error}",
                                        rule.name
                                    ),
                                });
                                break;
                            }
                        }
                    }
                    // Filing removes the source rows; `stop` hides matches
                    // from later rules.
                    if rule.stop || filed {
                        remaining.retain(|(_, id)| !matched.contains(id));
                    }
                }
                Err(error) => {
                    tracing::warn!(rule = %rule.id, %error, "rule actions failed");
                    self.emit(SyncEvent::Error {
                        account_id: account_config_id.to_string(),
                        message: format!("Rule `{}` could not be applied: {error}", rule.name),
                    });
                }
            }
        }
        if outcome.applied > 0 {
            self.emit(SyncEvent::RulesApplied {
                account_id: account_config_id.to_string(),
                folder: folder_db_id.to_string(),
                applied: outcome.applied,
            });
        }
        outcome
    }

    /// Apply every enabled rule to the account's cached mail. Explicit user
    /// action, so it ignores the arrival backfill window; filing rules skip
    /// logical messages already recorded, making repeated runs idempotent.
    pub fn run_rules_now(&self, account_config_id: &str, account_db_id: &str) -> Result<u32> {
        let rules = self.store.list_rules()?;
        if rules.is_empty() {
            return Ok(0);
        }
        let mut messages = HashSet::new();
        let mut folders = self.store.list_folders(account_db_id)?;
        sort_inbox_first(&mut folders);
        for folder in folders {
            let candidates = self.store.folder_message_ids(&folder.id)?;
            for chunk in candidates.chunks(RULE_CANDIDATE_CHUNK) {
                let outcome = self.apply_arrival_rules(
                    ArrivalRules {
                        account_config_id,
                        account_db_id,
                        folder_db_id: &folder.id,
                        mailbox: &folder.name,
                        rules: &rules,
                        since: None,
                    },
                    chunk,
                );
                messages.extend(outcome.messages);
            }
        }
        Ok(messages.len() as u32)
    }

    /// Apply one rule's actions. Flags/labels are written once per message,
    /// then filing groups one outbox move per destination. Returns whether the
    /// messages were filed (and their source rows removed).
    fn apply_rule_actions(
        &self,
        account_db_id: &str,
        folder_db_id: &str,
        mailbox: &str,
        rule: &Rule,
        rows: &[(u32, String)],
    ) -> Result<bool> {
        let mut flags_changed = false;
        for (uid, _) in rows {
            let Some(envelope) = self.store.get_envelope(folder_db_id, *uid)? else {
                continue;
            };
            let mut flags = envelope.flags.clone();
            let mut keywords = envelope.keywords.clone();
            let mut changed = false;
            for action in rule
                .ordered_actions()
                .into_iter()
                .filter(|action| !action.is_move_like())
            {
                match action {
                    RuleAction::MarkRead => {
                        if !flags.contains(&Flag::Seen) {
                            flags.push(Flag::Seen);
                            changed = true;
                        }
                    }
                    RuleAction::MarkUnread => {
                        let before = flags.len();
                        flags.retain(|flag| *flag != Flag::Seen);
                        changed |= flags.len() != before;
                    }
                    RuleAction::Flag => {
                        if !flags.contains(&Flag::Flagged) {
                            flags.push(Flag::Flagged);
                            changed = true;
                        }
                    }
                    RuleAction::Unflag => {
                        let before = flags.len();
                        flags.retain(|flag| *flag != Flag::Flagged);
                        changed |= flags.len() != before;
                    }
                    RuleAction::AddLabels { labels } => {
                        for label in labels {
                            let label = label.trim();
                            if label.is_empty() || label.starts_with('\\') {
                                continue;
                            }
                            if !keywords.iter().any(|item| item.eq_ignore_ascii_case(label)) {
                                keywords.push(label.to_string());
                                changed = true;
                            }
                        }
                    }
                    RuleAction::RemoveLabels { labels } => {
                        let before = keywords.len();
                        keywords.retain(|item| {
                            !labels
                                .iter()
                                .any(|label| label.trim().eq_ignore_ascii_case(item))
                        });
                        changed |= keywords.len() != before;
                    }
                    RuleAction::Move { .. } | RuleAction::Junk => {}
                }
            }
            if changed {
                self.store.update_flags_with_outbox(
                    account_db_id,
                    folder_db_id,
                    mailbox,
                    *uid,
                    &flags,
                    Some(&keywords),
                )?;
                flags_changed = true;
            }
        }
        if flags_changed {
            self.emit_outbox_changed(account_db_id);
        }

        let mut filed = false;
        for action in rule.actions.iter().filter(|action| action.is_move_like()) {
            let target_id = match action {
                RuleAction::Move { folder } => Some(folder.clone()),
                RuleAction::Junk => self
                    .store
                    .list_folders(account_db_id)?
                    .into_iter()
                    .find(|folder| folder.role == MailboxRole::Junk)
                    .map(|folder| folder.id),
                _ => None,
            };
            let Some(target_id) = target_id else {
                continue;
            };
            if target_id == folder_db_id {
                continue;
            }
            let Some((target_account, target_name, _)) = self.store.folder_identity(&target_id)?
            else {
                continue;
            };
            if target_account != account_db_id {
                continue;
            }
            let uids: Vec<u32> = rows
                .iter()
                .filter_map(|(uid, _)| {
                    self.store
                        .get_envelope(folder_db_id, *uid)
                        .ok()
                        .flatten()
                        .map(|_| *uid)
                })
                .collect();
            if uids.is_empty() {
                continue;
            }
            if matches!(action, RuleAction::Junk) {
                // Set $Junk before the MOVE so the keyword travels with the
                // copy (IMAP preserves keywords across COPY/MOVE).
                for uid in &uids {
                    let Some(envelope) = self.store.get_envelope(folder_db_id, *uid)? else {
                        continue;
                    };
                    let mut keywords = envelope.keywords.clone();
                    let had_junk = keywords
                        .iter()
                        .any(|item| item.eq_ignore_ascii_case("$Junk"));
                    let had_not_junk = keywords
                        .iter()
                        .any(|item| item.eq_ignore_ascii_case("$NotJunk"));
                    if had_junk && !had_not_junk {
                        continue;
                    }
                    keywords.retain(|item| !item.eq_ignore_ascii_case("$NotJunk"));
                    if !had_junk {
                        keywords.push("$Junk".to_string());
                    }
                    self.store.update_flags_with_outbox(
                        account_db_id,
                        folder_db_id,
                        mailbox,
                        *uid,
                        &envelope.flags,
                        Some(&keywords),
                    )?;
                }
                self.emit_outbox_changed(account_db_id);
            }
            self.queue_move_messages(account_db_id, mailbox, &target_name, &uids)?;
            self.store.delete_messages_by_uids(folder_db_id, &uids)?;
            filed = true;
        }
        Ok(filed)
    }

    fn send_lock(&self, account_db_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.send_locks
            .lock()
            .unwrap()
            .entry(account_db_id.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    /// Whether an outbox row is still queued (not yet delivered/permanently
    /// failed). Re-checked after taking the send lock to avoid a double send
    /// when the background flush and the sync replay race.
    fn outbox_entry_pending(&self, id: i64) -> bool {
        self.store.outbox_entry_pending(id).unwrap_or(false)
    }

    /// Serialize whole-account passes for one account. The background
    /// non-INBOX sweep shares this lock so it cannot overlap a full sync.
    fn account_lock(&self, account_config_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.account_locks
            .lock()
            .unwrap()
            .entry(account_config_id.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    /// Serialize the account's background prefetch with its purge, so a
    /// prefetch cannot re-create the account row after it was removed.
    fn prefetch_lock(&self, account_config_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.prefetch_locks
            .lock()
            .unwrap()
            .entry(account_config_id.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    /// Delete an account's local store rows, then every blob body that no
    /// retained message references. Serialized with the account's background
    /// sync/prefetch work so a stopping task cannot recreate the account.
    pub async fn purge_account(
        &self,
        account_config_id: &str,
        account_db_id: Option<&str>,
    ) -> Result<u32> {
        // Mark removed first: a prefetch task queued behind the lock checks
        // this flag and will not re-create the account after the purge.
        self.removed_accounts
            .lock()
            .unwrap()
            .insert(account_config_id.to_string());
        // A prefetch that holds this lock has already created its account row
        // (before connecting), so the purge below still removes it. Bounded:
        // removal must not wait on a long history prefetch.
        let prefetch_lock = self.prefetch_lock(account_config_id);
        let prefetch_guard = match acquire_bounded(prefetch_lock, LOCK_WAIT_BOUND).await {
            Ok(guard) => Some(guard),
            Err(error) => {
                tracing::warn!(
                    account = %account_config_id,
                    %error,
                    "purge proceeding past a busy prefetch lock"
                );
                None
            }
        };
        // Every operation that can create account rows re-checks the removal
        // tombstone after taking this lock, so waiting it out is what makes
        // the purge safe.
        let account_lock = self.account_lock(account_config_id);
        let account_guard = account_lock.lock().await;

        let hashes = self
            .store
            .delete_account_data(account_config_id, account_db_id)?;
        let mut removed = 0u32;
        for hash in hashes {
            if self.store.blob_referenced(&hash)? {
                continue;
            }
            if self.blobs.remove(&hash)? {
                removed += 1;
            }
        }

        drop(account_guard);
        drop(prefetch_guard);
        self.account_locks.lock().unwrap().remove(account_config_id);
        self.prefetch_locks
            .lock()
            .unwrap()
            .remove(account_config_id);
        Ok(removed)
    }

    /// One-shot full convergence of an account: folders, envelopes,
    /// flag deltas, then outbox replay.
    pub async fn sync_account(
        &self,
        account_config_id: &str,
        config: &AccountConfig,
    ) -> Result<Vec<(String, FolderSyncStats)>> {
        if self.is_removed(account_config_id) {
            return Ok(Vec::new());
        }
        let account_lock = self.account_lock(account_config_id);
        let _guard = account_lock.lock().await;
        // The tombstone may have been set while this pass waited for the lock.
        if self.is_removed(account_config_id) {
            return Ok(Vec::new());
        }
        self.emit(SyncEvent::AccountSyncStarted {
            account_id: account_config_id.to_string(),
        });
        let result = self.sync_account_inner(account_config_id, config).await;
        if let Err(error) = &result {
            self.emit(SyncEvent::Error {
                account_id: account_config_id.to_string(),
                message: error.to_string(),
            });
        }
        result
    }

    /// Schedule a non-blocking warm-cache pass for messages received during
    /// the last seven days. At most one pass runs per account at a time.
    pub fn spawn_recent_prefetch(
        self: &Arc<Self>,
        account_config_id: String,
        config: AccountConfig,
        prefer_folder_id: Option<String>,
    ) {
        // Fire-and-forget optimization, reachable from threads that have no
        // Tokio runtime (Tauri runs synchronous commands on the main thread).
        // `tokio::spawn` panics there, and that panic crosses an FFI boundary
        // and aborts the process, so skip the pass rather than take the app down.
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            tracing::debug!("recent message prefetch skipped: no Tokio runtime on this thread");
            return;
        };
        let lock = self.prefetch_lock(&account_config_id);
        let engine = Arc::clone(self);
        runtime.spawn(async move {
            let Ok(_guard) = acquire_bounded(lock, LOCK_WAIT_BOUND).await else {
                tracing::debug!(account = %account_config_id, "recent prefetch skipped: lock busy");
                return;
            };
            match engine
                .prefetch_recent(&account_config_id, &config, prefer_folder_id.as_deref())
                .await
            {
                Ok(cached) if cached > 0 => {
                    tracing::debug!(account = %account_config_id, cached, "warmed recent message cache");
                }
                Ok(_) => {}
                Err(error) => {
                    tracing::debug!(account = %account_config_id, %error, "recent message prefetch skipped");
                }
            }
        });
    }

    /// Warm the display cache for an explicit list of folder/UID pairs using
    /// one already-connected backend. Used for the visible mail list and row
    /// hover so the first click on an older message is a cache hit. Skips
    /// already-cached messages, oversized messages and locked accounts.
    pub async fn prefetch_message_sources(
        &self,
        backend: &ImapBackend,
        account_config_id: &str,
        requests: &[(String, u32)],
    ) -> Result<u32> {
        if requests.is_empty() || self.is_removed(account_config_id) {
            return Ok(0);
        }
        let lock = self.prefetch_lock(account_config_id);
        let Ok(_guard) = lock.try_lock() else {
            tracing::debug!(account = %account_config_id, "message prefetch skipped: prefetch busy");
            return Ok(0);
        };
        let mut candidates = Vec::new();
        for (folder_id, server_uid) in requests {
            if self
                .store
                .parsed_message_for_logical_message(folder_id, *server_uid)?
                .is_some()
            {
                continue;
            }
            let Some(mut envelope) = self.store.get_envelope(folder_id, *server_uid)? else {
                continue;
            };
            let Some((_account_db_id, mailbox)) = self.store.folder_account_and_name(folder_id)?
            else {
                continue;
            };
            let sources = self
                .store
                .logical_sources_for_message(folder_id, *server_uid)?;
            if sources.is_empty() {
                continue;
            }
            envelope.server_uid = Some(*server_uid);
            envelope.sources = sources;
            candidates.push(PrefetchCandidate { envelope, mailbox });
        }
        if candidates.is_empty() {
            return Ok(0);
        }
        Ok(self
            .fetch_display_candidates(backend, account_config_id, candidates)
            .await)
    }

    /// Fetch and cache display-only MIME data without downloading attachment
    /// bytes or remote resources. Failed candidates remain uncached and are
    /// retried on the next successful synchronization pass.
    pub async fn prefetch_recent(
        &self,
        account_config_id: &str,
        config: &AccountConfig,
        prefer_folder_id: Option<&str>,
    ) -> Result<u32> {
        if self.is_removed(account_config_id) {
            return Ok(0);
        }
        let imap = config
            .imap
            .as_ref()
            .ok_or_else(|| Error::Config(format!("account `{account_config_id}` has no IMAP")))?;
        // Create the row before the network call: the caller holds the
        // prefetch lock, so a purge waits for this upsert and then removes it.
        if self.is_removed(account_config_id) {
            return Ok(0);
        }
        let account_db_id =
            self.store
                .upsert_account(account_config_id, &config.name, &config.email)?;
        let backend = with_network_timeout(ImapBackend::connect(account_config_id, imap)).await?;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|error| Error::Backend(format!("system clock before Unix epoch: {error}")))?;
        let since = now.as_secs().saturating_sub(PREFETCH_WINDOW.as_secs()) as i64;
        let candidates = group_prefetch_candidates(
            &account_db_id,
            self.store.recent_uncached_messages(
                &account_db_id,
                since,
                PREFETCH_MAX_MESSAGES,
                prefer_folder_id,
            )?,
        );

        Ok(self
            .fetch_display_candidates(&backend, account_config_id, candidates)
            .await)
    }

    /// Progressively cache display data for the whole account, newest first.
    /// The UI drives this in batches when offline caching is enabled; the
    /// caller owns the display-cache trimming policy.
    pub async fn prefetch_history(
        &self,
        backend: &ImapBackend,
        account_config_id: &str,
        config: &AccountConfig,
        limit: u32,
    ) -> Result<u32> {
        let lock = self.prefetch_lock(account_config_id);
        let _guard = acquire_bounded(lock, LOCK_WAIT_BOUND).await?;
        if self.is_removed(account_config_id) {
            return Ok(0);
        }
        let account_db_id = match self.store.account_db_id(account_config_id)? {
            Some(id) => id,
            None => self
                .store
                .upsert_account(account_config_id, &config.name, &config.email)?,
        };
        let candidates = group_prefetch_candidates(
            &account_db_id,
            self.store
                .recent_uncached_messages(&account_db_id, 0, limit, None)?,
        );
        Ok(self
            .fetch_display_candidates(backend, account_config_id, candidates)
            .await)
    }

    /// Fetch and cache display data for the given logical messages.
    async fn fetch_display_candidates(
        &self,
        backend: &ImapBackend,
        account_config_id: &str,
        candidates: Vec<PrefetchCandidate>,
    ) -> u32 {
        let mut by_mailbox: BTreeMap<String, Vec<PrefetchCandidate>> = BTreeMap::new();
        for candidate in candidates {
            if candidate.envelope.size > PREFETCH_MAX_MESSAGE_SIZE
                || candidate.envelope.server_uid.is_none()
                || candidate.envelope.sources.is_empty()
            {
                continue;
            }
            by_mailbox
                .entry(candidate.mailbox.clone())
                .or_default()
                .push(candidate);
        }

        let mut cached = 0u32;
        for (mailbox, group) in by_mailbox {
            for chunk in group.chunks(PREFETCH_BATCH_SIZE) {
                let uids: Vec<u32> = chunk
                    .iter()
                    .filter_map(|candidate| candidate.envelope.server_uid)
                    .collect();
                if uids.is_empty() {
                    continue;
                }
                match with_network_timeout(backend.fetch_display_messages(&mailbox, &uids)).await {
                    Ok(displays) => {
                        let mut responded = HashSet::new();
                        for (server_uid, display) in displays {
                            responded.insert(server_uid);
                            let Some(candidate) = chunk.iter().find(|candidate| {
                                candidate.envelope.server_uid == Some(server_uid)
                            }) else {
                                continue;
                            };
                            if self.cache_prefetched_display_or_record(candidate, &display) {
                                cached += 1;
                            }
                        }
                        for candidate in chunk {
                            if let Some(server_uid) = candidate.envelope.server_uid {
                                if !responded.contains(&server_uid) {
                                    self.record_prefetch_failure(
                                        candidate,
                                        "display FETCH returned no data",
                                    );
                                }
                            }
                        }
                    }
                    Err(error) => {
                        // One bad message must not poison the other 24 in the
                        // chunk: fall back to per-UID fetches, cache the
                        // successes, and back off the failures so they cannot
                        // block later candidates.
                        tracing::debug!(
                            account = %account_config_id,
                            mailbox = %mailbox,
                            uids = ?uids,
                            %error,
                            "display prefetch batch failed; retrying per message"
                        );
                        for candidate in chunk {
                            let Some(server_uid) = candidate.envelope.server_uid else {
                                continue;
                            };
                            match with_network_timeout_in(
                                Duration::from_secs(15),
                                backend.fetch_display_message(&mailbox, server_uid),
                            )
                            .await
                            {
                                Ok(display) => {
                                    if self.cache_prefetched_display_or_record(candidate, &display)
                                    {
                                        cached += 1;
                                    }
                                }
                                Err(error) => {
                                    tracing::debug!(
                                        account = %account_config_id,
                                        mailbox = %mailbox,
                                        server_uid,
                                        %error,
                                        "display prefetch failed"
                                    );
                                    self.record_prefetch_failure(candidate, &error.to_string());
                                }
                            }
                        }
                    }
                }
            }
        }
        cached
    }

    fn record_prefetch_failure(&self, candidate: &PrefetchCandidate, error: &str) {
        let _ = self
            .store
            .record_prefetch_failure(&candidate.envelope.id, error);
    }

    fn cache_prefetched_display_or_record(
        &self,
        candidate: &PrefetchCandidate,
        display: &DisplayMessage,
    ) -> bool {
        if self.cache_prefetched_display(candidate, display) {
            let _ = self.store.clear_prefetch_failure(&candidate.envelope.id);
            true
        } else {
            self.record_prefetch_failure(candidate, "display cache write failed");
            false
        }
    }

    /// Cache one prefetched display payload for every retained physical source.
    fn cache_prefetched_display(
        &self,
        candidate: &PrefetchCandidate,
        display: &DisplayMessage,
    ) -> bool {
        let Some(source) = candidate.envelope.sources.first() else {
            return false;
        };
        let fallback = format!("display:{}:{}", source.mailbox_id, source.server_uid);
        self.cache_display_message_sources(&candidate.envelope.sources, display, &fallback)
            .is_ok()
    }

    async fn sync_account_inner(
        &self,
        account_config_id: &str,
        config: &AccountConfig,
    ) -> Result<Vec<(String, FolderSyncStats)>> {
        let imap = config
            .imap
            .as_ref()
            .ok_or_else(|| Error::Config(format!("account `{account_config_id}` has no IMAP")))?;
        let backend = with_network_timeout(ImapBackend::connect(account_config_id, imap)).await?;
        let account_db_id =
            self.store
                .upsert_account(account_config_id, &config.name, &config.email)?;
        if let Err(error) = self
            .store
            .prune_rule_applications(now_unix() - RULE_APPLICATION_RETENTION_SECS)
        {
            tracing::warn!(%error, "cannot prune rule application records");
        }

        let list_started = std::time::Instant::now();
        let mut mailboxes = with_network_timeout(backend.list_mailboxes()).await?;
        sort_inbox_first(&mut mailboxes);
        tracing::debug!(
            target: "origami::timing",
            account = %account_config_id,
            phase = "list_mailboxes",
            folders = mailboxes.len(),
            elapsed_ms = list_started.elapsed().as_millis() as u64,
            "timing"
        );
        let remote_names: Vec<String> = mailboxes
            .iter()
            .map(|mailbox| mailbox.name.clone())
            .collect();
        // LIST succeeded, so the result is authoritative. Reconcile before
        // syncing individual folders to avoid retaining deleted mailboxes.
        self.store
            .remove_folders_not_in(&account_db_id, &remote_names)?;

        let mut results = Vec::new();
        let mut folder_errors = Vec::new();
        for mailbox in mailboxes {
            let folder_started = std::time::Instant::now();
            let folder_db_id =
                self.store
                    .upsert_folder(&account_db_id, &mailbox.name, mailbox.role)?;
            let outcome = self
                .sync_folder(&backend, account_config_id, &folder_db_id, &mailbox.name)
                .await;
            tracing::debug!(
                target: "origami::timing",
                account = %account_config_id,
                folder = %mailbox.name,
                phase = "account_folder",
                elapsed_ms = folder_started.elapsed().as_millis() as u64,
                ok = outcome.is_ok(),
                "timing"
            );
            match outcome {
                Ok(stats) => results.push((mailbox.name.clone(), stats)),
                Err(error) => {
                    folder_errors.push(format!("{}: {error}", mailbox.name));
                }
            }
        }

        self.replay_outbox(&backend, account_config_id, &account_db_id, config)
            .await;
        if !folder_errors.is_empty() {
            return Err(Error::Backend(format!(
                "{} folder sync failed: {}",
                folder_errors.len(),
                folder_errors.join("; ")
            )));
        }
        self.emit(SyncEvent::AccountSynced {
            account_id: account_config_id.to_string(),
        });
        Ok(results)
    }

    /// Converge INBOX only: the fast path after an IDLE wake.
    ///
    /// Skips `LIST` and the folder reconciliation so one new message costs
    /// connect + SELECT + SEARCH + FETCH instead of a whole-account sweep.
    /// Replays queued outbox ops so a wake still flushes an offline action.
    pub async fn sync_inbox(
        &self,
        account_config_id: &str,
        config: &AccountConfig,
    ) -> Result<FolderSyncStats> {
        if self.is_removed(account_config_id) {
            return Ok(FolderSyncStats::default());
        }
        let imap = config
            .imap
            .as_ref()
            .ok_or_else(|| Error::Config(format!("account `{account_config_id}` has no IMAP")))?;
        let backend = with_network_timeout(ImapBackend::connect(account_config_id, imap)).await?;
        let account_db_id =
            self.store
                .upsert_account(account_config_id, &config.name, &config.email)?;
        let folder_db_id = self
            .store
            .upsert_folder(&account_db_id, "INBOX", MailboxRole::Inbox)?;
        let stats = self
            .sync_folder(&backend, account_config_id, &folder_db_id, "INBOX")
            .await?;
        // Avoid an outbox event per wake when nothing is queued.
        if self.store.outbox_has_pending(&account_db_id)? {
            self.replay_outbox(&backend, account_config_id, &account_db_id, config)
                .await;
        }
        Ok(stats)
    }

    /// Converge every folder except INBOX: the background freshness pass that
    /// keeps filters, labels, and archive folders from waiting for the
    /// 25-minute full sync. INBOX is skipped because the IDLE fast path owns it.
    pub async fn sync_non_inbox(
        &self,
        account_config_id: &str,
        config: &AccountConfig,
    ) -> Result<Vec<(String, FolderSyncStats)>> {
        if self.is_removed(account_config_id) {
            return Ok(Vec::new());
        }
        let imap = config
            .imap
            .as_ref()
            .ok_or_else(|| Error::Config(format!("account `{account_config_id}` has no IMAP")))?;
        // Take the account lock before connecting so a full sync cannot start
        // while this pass is idle on the wire, and a queued sweep cannot hold an
        // unused IMAP session behind a running full pass.
        let account_lock = self.account_lock(account_config_id);
        let _guard = account_lock.lock().await;
        if self.is_removed(account_config_id) {
            return Ok(Vec::new());
        }
        let backend = with_network_timeout(ImapBackend::connect(account_config_id, imap)).await?;
        let account_db_id =
            self.store
                .upsert_account(account_config_id, &config.name, &config.email)?;
        if let Err(error) = self
            .store
            .prune_rule_applications(now_unix() - RULE_APPLICATION_RETENTION_SECS)
        {
            tracing::warn!(%error, "cannot prune rule application records");
        }

        let mut mailboxes = with_network_timeout(backend.list_mailboxes()).await?;
        mailboxes.retain(|mailbox| !is_inbox(mailbox));
        let mut results = Vec::new();
        for mailbox in mailboxes {
            let folder_db_id =
                self.store
                    .upsert_folder(&account_db_id, &mailbox.name, mailbox.role)?;
            match self
                .sync_folder(&backend, account_config_id, &folder_db_id, &mailbox.name)
                .await
            {
                Ok(stats) => results.push((mailbox.name.clone(), stats)),
                Err(error) => tracing::debug!(
                    account = %account_config_id,
                    folder = %mailbox.name,
                    %error,
                    "background folder sync failed"
                ),
            }
        }
        Ok(results)
    }

    /// Start the background non-INBOX sweep. Fire-and-forget: the watch must
    /// re-arm immediately, and a failure is retried on the next window.
    fn spawn_non_inbox_sync(
        self: &Arc<Self>,
        account_config_id: String,
        config: AccountConfig,
        cancel: CancellationToken,
    ) -> tokio::task::JoinHandle<()> {
        let engine = Arc::clone(self);
        tokio::spawn(async move {
            let started = std::time::Instant::now();
            tokio::select! {
                _ = cancel.cancelled() => {}
                result = engine.sync_non_inbox(&account_config_id, &config) => {
                    match result {
                        Ok(folders) => tracing::debug!(
                            target: "origami::timing",
                            account = %account_config_id,
                            phase = "non_inbox_sync",
                            folders = folders.len(),
                            elapsed_ms = started.elapsed().as_millis() as u64,
                            "timing"
                        ),
                        Err(error) => tracing::debug!(
                            account = %account_config_id,
                            %error,
                            "background non-INBOX sync failed"
                        ),
                    }
                }
            }
        })
    }

    /// The authoritative row to push after an insert. The envelope built by the
    /// IMAP adapter carries a placeholder id and an empty mailbox, so emitting it
    /// directly hands the UI a row it cannot open or dedupe.
    fn pushed_envelope(store: &Store, folder_db_id: &str, server_uid: u32) -> Option<Envelope> {
        store.get_envelope(folder_db_id, server_uid).ok().flatten()
    }

    /// Converge one folder.
    pub async fn sync_folder(
        &self,
        backend: &ImapBackend,
        account_id: &str,
        folder_db_id: &str,
        mailbox_name: &str,
    ) -> Result<FolderSyncStats> {
        let condstore = backend.supports_condstore();
        let folder_started = std::time::Instant::now();
        let selected = with_network_timeout(backend.select_folder(mailbox_name, condstore)).await?;
        let select_ms = folder_started.elapsed().as_millis() as u64;
        let stored = self.store.sync_state(folder_db_id)?;
        let action = plan_sync(stored, selected.uid_validity, selected.exists, condstore);
        let reset_checkpoint = action == SyncAction::FullResync;
        let mut fetched_max_uid = 0u32;
        let account_db_id = self
            .store
            .account_db_id(account_id)?
            .ok_or_else(|| Error::Backend(format!("account `{account_id}` not found")))?;
        let rules = self.store.list_rules().unwrap_or_else(|error| {
            tracing::warn!(%error, "cannot load rules; syncing without them");
            Vec::new()
        });

        let mut search_ms = 0u64;
        let mut fetch_ms = 0u64;
        let mut flags_ms = 0u64;
        let mut vanished_ms = 0u64;
        let mut stats = FolderSyncStats::default();
        match action {
            SyncAction::Noop => {}

            SyncAction::FullResync => {
                // UIDVALIDITY changed, so old UIDs may now name different
                // messages. Detach links from other generations instead of
                // ever deleting a stale UID; links recorded under the current
                // generation stay valid (the composer already uploaded them).
                let detached = self.store.detach_remote_drafts(
                    account_id,
                    mailbox_name,
                    selected.uid_validity,
                )?;
                if detached > 0 {
                    tracing::debug!(
                        account = %account_id,
                        folder = %mailbox_name,
                        detached,
                        "detached drafts after UIDVALIDITY reset"
                    );
                }
                stats.removed = self.store.clear_folder_messages(folder_db_id)? as u32;
                let (added, max_uid) = self
                    .initial_sync(
                        backend,
                        account_id,
                        &account_db_id,
                        folder_db_id,
                        mailbox_name,
                        &rules,
                    )
                    .await?;
                stats.added = added;
                fetched_max_uid = fetched_max_uid.max(max_uid);
            }

            SyncAction::InitialSync => {
                let (added, max_uid) = self
                    .initial_sync(
                        backend,
                        account_id,
                        &account_db_id,
                        folder_db_id,
                        mailbox_name,
                        &rules,
                    )
                    .await?;
                stats.added = added;
                fetched_max_uid = fetched_max_uid.max(max_uid);
            }

            SyncAction::Delta {
                after_uid,
                changed_since,
            } => {
                // 1. New arrivals.
                let search_started = std::time::Instant::now();
                let new_uids =
                    with_network_timeout(backend.search_uids_after(mailbox_name, after_uid))
                        .await?;
                search_ms = search_started.elapsed().as_millis() as u64;
                if !new_uids.is_empty() {
                    let fetch_started = std::time::Instant::now();
                    let envelopes = with_network_timeout(
                        backend.fetch_envelopes_by_uids(mailbox_name, &new_uids),
                    )
                    .await?;
                    fetch_ms = fetch_started.elapsed().as_millis() as u64;
                    let mut inserted_messages: Vec<(u32, String)> = Vec::new();
                    for envelope in envelopes {
                        let server_uid = envelope.server_uid;
                        if let Some(uid) = server_uid {
                            fetched_max_uid = fetched_max_uid.max(uid);
                        }
                        let (message_id, inserted) =
                            self.store.upsert_envelope(folder_db_id, &envelope)?;
                        if inserted {
                            if let Some(uid) = server_uid {
                                inserted_messages.push((uid, message_id));
                            }
                            stats.added += 1;
                        }
                    }
                    // Rules run before the row is handed to the UI so a
                    // mark-read or label action is already visible and a filing
                    // action suppresses the notification.
                    if !inserted_messages.is_empty() {
                        self.apply_arrival_rules(
                            ArrivalRules {
                                account_config_id: account_id,
                                account_db_id: &account_db_id,
                                folder_db_id,
                                mailbox: mailbox_name,
                                rules: &rules,
                                since: None,
                            },
                            &inserted_messages,
                        );
                        for (uid, _) in &inserted_messages {
                            let Some(pushed) =
                                Self::pushed_envelope(&self.store, folder_db_id, *uid)
                            else {
                                continue;
                            };
                            tracing::debug!(
                                target: "origami::timing",
                                account = %account_id,
                                folder = %mailbox_name,
                                uid = *uid,
                                phase = "new_envelope",
                                "timing"
                            );
                            self.emit(SyncEvent::NewEnvelope {
                                account_id: account_id.to_string(),
                                folder: folder_db_id.to_string(),
                                envelope: Box::new(pushed),
                            });
                        }
                    }
                }

                // 2. Flag changes (CONDSTORE CHANGEDSINCE, else full sweep).
                let flags_started = std::time::Instant::now();
                let changes =
                    with_network_timeout(backend.fetch_flags(mailbox_name, changed_since)).await?;
                flags_ms = flags_started.elapsed().as_millis() as u64;
                for (uid, flags, keywords) in changes {
                    let flags_changed = self.store.update_flags(folder_db_id, uid, &flags)?;
                    let keywords_changed =
                        self.store.update_keywords(folder_db_id, uid, &keywords)?;
                    if flags_changed || keywords_changed {
                        self.emit(SyncEvent::FlagsChanged {
                            account_id: account_id.to_string(),
                            folder: folder_db_id.to_string(),
                            server_uid: uid,
                        });
                        stats.changed += 1;
                    }
                }

                // UIDs can disappear below the high-water mark after an
                // expunge or a move, so new-mail searches alone cannot detect
                // them. A UID-only SEARCH is much cheaper than refetching
                // envelopes and keeps the local folder convergent.
                let vanished_started = std::time::Instant::now();
                let remote_uids: HashSet<u32> =
                    with_network_timeout(backend.search_all_uids(mailbox_name))
                        .await?
                        .into_iter()
                        .collect();
                for uid in self.store.message_uids(folder_db_id)? {
                    if !remote_uids.contains(&uid)
                        && self.store.delete_message_by_uid(folder_db_id, uid)?
                    {
                        stats.removed += 1;
                        // The UID was local and is now absent from the
                        // server. A concurrent APPEND not yet fetched is not
                        // in this set, so it can never be reconciled here.
                        match self
                            .store
                            .reconcile_vanished_draft(account_id, mailbox_name, uid)
                        {
                            Ok(reconciled) if reconciled.deleted + reconciled.detached > 0 => {
                                tracing::debug!(
                                    account = %account_id,
                                    folder = %mailbox_name,
                                    uid,
                                    deleted = reconciled.deleted,
                                    detached = reconciled.detached,
                                    "reconciled vanished draft"
                                );
                            }
                            Ok(_) => {}
                            Err(error) => {
                                tracing::warn!(
                                    account = %account_id,
                                    uid,
                                    %error,
                                    "draft reconciliation failed"
                                );
                            }
                        }
                    }
                }
                vanished_ms = vanished_started.elapsed().as_millis() as u64;
            }
        }

        // Checkpoint (ADR-0003 §2): keep UIDVALIDITY/modseq from SELECT.
        // last_uid is the highest UID we fetched, never `max_server_uid`:
        // rules delete the source row when they file the newest arrival, and a
        // regressed checkpoint would re-fetch and re-apply it.
        let last_uid = checkpoint_last_uid(stored, fetched_max_uid, reset_checkpoint);
        self.store.set_sync_state(
            folder_db_id,
            &SyncState {
                uid_validity: selected.uid_validity.unwrap_or(0),
                highest_modseq: selected.highest_modseq.unwrap_or(0),
                last_uid,
            },
        )?;

        let total_ms = folder_started.elapsed().as_millis() as u64;
        tracing::debug!(
            target: "origami::timing",
            account = %account_id,
            folder = %mailbox_name,
            phase = "folder_sync",
            select_ms,
            search_ms,
            fetch_ms,
            flags_ms,
            vanished_ms,
            total_ms,
            added = stats.added,
            changed = stats.changed,
            removed = stats.removed,
            "timing"
        );

        self.emit(SyncEvent::FolderSynced {
            account_id: account_id.to_string(),
            folder: folder_db_id.to_string(),
            stats,
        });
        Ok(stats)
    }

    /// Page the whole folder into the store, newest → oldest.
    async fn initial_sync(
        &self,
        backend: &ImapBackend,
        account_config_id: &str,
        account_db_id: &str,
        folder_db_id: &str,
        mailbox: &str,
        rules: &[Rule],
    ) -> Result<(u32, u32)> {
        const PAGE_SIZE: u32 = 200;
        let mut added = 0u32;
        let mut max_uid = 0u32;
        let mut page = 1u32;
        loop {
            let envelopes =
                with_network_timeout(backend.list_envelopes(mailbox, page, PAGE_SIZE)).await?;
            if envelopes.is_empty() {
                break;
            }
            let count = envelopes.len() as u32;
            if let Some(uid) = envelopes
                .iter()
                .filter_map(|envelope| envelope.server_uid)
                .max()
            {
                max_uid = max_uid.max(uid);
            }
            self.store.upsert_envelopes(folder_db_id, &envelopes)?;
            // A first sync or a UIDVALIDITY resync pages whole mailboxes.
            // Rules only touch the recent window so connecting an old archive
            // cannot silently reorganise it.
            let uids: Vec<u32> = envelopes
                .iter()
                .filter_map(|envelope| envelope.server_uid)
                .collect();
            let candidates: Vec<(u32, String)> = self
                .store
                .message_ids_for_uids(folder_db_id, &uids)?
                .into_iter()
                .map(|(uid, id, _)| (uid, id))
                .collect();
            let since = now_unix() - RULE_BACKFILL_WINDOW_SECS;
            self.apply_arrival_rules(
                ArrivalRules {
                    account_config_id,
                    account_db_id,
                    folder_db_id,
                    mailbox,
                    rules,
                    since: Some(since),
                },
                &candidates,
            );
            added += count;
            if count < PAGE_SIZE {
                break;
            }
            page += 1;
        }
        Ok((added, max_uid))
    }

    /// Fetch, blob, and index a message body (idempotent). Also assigns
    /// the thread id from the message's References ancestry.
    pub async fn ensure_body(
        &self,
        backend: &ImapBackend,
        folder_db_id: &str,
        mailbox: &str,
        server_uid: u32,
    ) -> Result<String> {
        let body_lock = self
            .body_locks
            .lock()
            .unwrap()
            .entry((folder_db_id.to_string(), server_uid))
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone();
        let _guard = acquire_bounded(body_lock, LOCK_WAIT_BOUND).await?;

        if let Some(hash) = self.store.blob_hash(folder_db_id, server_uid)? {
            if !self.blobs.contains(&hash) {
                self.store.clear_blob_hash(folder_db_id, server_uid)?;
            } else {
                if self
                    .store
                    .parsed_message(folder_db_id, server_uid)?
                    .is_none()
                {
                    let raw = self.blobs.get(&hash)?;
                    self.cache_parsed_message(folder_db_id, server_uid, &hash, &raw)?;
                }
                return Ok(hash);
            }
        }
        if let Some(envelope) = self.store.get_envelope(folder_db_id, server_uid)? {
            if envelope.size as usize > crate::message::MAX_MESSAGE_BYTES {
                return Err(Error::Backend(format!(
                    "message exceeds the {}-byte size limit",
                    crate::message::MAX_MESSAGE_BYTES
                )));
            }
        }
        let raw = with_network_timeout(backend.fetch_message(mailbox, server_uid)).await?;
        if raw.len() > crate::message::MAX_MESSAGE_BYTES {
            return Err(Error::Backend(format!(
                "message exceeds the {}-byte size limit",
                crate::message::MAX_MESSAGE_BYTES
            )));
        }
        let hash = self.blobs.put(&raw)?;
        self.cache_parsed_message(folder_db_id, server_uid, &hash, &raw)?;
        Ok(hash)
    }

    /// Parse and cache a blob that was fetched by an older version or by a
    /// read path that already has the raw body locally.
    pub fn cache_parsed_message(
        &self,
        folder_db_id: &str,
        server_uid: u32,
        hash: &str,
        raw: &[u8],
    ) -> Result<ParsedMessage> {
        let parsed = parse_message(raw)
            .ok_or_else(|| Error::Backend("message MIME parsing failed".into()))?;
        // Threading: root of the References chain, else own Message-ID.
        let thread_id = parsed
            .headers
            .references
            .first()
            .cloned()
            .or_else(|| parsed.headers.message_id.clone())
            .unwrap_or_else(|| hash.to_string());
        self.store
            .set_body_and_cache(folder_db_id, server_uid, hash, &parsed, &thread_id)?;
        Ok(parsed)
    }

    /// Cache normalized display data fetched without a complete RFC 822 body.
    pub fn cache_display_message(
        &self,
        folder_db_id: &str,
        server_uid: u32,
        display: &DisplayMessage,
    ) -> Result<ParsedMessage> {
        let source = EnvelopeSource {
            mailbox_id: folder_db_id.to_string(),
            server_uid,
        };
        let fallback = format!("display:{folder_db_id}:{server_uid}");
        self.cache_display_message_sources(&[source], display, &fallback)
    }

    /// Cache one normalized display representation for every physical source
    /// retained by a logical message. This prevents opening a provider label
    /// copy from causing a second network fetch.
    pub fn cache_display_message_sources(
        &self,
        sources: &[EnvelopeSource],
        display: &DisplayMessage,
        fallback_thread_id: &str,
    ) -> Result<ParsedMessage> {
        if sources.is_empty() {
            return Err(Error::Backend(
                "display message has no physical source".into(),
            ));
        }
        let parsed = parse_display(display)
            .ok_or_else(|| Error::Backend("display MIME parsing failed".into()))?;
        let thread_id = parsed
            .headers
            .references
            .first()
            .cloned()
            .or_else(|| parsed.headers.message_id.clone())
            .unwrap_or_else(|| fallback_thread_id.to_string());
        let mut cached_any = false;
        for source in sources {
            if self
                .store
                .set_parsed_message_and_index(
                    &source.mailbox_id,
                    source.server_uid,
                    &parsed,
                    &thread_id,
                )
                .is_ok()
            {
                cached_any = true;
            }
        }
        if !cached_any {
            return Err(Error::Backend("display cache source disappeared".into()));
        }
        Ok(parsed)
    }

    /// Queue a flag change: optimistic local update + outbox entry.
    pub fn queue_store_flags(
        &self,
        account_db_id: &str,
        folder_db_id: &str,
        mailbox: &str,
        server_uid: u32,
        flags: &[Flag],
    ) -> Result<()> {
        self.store.update_flags_with_outbox(
            account_db_id,
            folder_db_id,
            mailbox,
            server_uid,
            flags,
            None,
        )?;
        self.emit_outbox_changed(account_db_id);
        Ok(())
    }

    pub fn queue_store_flags_batch(
        &self,
        account_db_id: &str,
        folder_db_id: &str,
        mailbox: &str,
        updates: &[(u32, Vec<Flag>)],
    ) -> Result<()> {
        self.store
            .update_flags_batch_with_outbox(account_db_id, folder_db_id, mailbox, updates)?;
        self.emit_outbox_changed(account_db_id);
        Ok(())
    }

    pub fn queue_store_keywords(
        &self,
        account_db_id: &str,
        folder_db_id: &str,
        mailbox: &str,
        server_uid: u32,
        flags: &[Flag],
        keywords: &[String],
    ) -> Result<()> {
        self.store.update_flags_with_outbox(
            account_db_id,
            folder_db_id,
            mailbox,
            server_uid,
            flags,
            Some(keywords),
        )?;
        self.emit_outbox_changed(account_db_id);
        Ok(())
    }

    pub fn queue_move_messages(
        &self,
        account_db_id: &str,
        source_mailbox: &str,
        destination_mailbox: &str,
        server_uids: &[u32],
    ) -> Result<()> {
        self.store.outbox_add(
            account_db_id,
            &OutboxOp::MoveMessages {
                source_mailbox: source_mailbox.to_string(),
                destination_mailbox: destination_mailbox.to_string(),
                server_uids: server_uids.to_vec(),
            },
        )?;
        self.emit_outbox_changed(account_db_id);
        Ok(())
    }

    pub fn queue_delete_messages(
        &self,
        account_db_id: &str,
        mailbox: &str,
        server_uids: &[u32],
    ) -> Result<()> {
        self.store.outbox_add(
            account_db_id,
            &OutboxOp::DeleteMessages {
                mailbox: mailbox.to_string(),
                server_uids: server_uids.to_vec(),
            },
        )?;
        self.emit_outbox_changed(account_db_id);
        Ok(())
    }

    pub fn queue_send_message(&self, account_db_id: &str, raw: &[u8]) -> Result<i64> {
        let entry_id = self.store.outbox_add(
            account_db_id,
            &OutboxOp::SendMessage {
                raw_base64: base64::engine::general_purpose::STANDARD.encode(raw),
            },
        )?;
        self.emit_outbox_changed(account_db_id);
        Ok(entry_id)
    }

    pub fn queue_append_sent(&self, account_db_id: &str, raw: &[u8]) -> Result<()> {
        self.store.outbox_add(
            account_db_id,
            &OutboxOp::AppendSent {
                raw_base64: base64::engine::general_purpose::STANDARD.encode(raw),
            },
        )?;
        self.emit_outbox_changed(account_db_id);
        Ok(())
    }

    /// Replay only the queued operations, serialized with the account's sync
    /// passes. The Outbox "Retry now" action uses this instead of a full
    /// convergence sync; it still cannot race a background replay.
    pub async fn replay_outbox_now(
        &self,
        backend: &ImapBackend,
        account_config_id: &str,
        config: &AccountConfig,
    ) -> Result<()> {
        if self.is_removed(account_config_id) {
            return Ok(());
        }
        let lock = self.account_lock(account_config_id);
        let _guard = lock.lock().await;
        if self.is_removed(account_config_id) {
            return Ok(());
        }
        let account_db_id =
            self.store
                .upsert_account(account_config_id, &config.name, &config.email)?;
        self.replay_outbox(backend, account_config_id, &account_db_id, config)
            .await;
        Ok(())
    }

    /// Replay queued offline ops, oldest first; failures stay queued.
    pub async fn replay_outbox(
        &self,
        backend: &ImapBackend,
        account_config_id: &str,
        account_db_id: &str,
        config: &AccountConfig,
    ) {
        let entries = self.store.outbox_list(account_db_id).unwrap_or_default();
        let mut index = 0;
        while index < entries.len() {
            let entry = &entries[index];
            if entry.failed_at.is_some() {
                index += 1;
                continue;
            }
            // Coalesce an adjacent run of keyword-free flag writes for one
            // mailbox: a bulk triage queues hundreds of rows, and replaying
            // them one SELECT + FETCH + STORE at a time takes minutes.
            if let OutboxOp::StoreFlags {
                mailbox,
                keywords: None,
                ..
            } = &entry.op
            {
                let start = index;
                let mut updates: Vec<(u32, Vec<Flag>)> = Vec::new();
                while let Some(queued) = entries.get(index) {
                    if queued.failed_at.is_some() {
                        break;
                    }
                    match &queued.op {
                        OutboxOp::StoreFlags {
                            mailbox: queued_mailbox,
                            server_uid,
                            flags,
                            keywords: None,
                        } if queued_mailbox == mailbox => {
                            updates.push((*server_uid, flags.clone()));
                            index += 1;
                        }
                        _ => break,
                    }
                }
                let result =
                    with_network_timeout(backend.store_flags_many(mailbox, &updates)).await;
                match result {
                    Ok(()) => {
                        for queued in &entries[start..index] {
                            let _ = self.store.outbox_remove(queued.id);
                        }
                    }
                    Err(error) => {
                        for queued in &entries[start..index] {
                            self.record_outbox_failure(queued, &error, config);
                        }
                    }
                }
                continue;
            }
            let result = match &entry.op {
                OutboxOp::StoreFlags {
                    mailbox,
                    server_uid,
                    flags,
                    keywords,
                } => {
                    with_network_timeout(backend.store_flags_and_keywords(
                        mailbox,
                        *server_uid,
                        flags,
                        keywords.as_deref(),
                    ))
                    .await
                }
                OutboxOp::MoveMessages {
                    source_mailbox,
                    destination_mailbox,
                    server_uids,
                } => with_network_timeout(backend.move_messages(
                    source_mailbox,
                    destination_mailbox,
                    server_uids,
                ))
                .await
                .map(|_| ()),
                OutboxOp::DeleteMessages {
                    mailbox,
                    server_uids,
                } => with_network_timeout(backend.delete_messages(mailbox, server_uids)).await,
                OutboxOp::EmptyMailbox { mailbox } => {
                    with_network_timeout(backend.empty_mailbox(mailbox)).await
                }
                OutboxOp::SendMessage { raw_base64 } => {
                    // The background flush may have delivered this entry
                    // already; serialize on the send lock and re-check.
                    let lock = self.send_lock(account_db_id);
                    let _guard = lock.lock().await;
                    if self.outbox_entry_pending(entry.id) {
                        self.deliver_queued_send(
                            account_config_id,
                            entry.id,
                            raw_base64,
                            account_db_id,
                            config,
                            Some(backend),
                        )
                        .await
                    } else {
                        Ok(())
                    }
                }
                OutboxOp::AppendSent { raw_base64 } => {
                    match base64::engine::general_purpose::STANDARD.decode(raw_base64) {
                        Ok(raw) => {
                            // Serialize with the background Sent flush and
                            // re-check after taking the lock: the row may have
                            // been appended while this replay was queued.
                            let lock = self.send_lock(account_db_id);
                            let _guard = lock.lock().await;
                            if !self.outbox_entry_pending(entry.id) {
                                Ok(())
                            } else {
                                match self.append_to_sent(backend, account_db_id, &raw).await {
                                    Some((sent_name, uid)) => {
                                        // Remove before the Sent refresh so a
                                        // concurrent flush cannot append the
                                        // same raw copy again.
                                        let _ = self.store.outbox_remove(entry.id);
                                        let uids: Vec<u32> = uid.into_iter().collect();
                                        drop(_guard);
                                        self.refresh_sent_folder(
                                            backend,
                                            account_config_id,
                                            account_db_id,
                                            &sent_name,
                                            &uids,
                                        )
                                        .await;
                                        Ok(())
                                    }
                                    None => Err(Error::Backend("Sent mailbox not found".into())),
                                }
                            }
                        }
                        Err(error) => Err(Error::Backend(format!("queued Sent copy: {error}"))),
                    }
                }
            };
            match result {
                Ok(()) => {
                    let _ = self.store.outbox_remove(entry.id);
                }
                Err(error) => self.record_outbox_failure(entry, &error, config),
            }
            index += 1;
        }
        self.emit_outbox_changed(account_db_id);
    }

    /// Persist a replay failure: terminal errors poison the row, retryable ones
    /// bump the attempt counter.
    fn record_outbox_failure(
        &self,
        entry: &crate::model::OutboxEntry,
        error: &Error,
        config: &AccountConfig,
    ) {
        let message = self.redacted_error(error, config);
        let terminal = outbox_failure_is_terminal(error, entry.attempts + 1);
        if terminal {
            let _ = self.store.outbox_fail_permanent(entry.id, &message);
        } else {
            let _ = self.store.outbox_mark_failed(entry.id, &message);
        }
        if matches!(entry.op, OutboxOp::SendMessage { .. }) {
            let account_id = self
                .store
                .account_config_id(&entry.account_id)
                .ok()
                .flatten()
                .unwrap_or_default();
            self.emit(SyncEvent::SendFinished {
                account_id,
                entry_id: Some(entry.id),
                delivered: false,
                terminal,
                error: Some(message),
            });
        }
    }

    /// Deliver one queued send: SMTP first, then copy to Sent. On success the
    /// outbox row is removed and a `SendFinished { delivered: true }` event is
    /// emitted; a send failure emits `SendFinished { delivered: false, .. }`
    /// and returns `Err` so the caller's retry/terminal classification applies.
    async fn deliver_queued_send(
        &self,
        account_config_id: &str,
        entry_id: i64,
        raw_base64: &str,
        account_db_id: &str,
        config: &AccountConfig,
        backend: Option<&ImapBackend>,
    ) -> Result<()> {
        let raw = base64::engine::general_purpose::STANDARD
            .decode(raw_base64)
            .map_err(|error| Error::Backend(format!("queued message: {error}")))?;
        let smtp = config
            .smtp
            .as_ref()
            .ok_or_else(|| Error::Config("account has no SMTP configuration".into()))?;
        let send = async {
            let sender = with_network_timeout(OrigamiSmtp::connect(smtp)).await?;
            with_network_timeout(sender.send_message(&raw)).await
        }
        .await;
        send?;

        // SMTP has accepted the message. From here the queue must move to
        // "sent" without a window where the Sent copy can be lost. The SMTP
        // send itself is at-least-once: a crash before this point resends.
        crate::crash_point("smtp-after-send-before-finish");

        if let Some(backend) = backend {
            if let Some((sent_name, uid)) = self.append_to_sent(backend, account_db_id, &raw).await
            {
                let _ = self.store.outbox_remove(entry_id);
                let uids: Vec<u32> = uid.into_iter().collect();
                self.refresh_sent_folder(
                    backend,
                    account_config_id,
                    account_db_id,
                    &sent_name,
                    &uids,
                )
                .await;
            } else {
                self.store
                    .finish_send_with_append(account_db_id, entry_id, raw_base64)?;
            }
        } else {
            self.store
                .finish_send_with_append(account_db_id, entry_id, raw_base64)?;
        }
        crate::crash_point("smtp-after-finish");
        self.emit(SyncEvent::SendFinished {
            account_id: account_config_id.to_string(),
            entry_id: Some(entry_id),
            delivered: true,
            terminal: false,
            error: None,
        });
        Ok(())
    }

    /// Append to Sent, preferring the folder name the store already knows so
    /// the common path costs no extra LIST round trip. Returns the Sent
    /// mailbox name and the APPENDUID UID (when the server advertises
    /// UIDPLUS) so the caller can surface just that message.
    async fn append_to_sent(
        &self,
        backend: &ImapBackend,
        account_db_id: &str,
        raw: &[u8],
    ) -> Option<(String, Option<u32>)> {
        let local = self
            .store
            .list_folders(account_db_id)
            .ok()
            .and_then(|folders| local_sent_folder(&folders));
        let name = match local {
            Some(name) => name,
            None => match with_network_timeout(backend.list_mailboxes()).await {
                Ok(mailboxes) => match mailboxes
                    .iter()
                    .find(|mailbox| mailbox.role == MailboxRole::Sent)
                {
                    Some(mailbox) => mailbox.name.clone(),
                    None => return None,
                },
                Err(_) => return None,
            },
        };
        match with_network_timeout(backend.append_message(&name, raw, &[Flag::Seen])).await {
            Ok(uid) => Some((name, uid)),
            Err(_) => None,
        }
    }

    /// Pull the Sent delta right after APPEND so the just-sent message appears
    /// in the local Sent view immediately instead of waiting for the next
    /// full/non-INBOX pass (Thunderbird appends then refreshes the folder).
    async fn refresh_sent_folder(
        &self,
        backend: &ImapBackend,
        account_config_id: &str,
        account_db_id: &str,
        sent_name: &str,
        appended_uids: &[u32],
    ) {
        let folder_id = match self
            .store
            .upsert_folder(account_db_id, sent_name, MailboxRole::Sent)
        {
            Ok(folder_id) => folder_id,
            Err(error) => {
                tracing::debug!(account = %account_config_id, %error, "Sent folder id after append failed");
                return;
            }
        };

        // APPENDUID lets us fetch exactly the new message instead of paging a
        // possibly huge Sent folder. Fall back to a normal folder sync when
        // the server did not assign a UID (no UIDPLUS).
        if !appended_uids.is_empty() {
            match with_network_timeout(backend.fetch_envelopes_by_uids(sent_name, appended_uids))
                .await
            {
                Ok(envelopes) => {
                    let mut stats = FolderSyncStats::default();
                    for envelope in envelopes {
                        let server_uid = envelope.server_uid;
                        let inserted = match self.store.upsert_envelope(&folder_id, &envelope) {
                            Ok((_, inserted)) => inserted,
                            Err(error) => {
                                tracing::debug!(account = %account_config_id, %error, "Sent envelope after append failed");
                                continue;
                            }
                        };
                        if !inserted {
                            continue;
                        }
                        let Some(uid) = server_uid else { continue };
                        let Some(pushed) = Self::pushed_envelope(&self.store, &folder_id, uid)
                        else {
                            continue;
                        };
                        self.emit(SyncEvent::NewEnvelope {
                            account_id: account_config_id.to_string(),
                            folder: folder_id.clone(),
                            envelope: Box::new(pushed),
                        });
                        stats.added += 1;
                    }
                    self.emit(SyncEvent::FolderSynced {
                        account_id: account_config_id.to_string(),
                        folder: folder_id,
                        stats,
                    });
                    return;
                }
                Err(error) => tracing::debug!(
                    account = %account_config_id,
                    folder = %sent_name,
                    %error,
                    "targeted Sent refresh failed; syncing the folder"
                ),
            }
        }

        if let Err(error) = self
            .sync_folder(backend, account_config_id, &folder_id, sent_name)
            .await
        {
            tracing::debug!(
                account = %account_config_id,
                folder = %sent_name,
                %error,
                "Sent refresh after append failed"
            );
        }
    }

    fn redacted_error(&self, error: &Error, config: &AccountConfig) -> String {
        let secrets = config_secret_values(config);
        crate::redact::redact_with(
            &error.to_string(),
            &secrets.iter().map(String::as_str).collect::<Vec<_>>(),
        )
    }

    /// Deliver queued sends in the background so the UI never waits on SMTP.
    pub fn spawn_send_flush(self: &Arc<Self>, account_config_id: String, account: AccountConfig) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            tracing::debug!("send flush skipped: no Tokio runtime on this thread");
            return;
        };
        let engine = Arc::clone(self);
        runtime.spawn(async move {
            engine.flush_send_outbox(&account_config_id, &account).await;
        });
    }

    /// Send every queued message for an account now, then copy them to Sent.
    /// Serialized on the per-account send lock against the sync loop's replay.
    async fn flush_send_outbox(&self, account_config_id: &str, config: &AccountConfig) {
        let account_db_id =
            match self
                .store
                .upsert_account(account_config_id, &config.name, &config.email)
            {
                Ok(id) => id,
                Err(error) => {
                    tracing::debug!(account = %account_config_id, %error, "send flush skipped");
                    return;
                }
            };

        {
            let lock = self.send_lock(&account_db_id);
            let _guard = lock.lock().await;
            for entry in self.store.outbox_list(&account_db_id).unwrap_or_default() {
                if entry.failed_at.is_some() {
                    continue;
                }
                let OutboxOp::SendMessage { raw_base64 } = &entry.op else {
                    continue;
                };
                if !self.outbox_entry_pending(entry.id) {
                    continue;
                }
                if let Err(error) = self
                    .deliver_queued_send(
                        account_config_id,
                        entry.id,
                        raw_base64,
                        &account_db_id,
                        config,
                        None,
                    )
                    .await
                {
                    self.record_outbox_failure(&entry, &error, config);
                }
            }
        }

        self.flush_append_sent(account_config_id, config, &account_db_id)
            .await;
        self.emit_outbox_changed(&account_db_id);
    }

    /// Best-effort Sent-copy pass after a background send.
    async fn flush_append_sent(
        &self,
        account_config_id: &str,
        config: &AccountConfig,
        account_db_id: &str,
    ) {
        let Some(imap) = config.imap.as_ref() else {
            return;
        };
        let Ok(backend) = with_network_timeout(ImapBackend::connect(account_config_id, imap)).await
        else {
            return;
        };
        let mut sent_folders: HashMap<String, Vec<u32>> = HashMap::new();
        {
            // Hold the send lock while appending/removing rows so a
            // concurrent sync replay cannot APPEND the same Sent copy.
            let lock = self.send_lock(account_db_id);
            let _guard = lock.lock().await;
            for entry in self.store.outbox_list(account_db_id).unwrap_or_default() {
                if entry.failed_at.is_some() {
                    continue;
                }
                let OutboxOp::AppendSent { raw_base64 } = &entry.op else {
                    continue;
                };
                if !self.outbox_entry_pending(entry.id) {
                    continue;
                }
                let raw = match base64::engine::general_purpose::STANDARD.decode(raw_base64) {
                    Ok(raw) => raw,
                    Err(error) => {
                        let _ = self
                            .store
                            .outbox_fail_permanent(entry.id, &format!("queued Sent copy: {error}"));
                        continue;
                    }
                };
                if let Some((sent_name, uid)) =
                    self.append_to_sent(&backend, account_db_id, &raw).await
                {
                    let _ = self.store.outbox_remove(entry.id);
                    sent_folders.entry(sent_name).or_default().extend(uid);
                }
            }
        }
        for (sent_name, uids) in sent_folders {
            self.refresh_sent_folder(
                &backend,
                account_config_id,
                account_db_id,
                &sent_name,
                &uids,
            )
            .await;
        }
    }

    /// Cheap INBOX-only change check used when the QRESYNC/IDLE watch is
    /// unavailable. SELECTs INBOX and compares the server's `(UIDVALIDITY,
    /// HIGHESTMODSEQ, EXISTS)` against the local checkpoint; only runs a folder
    /// sync when something actually changed, so an idle account costs one
    /// SELECT per poll.
    pub async fn poll_inbox(
        &self,
        account_config_id: &str,
        config: &AccountConfig,
    ) -> Result<bool> {
        if self.is_removed(account_config_id) {
            return Ok(false);
        }
        let imap = config
            .imap
            .as_ref()
            .ok_or_else(|| Error::Config(format!("account `{account_config_id}` has no IMAP")))?;
        let backend = with_network_timeout(ImapBackend::connect(account_config_id, imap)).await?;
        let account_db_id =
            self.store
                .upsert_account(account_config_id, &config.name, &config.email)?;
        let folder_db_id = self
            .store
            .upsert_folder(&account_db_id, "INBOX", MailboxRole::Inbox)?;
        let condstore = backend.supports_condstore();
        let selected = with_network_timeout(backend.select_folder("INBOX", condstore)).await?;
        let stored = self.store.sync_state(&folder_db_id)?;
        // CONDSTORE answers the change check without scanning the folder; the
        // logical unread/count dedupe is only needed when the server reports no
        // modseq (non-CONDSTORE fallback).
        let needs_sync = match stored.as_ref() {
            Some(state)
                if state.uid_validity == selected.uid_validity.unwrap_or(0)
                    && selected.highest_modseq.is_some() =>
            {
                selected.highest_modseq != Some(state.highest_modseq)
            }
            _ => {
                let local_total = self
                    .store
                    .logical_envelope_counts(std::slice::from_ref(&folder_db_id))?
                    .0;
                inbox_needs_sync(stored.as_ref(), &selected, local_total)
            }
        };
        if !needs_sync {
            return Ok(false);
        }
        self.sync_folder(&backend, account_config_id, &folder_db_id, "INBOX")
            .await?;
        Ok(true)
    }

    /// Poll INBOX every [`POLL_INTERVAL`] until [`FULL_SYNC_INTERVAL`] elapses
    /// or the loop is cancelled. A poll error returns to the outer loop, whose
    /// full sync applies the normal reconnect backoff.
    async fn poll_mode(
        &self,
        account_config_id: &str,
        config: &AccountConfig,
        cancel: &CancellationToken,
    ) {
        let started = std::time::Instant::now();
        loop {
            if cancel.is_cancelled() || started.elapsed() >= FULL_SYNC_INTERVAL {
                return;
            }
            tokio::select! {
                _ = cancel.cancelled() => return,
                _ = tokio::time::sleep(POLL_INTERVAL) => {},
            }
            if cancel.is_cancelled() {
                return;
            }
            if let Err(error) = self.poll_inbox(account_config_id, config).await {
                tracing::debug!(account = %account_config_id, %error, "INBOX poll failed; falling back to full sync");
                return;
            }
        }
    }

    /// Long-running per-account loop: full account sync, then live updates for
    /// INBOX via the QRESYNC/IDLE watch stream, or a 60 s INBOX poll when the
    /// server lacks QRESYNC (or the watch stream errors). An IDLE wake
    /// converges INBOX only; a background pass converges the other folders at
    /// most every 5 minutes, and the whole account converges on the 25 min
    /// window (and at startup). Checks `cancel` at every yield point so the
    /// caller can stop the loop cleanly.
    pub async fn run_account_loop(
        self: Arc<Self>,
        account_config_id: String,
        config: AccountConfig,
        cancel: CancellationToken,
    ) {
        let mut limiter = ReconnectLimiter::new();
        let mut inbox_limiter = ReconnectLimiter::new();
        let mut watch_supported = true;
        let mut last_full_sync: Option<std::time::Instant> = None;
        let mut last_non_inbox_sync: Option<std::time::Instant> = None;
        let mut non_inbox_task: Option<tokio::task::JoinHandle<()>> = None;

        loop {
            if cancel.is_cancelled() {
                return;
            }

            if wake_action(last_full_sync, std::time::Instant::now()) == WakeAction::FullSync {
                let sync_started = std::time::Instant::now();
                let sync_result = self.sync_account(&account_config_id, &config).await;
                tracing::debug!(
                    target: "origami::timing",
                    account = %account_config_id,
                    phase = "full_sync",
                    elapsed_ms = sync_started.elapsed().as_millis() as u64,
                    ok = sync_result.is_ok(),
                    "timing"
                );
                match sync_result {
                    Err(error) => {
                        // Permanent errors (auth/config) go to the 60s slow mode;
                        // the loop stays alive so a fixed config self-heals.
                        let wait = retry_wait_for(&error, &mut limiter);
                        tokio::select! {
                            _ = cancel.cancelled() => return,
                            _ = tokio::time::sleep(wait) => {},
                        }
                        continue;
                    }
                    Ok(_) => limiter.record_success(),
                }
                last_full_sync = Some(std::time::Instant::now());
                last_non_inbox_sync = last_full_sync;
                self.spawn_recent_prefetch(account_config_id.clone(), config.clone(), None);
            }

            let Some(imap) = config.imap.clone() else {
                return;
            };

            let attempt = if watch_supported {
                let cancel2 = cancel.clone();
                match tokio::task::spawn_blocking(move || watch_once(&imap, cancel2)).await {
                    Ok(outcome) => outcome,
                    Err(..) => WatchAttempt::Failed,
                }
            } else {
                WatchAttempt::Unsupported
            };

            match attempt {
                WatchAttempt::Event { waited } => {
                    tracing::debug!(
                        target: "origami::timing",
                        account = %account_config_id,
                        phase = "wake_event",
                        waited_ms = waited.as_millis() as u64,
                        "timing"
                    );
                    // A busy INBOX re-arms the watch every few seconds, so the
                    // watch deadline alone cannot schedule the full pass; the
                    // full-sync age decides. Re-check before the fast path.
                    if wake_action(last_full_sync, std::time::Instant::now())
                        == WakeAction::FullSync
                    {
                        continue;
                    }
                    let inbox_started = std::time::Instant::now();
                    let inbox_result = self.sync_inbox(&account_config_id, &config).await;
                    tracing::debug!(
                        target: "origami::timing",
                        account = %account_config_id,
                        phase = "inbox_sync",
                        elapsed_ms = inbox_started.elapsed().as_millis() as u64,
                        ok = inbox_result.is_ok(),
                        "timing"
                    );
                    let inbox_ok = inbox_result.is_ok();
                    if let Err(error) = inbox_result {
                        self.emit(SyncEvent::Error {
                            account_id: account_config_id.clone(),
                            message: self.redacted_error(&error, &config),
                        });
                        // The full-pass limiter stays untouched: a LIST/config
                        // failure must keep its slow mode while INBOX wakes
                        // keep succeeding.
                        let wait = retry_wait_for(&error, &mut inbox_limiter);
                        tokio::select! {
                            _ = cancel.cancelled() => return,
                            _ = tokio::time::sleep(wait) => {},
                        }
                    } else {
                        inbox_limiter.record_success();
                    }
                    // Non-INBOX folders no longer ride the wake. Refresh them
                    // without awaiting the sweep; the loop re-arms the watch on
                    // its next iteration. Skip it when INBOX itself failed so a
                    // dead account does not open a second failing connection.
                    let now = std::time::Instant::now();
                    if inbox_ok
                        && non_inbox_sync_due(last_non_inbox_sync, now)
                        && non_inbox_task
                            .as_ref()
                            .is_none_or(|task| task.is_finished())
                    {
                        last_non_inbox_sync = Some(now);
                        non_inbox_task = Some(self.spawn_non_inbox_sync(
                            account_config_id.clone(),
                            config.clone(),
                            cancel.clone(),
                        ));
                    }
                }
                WatchAttempt::WindowElapsed { waited } => {
                    tracing::debug!(
                        target: "origami::timing",
                        account = %account_config_id,
                        phase = "wake_window",
                        waited_ms = waited.as_millis() as u64,
                        "timing"
                    );
                    // Loop top runs the full account pass.
                }
                WatchAttempt::Unsupported => {
                    // No QRESYNC ever; poll for the rest of the session.
                    watch_supported = false;
                    self.poll_mode(&account_config_id, &config, &cancel).await;
                    if cancel.is_cancelled() {
                        return;
                    }
                    // Force the next pass to be a full sync so a poll error
                    // still reaches backoff and the Error event.
                    last_full_sync = None;
                }
                WatchAttempt::Failed => {
                    // Poll until the next full sync, which retries the watch.
                    self.poll_mode(&account_config_id, &config, &cancel).await;
                    if cancel.is_cancelled() {
                        return;
                    }
                    // Force the next pass to be a full sync so reconnect
                    // backoff and error reporting apply, as before the fast path.
                    last_full_sync = None;
                }
            }
        }
    }
}

/// Bound for individual IMAP/SMTP operations.
pub const NETWORK_OP_TIMEOUT: Duration = Duration::from_secs(60);
/// Bound for waiting on a per-message lock; a stuck fetch must not wedge
/// later work forever.
pub const LOCK_WAIT_BOUND: Duration = Duration::from_secs(30);

/// Acquire an async lock with a bound; on timeout return a transient error.
pub(crate) async fn acquire_bounded(
    lock: Arc<tokio::sync::Mutex<()>>,
    bound: Duration,
) -> Result<tokio::sync::OwnedMutexGuard<()>> {
    match tokio::time::timeout(bound, lock.lock_owned()).await {
        Ok(guard) => Ok(guard),
        Err(_) => Err(Error::Backend("timed out waiting for message lock".into())),
    }
}

/// Bound a network operation: on timeout return a transient error so the
/// retry policy takes over instead of hanging the sync loop.
pub async fn with_network_timeout<T>(
    op: impl std::future::Future<Output = Result<T>>,
) -> Result<T> {
    with_network_timeout_in(NETWORK_OP_TIMEOUT, op).await
}

pub(crate) async fn with_network_timeout_in<T>(
    bound: Duration,
    op: impl std::future::Future<Output = Result<T>>,
) -> Result<T> {
    match tokio::time::timeout(bound, op).await {
        Ok(result) => result,
        Err(_) => Err(Error::Backend("network operation timed out".into())),
    }
}

/// Should this failure be retried? IO and network-flavored backend errors
/// are transient; auth/config/data errors are permanent (fail fast).
pub fn is_transient(error: &Error) -> bool {
    match error {
        Error::Io(_) => true,
        Error::Backend(message) => {
            let lower = message.to_lowercase();
            [
                "timeout",
                "timed out",
                "connection",
                "reset",
                "bye",
                "watch error",
            ]
            .iter()
            .any(|token| lower.contains(token))
                && !lower.contains("auth")
                && !lower.contains("invalid credentials")
        }
        _ => false,
    }
}

/// Exponential backoff with ±20% jitter derived from `jitter_seed` (a cheap
/// time-based value — not cryptographic); the result is clamped at `cap`.
pub fn backoff_delay(attempt: u32, base: Duration, cap: Duration, jitter_seed: u64) -> Duration {
    let expected = base
        .saturating_mul(2u32.saturating_pow(attempt.min(16)))
        .min(cap);
    let span = (expected.as_millis() / 5) as u64;
    if span == 0 {
        return expected;
    }
    let offset = (jitter_seed % (2 * span + 1)) as i64 - span as i64;
    Duration::from_millis((expected.as_millis() as i64 + offset).max(0) as u64).min(cap)
}

/// Caps reconnect churn: backoff while the streak is short, fixed 60s slow
/// mode from the 10th consecutive failure, reset on success.
pub struct ReconnectLimiter {
    consecutive: u32,
}

const RECONNECT_SLOW_MODE_AFTER: u32 = 10;
const RECONNECT_SLOW_MODE_WAIT: Duration = Duration::from_secs(60);

impl Default for ReconnectLimiter {
    fn default() -> Self {
        Self::new()
    }
}

impl ReconnectLimiter {
    pub fn new() -> Self {
        Self { consecutive: 0 }
    }

    pub fn record_failure(&mut self) -> Duration {
        self.consecutive = self.consecutive.saturating_add(1);
        if self.consecutive >= RECONNECT_SLOW_MODE_AFTER {
            RECONNECT_SLOW_MODE_WAIT
        } else {
            backoff_delay(
                self.consecutive - 1,
                Duration::from_secs(2),
                Duration::from_secs(300),
                jitter_seed(self.consecutive),
            )
        }
    }

    pub fn record_success(&mut self) {
        self.consecutive = 0;
    }

    pub fn consecutive(&self) -> u32 {
        self.consecutive
    }
}

fn jitter_seed(salt: u32) -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0)
        .wrapping_mul(6364136223846793005)
        .wrapping_add(u64::from(salt))
}

/// Poison rule for outbox replay failures: permanent errors go terminal
/// immediately; transient errors retry until `MAX_OUTBOX_ATTEMPTS` then stop
/// (no infinite retry).
pub fn outbox_failure_is_terminal(error: &Error, attempts_after_this: u32) -> bool {
    !is_transient(error) || attempts_after_this >= MAX_OUTBOX_ATTEMPTS
}

const MAX_OUTBOX_ATTEMPTS: u32 = 5;

/// Wait before retrying a failed sync. Transient errors use the limiter's
/// growing backoff; permanent errors (auth/config) drop straight to the 60s
/// slow mode — the account loop never dies and never hot-retries.
fn retry_wait_for(error: &Error, limiter: &mut ReconnectLimiter) -> Duration {
    let wait = limiter.record_failure();
    if is_transient(error) {
        wait
    } else {
        RECONNECT_SLOW_MODE_WAIT
    }
}

/// Resolved plaintext secrets for this account (best-effort; unresolvable
/// secrets are skipped). Used to scrub error strings before persistence.
fn config_secret_values(config: &AccountConfig) -> Vec<String> {
    let mut values = Vec::new();
    for secret in [
        config.imap.as_ref().and_then(|imap| imap.secret.as_ref()),
        config.smtp.as_ref().and_then(|smtp| smtp.secret.as_ref()),
    ]
    .into_iter()
    .flatten()
    {
        if let Ok(value) = secret.resolve() {
            if !value.is_empty() {
                values.push(value);
            }
        }
    }
    values
}

fn group_prefetch_candidates(
    account_id: &str,
    candidates: Vec<PrefetchCandidate>,
) -> Vec<PrefetchCandidate> {
    let mut grouped = Vec::new();
    for candidate in candidates {
        let key = candidate.envelope.logical_id(account_id);
        let same_logical_message = grouped
            .iter_mut()
            .find(|existing: &&mut PrefetchCandidate| {
                existing.envelope.logical_id(account_id) == key
                    && candidate.envelope.sources.iter().all(|incoming| {
                        existing
                            .envelope
                            .sources
                            .iter()
                            .all(|current| current.mailbox_id != incoming.mailbox_id)
                    })
            });
        if let Some(existing) = same_logical_message {
            for source in candidate.envelope.sources {
                if !existing.envelope.sources.contains(&source) {
                    existing.envelope.sources.push(source);
                }
            }
        } else {
            grouped.push(candidate);
        }
    }
    grouped
}

/// Extract indexable plain text from a raw RFC 822 message: prefer the
/// first text/plain part; fall back to tag-stripped text/html.
pub fn extract_body_text(raw: &[u8]) -> String {
    let Some(parsed) = mail_parser::MessageParser::default().parse(raw) else {
        return String::new();
    };
    if let Some(text) = parsed.body_text(0) {
        return text.into_owned();
    }
    if let Some(html) = parsed.body_html(0) {
        return strip_html_tags(&html);
    }
    String::new()
}

/// Naive tag stripper for FTS input (display sanitization is a UI concern).
fn strip_html_tags(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut in_tag = false;
    for c in html.chars() {
        match c {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(c),
            _ => {}
        }
    }
    out
}

/// Parse References + In-Reply-To out of a raw message for threading.
pub fn parse_references(raw: &[u8]) -> (Option<String>, Vec<String>) {
    let Some(parsed) = mail_parser::MessageParser::default().parse(raw) else {
        return (None, Vec::new());
    };
    let message_id = parsed.message_id().map(|s| s.to_string());
    let mut references: Vec<String> = parsed
        .references()
        .as_text_list()
        .map(|list| list.iter().map(|s| s.to_string()).collect())
        .unwrap_or_default();
    if let Some(irt) = parsed.in_reply_to().as_text() {
        let irt = irt.to_string();
        if !references.contains(&irt) {
            references.push(irt);
        }
    }
    (message_id, references)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn purge_marks_the_account_removed_until_revived() {
        let store = Store::open_in_memory().unwrap();
        let (blobs, _dir) = crate::blob::BlobStore::open_temp().unwrap();
        let engine = SyncEngine::new(store.clone(), blobs);
        let account = store
            .upsert_account("work", "Work", "w@example.org")
            .unwrap();

        engine.purge_account("work", Some(&account)).await.unwrap();
        assert!(engine.is_removed("work"));
        assert_eq!(store.account_db_id("work").unwrap(), None);

        engine.revive_account("work");
        assert!(!engine.is_removed("work"), "re-adding clears the tombstone");
    }

    #[test]
    fn checkpoint_tracks_fetched_uids_not_surviving_rows() {
        let stored = Some(SyncState {
            uid_validity: 1,
            highest_modseq: 0,
            last_uid: 10,
        });
        // A rule filed UID 12 and deleted the local row; the checkpoint must
        // still advance past it or the next delta re-fetches the message.
        assert_eq!(checkpoint_last_uid(stored, 12, false), 12);
        // Monotonic even if this pass saw only lower UIDs (expunges, holes).
        assert_eq!(checkpoint_last_uid(stored, 9, false), 10);
        assert_eq!(checkpoint_last_uid(stored, 0, false), 10);
        // A UIDVALIDITY reset starts over from what the new pass fetched.
        assert_eq!(checkpoint_last_uid(stored, 12, true), 12);
        assert_eq!(checkpoint_last_uid(stored, 0, true), 0);
    }

    #[test]
    fn wake_after_recent_full_sync_stays_inbox_only() {
        let now = std::time::Instant::now();
        assert_eq!(
            wake_action(Some(now), now),
            WakeAction::InboxOnly,
            "an IDLE event just after a full pass must not sweep every folder"
        );
    }

    #[test]
    fn wake_when_full_sync_window_elapsed_runs_full_sync() {
        let now = std::time::Instant::now();
        let long_ago = now - FULL_SYNC_INTERVAL;
        assert_eq!(wake_action(Some(long_ago), now), WakeAction::FullSync);
    }

    #[test]
    fn first_wake_without_a_full_sync_runs_full_sync() {
        let now = std::time::Instant::now();
        assert_eq!(wake_action(None, now), WakeAction::FullSync);
    }

    #[test]
    fn non_inbox_sweep_is_due_when_never_run() {
        let now = std::time::Instant::now();
        assert!(non_inbox_sync_due(None, now));
    }

    #[test]
    fn non_inbox_sweep_waits_for_the_five_minute_window() {
        let now = std::time::Instant::now();
        assert!(
            !non_inbox_sync_due(Some(now), now),
            "an event right after a sweep must not sweep non-INBOX folders again"
        );
    }

    #[test]
    fn non_inbox_sweep_runs_after_the_five_minute_window() {
        let now = std::time::Instant::now();
        let long_ago = now - NON_INBOX_SYNC_INTERVAL;
        assert!(non_inbox_sync_due(Some(long_ago), now));
    }

    #[test]
    fn inbox_is_excluded_by_name_even_without_the_inbox_role() {
        let unnamed_role = test_mailbox("inbox", MailboxRole::Other);
        assert!(is_inbox(&unnamed_role));
        let archive = test_mailbox("Archive", MailboxRole::Archive);
        assert!(!is_inbox(&archive));
    }

    #[test]
    fn full_sync_visits_inbox_first() {
        let mut mailboxes = vec![
            test_mailbox("Archive", MailboxRole::Archive),
            test_mailbox("INBOX", MailboxRole::Inbox),
            test_mailbox("Sent", MailboxRole::Sent),
        ];
        sort_inbox_first(&mut mailboxes);
        let names: Vec<&str> = mailboxes.iter().map(|m| m.name.as_str()).collect();
        assert_eq!(names, ["INBOX", "Archive", "Sent"]);
    }

    fn test_mailbox(name: &str, role: MailboxRole) -> crate::model::Mailbox {
        crate::model::Mailbox {
            id: name.to_string(),
            account_id: "account".into(),
            name: name.into(),
            role,
            subscribed: true,
            total: 0,
            unread: 0,
        }
    }

    #[test]
    fn pushed_envelope_matches_the_stored_row() {
        let store = Store::open_in_memory().unwrap();
        let account = store
            .upsert_account("acct", "Account", "a@example.org")
            .unwrap();
        let folder = store
            .upsert_folder(&account, "INBOX", MailboxRole::Inbox)
            .unwrap();
        let incoming = Envelope {
            id: "placeholder".into(),
            mailbox_id: String::new(),
            subject: "fresh mail".into(),
            from: vec![],
            to: vec![],
            date: None,
            received_at: Some(1),
            flags: vec![],
            keywords: vec![],
            has_attachment: false,
            size: 10,
            server_uid: Some(7),
            message_id: Some("<fresh@example.org>".into()),
            thread_id: Some("<fresh@example.org>".into()),
            sources: Vec::new(),
        };
        let (stored_id, inserted) = store.upsert_envelope(&folder, &incoming).unwrap();
        assert!(inserted);

        let pushed = SyncEngine::pushed_envelope(&store, &folder, 7).expect("stored row");
        assert_eq!(pushed.id, stored_id, "UI row id must match the database");
        assert_eq!(pushed.mailbox_id, folder);
        assert_eq!(
            pushed.sources,
            vec![EnvelopeSource {
                mailbox_id: folder.clone(),
                server_uid: 7,
            }],
            "a pushed row must be openable without a refetch"
        );
    }

    #[test]
    fn timeout_is_transient() {
        let timed_out = Error::Backend("network operation timed out".into());
        assert!(is_transient(&timed_out));
    }

    #[tokio::test]
    async fn body_lock_wait_bounded() {
        let lock = Arc::new(tokio::sync::Mutex::new(()));
        let held = lock.clone().lock_owned().await;

        let result = acquire_bounded(lock.clone(), Duration::from_millis(50)).await;
        assert!(
            result.is_err(),
            "second acquisition must time out, not hang"
        );
        assert!(is_transient(&result.unwrap_err()));

        drop(held);
        let acquired = acquire_bounded(lock, Duration::from_millis(50)).await;
        assert!(acquired.is_ok(), "free lock must be acquirable");
    }

    #[tokio::test]
    async fn with_network_timeout_bounds_ops() {
        let pending = std::future::pending::<Result<()>>();
        let result = with_network_timeout_in(Duration::from_millis(10), pending).await;
        assert!(result.is_err());
        assert!(is_transient(&result.unwrap_err()));
    }

    #[test]
    fn is_transient_classifies_errors() {
        // Transient: IO failures and network-flavored backend errors.
        assert!(is_transient(&Error::Io(std::io::Error::new(
            std::io::ErrorKind::TimedOut,
            "timed out"
        ))));
        assert!(is_transient(&Error::Backend("connection reset".into())));
        assert!(is_transient(&Error::Backend(
            "IMAP timeout waiting for response".into()
        )));
        assert!(is_transient(&Error::Backend("watch error".into())));
        assert!(is_transient(&Error::Backend("server sent BYE".into())));

        // Permanent: auth/config/data errors must fail fast.
        assert!(!is_transient(&Error::Backend("auth failed".into())));
        assert!(!is_transient(&Error::Config("no IMAP".into())));
        assert!(!is_transient(&Error::AccountNotFound("x".into())));
        assert!(!is_transient(&Error::Store(
            rusqlite::Error::ExecuteReturnedResults
        )));
    }

    #[test]
    fn backoff_delay_grows_caps_and_jitters() {
        let base = Duration::from_secs(2);
        let cap = Duration::from_secs(300);

        // Deterministic jitter extremes stay within ±20%.
        for attempt in 0..10 {
            for seed in [0u64, u64::MAX / 2, u64::MAX] {
                let delay = backoff_delay(attempt, base, cap, seed);
                let expected = base
                    .saturating_mul(2u32.saturating_pow(attempt.min(16)))
                    .min(cap);
                let span = expected.as_millis() / 5;
                assert!(
                    delay.as_millis() + span >= expected.as_millis()
                        && delay.as_millis() <= expected.as_millis() + span,
                    "attempt {attempt} seed {seed}: {delay:?} outside ±20% of {expected:?}"
                );
            }
        }
        // Growth reaches the cap.
        assert!(backoff_delay(10, base, cap, 0) <= cap);
        assert!(backoff_delay(30, base, cap, 0) <= cap);
    }

    #[test]
    fn outbox_poison_rule() {
        let permanent = Error::Config("bad auth".into());
        let transient = Error::Backend("connection reset".into());
        // Permanent errors go terminal on the first failure.
        assert!(outbox_failure_is_terminal(&permanent, 1));
        // Transient errors retry until the poison bound.
        assert!(!outbox_failure_is_terminal(&transient, 1));
        assert!(!outbox_failure_is_terminal(&transient, 4));
        assert!(outbox_failure_is_terminal(&transient, 5));
    }

    #[test]
    fn retry_wait_policy() {
        let mut limiter = ReconnectLimiter::new();
        // Permanent errors drop to the 60s slow mode immediately — the loop
        // must never die and never hot-retry.
        let permanent = Error::Config("bad auth".into());
        assert_eq!(
            retry_wait_for(&permanent, &mut limiter),
            RECONNECT_SLOW_MODE_WAIT
        );
        // Transient errors use the limiter's growing backoff.
        let transient = Error::Backend("connection reset".into());
        let wait = retry_wait_for(&transient, &mut limiter);
        assert!(wait <= Duration::from_secs(300));
        assert_ne!(wait, Duration::ZERO);
    }

    #[test]
    fn reconnect_limiter_caps_streak() {
        let mut limiter = ReconnectLimiter::new();
        for _ in 0..9 {
            let wait = limiter.record_failure();
            assert!(
                wait <= Duration::from_secs(300),
                "under streak cap: {wait:?}"
            );
        }
        // 10th consecutive failure drops into the 60s slow mode.
        let slow = limiter.record_failure();
        assert_eq!(slow, Duration::from_secs(60));
        assert_eq!(limiter.record_failure(), Duration::from_secs(60));

        // Success resets the streak.
        limiter.record_success();
        assert_eq!(limiter.consecutive(), 0);
    }

    #[test]
    fn local_sent_folder_prefers_the_sent_role() {
        let mailbox = |name: &str, role: MailboxRole| crate::model::Mailbox {
            id: name.to_string(),
            account_id: "account".into(),
            name: name.into(),
            role,
            subscribed: true,
            total: 0,
            unread: 0,
        };
        let folders = vec![
            mailbox("Drafts", MailboxRole::Drafts),
            mailbox("Sent Mail", MailboxRole::Sent),
        ];
        assert_eq!(local_sent_folder(&folders).as_deref(), Some("Sent Mail"));
        assert_eq!(
            local_sent_folder(&[mailbox("Drafts", MailboxRole::Drafts)]),
            None
        );
    }
}

#[cfg(test)]
mod smtp_crash_tests {
    use super::*;
    use crate::blob::BlobStore;
    use crate::config::{AuthMechanism, Secret, SmtpConfig};
    use crate::model::OutboxOp;
    use std::io::{BufRead, BufReader, Write};
    use std::net::{TcpListener, TcpStream};
    use std::path::{Path, PathBuf};
    use std::process::Command;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::thread;

    const ACCOUNT: &str = "acct";
    const RAW: &[u8] =
        b"From: me@example.org\r\nTo: you@example.org\r\nSubject: crash send\r\n\r\nbody";

    fn smtp_config(port: u16) -> AccountConfig {
        AccountConfig {
            name: "Acct".into(),
            email: "me@example.org".into(),
            default: false,
            imap: None,
            smtp: Some(SmtpConfig {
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
            sieve: None,
            signature: None,
            oauth_provider: None,
        }
    }

    fn spawn_smtp() -> (u16, Arc<AtomicUsize>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind SMTP");
        let port = listener.local_addr().expect("SMTP addr").port();
        let count = Arc::new(AtomicUsize::new(0));
        let server_count = Arc::clone(&count);
        thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(stream) = stream else { break };
                let count = Arc::clone(&server_count);
                thread::spawn(move || serve_smtp(stream, count));
            }
        });
        (port, count)
    }

    fn serve_smtp(stream: TcpStream, count: Arc<AtomicUsize>) {
        let mut writer = stream.try_clone().expect("SMTP clone");
        let mut reader = BufReader::new(stream);
        macro_rules! reply {
            ($line:expr) => {{
                let _ = writer.write_all($line.as_bytes());
                let _ = writer.write_all(b"\r\n");
                let _ = writer.flush();
            }};
        }
        reply!("220 localhost ESMTP ready");
        let mut line = String::new();
        let mut in_data = false;
        loop {
            line.clear();
            if reader.read_line(&mut line).unwrap_or(0) == 0 {
                return;
            }
            let command = line.trim_end_matches(['\r', '\n']);
            if in_data {
                if command == "." {
                    count.fetch_add(1, Ordering::SeqCst);
                    reply!("250 2.0.0 OK queued");
                    in_data = false;
                }
                continue;
            }
            let upper = command.to_ascii_uppercase();
            if upper.starts_with("EHLO") {
                reply!("250-localhost");
                reply!("250-AUTH LOGIN PLAIN");
                reply!("250 8BITMIME");
            } else if upper.starts_with("HELO") {
                reply!("250 localhost");
            } else if upper.starts_with("AUTH LOGIN") {
                reply!("334 VXNlcm5hbWU6");
                let mut credential = String::new();
                let _ = reader.read_line(&mut credential);
                reply!("334 UGFzc3dvcmQ6");
                credential.clear();
                let _ = reader.read_line(&mut credential);
                reply!("235 2.7.0 Authentication successful");
            } else if upper.starts_with("AUTH PLAIN") {
                if command.split_whitespace().count() == 2 {
                    reply!("334 ");
                    let mut credential = String::new();
                    let _ = reader.read_line(&mut credential);
                }
                reply!("235 2.7.0 Authentication successful");
            } else if upper.starts_with("MAIL FROM")
                || upper.starts_with("RCPT TO")
                || upper.starts_with("RSET")
                || upper.starts_with("NOOP")
            {
                reply!("250 2.0.0 OK");
            } else if upper == "DATA" {
                reply!("354 End data with <CR><LF>.<CR><LF>");
                in_data = true;
            } else if upper == "QUIT" {
                reply!("221 2.0.0 Bye");
                return;
            } else {
                reply!("250 2.0.0 OK");
            }
        }
    }

    fn seed_send(path: &Path) -> String {
        let store = Store::open(path).expect("seed store");
        let account = store
            .upsert_account(ACCOUNT, "Acct", "me@example.org")
            .expect("account");
        store
            .outbox_add(
                &account,
                &OutboxOp::SendMessage {
                    raw_base64: base64::engine::general_purpose::STANDARD.encode(RAW),
                },
            )
            .expect("queue send");
        account
    }

    fn run_send_crash(path: &Path, port: u16, point: &str) {
        let exe = std::env::current_exe().expect("test binary");
        let output = Command::new(exe)
            .args([
                "--exact",
                "sync::smtp_crash_tests::crash_send_child",
                "--nocapture",
            ])
            .env("ORIGAMI_CRASH_SCENARIO", "send")
            .env("ORIGAMI_CRASH_DB", path)
            .env("ORIGAMI_CRASH_SMTP_PORT", port.to_string())
            .env("ORIGAMI_CRASH_AT", point)
            .output()
            .expect("spawn send crash child");
        #[cfg(unix)]
        {
            use std::os::unix::process::ExitStatusExt;
            assert_eq!(
                output.status.signal(),
                Some(6),
                "send child must abort (stdout: {}; stderr: {})",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
        }
        #[cfg(not(unix))]
        assert!(!output.status.success(), "send child must fail");
    }

    fn engine_for(path: &Path) -> SyncEngine {
        let store = Store::open(path).expect("reopen store");
        let blobs = BlobStore::open(&path.parent().unwrap().join("blobs")).expect("blobs");
        SyncEngine::new(store, blobs)
    }

    /// Child entry point: flushes the queue and aborts at the named hook.
    #[tokio::test]
    async fn crash_send_child() {
        let Ok(_scenario) = std::env::var("ORIGAMI_CRASH_SCENARIO") else {
            return;
        };
        let path = PathBuf::from(std::env::var("ORIGAMI_CRASH_DB").expect("db path"));
        let port: u16 = std::env::var("ORIGAMI_CRASH_SMTP_PORT")
            .expect("smtp port")
            .parse()
            .expect("port");
        let engine = engine_for(&path);
        engine.flush_send_outbox(ACCOUNT, &smtp_config(port)).await;
        panic!("send crash point did not fire");
    }

    #[tokio::test]
    async fn smtp_crash_before_finish_keeps_the_send_queued() {
        let dir = tempfile::tempdir().expect("temp dir");
        let path = dir.path().join("db.sqlite3");
        let account = seed_send(&path);
        let (port, count) = spawn_smtp();

        run_send_crash(&path, port, "smtp-after-send-before-finish");
        assert_eq!(count.load(Ordering::SeqCst), 1, "SMTP accepted once");

        let engine = engine_for(&path);
        let entries = engine.store().outbox_list(&account).unwrap();
        assert!(
            entries
                .iter()
                .any(|entry| matches!(entry.op, OutboxOp::SendMessage { .. })),
            "send row survived the crash"
        );
        assert!(
            !entries
                .iter()
                .any(|entry| matches!(entry.op, OutboxOp::AppendSent { .. })),
            "no Sent copy was queued before the completion point"
        );

        // Retry: the documented at-least-once window sends again and then
        // atomically queues the Sent copy.
        engine.flush_send_outbox(ACCOUNT, &smtp_config(port)).await;
        assert_eq!(count.load(Ordering::SeqCst), 2, "at-least-once resend");
        let entries = engine.store().outbox_list(&account).unwrap();
        assert_eq!(entries.len(), 1, "only the Sent copy remains");
        assert!(matches!(entries[0].op, OutboxOp::AppendSent { .. }));
    }

    #[tokio::test]
    async fn smtp_crash_after_finish_keeps_the_sent_copy_queued() {
        let dir = tempfile::tempdir().expect("temp dir");
        let path = dir.path().join("db.sqlite3");
        let account = seed_send(&path);
        let (port, count) = spawn_smtp();

        run_send_crash(&path, port, "smtp-after-finish");
        assert_eq!(count.load(Ordering::SeqCst), 1, "SMTP accepted once");

        let engine = engine_for(&path);
        let entries = engine.store().outbox_list(&account).unwrap();
        assert_eq!(entries.len(), 1, "send row replaced by the Sent copy");
        assert!(matches!(entries[0].op, OutboxOp::AppendSent { .. }));
    }

    #[tokio::test]
    async fn sent_copy_queue_is_atomic_with_the_send_removal() {
        let dir = tempfile::tempdir().expect("temp dir");
        let path = dir.path().join("db.sqlite3");
        let account = seed_send(&path);
        let (port, count) = spawn_smtp();

        run_send_crash(&path, port, "sent-copy-queued-before-commit");
        assert_eq!(count.load(Ordering::SeqCst), 1, "SMTP accepted once");

        let engine = engine_for(&path);
        let entries = engine.store().outbox_list(&account).unwrap();
        assert_eq!(entries.len(), 1, "transaction rolled back");
        assert!(matches!(entries[0].op, OutboxOp::SendMessage { .. }));
    }
}

#[cfg(test)]
mod rule_tests {
    use super::*;

    fn engine() -> (SyncEngine, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in_memory().unwrap();
        let blobs = BlobStore::open(&dir.path().join("blobs")).unwrap();
        (SyncEngine::new(store, blobs), dir)
    }

    fn envelope(uid: u32, subject: &str) -> Envelope {
        Envelope {
            id: uuid::Uuid::now_v7().to_string(),
            mailbox_id: String::new(),
            subject: subject.to_string(),
            from: vec![crate::model::Address {
                name: Some("Alice".into()),
                addr: "alice@example.org".into(),
            }],
            to: Vec::new(),
            date: Some("Sat, 18 Jul 2026 10:00:00 +0000".into()),
            received_at: Some(1_000),
            flags: Vec::new(),
            keywords: Vec::new(),
            has_attachment: false,
            size: 100,
            server_uid: Some(uid),
            message_id: Some(format!("msg-{uid}@example.org")),
            thread_id: Some(format!("thread-{uid}@example.org")),
            sources: Vec::new(),
        }
    }

    fn seed(engine: &SyncEngine, folder: &str, uid: u32, subject: &str) -> String {
        engine
            .store()
            .upsert_envelope(folder, &envelope(uid, subject))
            .unwrap();
        engine
            .store()
            .get_envelope(folder, uid)
            .unwrap()
            .unwrap()
            .id
    }

    fn rule(id: &str, position: i64, query: &str, actions: Vec<RuleAction>) -> Rule {
        Rule {
            id: id.into(),
            name: id.into(),
            position,
            enabled: true,
            stop: false,
            match_query: query.into(),
            actions,
            created_at: 0,
            updated_at: 0,
        }
    }

    fn setup() -> (SyncEngine, tempfile::TempDir, String, String) {
        let (engine, dir) = engine();
        let account = engine
            .store()
            .upsert_account("test", "Test", "t@example.org")
            .unwrap();
        let inbox = engine
            .store()
            .upsert_folder(&account, "INBOX", MailboxRole::Inbox)
            .unwrap();
        (engine, dir, account, inbox)
    }

    #[test]
    fn labels_and_read_state_are_applied_to_an_arrival() {
        let (engine, _dir, account, inbox) = setup();
        let id = seed(&engine, &inbox, 1, "Arrival");
        engine
            .store()
            .save_rule(&rule(
                "label",
                0,
                "from:alice",
                vec![
                    RuleAction::AddLabels {
                        labels: vec!["tax".into()],
                    },
                    RuleAction::MarkRead,
                ],
            ))
            .unwrap();

        let applied = engine.apply_arrival_rules(
            ArrivalRules {
                account_config_id: "test",
                account_db_id: &account,
                folder_db_id: &inbox,
                mailbox: "INBOX",
                rules: &engine.store().list_rules().unwrap(),
                since: None,
            },
            &[(1, id)],
        );
        assert_eq!(applied.applied, 1);
        let saved = engine.store().get_envelope(&inbox, 1).unwrap().unwrap();
        assert!(saved.flags.contains(&Flag::Seen));
        assert_eq!(saved.keywords, vec!["tax"]);
        let entries = engine.store().outbox_list(&account).unwrap();
        assert_eq!(entries.len(), 1);
        assert!(matches!(entries[0].op, OutboxOp::StoreFlags { .. }));
    }

    #[test]
    fn move_rule_removes_the_source_row_and_queues_one_move() {
        let (engine, _dir, account, inbox) = setup();
        let archive = engine
            .store()
            .upsert_folder(&account, "Archive", MailboxRole::Archive)
            .unwrap();
        let id = seed(&engine, &inbox, 1, "File me");
        engine
            .store()
            .save_rule(&rule(
                "file",
                0,
                "from:alice",
                vec![RuleAction::Move {
                    folder: archive.clone(),
                }],
            ))
            .unwrap();

        let applied = engine.apply_arrival_rules(
            ArrivalRules {
                account_config_id: "test",
                account_db_id: &account,
                folder_db_id: &inbox,
                mailbox: "INBOX",
                rules: &engine.store().list_rules().unwrap(),
                since: None,
            },
            &[(1, id)],
        );
        assert_eq!(applied.applied, 1);
        assert!(engine.store().get_envelope(&inbox, 1).unwrap().is_none());
        let entries = engine.store().outbox_list(&account).unwrap();
        assert_eq!(entries.len(), 1);
        assert!(matches!(
            &entries[0].op,
            OutboxOp::MoveMessages {
                destination_mailbox,
                ..
            } if destination_mailbox == "Archive"
        ));
    }

    #[test]
    fn stop_rule_hides_matches_from_later_rules() {
        let (engine, _dir, account, inbox) = setup();
        let id = seed(&engine, &inbox, 1, "Stop here");
        let mut first = rule("first", 0, "from:alice", vec![RuleAction::MarkRead]);
        first.stop = true;
        let second = rule(
            "second",
            1,
            "from:alice",
            vec![RuleAction::AddLabels {
                labels: vec!["later".into()],
            }],
        );
        engine.store().save_rule(&first).unwrap();
        engine.store().save_rule(&second).unwrap();

        engine.apply_arrival_rules(
            ArrivalRules {
                account_config_id: "test",
                account_db_id: &account,
                folder_db_id: &inbox,
                mailbox: "INBOX",
                rules: &engine.store().list_rules().unwrap(),
                since: None,
            },
            &[(1, id)],
        );
        let saved = engine.store().get_envelope(&inbox, 1).unwrap().unwrap();
        assert!(saved.flags.contains(&Flag::Seen));
        assert!(saved.keywords.is_empty());
    }

    #[test]
    fn special_folders_need_a_folder_condition_and_junk_is_skipped_without_a_role() {
        let (engine, _dir, account, _inbox) = setup();
        let drafts = engine
            .store()
            .upsert_folder(&account, "Drafts", MailboxRole::Drafts)
            .unwrap();
        let id = seed(&engine, &drafts, 1, "Draft");
        engine
            .store()
            .save_rule(&rule("scope", 0, "from:alice", vec![RuleAction::MarkRead]))
            .unwrap();
        let applied = engine.apply_arrival_rules(
            ArrivalRules {
                account_config_id: "test",
                account_db_id: &account,
                folder_db_id: &drafts,
                mailbox: "Drafts",
                rules: &engine.store().list_rules().unwrap(),
                since: None,
            },
            &[(1, id.clone())],
        );
        assert_eq!(applied.applied, 0);
        assert!(!engine
            .store()
            .get_envelope(&drafts, 1)
            .unwrap()
            .unwrap()
            .flags
            .contains(&Flag::Seen));

        // A rule that names the folder explicitly is allowed in Drafts.
        engine.store().delete_rule("scope").unwrap();
        let scoped = rule(
            "scoped",
            0,
            "folder:Drafts from:alice",
            vec![RuleAction::MarkRead],
        );
        engine.store().save_rule(&scoped).unwrap();
        let applied = engine.apply_arrival_rules(
            ArrivalRules {
                account_config_id: "test",
                account_db_id: &account,
                folder_db_id: &drafts,
                mailbox: "Drafts",
                rules: &engine.store().list_rules().unwrap(),
                since: None,
            },
            &[(1, id)],
        );
        assert_eq!(applied.applied, 1);
        assert!(engine
            .store()
            .get_envelope(&drafts, 1)
            .unwrap()
            .unwrap()
            .flags
            .contains(&Flag::Seen));
    }

    #[test]
    fn junk_rule_is_skipped_when_the_account_has_no_junk_folder() {
        let (engine, _dir, account, inbox) = setup();
        let id = seed(&engine, &inbox, 1, "Junk me");
        engine
            .store()
            .save_rule(&rule("junk", 0, "from:alice", vec![RuleAction::Junk]))
            .unwrap();
        engine.apply_arrival_rules(
            ArrivalRules {
                account_config_id: "test",
                account_db_id: &account,
                folder_db_id: &inbox,
                mailbox: "INBOX",
                rules: &engine.store().list_rules().unwrap(),
                since: None,
            },
            &[(1, id)],
        );
        assert!(engine.store().get_envelope(&inbox, 1).unwrap().is_some());
        assert!(!engine.store().outbox_has_pending(&account).unwrap());
    }

    #[test]
    fn junk_rule_marks_the_junk_keyword_before_filing() {
        let (engine, _dir, account, inbox) = setup();
        engine
            .store()
            .upsert_folder(&account, "Junk", MailboxRole::Junk)
            .unwrap();
        let id = seed(&engine, &inbox, 1, "Junk me");
        engine
            .store()
            .update_keywords_batch(&inbox, &[(1, vec!["$NotJunk".to_string()])])
            .unwrap();
        engine
            .store()
            .save_rule(&rule("junk", 0, "from:alice", vec![RuleAction::Junk]))
            .unwrap();

        let applied = engine.apply_arrival_rules(
            ArrivalRules {
                account_config_id: "test",
                account_db_id: &account,
                folder_db_id: &inbox,
                mailbox: "INBOX",
                rules: &engine.store().list_rules().unwrap(),
                since: None,
            },
            &[(1, id)],
        );
        assert_eq!(applied.applied, 1);

        let entries = engine.store().outbox_list(&account).unwrap();
        let keyword_at = entries
            .iter()
            .position(|entry| {
                matches!(
                    &entry.op,
                    OutboxOp::StoreFlags {
                        keywords: Some(keywords),
                        ..
                    } if keywords == &vec!["$Junk".to_string()]
                )
            })
            .expect("keyword op queued before the move");
        let move_at = entries
            .iter()
            .position(|entry| matches!(entry.op, OutboxOp::MoveMessages { .. }))
            .expect("move queued");
        assert!(keyword_at < move_at, "keyword must be set before the move");
        assert!(engine.store().get_envelope(&inbox, 1).unwrap().is_none());
    }

    #[test]
    fn run_now_applies_rules_to_existing_mail() {
        let (engine, _dir, account, inbox) = setup();
        let _id = seed(&engine, &inbox, 1, "Old mail");
        engine
            .store()
            .save_rule(&rule("read", 0, "from:alice", vec![RuleAction::MarkRead]))
            .unwrap();

        let applied = engine.run_rules_now("test", &account).unwrap();

        assert_eq!(applied, 1);
        let envelope = engine.store().get_envelope(&inbox, 1).unwrap().unwrap();
        assert!(envelope.flags.contains(&Flag::Seen));
    }

    #[test]
    fn run_now_handles_a_folder_larger_than_one_candidate_chunk() {
        let (engine, _dir, account, inbox) = setup();
        for uid in 1..=1001u32 {
            engine
                .store()
                .upsert_envelope(&inbox, &envelope(uid, "Bulk"))
                .unwrap();
        }
        engine
            .store()
            .save_rule(&rule("read", 0, "from:alice", vec![RuleAction::MarkRead]))
            .unwrap();

        let applied = engine.run_rules_now("test", &account).unwrap();

        assert_eq!(applied, 1001);
        for uid in [1u32, 500, 501, 1001] {
            let envelope = engine.store().get_envelope(&inbox, uid).unwrap().unwrap();
            assert!(envelope.flags.contains(&Flag::Seen), "uid {uid} not marked");
        }
    }

    #[test]
    fn destination_reinsertion_does_not_restart_filing_rules() {
        let (engine, _dir, account, inbox) = setup();
        let folder1 = engine
            .store()
            .upsert_folder(&account, "Folder1", MailboxRole::Other)
            .unwrap();
        let folder2 = engine
            .store()
            .upsert_folder(&account, "Folder2", MailboxRole::Other)
            .unwrap();
        let mut base = envelope(1, "Loop");
        base.message_id = Some("loop@example.org".into());
        engine.store().upsert_envelope(&inbox, &base).unwrap();
        let id = engine.store().get_envelope(&inbox, 1).unwrap().unwrap().id;
        let first = rule(
            "first",
            0,
            "from:alice",
            vec![RuleAction::Move {
                folder: folder1.clone(),
            }],
        );
        let second = rule(
            "second",
            1,
            "from:alice",
            vec![RuleAction::Move {
                folder: folder2.clone(),
            }],
        );
        engine.store().save_rule(&first).unwrap();
        engine.store().save_rule(&second).unwrap();

        let run = |folder: &str, mailbox: &str, rows: &[(u32, String)]| {
            engine.apply_arrival_rules(
                ArrivalRules {
                    account_config_id: "test",
                    account_db_id: &account,
                    folder_db_id: folder,
                    mailbox,
                    rules: &engine.store().list_rules().unwrap(),
                    since: None,
                },
                rows,
            );
        };

        run(&inbox, "INBOX", &[(1, id)]);
        assert_eq!(engine.store().outbox_list(&account).unwrap().len(), 1);

        // The queued move lands and the destination sync inserts a fresh row
        // with the same logical message identity.
        let mut copy = base.clone();
        copy.id = uuid::Uuid::now_v7().to_string();
        copy.server_uid = Some(2);
        engine.store().upsert_envelope(&folder1, &copy).unwrap();
        let copy_id = engine
            .store()
            .get_envelope(&folder1, 2)
            .unwrap()
            .unwrap()
            .id;
        run(&folder1, "Folder1", &[(2, copy_id)]);
        assert_eq!(engine.store().outbox_list(&account).unwrap().len(), 2);
        assert!(engine.store().get_envelope(&folder1, 2).unwrap().is_none());

        // The second destination must not bounce the message back to Folder1.
        let mut copy = base.clone();
        copy.id = uuid::Uuid::now_v7().to_string();
        copy.server_uid = Some(3);
        engine.store().upsert_envelope(&folder2, &copy).unwrap();
        let copy_id = engine
            .store()
            .get_envelope(&folder2, 3)
            .unwrap()
            .unwrap()
            .id;
        run(&folder2, "Folder2", &[(3, copy_id)]);
        assert_eq!(engine.store().outbox_list(&account).unwrap().len(), 2);
        assert!(engine.store().get_envelope(&folder2, 3).unwrap().is_some());

        let key = base.logical_id("test");
        assert!(engine.store().rule_applied(&first.id, &key).unwrap());
        assert!(engine.store().rule_applied(&second.id, &key).unwrap());
    }
}
