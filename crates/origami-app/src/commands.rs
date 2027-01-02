//! Tauri commands: the UI ↔ core bridge. All commands read from the
//! local store (never blocking on IMAP); network actions go through
//! short-lived backend sessions while background sync keeps the store
//! fresh (see docs/PLAN.md §Architecture).

use origami_core::compose::{Draft, DraftAttachment};
use origami_core::config::{
    AccountConfig, ImapConfig, NotificationConfig, NotificationFolderScope, NotificationPreview,
    QuietHours, SmtpConfig,
};
use origami_core::message::{AttachmentMeta, MessageHeaders, MimePart, ParsedMessage};
use origami_core::model::{Envelope, Flag, Mailbox, MailboxRole, OutboxEntry, OutboxOp};
use origami_core::oauth::{OAuthProvider, OAuthTokens};
use origami_core::provider_hints;
use origami_core::rules::{Rule, RuleAction};
use origami_core::verification_code::{extract_verification_code, VerificationCode};
use origami_core::MailBackend;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{Manager, State};

use crate::display_lru::{display_key, parsed_with_cache};
use crate::oauth_flow;
use crate::state::{self, AppState};

pub type CmdResult<T> = Result<T, String>;

fn err<E: std::fmt::Display>(e: E) -> String {
    origami_core::redact::redact_secrets(&e.to_string())
}

/// A mapped UID is only safe to delete while its recorded UIDVALIDITY still
/// matches the server's current generation. NULL or changed generations skip.
fn same_uid_generation(mapped: Option<u32>, current: Option<u32>) -> bool {
    mapped.is_some() && mapped == current
}

/// Offline Empty Trash fallback: queue the exact snapshot. A mailbox-wide
/// expunge replayed later would also delete mail trashed after this action.
fn empty_trash_fallback(emptied: bool, mailbox: &str, uids: &[u32]) -> Option<OutboxOp> {
    if emptied || uids.is_empty() {
        return None;
    }
    Some(OutboxOp::DeleteMessages {
        mailbox: mailbox.to_string(),
        server_uids: uids.to_vec(),
    })
}

fn classify_login_error(message: &str, app_password: bool) -> String {
    let lower = message.to_lowercase();
    let auth_failed = lower.contains("auth")
        || lower.contains("login")
        || lower.contains("invalid credentials")
        || lower.contains("authentication");
    if auth_failed && app_password {
        return "The server rejected this app password. For Gmail, enable 2-Step Verification and use a 16-character app password — your regular password will not work.".into();
    }
    if auth_failed {
        return "The server rejected this password.".into();
    }
    if lower.contains("timed out")
        || lower.contains("connection")
        || lower.contains("network")
        || lower.contains("dns")
        || lower.contains("connect")
    {
        return "Could not reach the mail server. Check the host, port, and your network.".into();
    }
    message.to_string()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    name: &'static str,
    core_version: &'static str,
    shell_version: &'static str,
}

#[tauri::command]
pub fn app_info() -> AppInfo {
    AppInfo {
        name: "Origami",
        core_version: origami_core::version(),
        shell_version: env!("CARGO_PKG_VERSION"),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountDto {
    /// Config id (TOML key).
    pub id: String,
    /// App-owned database UUID.
    pub db_id: String,
    pub name: String,
    pub email: String,
    pub has_imap: bool,
    pub has_smtp: bool,
    pub signature: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MailboxDto {
    pub id: String,
    pub account_id: String,
    pub name: String,
    pub role: MailboxRole,
    pub total: u32,
    pub unread: u32,
    pub subscribed: bool,
    pub source_ids: Vec<String>,
}

fn collapse_folders_with_counts(
    folders: Vec<Mailbox>,
    sent_counts: &HashMap<String, (u32, u32)>,
) -> Vec<MailboxDto> {
    let mut logical = Vec::with_capacity(folders.len());
    for folder in folders {
        if folder.role != MailboxRole::Sent {
            logical.push(MailboxDto {
                id: folder.id.clone(),
                account_id: folder.account_id.clone(),
                name: folder.name,
                role: folder.role,
                total: folder.total,
                unread: folder.unread,
                subscribed: folder.subscribed,
                source_ids: vec![folder.id],
            });
            continue;
        }

        if let Some(group) = logical.iter_mut().find(|group: &&mut MailboxDto| {
            group.account_id == folder.account_id && group.role == MailboxRole::Sent
        }) {
            if let Some((total, unread)) = sent_counts.get(&folder.account_id) {
                group.total = *total;
                group.unread = *unread;
            } else {
                group.total += folder.total;
                group.unread += folder.unread;
            }
            group.source_ids.push(folder.id.clone());
            if sent_folder_preference(&folder.name) < sent_folder_preference(&group.name) {
                group.id = folder.id;
                group.name = folder.name;
            }
        } else {
            let (total, unread) = sent_counts
                .get(&folder.account_id)
                .copied()
                .unwrap_or((folder.total, folder.unread));
            logical.push(MailboxDto {
                id: folder.id.clone(),
                account_id: folder.account_id,
                name: folder.name,
                role: MailboxRole::Sent,
                total,
                unread,
                subscribed: folder.subscribed,
                source_ids: vec![folder.id],
            });
        }
    }

    for group in &mut logical {
        if group.role == MailboxRole::Sent {
            group.source_ids.sort();
            if let Some(index) = group.source_ids.iter().position(|id| id == &group.id) {
                group.source_ids.swap(0, index);
            }
        }
    }
    logical
}

fn collapse_folders_for_store(
    store: &origami_core::store::Store,
    folders: Vec<Mailbox>,
) -> CmdResult<Vec<MailboxDto>> {
    let mut source_ids_by_account: HashMap<String, Vec<String>> = HashMap::new();
    for folder in &folders {
        if folder.role == MailboxRole::Sent {
            source_ids_by_account
                .entry(folder.account_id.clone())
                .or_default()
                .push(folder.id.clone());
        }
    }

    let mut sent_counts = HashMap::new();
    for (account_id, source_ids) in source_ids_by_account {
        sent_counts.insert(
            account_id,
            store.logical_envelope_counts(&source_ids).map_err(err)?,
        );
    }
    Ok(collapse_folders_with_counts(folders, &sent_counts))
}

fn sent_folder_preference(name: &str) -> u8 {
    if name.eq_ignore_ascii_case("[gmail]/sent mail") {
        0
    } else if name.eq_ignore_ascii_case("sent") {
        1
    } else {
        2
    }
}

fn folder_sort_key(folder: &MailboxDto) -> (u8, String, String) {
    let role_order = match folder.role {
        MailboxRole::Inbox => 0,
        MailboxRole::Drafts => 1,
        MailboxRole::Sent => 2,
        MailboxRole::Archive => 3,
        MailboxRole::Junk => 4,
        MailboxRole::Trash => 5,
        MailboxRole::Other => 6,
    };
    (role_order, folder.name.clone(), folder.account_id.clone())
}

/// Account DTOs for the configured accounts, creating their store rows on
/// first sight. Shared by `list_accounts` and `remove_account` so the returned
/// list is always the current config view.
fn account_dtos_from_config(
    store: &origami_core::store::Store,
    config: &origami_core::config::Config,
) -> CmdResult<Vec<AccountDto>> {
    let mut out = Vec::new();
    for (id, account) in &config.accounts {
        let db_id = store
            .upsert_account(id, &account.name, &account.email)
            .map_err(err)?;
        out.push(AccountDto {
            id: id.clone(),
            db_id,
            name: account.name.clone(),
            email: account.email.clone(),
            has_imap: account.imap.is_some(),
            has_smtp: account.smtp.is_some(),
            signature: account.signature.clone(),
        });
    }
    Ok(out)
}

#[tauri::command]
pub fn list_accounts(state: State<'_, AppState>) -> CmdResult<Vec<AccountDto>> {
    list_accounts_impl(state.inner())
}

pub fn list_accounts_impl(state: &AppState) -> CmdResult<Vec<AccountDto>> {
    account_dtos_from_config(&state.store, &state.read_config())
}

#[tauri::command]
pub fn list_folders(
    state: State<'_, AppState>,
    account_db_id: Option<String>,
) -> CmdResult<Vec<MailboxDto>> {
    list_folders_impl(state.inner(), account_db_id)
}

pub fn list_folders_impl(
    state: &AppState,
    account_db_id: Option<String>,
) -> CmdResult<Vec<MailboxDto>> {
    match account_db_id {
        Some(id) => {
            collapse_folders_for_store(&state.store, state.store.list_folders(&id).map_err(err)?)
        }
        None => {
            let config = state.read_config();
            let mut all = Vec::new();
            for (config_id, account) in &config.accounts {
                let db_id = state
                    .store
                    .upsert_account(config_id, &account.name, &account.email)
                    .map_err(err)?;
                all.extend(state.store.list_folders(&db_id).map_err(err)?);
            }
            let mut all = collapse_folders_for_store(&state.store, all)?;
            // INBOX first, then role order, then the rest by name.
            all.sort_by_key(folder_sort_key);
            Ok(all)
        }
    }
}

#[tauri::command]
pub async fn create_folder(
    state: State<'_, AppState>,
    account_id: String,
    name: String,
) -> CmdResult<()> {
    create_folder_impl(state.inner(), account_id, name).await
}

pub async fn create_folder_impl(
    state: &AppState,
    account_id: String,
    name: String,
) -> CmdResult<()> {
    let name = name.trim();
    if name.is_empty() {
        return Err("folder name is required".to_string());
    }
    let (_, account) = state.account(Some(&account_id)).map_err(err)?;
    let backend = state.backend(&account_id).await.map_err(err)?;
    backend.create_mailbox(name).await.map_err(err)?;
    let account_db_id = state
        .store
        .upsert_account(&account_id, &account.name, &account.email)
        .map_err(err)?;
    state
        .store
        .upsert_folder(&account_db_id, name, MailboxRole::Other)
        .map_err(err)?;
    Ok(())
}

/// Toggle a folder subscription: local choice persists immediately; the
/// IMAP SUBSCRIBE/UNSUBSCRIBE is best-effort (offline keeps the local state
/// and reports the error).
#[tauri::command]
pub async fn set_folder_subscribed(
    state: State<'_, AppState>,
    folder_id: String,
    subscribed: bool,
) -> CmdResult<()> {
    set_folder_subscribed_impl(state.inner(), folder_id, subscribed).await
}

pub async fn set_folder_subscribed_impl(
    state: &AppState,
    folder_id: String,
    subscribed: bool,
) -> CmdResult<()> {
    let (account_config_id, _account_db_id, mailbox) =
        state.resolve_folder(&folder_id).map_err(err)?;
    state
        .store
        .set_folder_subscribed(&folder_id, subscribed)
        .map_err(err)?;
    if let Ok(backend) = state.backend(&account_config_id).await {
        let result = if subscribed {
            backend.subscribe_mailbox(&mailbox).await
        } else {
            backend.unsubscribe_mailbox(&mailbox).await
        };
        result.map_err(err)?;
    }
    Ok(())
}

#[tauri::command]
pub async fn rename_folder(
    state: State<'_, AppState>,
    folder_id: String,
    name: String,
) -> CmdResult<()> {
    rename_folder_impl(state.inner(), folder_id, name).await
}

pub async fn rename_folder_impl(
    state: &AppState,
    folder_id: String,
    name: String,
) -> CmdResult<()> {
    if state.store.folder_role(&folder_id).map_err(err)? != Some(MailboxRole::Other) {
        return Err("special folders cannot be renamed".to_string());
    }
    let name = name.trim();
    if name.is_empty() {
        return Err("folder name is required".to_string());
    }
    let (account_id, _, mailbox) = state.resolve_folder(&folder_id).map_err(err)?;
    let backend = state.backend(&account_id).await.map_err(err)?;
    backend.rename_mailbox(&mailbox, name).await.map_err(err)?;
    state.store.rename_folder(&folder_id, name).map_err(err)
}

#[tauri::command]
pub async fn delete_folder(state: State<'_, AppState>, folder_id: String) -> CmdResult<()> {
    delete_folder_impl(state.inner(), folder_id).await
}

pub async fn delete_folder_impl(state: &AppState, folder_id: String) -> CmdResult<()> {
    if state.store.folder_role(&folder_id).map_err(err)? != Some(MailboxRole::Other) {
        return Err("special folders cannot be deleted".to_string());
    }
    let (account_id, _, mailbox) = state.resolve_folder(&folder_id).map_err(err)?;
    let backend = state.backend(&account_id).await.map_err(err)?;
    backend.delete_mailbox(&mailbox).await.map_err(err)?;
    state.store.delete_folder(&folder_id).map_err(err)
}

#[tauri::command]
pub async fn list_envelopes(
    state: State<'_, AppState>,
    folder_id: String,
    page: u32,
    page_size: u32,
    unread_only: Option<bool>,
) -> CmdResult<Vec<Envelope>> {
    list_envelopes_impl(state.inner(), folder_id, page, page_size, unread_only).await
}

pub async fn list_envelopes_impl(
    state: &AppState,
    folder_id: String,
    page: u32,
    page_size: u32,
    unread_only: Option<bool>,
) -> CmdResult<Vec<Envelope>> {
    // Sync commands run inline in the IPC handler; a large folder scan must
    // not block the webview/GTK loop.
    let store = state.store.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let source_ids = store.folder_source_ids(&folder_id)?;
        store.list_envelopes_in_folders(&source_ids, page, page_size, unread_only.unwrap_or(false))
    })
    .await
    .map_err(err)?
    .map_err(err)
}

#[tauri::command]
pub async fn get_envelopes_by_ids(
    state: State<'_, AppState>,
    ids: Vec<String>,
) -> CmdResult<Vec<Envelope>> {
    get_envelopes_by_ids_impl(state.inner(), ids).await
}

pub async fn get_envelopes_by_ids_impl(
    state: &AppState,
    ids: Vec<String>,
) -> CmdResult<Vec<Envelope>> {
    let store = state.store.clone();
    tauri::async_runtime::spawn_blocking(move || store.get_envelopes_by_ids(&ids))
        .await
        .map_err(err)?
        .map_err(err)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvelopeCountDto {
    total: u32,
    unread: u32,
}

#[tauri::command]
pub async fn count_envelopes_by_ids(
    state: State<'_, AppState>,
    ids: Vec<String>,
) -> CmdResult<EnvelopeCountDto> {
    count_envelopes_by_ids_impl(state.inner(), ids).await
}

pub async fn count_envelopes_by_ids_impl(
    state: &AppState,
    ids: Vec<String>,
) -> CmdResult<EnvelopeCountDto> {
    let store = state.store.clone();
    let (total, unread) =
        tauri::async_runtime::spawn_blocking(move || store.count_envelopes_by_ids(&ids))
            .await
            .map_err(err)?
            .map_err(err)?;
    Ok(EnvelopeCountDto { total, unread })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyThreadAccountsDto {
    thread_id: String,
    account_db_ids: Vec<String>,
}

#[tauri::command]
pub async fn resolve_legacy_label_threads(
    state: State<'_, AppState>,
    thread_ids: Vec<String>,
) -> CmdResult<Vec<LegacyThreadAccountsDto>> {
    resolve_legacy_label_threads_impl(state.inner(), thread_ids).await
}

pub async fn resolve_legacy_label_threads_impl(
    state: &AppState,
    thread_ids: Vec<String>,
) -> CmdResult<Vec<LegacyThreadAccountsDto>> {
    let store = state.store.clone();
    let rows =
        tauri::async_runtime::spawn_blocking(move || store.thread_account_db_ids(&thread_ids))
            .await
            .map_err(err)?
            .map_err(err)?;
    Ok(rows
        .into_iter()
        .map(|(thread_id, account_db_ids)| LegacyThreadAccountsDto {
            thread_id,
            account_db_ids,
        })
        .collect())
}

#[allow(clippy::too_many_arguments)]
pub async fn list_label_envelopes_impl(
    state: &AppState,
    folder_ids: Vec<String>,
    page: u32,
    page_size: u32,
    unread_only: Option<bool>,
    begin: Option<i64>,
    end: Option<i64>,
    attachments_only: Option<bool>,
    starred_only: Option<bool>,
    read_only: Option<bool>,
    category: Option<String>,
) -> CmdResult<Vec<Envelope>> {
    let store = state.store.clone();
    let filter = origami_core::store::EnvelopeFilter {
        unread_only: unread_only.unwrap_or(false),
        read_only: read_only.unwrap_or(false),
        attachments_only: attachments_only.unwrap_or(false),
        starred_only: starred_only.unwrap_or(false),
        category: category
            .as_deref()
            .and_then(origami_core::store::EnvelopeCategory::from_id),
        begin,
        end,
    };
    tauri::async_runtime::spawn_blocking(move || {
        store.list_envelopes_in_folders_filtered(&folder_ids, page, page_size, filter)
    })
    .await
    .map_err(err)?
    .map_err(err)
}

#[allow(clippy::too_many_arguments)]
pub fn count_label_envelopes_impl(
    state: &AppState,
    folder_ids: Vec<String>,
    begin: Option<i64>,
    end: Option<i64>,
    unread_only: Option<bool>,
    attachments_only: Option<bool>,
    starred_only: Option<bool>,
    read_only: Option<bool>,
    category: Option<String>,
) -> CmdResult<u64> {
    let filter = origami_core::store::EnvelopeFilter {
        unread_only: unread_only.unwrap_or(false),
        read_only: read_only.unwrap_or(false),
        attachments_only: attachments_only.unwrap_or(false),
        starred_only: starred_only.unwrap_or(false),
        category: category
            .as_deref()
            .and_then(origami_core::store::EnvelopeCategory::from_id),
        begin,
        end,
    };
    state
        .store
        .count_envelopes_in_folders_filtered(&folder_ids, filter)
        .map_err(err)
}

pub fn category_counts_impl(
    state: &AppState,
    folder_ids: Vec<String>,
) -> CmdResult<Vec<(String, u64, u64)>> {
    state.store.category_counts(&folder_ids).map_err(err)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CategoryOverrideEntryDto {
    pub folder_id: String,
    pub server_uid: u32,
    #[serde(default)]
    pub conversation_id: Option<String>,
}

pub fn category_overrides_impl(state: &AppState) -> CmdResult<Vec<(String, String, String)>> {
    state.store.list_category_overrides().map_err(err)
}

pub fn set_category_overrides_impl(
    state: &AppState,
    entries: Vec<CategoryOverrideEntryDto>,
    category: String,
) -> CmdResult<u64> {
    let category = origami_core::store::EnvelopeCategory::from_id(&category)
        .ok_or_else(|| format!("unknown category `{category}`"))?;
    let entries: Vec<(String, u32, Option<String>)> = entries
        .into_iter()
        .map(|entry| (entry.folder_id, entry.server_uid, entry.conversation_id))
        .collect();
    state
        .store
        .set_category_overrides(&entries, category)
        .map_err(err)
}

pub fn replace_category_overrides_impl(
    state: &AppState,
    rows: Vec<(String, String, String)>,
) -> CmdResult<u64> {
    state.store.replace_category_overrides(&rows).map_err(err)
}

pub fn delete_category_override_impl(
    state: &AppState,
    scope: String,
    key: String,
) -> CmdResult<u64> {
    state
        .store
        .delete_category_override(&scope, &key)
        .map_err(err)
}

pub fn clear_category_overrides_impl(state: &AppState) -> CmdResult<u64> {
    state.store.clear_category_overrides().map_err(err)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountDateCountDto {
    pub account_db_id: String,
    pub email: String,
    pub count: u64,
}

pub fn mail_date_counts_impl(
    state: &AppState,
    begin: i64,
    end: i64,
    unread_only: Option<bool>,
) -> CmdResult<Vec<AccountDateCountDto>> {
    let rows = state
        .store
        .mail_date_counts(begin, end, unread_only.unwrap_or(false))
        .map_err(err)?;
    Ok(rows
        .into_iter()
        .map(|(account_db_id, email, count)| AccountDateCountDto {
            account_db_id,
            email,
            count,
        })
        .collect())
}

#[tauri::command]
pub async fn list_unified_inbox(
    state: State<'_, AppState>,
    page: u32,
    page_size: u32,
    unread_only: Option<bool>,
) -> CmdResult<Vec<Envelope>> {
    list_unified_inbox_impl(state.inner(), page, page_size, unread_only).await
}

pub async fn list_unified_inbox_impl(
    state: &AppState,
    page: u32,
    page_size: u32,
    unread_only: Option<bool>,
) -> CmdResult<Vec<Envelope>> {
    let store = state.store.clone();
    tauri::async_runtime::spawn_blocking(move || {
        store.list_unified_inbox(page, page_size, unread_only.unwrap_or(false))
    })
    .await
    .map_err(err)?
    .map_err(err)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageDto {
    pub envelope: Envelope,
    pub text: Option<String>,
    pub html: Option<String>,
    pub headers: MessageHeaders,
    pub attachments: Vec<AttachmentMeta>,
    pub parts: Vec<MimePart>,
    pub parse_warnings: Vec<String>,
    pub verification_code: Option<VerificationCode>,
}

fn message_dto(
    state: &AppState,
    folder_id: &str,
    server_uid: u32,
    parsed: ParsedMessage,
) -> CmdResult<MessageDto> {
    let envelope = state
        .store
        .get_envelope(folder_id, server_uid)
        .map_err(err)?
        .ok_or("envelope not found")?;
    let verification_code =
        extract_verification_code(parsed.text.as_deref(), parsed.html.as_deref());
    Ok(MessageDto {
        envelope,
        text: parsed.text,
        html: parsed.html,
        headers: parsed.headers,
        attachments: parsed.attachments,
        parts: parsed.parts,
        parse_warnings: parsed.parse_warnings,
        verification_code,
    })
}

/// Drop one physical source's entry from the display LRU (message gone or
/// moved locally).
fn invalidate_display_lru(state: &AppState, folder_id: &str, server_uid: u32) {
    state
        .display_lru
        .lock()
        .unwrap()
        .remove(&display_key(folder_id, server_uid));
}

/// One physical folder/UID source for a logical message.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageSource {
    pub mailbox_id: String,
    pub server_uid: u32,
}

/// Local cache lookup for one physical source: DisplayLru first, then the
/// SQLite parsed cache (warming the LRU on a hit).
fn local_parsed_message(
    lru: &std::sync::Mutex<crate::display_lru::DisplayLru>,
    store: &origami_core::store::Store,
    folder_id: &str,
    server_uid: u32,
) -> origami_core::Result<Option<ParsedMessage>> {
    let key = display_key(folder_id, server_uid);
    let mut lru = lru.lock().unwrap();
    parsed_with_cache(&mut lru, &key, || {
        store.parsed_message_for_logical_message(folder_id, server_uid)
    })
}

/// First source order hit in the DisplayLru tier.
fn find_lru_source(
    lru: &std::sync::Mutex<crate::display_lru::DisplayLru>,
    sources: &[MessageSource],
) -> Option<(usize, ParsedMessage)> {
    let mut lru = lru.lock().unwrap();
    for (index, source) in sources.iter().enumerate() {
        if let Some(parsed) = lru.get(&display_key(&source.mailbox_id, source.server_uid)) {
            return Some((index, parsed));
        }
    }
    None
}

/// First source order hit in the SQLite parsed-cache tier, warming the LRU
/// for the source that supplied the body.
fn find_sqlite_source(
    lru: &std::sync::Mutex<crate::display_lru::DisplayLru>,
    store: &origami_core::store::Store,
    sources: &[MessageSource],
) -> Option<(usize, ParsedMessage)> {
    for (index, source) in sources.iter().enumerate() {
        match store.parsed_message_for_logical_message(&source.mailbox_id, source.server_uid) {
            Ok(Some(parsed)) => {
                lru.lock().unwrap().insert(
                    display_key(&source.mailbox_id, source.server_uid),
                    parsed.clone(),
                );
                return Some((index, parsed));
            }
            Ok(None) => {}
            Err(error) => {
                // A missing or unreadable cache row is normal; try the next
                // source (matches the UI's old per-source catch).
                tracing::debug!(
                    folder = %source.mailbox_id,
                    uid = source.server_uid,
                    %error,
                    "local display cache lookup failed for source"
                );
            }
        }
    }
    None
}

/// Resolve a message from this machine only, tier-first: any DisplayLru hit
/// beats any SQLite hit. Returns the first matching source and parsed body.
fn resolve_local_sources(
    lru: &std::sync::Mutex<crate::display_lru::DisplayLru>,
    store: &origami_core::store::Store,
    sources: &[MessageSource],
) -> Option<(usize, ParsedMessage)> {
    find_lru_source(lru, sources).or_else(|| find_sqlite_source(lru, store, sources))
}

/// Try each source in order with `resolve`, returning the first success.
/// Hard errors are remembered so an all-failed open surfaces the last one,
/// matching the UI's previous per-source retry loop.
async fn first_resolved<T, F, Fut>(
    sources: &[MessageSource],
    mut resolve: F,
) -> CmdResult<Option<T>>
where
    F: FnMut(MessageSource) -> Fut,
    Fut: std::future::Future<Output = CmdResult<T>>,
{
    let mut last_error = None;
    for source in sources {
        match resolve(source.clone()).await {
            Ok(value) => return Ok(Some(value)),
            Err(error) => {
                tracing::debug!(
                    folder = %source.mailbox_id,
                    uid = source.server_uid,
                    %error,
                    "message source did not resolve"
                );
                last_error = Some(error);
            }
        }
    }
    match last_error {
        Some(error) => Err(error),
        None => Ok(None),
    }
}

/// Local cache only: never opens IMAP. None means the UI should show a
/// skeleton and call `get_message`.
#[tauri::command]
pub fn get_cached_message(
    state: State<'_, AppState>,
    folder_id: String,
    server_uid: u32,
) -> CmdResult<Option<MessageDto>> {
    get_cached_message_impl(state.inner(), folder_id, server_uid)
}

pub fn get_cached_message_impl(
    state: &AppState,
    folder_id: String,
    server_uid: u32,
) -> CmdResult<Option<MessageDto>> {
    let loaded = local_parsed_message(&state.display_lru, &state.store, &folder_id, server_uid)
        .map_err(err)?;
    let Some(parsed) = loaded else {
        return Ok(None);
    };
    message_dto(state, &folder_id, server_uid, parsed).map(Some)
}

async fn fetch_parsed_via_backend(
    state: &AppState,
    backend: &origami_core::imap::ImapBackend,
    folder_id: &str,
    mailbox: &str,
    server_uid: u32,
) -> CmdResult<ParsedMessage> {
    let full_body = || async {
        let hash = state
            .engine
            .ensure_body(backend, folder_id, mailbox, server_uid)
            .await
            .map_err(err)?;
        let raw = state.engine.blobs().get(&hash).map_err(err)?;
        state
            .engine
            .cache_parsed_message(folder_id, server_uid, &hash, &raw)
            .map_err(err)
    };
    match origami_core::sync::with_network_timeout(
        backend.fetch_display_message(mailbox, server_uid),
    )
    .await
    {
        Ok(display) => match state
            .engine
            .cache_display_message(folder_id, server_uid, &display)
        {
            Ok(parsed) => Ok(parsed),
            Err(_) => full_body().await,
        },
        Err(_) => full_body().await,
    }
}

/// Load one physical source's parsed body: DisplayLru, then SQLite, then the
/// blob store / network path (shared gate so a click joins an in-flight
/// prefetch). Inserts the result into the DisplayLru.
async fn load_parsed_message(
    state: &AppState,
    folder_id: &str,
    server_uid: u32,
) -> CmdResult<ParsedMessage> {
    let key = display_key(folder_id, server_uid);
    let initial_hash = state.store.blob_hash(folder_id, server_uid).map_err(err)?;
    let usable_hash = match initial_hash.as_deref() {
        Some(hash) if state.engine.blobs().contains(hash) => Some(hash.to_string()),
        Some(_) => {
            state
                .store
                .clear_blob_hash(folder_id, server_uid)
                .map_err(err)?;
            None
        }
        None => None,
    };
    if let Some(parsed) = state.display_lru.lock().unwrap().get(&key) {
        return Ok(parsed);
    }

    // Join an in-flight prefetch for the same physical source. The second
    // waiter re-checks the caches after the gate opens.
    let gate = state.display_fetch_gates.acquire(&key);
    let guard = gate.lock().await;
    let loaded: CmdResult<ParsedMessage> = async {
        if let Some(parsed) = state.display_lru.lock().unwrap().get(&key) {
            return Ok(parsed);
        }
        if let Some(parsed) = state
            .store
            .parsed_message_for_logical_message(folder_id, server_uid)
            .map_err(err)?
        {
            return Ok(parsed);
        }

        let (account_config_id, _account_db_id, mailbox) =
            state.resolve_folder(folder_id).map_err(err)?;
        match usable_hash {
            Some(hash) => {
                let raw = state.engine.blobs().get(&hash).map_err(err)?;
                state
                    .engine
                    .cache_parsed_message(folder_id, server_uid, &hash, &raw)
                    .map_err(err)
            }
            None => {
                let mut attempt = 0;
                loop {
                    let backend = state.backend(&account_config_id).await.map_err(err)?;
                    match fetch_parsed_via_backend(
                        state,
                        &backend,
                        folder_id,
                        &mailbox,
                        server_uid,
                    )
                    .await
                    {
                        Ok(parsed) => break Ok(parsed),
                        // A pooled session can be stale after idling; drop the
                        // cache and retry once on a fresh connection.
                        Err(error) if attempt == 0 => {
                            tracing::debug!(account = %account_config_id, %error, "retrying message fetch on a fresh IMAP session");
                            state.reset_backend(&account_config_id);
                            attempt += 1;
                        }
                        Err(error) => break Err(error),
                    }
                }
            }
        }
    }
    .await;
    drop(guard);
    state.display_fetch_gates.release(&key, &gate);

    let parsed = loaded?;
    state
        .display_lru
        .lock()
        .unwrap()
        .insert(key, parsed.clone());
    Ok(parsed)
}

/// Fetch normalized display data (or fall back to a full body) for display.
#[tauri::command]
pub async fn get_message(
    state: State<'_, AppState>,
    folder_id: String,
    server_uid: u32,
) -> CmdResult<MessageDto> {
    get_message_impl(state.inner(), folder_id, server_uid).await
}

pub async fn get_message_impl(
    state: &AppState,
    folder_id: String,
    server_uid: u32,
) -> CmdResult<MessageDto> {
    let parsed = load_parsed_message(state, &folder_id, server_uid).await?;
    message_dto(state, &folder_id, server_uid, parsed)
}

/// One-hop open for a logical message: resolve every physical source in Rust
/// (DisplayLru across sources, then SQLite across sources, then the existing
/// network path per source). `sources` must already be in preference order.
#[tauri::command]
pub async fn get_message_any(
    state: State<'_, AppState>,
    sources: Vec<MessageSource>,
) -> CmdResult<Option<MessageDto>> {
    get_message_any_impl(state.inner(), sources).await
}

pub async fn get_message_any_impl(
    state: &AppState,
    sources: Vec<MessageSource>,
) -> CmdResult<Option<MessageDto>> {
    if let Some((index, parsed)) = resolve_local_sources(&state.display_lru, &state.store, &sources)
    {
        let source = &sources[index];
        match message_dto(state, &source.mailbox_id, source.server_uid, parsed) {
            Ok(dto) => return Ok(Some(dto)),
            Err(error) => {
                tracing::debug!(
                    folder = %source.mailbox_id,
                    uid = source.server_uid,
                    %error,
                    "local message source has no envelope"
                );
            }
        }
    }

    let app = state;
    first_resolved(&sources, move |source| async move {
        let parsed = load_parsed_message(app, &source.mailbox_id, source.server_uid).await?;
        message_dto(app, &source.mailbox_id, source.server_uid, parsed)
    })
    .await
}

/// Base64 bytes of the full RFC 822 message, for forward-as-attachment.
#[tauri::command]
pub async fn get_message_raw(
    state: State<'_, AppState>,
    folder_id: String,
    server_uid: u32,
) -> CmdResult<String> {
    let (_hash, raw) = raw_message(&state, &folder_id, server_uid).await?;
    use base64::Engine;
    Ok(base64::engine::general_purpose::STANDARD.encode(raw))
}

/// Raw RFC 822 bytes plus the blob hash, fetching the body once when needed.
async fn raw_message(
    state: &AppState,
    folder_id: &str,
    server_uid: u32,
) -> CmdResult<(String, Vec<u8>)> {
    let (account_config_id, _account_db_id, mailbox) =
        state.resolve_folder(folder_id).map_err(err)?;
    let hash = match state.store.blob_hash(folder_id, server_uid).map_err(err)? {
        Some(hash) if state.engine.blobs().contains(&hash) => hash,
        _ => {
            let backend = state.backend(&account_config_id).await.map_err(err)?;
            state
                .engine
                .ensure_body(&backend, folder_id, &mailbox, server_uid)
                .await
                .map_err(err)?
        }
    };
    let raw = state.engine.blobs().get(&hash).map_err(err)?;
    Ok((hash, raw))
}

/// Adopt a draft stored in the account's Drafts mailbox as a composer row.
/// Re-adopting the same server message returns the existing local row so the
/// UI can reopen its tab instead of creating a duplicate.
#[tauri::command]
pub async fn adopt_server_draft(
    state: State<'_, AppState>,
    folder_id: String,
    server_uid: u32,
) -> CmdResult<SavedComposerDraftDto> {
    adopt_server_draft_impl(state.inner(), folder_id, server_uid).await
}

pub async fn adopt_server_draft_impl(
    state: &AppState,
    folder_id: String,
    server_uid: u32,
) -> CmdResult<SavedComposerDraftDto> {
    let (account_config_id, account_db_id, mailbox) =
        state.resolve_folder(&folder_id).map_err(err)?;
    if let Some((id, json)) = state
        .store
        .draft_by_remote(&account_config_id, &mailbox, server_uid)
        .map_err(err)?
    {
        return Ok(SavedComposerDraftDto {
            id,
            draft: serde_json::from_str(&json).map_err(err)?,
        });
    }

    let envelope = state
        .store
        .get_envelope(&folder_id, server_uid)
        .map_err(err)?
        .ok_or("message not found")?;
    let draft_folder = state
        .store
        .list_folders(&account_db_id)
        .map_err(err)?
        .into_iter()
        .find(|folder| folder.id == folder_id)
        .is_some_and(|folder| folder.role == MailboxRole::Drafts);
    if !draft_folder && !envelope.flags.contains(&Flag::Draft) {
        return Err("message is not a draft".into());
    }

    let (hash, raw) = raw_message(state, &folder_id, server_uid).await?;
    let parsed = state
        .engine
        .cache_parsed_message(&folder_id, server_uid, &hash, &raw)
        .map_err(err)?;
    let adopted = origami_core::compose::adopt_from_message(
        &raw,
        &parsed,
        envelope
            .to
            .iter()
            .map(|address| address.addr.clone())
            .collect(),
        envelope.subject.clone(),
    );
    let draft = serde_json::json!({
        "accountId": account_config_id,
        "draft": {
            "to": adopted.to.join(", "),
            "cc": adopted.cc.join(", "),
            "bcc": adopted.bcc.join(", "),
            "subject": adopted.subject,
            "html": adopted.body,
            "composeMode": if adopted.plain { "plain" } else { "rich" },
        },
        "attachments": adopted
            .attachments
            .iter()
            .map(|attachment| serde_json::json!({
                "name": attachment.name,
                "mime": attachment.mime,
                "size": attachment.size,
                "dataBase64": attachment.data_base64,
            }))
            .collect::<Vec<_>>(),
        "threading": {
            "inReplyTo": adopted.in_reply_to,
            "references": adopted.references,
        },
    });
    let id = uuid::Uuid::now_v7().to_string();
    let draft_json = draft.to_string();
    state.store.save_draft(&id, &draft_json).map_err(err)?;
    let remote_hash = origami_core::blob::hex_sha256(draft_json.as_bytes());
    let uid_validity = state
        .store
        .sync_state(&folder_id)
        .map_err(err)?
        .and_then(|sync| (sync.uid_validity > 0).then_some(sync.uid_validity));
    let link = state.store.set_draft_remote(
        &id,
        &account_config_id,
        &mailbox,
        server_uid,
        Some(&remote_hash),
        uid_validity,
    );
    if let Err(link_error) = link {
        // A concurrent adoption may have linked the same server draft first
        // (the unique index rejects ours). Drop the row we inserted and
        // return the winning composer row.
        let _ = state.store.delete_draft(&id);
        if let Some((existing_id, json)) = state
            .store
            .draft_by_remote(&account_config_id, &mailbox, server_uid)
            .map_err(err)?
        {
            return Ok(SavedComposerDraftDto {
                id: existing_id,
                draft: serde_json::from_str(&json).map_err(err)?,
            });
        }
        return Err(err(link_error));
    }
    Ok(SavedComposerDraftDto { id, draft })
}

struct LoadedAttachment {
    name: String,
    mime: String,
    bytes: Vec<u8>,
}

/// The message the reader is showing. That can live in the display LRU, or
/// only on another physical copy of the same mail, without a cache row for
/// this folder and UID.
fn opened_parsed_message(
    lru: &mut crate::display_lru::DisplayLru,
    store: &origami_core::store::Store,
    folder_id: &str,
    server_uid: u32,
) -> CmdResult<ParsedMessage> {
    let key = display_key(folder_id, server_uid);
    if let Some(parsed) = lru.get(&key) {
        return Ok(parsed);
    }
    store
        .parsed_message_for_logical_message(folder_id, server_uid)
        .map_err(err)?
        .ok_or_else(|| "message not opened yet".to_string())
}

async fn load_attachment(
    state: &AppState,
    folder_id: &str,
    server_uid: u32,
    index: usize,
) -> CmdResult<LoadedAttachment> {
    let (account_config_id, _account_db_id, mailbox) =
        state.resolve_folder(folder_id).map_err(err)?;
    let parsed = {
        let mut lru = state.display_lru.lock().unwrap();
        opened_parsed_message(&mut lru, &state.store, folder_id, server_uid)?
    };
    let attachment = parsed
        .attachments
        .iter()
        .find(|item| item.index == index)
        .ok_or("attachment not found")?;
    let part_path = attachment.part_path.clone();
    let attachment_index = attachment.index;
    let name = attachment
        .name
        .clone()
        .unwrap_or_else(|| format!("attachment-{attachment_index}"));
    let mime = attachment.mime.clone();
    let bytes = match state.store.blob_hash(folder_id, server_uid).map_err(err)? {
        Some(hash) if state.engine.blobs().contains(&hash) => {
            let raw = state.engine.blobs().get(&hash).map_err(err)?;
            origami_core::message::attachment_bytes_at_path(&raw, &part_path)
                .or_else(|| origami_core::message::attachment_bytes(&raw, attachment_index))
                .ok_or("attachment not found")?
        }
        stale => {
            if stale.is_some() {
                state
                    .store
                    .clear_blob_hash(folder_id, server_uid)
                    .map_err(err)?;
            }
            let backend = state.backend(&account_config_id).await.map_err(err)?;
            origami_core::sync::with_network_timeout(
                backend.fetch_attachment_section(&mailbox, server_uid, &part_path),
            )
            .await
            .map_err(err)?
        }
    };
    Ok(LoadedAttachment { name, mime, bytes })
}

fn extension_for_mime(mime: &str) -> Option<&'static str> {
    match mime.split(';').next()?.trim().to_ascii_lowercase().as_str() {
        "application/pdf" => Some("pdf"),
        "image/png" => Some("png"),
        "image/jpeg" | "image/jpg" => Some("jpg"),
        "image/gif" => Some("gif"),
        "image/webp" => Some("webp"),
        "image/svg+xml" => Some("svg"),
        "text/plain" => Some("txt"),
        "text/csv" => Some("csv"),
        "text/html" => Some("html"),
        "message/rfc822" => Some("eml"),
        "application/zip" => Some("zip"),
        "application/json" => Some("json"),
        _ => None,
    }
}

/// A single path segment. Directory pieces in the MIME filename are dropped
/// so an attachment named `../../etc/passwd` cannot leave the cache directory.
fn safe_attachment_file_name(raw_name: &str, mime: &str, index: usize) -> String {
    let base = Path::new(raw_name)
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("");
    let cleaned: String = base
        .chars()
        .filter(|ch| !ch.is_control() && *ch != '/' && *ch != '\\')
        .take(120)
        .collect();
    let cleaned = cleaned.trim().trim_matches('.').trim();
    let mut name = if cleaned.is_empty() {
        format!("attachment-{index}")
    } else {
        cleaned.to_string()
    };
    let has_extension = Path::new(&name)
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| !ext.is_empty());
    if !has_extension {
        if let Some(ext) = extension_for_mime(mime) {
            name = format!("{name}.{ext}");
        }
    }
    name
}

fn unique_child_dir(root: &Path) -> std::io::Result<PathBuf> {
    static NONCE: AtomicU64 = AtomicU64::new(1);
    for _ in 0..100 {
        let nonce = NONCE.fetch_add(1, Ordering::Relaxed);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or(0);
        let dir = root.join(format!("{nanos:x}-{nonce:x}"));
        match std::fs::create_dir(&dir) {
            Ok(()) => return Ok(dir),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        }
    }
    Err(std::io::Error::other(
        "could not create attachment directory",
    ))
}

fn write_attachment_file(
    root: &Path,
    raw_name: &str,
    mime: &str,
    index: usize,
    bytes: &[u8],
) -> std::io::Result<PathBuf> {
    std::fs::create_dir_all(root)?;
    let root = root.canonicalize()?;
    let dir = unique_child_dir(&root)?;
    let name = safe_attachment_file_name(raw_name, mime, index);
    let path = dir.join(&name);
    if path.parent() != Some(dir.as_path()) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "attachment name escaped cache directory",
        ));
    }
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)?;
    file.write_all(bytes)?;
    let written = path.canonicalize()?;
    if !written.starts_with(&root) {
        let _ = std::fs::remove_file(&path);
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "attachment path escaped cache directory",
        ));
    }
    Ok(written)
}

/// Decoded bytes of one attachment (base64 for IPC transport).
#[tauri::command]
pub async fn get_attachment(
    state: State<'_, AppState>,
    folder_id: String,
    server_uid: u32,
    index: usize,
) -> CmdResult<String> {
    get_attachment_impl(state.inner(), folder_id, server_uid, index).await
}

pub async fn get_attachment_impl(
    state: &AppState,
    folder_id: String,
    server_uid: u32,
    index: usize,
) -> CmdResult<String> {
    use base64::Engine;
    let loaded = load_attachment(state, &folder_id, server_uid, index).await?;
    Ok(base64::engine::general_purpose::STANDARD.encode(loaded.bytes))
}

/// Write one attachment under the app cache and open it with the system handler.
#[tauri::command]
pub async fn open_attachment(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    folder_id: String,
    server_uid: u32,
    index: usize,
) -> CmdResult<()> {
    let loaded = load_attachment(state.inner(), &folder_id, server_uid, index).await?;
    let root = app.path().app_cache_dir().map_err(err)?.join("attachments");
    let path = write_attachment_file(&root, &loaded.name, &loaded.mime, index, &loaded.bytes)
        .map_err(err)?;
    open::that_detached(&path).map_err(err)
}

/// Hand a validated external link to the system handler.
#[tauri::command]
pub fn open_external_url(url: String) -> CmdResult<()> {
    let parsed = url::Url::parse(&url).map_err(err)?;
    if !matches!(parsed.scheme(), "http" | "https" | "mailto") {
        return Err(format!("Unsupported link type: {}", parsed.scheme()));
    }
    open::that_detached(parsed.as_str()).map_err(err)
}

/// Replace a message's flags; immediate when online, queued otherwise.
#[tauri::command]
pub async fn store_flags(
    state: State<'_, AppState>,
    folder_id: String,
    server_uid: u32,
    flags: Vec<Flag>,
) -> CmdResult<()> {
    store_flags_impl(state.inner(), folder_id, server_uid, flags).await
}

pub async fn store_flags_impl(
    state: &AppState,
    folder_id: String,
    server_uid: u32,
    flags: Vec<Flag>,
) -> CmdResult<()> {
    let (account_config_id, account_db_id, mailbox) =
        state.resolve_folder(&folder_id).map_err(err)?;

    if let Ok(backend) = state.backend(&account_config_id).await {
        if backend
            .store_flags(&mailbox, server_uid, &flags)
            .await
            .is_ok()
        {
            state
                .store
                .update_flags(&folder_id, server_uid, &flags)
                .map_err(err)?;
            return Ok(());
        }
    }

    state
        .engine
        .queue_store_flags(&account_db_id, &folder_id, &mailbox, server_uid, &flags)
        .map_err(err)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlagUpdateDto {
    server_uid: u32,
    flags: Vec<Flag>,
}

/// Apply a same-folder flag intent with one network store, then mirror the
/// resulting flag sets locally. Retryable failures are queued individually.
#[tauri::command]
pub async fn store_flags_batch(
    state: State<'_, AppState>,
    folder_id: String,
    flag: Flag,
    enabled: bool,
    updates: Vec<FlagUpdateDto>,
) -> CmdResult<()> {
    let (account_config_id, account_db_id, mailbox) =
        state.resolve_folder(&folder_id).map_err(err)?;
    let batch: Vec<(u32, Vec<Flag>)> = updates
        .into_iter()
        .map(|update| (update.server_uid, update.flags))
        .collect();
    if batch.is_empty() {
        return Ok(());
    }

    if let Ok(backend) = state.backend(&account_config_id).await {
        let server_uids: Vec<u32> = batch.iter().map(|(server_uid, _)| *server_uid).collect();
        if backend
            .store_flag_batch(&mailbox, &server_uids, flag, enabled)
            .await
            .is_ok()
        {
            state
                .store
                .update_flags_batch(&folder_id, &batch)
                .map_err(err)?;
            return Ok(());
        }
    }

    for (server_uid, flags) in &batch {
        state
            .engine
            .queue_store_flags(&account_db_id, &folder_id, &mailbox, *server_uid, flags)
            .map_err(err)?;
    }
    Ok(())
}

/// Mark every locally-known unread message in a folder `\Seen`: one
/// mailbox-wide IMAP `STORE 1:*` per physical source, covering messages this
/// device has not cached. Retryable failures fall back to batched outbox
/// replays, matching [`store_flags_batch`].
#[tauri::command]
pub async fn mark_folder_read(state: State<'_, AppState>, folder_id: String) -> CmdResult<u32> {
    let (account_config_id, account_db_id, _) = state.resolve_folder(&folder_id).map_err(err)?;
    let sources = state.store.folder_source_ids(&folder_id).map_err(err)?;
    let backend = state.backend(&account_config_id).await.ok();
    let mut marked = 0u32;

    for source_id in sources {
        let Some((_, mailbox)) = state
            .store
            .folder_account_and_name(&source_id)
            .map_err(err)?
        else {
            continue;
        };
        let unseen = state.store.unseen_flags(&source_id).map_err(err)?;
        if unseen.is_empty() {
            continue;
        }
        let seen: Vec<(u32, Vec<Flag>)> = unseen
            .into_iter()
            .map(|(server_uid, mut flags)| {
                if !flags.contains(&Flag::Seen) {
                    flags.push(Flag::Seen);
                }
                (server_uid, flags)
            })
            .collect();

        if let Some(backend) = &backend {
            if backend
                .store_flag_all(&mailbox, Flag::Seen, true)
                .await
                .is_ok()
            {
                state
                    .store
                    .update_flags_batch(&source_id, &seen)
                    .map_err(err)?;
                marked += seen.len() as u32;
                continue;
            }
        }

        state
            .engine
            .queue_store_flags_batch(&account_db_id, &source_id, &mailbox, &seen)
            .map_err(err)?;
        marked += seen.len() as u32;
    }
    Ok(marked)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeywordUpdateDto {
    server_uid: u32,
    flags: Vec<Flag>,
    keywords: Vec<String>,
}

/// Replace message keywords while preserving the supplied system flags.
#[tauri::command]
pub async fn store_keywords_batch(
    state: State<'_, AppState>,
    folder_id: String,
    updates: Vec<KeywordUpdateDto>,
) -> CmdResult<()> {
    let (account_config_id, account_db_id, mailbox) =
        state.resolve_folder(&folder_id).map_err(err)?;
    if let Some(invalid) = updates
        .iter()
        .flat_map(|update| update.keywords.iter())
        .find(|keyword| !origami_core::rules::is_valid_imap_keyword(keyword))
    {
        return Err(format!(
            "invalid tag `{invalid}`: tags may only use ASCII letters, numbers, and punctuation without spaces, parentheses, {{, }}, %, *, ], quotes, or backslashes"
        ));
    }
    let backend = state.backend(&account_config_id).await.ok();
    let mut local_flags: Vec<(u32, Vec<Flag>)> = Vec::new();
    let mut local_keywords: Vec<(u32, Vec<String>)> = Vec::new();

    for update in updates {
        let stored = if let Some(backend) = &backend {
            backend
                .store_flags_and_keywords(
                    &mailbox,
                    update.server_uid,
                    &update.flags,
                    Some(&update.keywords),
                )
                .await
                .is_ok()
        } else {
            false
        };
        if stored {
            local_flags.push((update.server_uid, update.flags));
            local_keywords.push((update.server_uid, update.keywords));
        } else {
            state
                .engine
                .queue_store_keywords(
                    &account_db_id,
                    &folder_id,
                    &mailbox,
                    update.server_uid,
                    &update.flags,
                    &update.keywords,
                )
                .map_err(err)?;
        }
    }
    if !local_flags.is_empty() {
        state
            .store
            .update_flags_batch(&folder_id, &local_flags)
            .map_err(err)?;
        state
            .store
            .update_keywords_batch(&folder_id, &local_keywords)
            .map_err(err)?;
    }
    Ok(())
}

/// Move a same-folder UID batch and remove the source rows optimistically.
/// Network failures are persisted in the outbox for replay.
fn same_moved_message(left: &Envelope, right: &Envelope) -> bool {
    let normalize_id = |value: Option<&str>| {
        value
            .map(|id| id.trim().trim_matches(['<', '>']).to_ascii_lowercase())
            .filter(|id| !id.is_empty())
    };
    match (
        normalize_id(left.message_id.as_deref()),
        normalize_id(right.message_id.as_deref()),
    ) {
        (Some(left_id), Some(right_id)) => {
            left_id == right_id && left.subject == right.subject && left.size == right.size
        }
        _ => {
            left.subject == right.subject
                && left.date == right.date
                && left.size == right.size
                && left.from.len() == right.from.len()
                && left
                    .from
                    .iter()
                    .zip(&right.from)
                    .all(|(a, b)| a.addr.eq_ignore_ascii_case(&b.addr))
        }
    }
}

#[tauri::command]
pub async fn move_messages(
    state: State<'_, AppState>,
    folder_id: String,
    destination_folder_id: String,
    server_uids: Vec<u32>,
) -> CmdResult<Vec<(u32, u32)>> {
    move_messages_impl(state.inner(), folder_id, destination_folder_id, server_uids).await
}

pub async fn move_messages_impl(
    state: &AppState,
    folder_id: String,
    destination_folder_id: String,
    server_uids: Vec<u32>,
) -> CmdResult<Vec<(u32, u32)>> {
    let (account_config_id, account_db_id, source_mailbox) =
        state.resolve_folder(&folder_id).map_err(err)?;
    let (destination_account_id, _, destination_mailbox) =
        state.resolve_folder(&destination_folder_id).map_err(err)?;
    if destination_account_id != account_config_id {
        return Err("messages cannot be moved between accounts".to_string());
    }

    let source_envelopes: Vec<(u32, Envelope)> = server_uids
        .iter()
        .filter_map(|uid| {
            state
                .store
                .get_envelope(&folder_id, *uid)
                .ok()
                .flatten()
                .map(|envelope| (*uid, envelope))
        })
        .collect();
    let (moved, moved_uids) = if let Ok(backend) = state.backend(&account_config_id).await {
        match backend
            .move_messages(&source_mailbox, &destination_mailbox, &server_uids)
            .await
        {
            Ok(mut moved_uids) => {
                // Servers without UIDPLUS omit COPYUID; match the moved
                // messages in the destination so undo can still address them.
                if moved_uids.is_empty() && !source_envelopes.is_empty() {
                    if let Ok(destinations) =
                        backend.list_envelopes(&destination_mailbox, 1, 200).await
                    {
                        let mut used = HashSet::new();
                        for (old_uid, source) in &source_envelopes {
                            if let Some(destination) = destinations.iter().find(|candidate| {
                                candidate.server_uid.is_some_and(|uid| !used.contains(&uid))
                                    && same_moved_message(source, candidate)
                            }) {
                                if let Some(new_uid) = destination.server_uid {
                                    used.insert(new_uid);
                                    moved_uids.push((*old_uid, new_uid));
                                }
                            }
                        }
                    }
                }
                (true, moved_uids)
            }
            Err(_) => (false, Vec::new()),
        }
    } else {
        (false, Vec::new())
    };
    if !moved {
        state
            .engine
            .queue_move_messages(
                &account_db_id,
                &source_mailbox,
                &destination_mailbox,
                &server_uids,
            )
            .map_err(err)?;
    }
    state
        .store
        .delete_messages_by_uids(&folder_id, &server_uids)
        .map_err(err)?;
    for uid in server_uids {
        invalidate_display_lru(state, &folder_id, uid);
    }
    Ok(moved_uids)
}

/// Permanently delete and expunge a same-folder UID batch. Offline
/// requests are persisted before local rows are removed.
#[tauri::command]
pub async fn delete_messages(
    state: State<'_, AppState>,
    folder_id: String,
    server_uids: Vec<u32>,
) -> CmdResult<()> {
    delete_messages_impl(state.inner(), folder_id, server_uids).await
}

pub async fn delete_messages_impl(
    state: &AppState,
    folder_id: String,
    server_uids: Vec<u32>,
) -> CmdResult<()> {
    let (account_config_id, account_db_id, mailbox) =
        state.resolve_folder(&folder_id).map_err(err)?;
    // Deleting a server draft also clears its linked local composer row; an
    // open composer tab re-saves it if the user is still editing.
    for uid in &server_uids {
        if let Ok(Some((draft_id, _))) =
            state
                .store
                .draft_by_remote(&account_config_id, &mailbox, *uid)
        {
            let _ = state.store.delete_draft(&draft_id);
        }
    }
    let deleted = if let Ok(backend) = state.backend(&account_config_id).await {
        backend
            .delete_messages(&mailbox, &server_uids)
            .await
            .is_ok()
    } else {
        false
    };
    if !deleted {
        state
            .engine
            .queue_delete_messages(&account_db_id, &mailbox, &server_uids)
            .map_err(err)?;
    }
    state
        .store
        .delete_messages_by_uids(&folder_id, &server_uids)
        .map_err(err)?;
    for uid in server_uids {
        invalidate_display_lru(state, &folder_id, uid);
    }
    Ok(())
}

/// Expunge every message in the Trash folder and clear its local rows.
/// Returns the number of cached messages removed.
#[tauri::command]
pub async fn empty_trash(state: State<'_, AppState>, folder_id: String) -> CmdResult<u32> {
    let (account_config_id, account_db_id, mailbox) =
        state.resolve_folder(&folder_id).map_err(err)?;
    let folder = state
        .store
        .list_folders(&account_db_id)
        .map_err(err)?
        .into_iter()
        .find(|folder| folder.id == folder_id)
        .ok_or("folder not found")?;
    if folder.role != MailboxRole::Trash {
        return Err("only the Trash folder can be emptied".to_string());
    }

    let uids = state.store.message_uids(&folder_id).map_err(err)?;
    let emptied = if let Ok(backend) = state.backend(&account_config_id).await {
        backend.empty_mailbox(&mailbox).await.is_ok()
    } else {
        false
    };
    if let Some(OutboxOp::DeleteMessages {
        mailbox,
        server_uids,
    }) = empty_trash_fallback(emptied, &mailbox, &uids)
    {
        // Queue the exact snapshot, never a mailbox-wide EmptyMailbox: a
        // mailbox-wide expunge at replay time would also delete messages
        // trashed on another device after this action.
        state
            .engine
            .queue_delete_messages(&account_db_id, &mailbox, &server_uids)
            .map_err(err)?;
    }
    for uid in &uids {
        invalidate_display_lru(&state, &folder_id, *uid);
    }
    state
        .store
        .delete_messages_by_uids(&folder_id, &uids)
        .map_err(err)
}

// ------------------------------------------------------------------
// Account management & onboarding
// ------------------------------------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderHintDto {
    pub description: Option<String>,
    pub imap_host: Option<String>,
    pub imap_port: Option<u16>,
    pub smtp_host: Option<String>,
    pub smtp_port: Option<u16>,
    pub auth: String,
    pub oauth_provider: Option<String>,
}

/// Resolve known defaults for an email address domain.
#[tauri::command]
pub fn provider_hints(email: String) -> ProviderHintDto {
    provider_hints_impl(email)
}

pub fn provider_hints_impl(email: String) -> ProviderHintDto {
    let domain = email.rsplit_once('@').map(|(_, d)| d).unwrap_or("");
    let oauth = OAuthProvider::from_domain(&email);
    match provider_hints::for_domain(domain.to_lowercase().as_str()) {
        Some(p) => ProviderHintDto {
            description: Some(p.description.to_string()),
            imap_host: Some(p.imap.0.to_string()),
            imap_port: Some(p.imap.1),
            smtp_host: Some(p.smtp.0.to_string()),
            smtp_port: Some(p.smtp.1),
            auth: match oauth {
                Some(OAuthProvider::Microsoft) => "xoauth2".to_string(),
                _ => "login".to_string(),
            },
            oauth_provider: oauth.map(|p| {
                match p {
                    OAuthProvider::Google => "google",
                    OAuthProvider::Microsoft => "microsoft",
                }
                .to_string()
            }),
        },
        None => ProviderHintDto {
            description: None,
            imap_host: None,
            imap_port: None,
            smtp_host: None,
            smtp_port: None,
            auth: "login".to_string(),
            oauth_provider: oauth.map(|p| {
                match p {
                    OAuthProvider::Google => "google",
                    OAuthProvider::Microsoft => "microsoft",
                }
                .to_string()
            }),
        },
    }
}

/// Launch the OAuth PKCE flow and return tokens.
#[tauri::command]
pub async fn oauth_sign_in(
    app: tauri::AppHandle,
    provider: String,
    client_id: String,
    client_secret: Option<String>,
) -> CmdResult<OAuthTokens> {
    let p = match provider.as_str() {
        "google" => OAuthProvider::Google,
        "microsoft" => OAuthProvider::Microsoft,
        _ => return Err(format!("unknown oauth provider: {provider}")),
    };
    oauth_flow::run_oauth_flow(&app, p, &client_id, client_secret.as_deref())
        .await
        .map_err(err)
}

/// Look up the OAuth client credentials for a provider from the
/// `[oauth]` config section. The frontend calls this before starting a
/// sign-in so credentials never appear in UI code.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OAuthClientConfig {
    pub client_id: String,
    pub client_secret: Option<String>,
}

#[tauri::command]
pub fn oauth_client_id(
    state: State<'_, AppState>,
    provider: String,
) -> CmdResult<OAuthClientConfig> {
    let oauth = &state.read_config().oauth;
    match provider.as_str() {
        "google" => Ok(OAuthClientConfig {
            client_id: oauth
                .google_client_id
                .clone()
                .ok_or_else(|| "no `oauth.google_client_id` in config".to_string())?,
            client_secret: oauth.google_client_secret.clone(),
        }),
        "microsoft" => Ok(OAuthClientConfig {
            client_id: oauth
                .microsoft_client_id
                .clone()
                .ok_or_else(|| "no `oauth.microsoft_client_id` in config".to_string())?,
            client_secret: oauth.microsoft_client_secret.clone(),
        }),
        _ => Err(format!("unknown oauth provider: {provider}")),
    }
}

/// Persist a new account: store secrets in the keyring, append to
/// config TOML, populate the store row immediately so the UI sees it,
/// and return an `AccountDto` for the caller to append to the list
/// (the in-memory `AppState.config` is stale until the next restart).
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn add_account(
    state: State<'_, AppState>,
    account_id: String,
    name: String,
    email: String,
    imap_host: Option<String>,
    imap_port: Option<u16>,
    smtp_host: Option<String>,
    smtp_port: Option<u16>,
    auth: String,
    username: String,
    password: Option<String>,
    oauth_access_token: Option<String>,
    oauth_refresh_token: Option<String>,
    oauth_provider: Option<String>,
) -> CmdResult<AccountDto> {
    add_account_impl(
        state.inner(),
        account_id,
        name,
        email,
        imap_host,
        imap_port,
        smtp_host,
        smtp_port,
        auth,
        username,
        password,
        oauth_access_token,
        oauth_refresh_token,
        oauth_provider,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn add_account_impl(
    state: &AppState,
    account_id: String,
    name: String,
    email: String,
    imap_host: Option<String>,
    imap_port: Option<u16>,
    smtp_host: Option<String>,
    smtp_port: Option<u16>,
    auth: String,
    username: String,
    password: Option<String>,
    oauth_access_token: Option<String>,
    oauth_refresh_token: Option<String>,
    oauth_provider: Option<String>,
) -> CmdResult<AccountDto> {
    let auth_mech = match auth.as_str() {
        "login" => origami_core::config::AuthMechanism::Login,
        "plain" => origami_core::config::AuthMechanism::Plain,
        "xoauth2" => origami_core::config::AuthMechanism::Xoauth2,
        "oauthbearer" => origami_core::config::AuthMechanism::Oauthbearer,
        _ => return Err(format!("unknown auth: {auth}")),
    };
    let is_oauth = matches!(
        auth_mech,
        origami_core::config::AuthMechanism::Xoauth2
            | origami_core::config::AuthMechanism::Oauthbearer
    );
    let oauth_provider = match oauth_provider
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty())
    {
        Some(name) => Some(
            OAuthProvider::from_name(name)
                .ok_or_else(|| format!("unknown OAuth provider: {name}"))?,
        ),
        None if is_oauth => OAuthProvider::from_domain(&email),
        None => None,
    };
    if is_oauth && oauth_provider.is_none() {
        return Err(
            "OAuth provider is required for this custom domain; choose Google or Microsoft".into(),
        );
    }

    // Capture before moves for the DTO we'll return at the end.
    let (has_imap, has_smtp) = (imap_host.is_some(), smtp_host.is_some());
    let (dto_name, dto_email) = (name.clone(), email.clone());

    let imap = imap_host.map(|host| ImapConfig {
        host,
        port: imap_port,
        tls: true,
        starttls: false,
        auth: auth_mech,
        username: username.clone(),
        secret: None, // filled below
    });

    let smtp = smtp_host.map(|host| SmtpConfig {
        host,
        port: smtp_port,
        tls: true,
        starttls: false,
        auth: auth_mech,
        username: username.clone(),
        secret: None,
    });

    // Store the secret in the keyring and reference it in the config.
    let secret_value = if let Some(tok) = oauth_access_token {
        tok
    } else if let Some(pw) = password {
        pw
    } else {
        return Err("password or oauth token required".to_string());
    };

    if imap.is_none() && smtp.is_none() {
        return Err("at least one server (IMAP or SMTP) is required".to_string());
    }

    let imap_probe = imap.as_ref().map(|config| ImapConfig {
        secret: Some(origami_core::config::Secret::Raw {
            raw: secret_value.clone(),
        }),
        ..config.clone()
    });
    if let Some(imap_probe) = imap_probe.as_ref() {
        if let Err(error) = origami_core::imap::ImapBackend::connect(&account_id, imap_probe).await
        {
            let app_password = matches!(
                auth_mech,
                origami_core::config::AuthMechanism::Login
                    | origami_core::config::AuthMechanism::Plain
            ) && email.to_lowercase().rsplit_once('@').is_some_and(
                |(_, domain)| matches!(domain, "gmail.com" | "googlemail.com" | "google.com"),
            );
            return Err(classify_login_error(&error.to_string(), app_password));
        }
    }

    origami_core::config::write_keyring_secret(&account_id, &secret_value).map_err(err)?;
    // Also store the refresh token for OAuth accounts.
    if let Some(refresh) = oauth_refresh_token {
        origami_core::config::write_keyring_secret(&format!("{account_id}-refresh"), &refresh)
            .map_err(err)?;
    }

    let imap_with_secret = imap.map(|mut i| {
        i.secret = Some(origami_core::config::Secret::Keyring {
            entry: account_id.clone(),
        });
        i
    });
    let smtp_with_secret = smtp.map(|mut s| {
        s.secret = Some(origami_core::config::Secret::Keyring {
            entry: account_id.clone(),
        });
        s
    });

    // Clone values for the DTO before they're moved into AccountConfig.
    let mut config = state.read_config();
    let is_default = config.accounts.is_empty();

    let account = AccountConfig {
        name,
        email,
        default: is_default,
        imap: imap_with_secret,
        smtp: smtp_with_secret,
        sieve: None,
        signature: None,
        oauth_provider,
    };

    config.accounts.insert(account_id.clone(), account.clone());
    if let Err(e) = state.save_config(&config) {
        // Roll back the keyring writes above; nothing was persisted.
        let _ = origami_core::config::delete_keyring_secret(&account_id);
        let _ = origami_core::config::delete_keyring_secret(&format!("{account_id}-refresh"));
        return Err(err(e));
    }

    // Insert the account row into the store so the UI's folder/envelope
    // queries work immediately (otherwise they wait for the sync task
    // to start, which races with the UI navigating to the new account).
    let db_id = match state.store.upsert_account(
        &account_id,
        &config.accounts[&account_id].name,
        &config.accounts[&account_id].email,
    ) {
        Ok(id) => id,
        Err(e) => {
            // Roll back partial writes so a failed add leaves no account
            // behind (config entry would otherwise be rematerialized by
            // list_accounts, and keyring secrets would be orphaned).
            let mut config = state.read_config();
            config.accounts.remove(&account_id);
            let _ = state.save_config(&config);
            let _ = origami_core::config::delete_keyring_secret(&account_id);
            let _ = origami_core::config::delete_keyring_secret(&format!("{account_id}-refresh"));
            return Err(err(e));
        }
    };

    let signature = config
        .accounts
        .get(&account_id)
        .and_then(|account| account.signature.clone());
    let dto = AccountDto {
        id: account_id.clone(),
        db_id,
        name: dto_name,
        email: dto_email,
        has_imap,
        has_smtp,
        signature,
    };

    // Start the account's managed sync loop so initial import continues
    // in the background and subsequent new mail is watched.
    let account = config.accounts.get(&account_id).unwrap().clone();
    state.start_account_sync(account_id, account);

    Ok(dto)
}

/// Remove an account: stop its workers, delete its keyring secrets, remove it
/// from the config TOML, purge its local store rows and cached bodies, and
/// return the remaining accounts so the UI can refresh.
#[tauri::command]
pub async fn remove_account(
    state: State<'_, AppState>,
    account_id: String,
) -> CmdResult<Vec<AccountDto>> {
    remove_account_impl(state.inner(), account_id).await
}

pub async fn remove_account_impl(
    state: &AppState,
    account_id: String,
) -> CmdResult<Vec<AccountDto>> {
    // Core-side last-account guard (the UI also refuses, but races/stale
    // lists must not be able to empty the app).
    if state.read_config().accounts.len() <= 1 {
        return Err("cannot remove the last account".to_string());
    }

    // Cancel, abort, and wait for the sync/refresh workers so none can write
    // an account row after the purge (a stopping full sync would otherwise
    // re-create the account through upsert_account).
    state.stop_account_sync_and_wait(&account_id).await;

    // Resolve the app-owned row after the stop, so a row a finishing pass just
    // created is still found. An account that never synced has no row.
    let account_db_id = state.store.account_db_id(&account_id).map_err(err)?;

    // Everything this account cached in memory is now unreachable.
    state.display_lru.lock().unwrap().clear();
    // Global cancel is fine here: queued prefetch for other accounts is
    // cheap to re-request, and in-flight fetches discard stale writes.
    state.engine.prefetch_queue().cancel_all();

    // Wipe keyring secrets for this account.
    let _ = origami_core::config::delete_keyring_secret(&account_id);
    let _ = origami_core::config::delete_keyring_secret(&format!("{account_id}-refresh"));

    // Remove from the config TOML.
    let mut config = state.read_config();
    config.accounts.remove(&account_id);
    state.save_config(&config).map_err(err)?;

    // Purge the local store and orphaned bodies. The config is already saved,
    // so a purge failure is logged rather than reported as a failed removal;
    // the next startup cannot retry it anyway.
    match state
        .engine
        .purge_account(&account_id, account_db_id.as_deref())
        .await
    {
        Ok(removed) => tracing::info!(
            account = %account_id,
            blobs = removed,
            "purged removed account's local data"
        ),
        Err(error) => tracing::warn!(
            account = %account_id,
            %error,
            "cannot purge removed account's local data"
        ),
    }

    // Clear per-account error and return the new list.
    state.clear_account_error(&account_id);
    account_dtos_from_config(&state.store, &config)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountStatusDto {
    state: &'static str,
    error: Option<String>,
    pending_operations: u32,
    failed_operations: u32,
}

// Async so the 5 s status poll runs on the runtime, not the main thread.
#[tauri::command]
pub async fn account_statuses(
    state: State<'_, AppState>,
) -> CmdResult<HashMap<String, AccountStatusDto>> {
    account_statuses_impl(state.inner()).await
}

pub async fn account_statuses_impl(
    state: &AppState,
) -> CmdResult<HashMap<String, AccountStatusDto>> {
    let config = state.read_config();
    let errors = state.account_errors_snapshot();
    let syncing = state.syncing_accounts_snapshot();
    let mut statuses = HashMap::new();
    for (id, account) in &config.accounts {
        // Read-only in the steady state; only a first sighting writes rows.
        let db_id = match state.store.account_db_id(id).map_err(err)? {
            Some(db_id) => db_id,
            None => state
                .store
                .upsert_account(id, &account.name, &account.email)
                .map_err(err)?,
        };
        let error = errors.get(id).cloned();
        let phase = if error.is_some() {
            "error"
        } else if syncing.contains(id) {
            "syncing"
        } else {
            "online"
        };
        statuses.insert(
            id.clone(),
            AccountStatusDto {
                state: phase,
                error,
                pending_operations: state.store.outbox_count(&db_id).map_err(err)?,
                failed_operations: state.store.outbox_failed_count(&db_id).map_err(err)?,
            },
        );
    }
    Ok(statuses)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboxSummaryDto {
    id: i64,
    kind: &'static str,
    detail: String,
    created_at: i64,
    attempts: u32,
    last_error: Option<String>,
    failed_at: Option<i64>,
}

#[tauri::command]
pub fn list_outbox(
    state: State<'_, AppState>,
    account_id: String,
) -> CmdResult<Vec<OutboxSummaryDto>> {
    list_outbox_impl(state.inner(), account_id)
}

pub fn list_outbox_impl(state: &AppState, account_id: String) -> CmdResult<Vec<OutboxSummaryDto>> {
    let (_, account) = state.account(Some(&account_id)).map_err(err)?;
    let account_db_id = state
        .store
        .upsert_account(&account_id, &account.name, &account.email)
        .map_err(err)?;
    let entries = state.store.outbox_list(&account_db_id).map_err(err)?;
    Ok(entries.into_iter().map(summarize_outbox_entry).collect())
}

fn summarize_outbox_entry(entry: OutboxEntry) -> OutboxSummaryDto {
    let (kind, detail) = match entry.op {
        OutboxOp::StoreFlags {
            mailbox,
            server_uid,
            ..
        } => (
            "Message update",
            format!("Update message {server_uid} in {mailbox}"),
        ),
        OutboxOp::MoveMessages {
            source_mailbox,
            destination_mailbox,
            server_uids,
        } => (
            "Move",
            format!(
                "Move {} {} from {source_mailbox} to {destination_mailbox}",
                server_uids.len(),
                if server_uids.len() == 1 {
                    "message"
                } else {
                    "messages"
                }
            ),
        ),
        OutboxOp::DeleteMessages {
            mailbox,
            server_uids,
        } => (
            "Delete",
            format!(
                "Delete {} {} from {mailbox}",
                server_uids.len(),
                if server_uids.len() == 1 {
                    "message"
                } else {
                    "messages"
                }
            ),
        ),
        OutboxOp::SendMessage { .. } => ("Send", "Send a queued message".into()),
        OutboxOp::AppendSent { .. } => ("Sent copy", "Save a copy in Sent".into()),
        OutboxOp::EmptyMailbox { mailbox } => (
            "Empty Trash",
            format!("Permanently delete every message in {mailbox}"),
        ),
    };
    OutboxSummaryDto {
        id: entry.id,
        kind,
        detail,
        created_at: entry.created_at,
        attempts: entry.attempts,
        last_error: entry.last_error,
        failed_at: entry.failed_at,
    }
}

/// Reopen a terminal-failed outbox op for another attempt (user action).
#[tauri::command]
pub fn reopen_outbox_entry(state: State<'_, AppState>, id: i64) -> CmdResult<()> {
    reopen_outbox_entry_impl(state.inner(), id)
}

pub fn reopen_outbox_entry_impl(state: &AppState, id: i64) -> CmdResult<()> {
    state.store.outbox_reopen(id).map_err(err)
}

/// Delete a terminal-failed outbox op (user action); pending ops are kept.
#[tauri::command]
pub fn discard_outbox_entry(state: State<'_, AppState>, id: i64) -> CmdResult<()> {
    discard_outbox_entry_impl(state.inner(), id)
}

pub fn discard_outbox_entry_impl(state: &AppState, id: i64) -> CmdResult<()> {
    state.store.outbox_discard_failed(id).map_err(err)
}

const ATTACHMENT_LIMIT: u64 = 25 * 1024 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DroppedFileDto {
    name: String,
    mime: String,
    size: u64,
    data_base64: String,
}

/// Read a file the user dropped onto the window. Only paths authorized by a
/// native drag-drop event are accepted, and each path is readable once.
#[tauri::command]
pub async fn read_dropped_file(
    state: State<'_, AppState>,
    path: String,
) -> CmdResult<DroppedFileDto> {
    let path = state
        .dropped_paths
        .take(&path)
        .ok_or("file was not dropped by the user")?;
    let metadata = tokio::fs::metadata(&path).await.map_err(err)?;
    if !metadata.is_file() {
        return Err("dropped item is not a file".into());
    }
    if metadata.len() > ATTACHMENT_LIMIT {
        return Err("Attachments are limited to 25 MB per message".into());
    }
    let bytes = tokio::fs::read(&path).await.map_err(err)?;
    use base64::Engine;
    Ok(DroppedFileDto {
        name: path
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| "attachment".into()),
        mime: dropped_file_mime(&path).to_string(),
        size: bytes.len() as u64,
        data_base64: base64::engine::general_purpose::STANDARD.encode(&bytes),
    })
}

/// Browser file pickers supply `File.type`; native drops only give a path, so
/// map the common document/image extensions the composer accepts.
fn dropped_file_mime(path: &Path) -> &'static str {
    let extension = path
        .extension()
        .and_then(|extension| extension.to_str())
        .map(str::to_ascii_lowercase);
    match extension.as_deref() {
        Some("pdf") => "application/pdf",
        Some("txt" | "text" | "log") => "text/plain",
        Some("md") => "text/markdown",
        Some("csv") => "text/csv",
        Some("json") => "application/json",
        Some("html" | "htm") => "text/html",
        Some("xml") => "application/xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("svg") => "image/svg+xml",
        Some("bmp") => "image/bmp",
        Some("doc") => "application/msword",
        Some("docx") => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        Some("odt") => "application/vnd.oasis.opendocument.text",
        Some("xls") => "application/vnd.ms-excel",
        Some("xlsx") => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        Some("ods") => "application/vnd.oasis.opendocument.spreadsheet",
        Some("ppt") => "application/vnd.ms-powerpoint",
        Some("pptx") => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        Some("odp") => "application/vnd.oasis.opendocument.presentation",
        Some("zip") => "application/zip",
        Some("7z") => "application/x-7z-compressed",
        Some("rar") => "application/vnd.rar",
        Some("gz" | "tgz") => "application/gzip",
        Some("tar") => "application/x-tar",
        Some("eml") => "message/rfc822",
        Some("ics") => "text/calendar",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        Some("ogg") => "audio/ogg",
        Some("mp4") => "video/mp4",
        Some("webm") => "video/webm",
        Some("mov") => "video/quicktime",
        _ => "application/octet-stream",
    }
}

#[tauri::command]
pub async fn retry_outbox(
    state: State<'_, AppState>,
    account_id: String,
    entry_id: Option<i64>,
) -> CmdResult<()> {
    retry_outbox_impl(state.inner(), account_id, entry_id).await
}

pub async fn retry_outbox_impl(
    state: &AppState,
    account_id: String,
    entry_id: Option<i64>,
) -> CmdResult<()> {
    let (account_config_id, account) = state.account(Some(&account_id)).map_err(err)?;
    // "Retry now" only flushes the queue; a full convergence sync would rescan
    // every folder before replaying the same ops. Per-op failures are persisted
    // on the outbox rows, so the list reload reflects them.
    let backend = state.backend(&account_config_id).await.map_err(err)?;
    if let Some(id) = entry_id {
        let _ = state
            .store
            .upsert_account(&account_config_id, &account.name, &account.email)
            .map_err(err)?;
        // Reopen only after the account backend exists, and only when the row
        // belongs to this account; a connection/config error must leave the row
        // in its failed state so the UI keeps showing it.
        let reopened = state
            .store
            .outbox_reopen_for_account(id, &account_config_id)
            .map_err(err)?;
        if !reopened {
            return Err(format!(
                "outbox entry {id} does not belong to account `{account_config_id}`"
            ));
        }
    }
    if let Err(error) = state
        .engine
        .replay_outbox_now(&backend, &account_config_id, &account)
        .await
    {
        if let Some(id) = entry_id {
            let message = error.to_string();
            if origami_core::sync::outbox_failure_is_terminal(&error, 1) {
                let _ = state.store.outbox_fail_permanent(id, &message);
            } else {
                let _ = state.store.outbox_mark_failed(id, &message);
            }
        }
        return Err(err(error));
    }
    Ok(())
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationSettingsDto {
    preview: String,
    folder_scope: String,
    quiet_hours: Option<QuietHoursDto>,
    grouped_per_account: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuietHoursDto {
    start: String,
    end: String,
}

impl From<NotificationConfig> for NotificationSettingsDto {
    fn from(settings: NotificationConfig) -> Self {
        Self {
            preview: match settings.preview {
                NotificationPreview::Full => "full",
                NotificationPreview::SenderOnly => "sender_only",
                NotificationPreview::Hidden => "hidden",
            }
            .into(),
            folder_scope: match settings.folder_scope {
                NotificationFolderScope::All => "all",
                NotificationFolderScope::Inbox => "inbox",
            }
            .into(),
            quiet_hours: settings.quiet_hours.map(|hours| QuietHoursDto {
                start: hours.start,
                end: hours.end,
            }),
            grouped_per_account: settings.grouped_per_account,
        }
    }
}

#[tauri::command]
pub fn get_notification_settings(state: State<'_, AppState>) -> CmdResult<NotificationSettingsDto> {
    get_notification_settings_impl(state.inner())
}

pub fn get_notification_settings_impl(state: &AppState) -> CmdResult<NotificationSettingsDto> {
    Ok(state.read_config().notifications.into())
}

#[tauri::command]
pub fn update_notification_settings(
    state: State<'_, AppState>,
    settings: NotificationSettingsDto,
) -> CmdResult<()> {
    update_notification_settings_impl(state.inner(), settings)
}

pub fn update_notification_settings_impl(
    state: &AppState,
    settings: NotificationSettingsDto,
) -> CmdResult<()> {
    let notifications = NotificationConfig {
        preview: match settings.preview.as_str() {
            "full" => NotificationPreview::Full,
            "sender_only" => NotificationPreview::SenderOnly,
            "hidden" => NotificationPreview::Hidden,
            value => return Err(format!("unknown notification preview: {value}")),
        },
        folder_scope: match settings.folder_scope.as_str() {
            "all" => NotificationFolderScope::All,
            "inbox" => NotificationFolderScope::Inbox,
            value => return Err(format!("unknown notification folder scope: {value}")),
        },
        quiet_hours: settings.quiet_hours.map(|hours| QuietHours {
            start: hours.start,
            end: hours.end,
        }),
        grouped_per_account: settings.grouped_per_account,
    };
    notifications.validate().map_err(err)?;
    let mut config = state.read_config();
    config.notifications = notifications;
    state.save_config(&config).map_err(err)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountSettingsDto {
    name: String,
    email: String,
    imap_host: Option<String>,
    imap_port: Option<u16>,
    smtp_host: Option<String>,
    smtp_port: Option<u16>,
    username: Option<String>,
    auth: Option<String>,
    oauth_provider: Option<String>,
    signature: Option<String>,
}

#[tauri::command]
pub fn get_account_settings(
    state: State<'_, AppState>,
    account_id: String,
) -> CmdResult<AccountSettingsDto> {
    get_account_settings_impl(state.inner(), account_id)
}

pub fn get_account_settings_impl(
    state: &AppState,
    account_id: String,
) -> CmdResult<AccountSettingsDto> {
    let (_, account) = state.account(Some(&account_id)).map_err(err)?;
    let mechanism = account
        .imap
        .as_ref()
        .map(|imap| imap.auth)
        .or_else(|| account.smtp.as_ref().map(|smtp| smtp.auth));
    let auth = mechanism.map(|mechanism| {
        match mechanism {
            origami_core::config::AuthMechanism::Login => "login",
            origami_core::config::AuthMechanism::Plain => "plain",
            origami_core::config::AuthMechanism::Xoauth2 => "xoauth2",
            origami_core::config::AuthMechanism::Oauthbearer => "oauthbearer",
        }
        .to_string()
    });
    let oauth_provider = mechanism
        .filter(|mechanism| {
            matches!(
                mechanism,
                origami_core::config::AuthMechanism::Xoauth2
                    | origami_core::config::AuthMechanism::Oauthbearer
            )
        })
        .and_then(|_| account.oauth_provider())
        .map(|provider| provider.as_str().to_string());
    Ok(AccountSettingsDto {
        name: account.name,
        email: account.email,
        imap_host: account.imap.as_ref().map(|imap| imap.host.clone()),
        imap_port: account.imap.as_ref().and_then(|imap| imap.port),
        smtp_host: account.smtp.as_ref().map(|smtp| smtp.host.clone()),
        smtp_port: account.smtp.as_ref().and_then(|smtp| smtp.port),
        username: account
            .imap
            .as_ref()
            .map(|imap| imap.username.clone())
            .or_else(|| account.smtp.as_ref().map(|smtp| smtp.username.clone())),
        auth,
        oauth_provider,
        signature: account.signature.clone(),
    })
}

/// Reconnect / update an existing account: stop the old sync loop,
/// replace the config entry, and start a fresh loop.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn update_account(
    state: State<'_, AppState>,
    account_id: String,
    name: Option<String>,
    email: Option<String>,
    imap_host: Option<String>,
    imap_port: Option<u16>,
    smtp_host: Option<String>,
    smtp_port: Option<u16>,
    auth: Option<String>,
    username: Option<String>,
    password: Option<String>,
    oauth_access_token: Option<String>,
    oauth_refresh_token: Option<String>,
    signature: Option<String>,
    oauth_provider: Option<String>,
) -> CmdResult<()> {
    update_account_impl(
        state.inner(),
        account_id,
        name,
        email,
        imap_host,
        imap_port,
        smtp_host,
        smtp_port,
        auth,
        username,
        password,
        oauth_access_token,
        oauth_refresh_token,
        signature,
        oauth_provider,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn update_account_impl(
    state: &AppState,
    account_id: String,
    name: Option<String>,
    email: Option<String>,
    imap_host: Option<String>,
    imap_port: Option<u16>,
    smtp_host: Option<String>,
    smtp_port: Option<u16>,
    auth: Option<String>,
    username: Option<String>,
    password: Option<String>,
    oauth_access_token: Option<String>,
    oauth_refresh_token: Option<String>,
    signature: Option<String>,
    oauth_provider: Option<String>,
) -> CmdResult<()> {
    let mut config = state.read_config();
    let existing = config
        .accounts
        .get_mut(&account_id)
        .ok_or_else(|| format!("account `{account_id}` not found"))?;

    if let Some(n) = name {
        existing.name = n;
    }
    if let Some(e) = email {
        existing.email = e;
    }
    if let Some(sig) = signature {
        existing.signature = if sig.trim().is_empty() {
            None
        } else {
            Some(sig)
        };
    }
    if let Some(provider_name) = oauth_provider
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        existing.oauth_provider = Some(
            OAuthProvider::from_name(provider_name)
                .ok_or_else(|| format!("unknown OAuth provider: {provider_name}"))?,
        );
    }
    if let Some(u) = username {
        if let Some(imap) = &mut existing.imap {
            imap.username = u.clone();
        }
        if let Some(smtp) = &mut existing.smtp {
            smtp.username = u;
        }
    }
    if let Some(a) = auth {
        let mech = match a.as_str() {
            "login" => origami_core::config::AuthMechanism::Login,
            "plain" => origami_core::config::AuthMechanism::Plain,
            "xoauth2" => origami_core::config::AuthMechanism::Xoauth2,
            "oauthbearer" => origami_core::config::AuthMechanism::Oauthbearer,
            _ => return Err(format!("unknown auth: {a}")),
        };
        if let Some(imap) = &mut existing.imap {
            imap.auth = mech;
        }
        if let Some(smtp) = &mut existing.smtp {
            smtp.auth = mech;
        }
    }
    if let Some(h) = imap_host {
        if let Some(imap) = &mut existing.imap {
            imap.host = h;
        }
    }
    if let Some(p) = imap_port {
        if let Some(imap) = &mut existing.imap {
            imap.port = Some(p);
        }
    }
    if let Some(h) = smtp_host {
        if let Some(smtp) = &mut existing.smtp {
            smtp.host = h;
        }
    }
    if let Some(p) = smtp_port {
        if let Some(smtp) = &mut existing.smtp {
            smtp.port = Some(p);
        }
    }

    match (oauth_access_token, oauth_refresh_token) {
        (Some(access), Some(refresh)) => {
            let is_oauth = existing.imap.as_ref().is_some_and(|imap| {
                matches!(
                    imap.auth,
                    origami_core::config::AuthMechanism::Xoauth2
                        | origami_core::config::AuthMechanism::Oauthbearer
                )
            });
            if !is_oauth {
                return Err("OAuth tokens can only update an OAuth account".into());
            }
            if access.trim().is_empty() || refresh.trim().is_empty() {
                return Err("OAuth reauthentication returned an empty token".into());
            }
            origami_core::config::write_keyring_secret(&format!("{account_id}-refresh"), &refresh)
                .map_err(err)?;
            origami_core::config::write_keyring_secret(&account_id, &access).map_err(err)?;
            if let Some(imap) = &mut existing.imap {
                imap.secret = Some(origami_core::config::Secret::Keyring {
                    entry: account_id.clone(),
                });
            }
            if let Some(smtp) = &mut existing.smtp {
                smtp.secret = Some(origami_core::config::Secret::Keyring {
                    entry: account_id.clone(),
                });
            }
        }
        (None, None) => {}
        _ => return Err("OAuth access and refresh tokens must be updated together".into()),
    }

    let uses_oauth = existing.imap.as_ref().is_some_and(|imap| {
        matches!(
            imap.auth,
            origami_core::config::AuthMechanism::Xoauth2
                | origami_core::config::AuthMechanism::Oauthbearer
        )
    }) || existing.smtp.as_ref().is_some_and(|smtp| {
        matches!(
            smtp.auth,
            origami_core::config::AuthMechanism::Xoauth2
                | origami_core::config::AuthMechanism::Oauthbearer
        )
    });
    if uses_oauth && existing.oauth_provider().is_none() {
        return Err(
            "OAuth provider is required for OAuth accounts; choose Google or Microsoft".into(),
        );
    }

    // Update the keyring secret if a new password is given.
    if let Some(pw) = password {
        origami_core::config::write_keyring_secret(&account_id, &pw).map_err(err)?;
    }

    state.save_config(&config).map_err(err)?;

    // Restart the sync loop with the new credentials. Wait for the old loop
    // so it cannot finish a pass with the previous credentials.
    state.stop_account_sync_and_wait(&account_id).await;
    state.clear_account_error(&account_id);
    let account = config.accounts.get(&account_id).unwrap().clone();
    state.start_account_sync(account_id, account);

    Ok(())
}

/// Trigger an immediate one-shot sync of an account (or all).
#[tauri::command]
pub async fn sync_now(state: State<'_, AppState>, account_id: Option<String>) -> CmdResult<()> {
    sync_now_impl(state.inner(), account_id).await
}

pub async fn sync_now_impl(state: &AppState, account_id: Option<String>) -> CmdResult<()> {
    if let Some(id) = account_id {
        let (_, account) = state.account(Some(&id)).map_err(err)?;
        state
            .engine
            .sync_account(&id, &account)
            .await
            .map_err(err)?;
        state
            .engine
            .spawn_recent_prefetch(id.clone(), account, None);
    } else {
        let config = state.read_config();
        for (id, account) in &config.accounts {
            state.engine.sync_account(id, account).await.map_err(err)?;
            state
                .engine
                .spawn_recent_prefetch(id.clone(), account.clone(), None);
        }
    }
    Ok(())
}

/// One explicit display-cache prefetch request from the UI list.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrefetchMessageDto {
    pub folder_id: String,
    pub server_uid: u32,
}

/// Warm the display cache for messages visible in the current list (or
/// hovered). Uses one pooled IMAP connection per account and fetches in
/// batches, so it is safe to call on every list page. Fire-and-forget from
/// the UI: errors never surface as user-visible failures.
#[tauri::command]
pub async fn prefetch_messages(
    state: State<'_, AppState>,
    requests: Vec<PrefetchMessageDto>,
) -> CmdResult<u32> {
    prefetch_messages_impl(state.inner(), requests).await
}

pub async fn prefetch_messages_impl(
    state: &AppState,
    requests: Vec<PrefetchMessageDto>,
) -> CmdResult<u32> {
    if requests.is_empty() {
        return Ok(0);
    }
    let mut by_account: HashMap<String, Vec<(String, u32)>> = HashMap::new();
    for request in requests {
        if let Ok((account_id, _, _)) = state.resolve_folder(&request.folder_id) {
            by_account
                .entry(account_id)
                .or_default()
                .push((request.folder_id, request.server_uid));
        }
    }
    let mut cached = 0u32;
    for (account_id, requests) in by_account {
        let backend = match state.backend(&account_id).await {
            Ok(backend) => backend,
            Err(error) => {
                tracing::debug!(account = %account_id, %error, "list prefetch skipped");
                continue;
            }
        };
        cached += state
            .engine
            .prefetch_message_sources(&backend, &account_id, &requests)
            .await
            .unwrap_or_else(|error| {
                tracing::debug!(account = %account_id, %error, "list prefetch failed");
                0
            });
    }
    Ok(cached)
}

/// One queued display prefetch request from the UI.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrefetchRequestDto {
    pub folder_id: String,
    pub server_uid: u32,
    pub priority: String,
}

/// Enqueue display-MIME prefetch for predicted/viewport rows. Never touches
/// flags; cached sources are skipped. Fire-and-forget for the UI.
#[tauri::command]
pub async fn prefetch_display(
    state: State<'_, AppState>,
    requests: Vec<PrefetchRequestDto>,
) -> CmdResult<()> {
    state.ensure_prefetch_workers();
    let account_errors = state.account_errors_snapshot();
    for request in requests {
        let priority = match request.priority.as_str() {
            "open" => origami_core::prefetch_queue::PrefetchPriority::Open,
            "predictive" => origami_core::prefetch_queue::PrefetchPriority::Predictive,
            "viewport" => origami_core::prefetch_queue::PrefetchPriority::Viewport,
            other => return Err(format!("unknown prefetch priority: {other}")),
        };
        if state
            .store
            .parsed_message_for_logical_message(&request.folder_id, request.server_uid)
            .map_err(err)?
            .is_some()
        {
            continue;
        }
        // Accounts in an error state skip prefetch until they recover.
        if let Ok((account_config_id, _, _)) = state.resolve_folder(&request.folder_id) {
            if account_errors.contains_key(&account_config_id) {
                continue;
            }
        }
        let key = display_key(&request.folder_id, request.server_uid);
        state
            .engine
            .prefetch_queue()
            .enqueue(origami_core::prefetch_queue::PrefetchRequest::new(
                key, priority,
            ));
    }
    Ok(())
}

/// Warm display cache for the folder the user is looking at, then Inbox.
///
/// Must stay `async`: `spawn_recent_prefetch` calls `tokio::spawn`, and Tauri runs
/// synchronous commands on the main thread, where no Tokio runtime context exists.
#[tauri::command]
pub async fn prefetch_selected_folder(
    state: State<'_, AppState>,
    folder_id: String,
) -> CmdResult<()> {
    let (account_id, _, _) = state.resolve_folder(&folder_id).map_err(err)?;
    let (_, account) = state.account(Some(&account_id)).map_err(err)?;
    state
        .engine
        .spawn_recent_prefetch(account_id, account, Some(folder_id));
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OfflineCacheBatchDto {
    cached: u32,
    remaining: u32,
    failed: bool,
    total: u32,
    downloaded: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadProgressDto {
    total: u32,
    downloaded: u32,
    remaining: u32,
}

#[tauri::command]
pub async fn download_progress(state: State<'_, AppState>) -> CmdResult<DownloadProgressDto> {
    download_progress_impl(state.inner()).await
}

/// Current eligible-message download totals across accounts with IMAP.
pub async fn download_progress_impl(state: &AppState) -> CmdResult<DownloadProgressDto> {
    let config = state.read_config();
    let mut total = 0u32;
    let mut remaining = 0u32;
    for (id, account) in &config.accounts {
        if account.imap.is_none() {
            continue;
        }
        let Some(db_id) = state.store.account_db_id(id).map_err(err)? else {
            continue;
        };
        let (account_total, account_remaining) = state
            .store
            .downloadable_counts(&db_id, origami_core::sync::PREFETCH_MAX_MESSAGE_SIZE)
            .map_err(err)?;
        total = total.saturating_add(account_total);
        remaining = remaining.saturating_add(account_remaining);
    }
    Ok(DownloadProgressDto {
        total,
        downloaded: total.saturating_sub(remaining),
        remaining,
    })
}

/// Clear per-message prefetch backoff (explicit Retry from the UI).
#[tauri::command]
pub fn clear_prefetch_failures(state: State<'_, AppState>) -> CmdResult<usize> {
    clear_prefetch_failures_impl(state.inner())
}

pub fn clear_prefetch_failures_impl(state: &AppState) -> CmdResult<usize> {
    state.store.clear_prefetch_failures().map_err(err)
}

/// Cache one batch of display data for every account that still has gaps.
/// The UI drives this while the offline-cache preference is on; counts are
/// checked before connecting, so an idle call is a few indexed queries.
#[tauri::command]
pub async fn prefetch_history(
    state: State<'_, AppState>,
    limit: Option<u32>,
) -> CmdResult<OfflineCacheBatchDto> {
    prefetch_history_impl(state.inner(), limit).await
}

pub async fn prefetch_history_impl(
    state: &AppState,
    limit: Option<u32>,
) -> CmdResult<OfflineCacheBatchDto> {
    let config = state.read_config();
    let limit = limit.unwrap_or(250).clamp(1, 1_000);
    let mut failed = false;
    let mut tasks = tokio::task::JoinSet::new();
    for (id, account) in config.accounts {
        if account.imap.is_none() {
            continue;
        }
        let Some(db_id) = state.store.account_db_id(&id).map_err(err)? else {
            continue;
        };
        let (_, left) = state
            .store
            .downloadable_counts(&db_id, origami_core::sync::PREFETCH_MAX_MESSAGE_SIZE)
            .map_err(err)?;
        if left == 0 {
            continue;
        }
        let backend = match state.backend(&id).await {
            Ok(backend) => backend,
            Err(error) => {
                tracing::debug!(account = %id, %error, "offline cache batch skipped");
                failed = true;
                continue;
            }
        };
        let engine = state.engine.clone();
        tasks.spawn(async move {
            engine
                .prefetch_history(&backend, &id, &account, limit)
                .await
                .map_err(err)
        });
    }
    let mut cached = 0u32;
    while let Some(result) = tasks.join_next().await {
        match result {
            Ok(Ok(count)) => cached = cached.saturating_add(count),
            Ok(Err(error)) => {
                tracing::debug!(%error, "offline cache batch failed");
                failed = true;
            }
            Err(error) => {
                tracing::debug!(%error, "offline cache task failed");
                failed = true;
            }
        }
    }
    let progress = download_progress_impl(state).await?;
    Ok(OfflineCacheBatchDto {
        cached,
        remaining: progress.remaining,
        failed,
        total: progress.total,
        downloaded: progress.downloaded,
    })
}

/// Trim the display cache back to its bounded default (offline cache off).
#[tauri::command]
pub fn trim_display_cache(state: State<'_, AppState>) -> CmdResult<u32> {
    state.store.evict_display_cache(2_000, 30).map_err(err)
}

#[tauri::command]
pub fn search(
    state: State<'_, AppState>,
    query: String,
    limit: Option<u32>,
) -> CmdResult<Vec<Envelope>> {
    search_impl(state.inner(), query, limit)
}

pub fn search_impl(
    state: &AppState,
    query: String,
    limit: Option<u32>,
) -> CmdResult<Vec<Envelope>> {
    state.store.search(&query, limit.unwrap_or(50)).map_err(err)
}

/// Cross-folder conversation members for one thread id (account-scoped).
#[tauri::command]
pub fn thread_envelopes(
    state: State<'_, AppState>,
    folder_id: String,
    thread_id: String,
) -> CmdResult<Vec<Envelope>> {
    thread_envelopes_impl(state.inner(), folder_id, thread_id)
}

pub fn thread_envelopes_impl(
    state: &AppState,
    folder_id: String,
    thread_id: String,
) -> CmdResult<Vec<Envelope>> {
    let (_account_config_id, account_db_id, _mailbox) =
        state.resolve_folder(&folder_id).map_err(err)?;
    state
        .store
        .thread_envelopes(&account_db_id, &thread_id)
        .map_err(err)
}

#[tauri::command]
pub fn search_count(state: State<'_, AppState>, query: String) -> CmdResult<u32> {
    search_count_impl(state.inner(), query)
}

pub fn search_count_impl(state: &AppState, query: String) -> CmdResult<u32> {
    state.store.search_count(&query).map_err(err)
}

pub fn search_count_category_impl(
    state: &AppState,
    query: String,
    category: String,
) -> CmdResult<u32> {
    let category = origami_core::store::EnvelopeCategory::from_id(&category)
        .ok_or_else(|| format!("unknown category `{category}`"))?;
    state
        .store
        .search_count_category(&query, category)
        .map_err(err)
}

#[tauri::command]
pub fn search_page(
    state: State<'_, AppState>,
    query: String,
    page: u32,
    page_size: u32,
) -> CmdResult<Vec<Envelope>> {
    search_page_impl(state.inner(), query, page, page_size)
}

pub fn search_page_impl(
    state: &AppState,
    query: String,
    page: u32,
    page_size: u32,
) -> CmdResult<Vec<Envelope>> {
    state
        .store
        .search_page(&query, page, page_size)
        .map_err(err)
}

pub fn search_page_category_impl(
    state: &AppState,
    query: String,
    page: u32,
    page_size: u32,
    category: String,
) -> CmdResult<Vec<Envelope>> {
    let category = origami_core::store::EnvelopeCategory::from_id(&category)
        .ok_or_else(|| format!("unknown category `{category}`"))?;
    state
        .store
        .search_page_category(&query, page, page_size, category)
        .map_err(err)
}

#[tauri::command]
pub fn list_saved_searches(
    state: State<'_, AppState>,
) -> CmdResult<Vec<origami_core::model::SavedSearch>> {
    state.store.list_saved_searches().map_err(err)
}

#[tauri::command]
pub fn save_search(
    state: State<'_, AppState>,
    name: String,
    query: String,
) -> CmdResult<origami_core::model::SavedSearch> {
    if name.trim().is_empty() || query.trim().is_empty() {
        return Err("saved search name and query are required".to_string());
    }
    state
        .store
        .save_search(name.trim(), query.trim())
        .map_err(err)
}

#[tauri::command]
pub fn delete_saved_search(state: State<'_, AppState>, id: String) -> CmdResult<()> {
    state.store.delete_saved_search(&id).map_err(err)
}

fn unix_now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or(0)
}

fn enabled_by_default() -> bool {
    true
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleDraft {
    #[serde(default)]
    pub id: Option<String>,
    pub name: String,
    pub match_query: String,
    #[serde(default)]
    pub actions: Vec<RuleAction>,
    #[serde(default = "enabled_by_default")]
    pub enabled: bool,
    #[serde(default)]
    pub stop: bool,
}

#[tauri::command]
pub fn list_rules(state: State<'_, AppState>) -> CmdResult<Vec<Rule>> {
    list_rules_impl(state.inner())
}

pub fn list_rules_impl(state: &AppState) -> CmdResult<Vec<Rule>> {
    state.store.list_rules().map_err(err)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RulePreviewDto {
    pub total: u32,
    pub rows: Vec<Envelope>,
}

#[tauri::command]
pub fn preview_rule(
    state: State<'_, AppState>,
    query: String,
    limit: Option<u32>,
) -> CmdResult<RulePreviewDto> {
    if query.trim().is_empty() {
        return Ok(RulePreviewDto {
            total: 0,
            rows: Vec::new(),
        });
    }
    let (total, rows) = state
        .store
        .rule_preview(&query, limit.unwrap_or(20))
        .map_err(err)?;
    Ok(RulePreviewDto { total, rows })
}

#[tauri::command]
pub fn save_rule(state: State<'_, AppState>, rule: RuleDraft) -> CmdResult<Rule> {
    let rules = state.store.list_rules().map_err(err)?;
    let existing = rule
        .id
        .as_ref()
        .and_then(|id| rules.iter().find(|saved| &saved.id == id).cloned());
    if existing.is_none() && rules.len() >= origami_core::rules::MAX_RULES {
        return Err(format!(
            "At most {} rules can be saved.",
            origami_core::rules::MAX_RULES
        ));
    }
    let now = unix_now();
    let saved = Rule {
        id: rule.id.unwrap_or_else(origami_core::rules::new_rule_id),
        name: rule.name.trim().to_string(),
        position: existing
            .as_ref()
            .map(|saved| saved.position)
            .unwrap_or(rules.len() as i64),
        enabled: rule.enabled,
        stop: rule.stop,
        match_query: rule.match_query.trim().to_string(),
        actions: rule.actions,
        created_at: existing.map(|saved| saved.created_at).unwrap_or(now),
        updated_at: now,
    };
    saved.validate().map_err(err)?;
    state.store.save_rule(&saved).map_err(err)?;
    Ok(saved)
}

#[tauri::command]
pub fn delete_rule(state: State<'_, AppState>, id: String) -> CmdResult<()> {
    state.store.delete_rule(&id).map_err(err)
}

#[tauri::command]
pub fn reorder_rules(state: State<'_, AppState>, ids: Vec<String>) -> CmdResult<()> {
    let existing: std::collections::HashSet<String> = state
        .store
        .list_rules()
        .map_err(err)?
        .into_iter()
        .map(|rule| rule.id)
        .collect();
    let unique: std::collections::HashSet<&String> = ids.iter().collect();
    if unique.len() != ids.len()
        || ids.len() != existing.len()
        || !ids.iter().all(|id| existing.contains(id))
    {
        return Err("Rule order must include every saved rule exactly once.".into());
    }
    state.store.reorder_rules(&ids).map_err(err)
}

/// Apply the enabled rules to already-cached mail. Explicit user action:
/// ignores the arrival backfill window and returns how many messages were
/// touched.
#[tauri::command]
pub async fn run_rules_now(
    state: State<'_, AppState>,
    account_id: Option<String>,
) -> CmdResult<u32> {
    run_rules_now_impl(state.inner(), account_id).await
}

pub async fn run_rules_now_impl(state: &AppState, account_id: Option<String>) -> CmdResult<u32> {
    let config = state.read_config();
    let targets: Vec<(String, AccountConfig)> = match account_id {
        Some(id) => {
            let (key, account) = state.account(Some(&id)).map_err(err)?;
            vec![(key, account)]
        }
        None => config
            .accounts
            .iter()
            .map(|(id, account)| (id.clone(), account.clone()))
            .collect(),
    };
    let mut applied = 0u32;
    for (config_id, account) in targets {
        let db_id = state
            .store
            .upsert_account(&config_id, &account.name, &account.email)
            .map_err(err)?;
        let engine = std::sync::Arc::clone(&state.engine);
        let applied_for_account =
            tokio::task::spawn_blocking(move || engine.run_rules_now(&config_id, &db_id))
                .await
                .map_err(err)?
                .map_err(err)?;
        applied = applied.saturating_add(applied_for_account);
    }
    Ok(applied)
}

/// Render the local rules into the account's ManageSieve `origami` script,
/// upload it and activate it. Rules without a Sieve equivalent are reported,
/// never partially applied.
#[tauri::command]
pub async fn sync_sieve(
    state: State<'_, AppState>,
    account_id: String,
) -> CmdResult<origami_core::sieve::SieveSyncReport> {
    let (config_id, account) = state.account(Some(&account_id)).map_err(err)?;
    let db_id = state
        .store
        .upsert_account(&config_id, &account.name, &account.email)
        .map_err(err)?;
    let rules = state.store.list_rules().map_err(err)?;
    let folders = state.store.list_folders(&db_id).map_err(err)?;
    tokio::task::spawn_blocking(move || origami_core::sieve::sync_rules(&account, &rules, &folders))
        .await
        .map_err(err)?
        .map_err(err)
}

#[tauri::command]
pub fn list_keywords(
    state: State<'_, AppState>,
) -> CmdResult<Vec<origami_core::model::KeywordCount>> {
    state.store.list_keywords().map_err(err)
}

#[tauri::command]
pub async fn list_correspondents(
    state: State<'_, AppState>,
    limit: Option<u32>,
) -> CmdResult<Vec<origami_core::model::Correspondent>> {
    list_correspondents_impl(state.inner(), limit).await
}

pub async fn list_correspondents_impl(
    state: &AppState,
    limit: Option<u32>,
) -> CmdResult<Vec<origami_core::model::Correspondent>> {
    // The address book scans every message's cached addresses; keep it off
    // the GTK main thread like list_envelopes.
    let store = state.store.clone();
    tauri::async_runtime::spawn_blocking(move || store.list_correspondents(limit.unwrap_or(200)))
        .await
        .map_err(err)?
        .map_err(err)
}

#[tauri::command]
pub fn save_composer_draft(
    state: State<'_, AppState>,
    id: String,
    draft: serde_json::Value,
) -> CmdResult<()> {
    save_composer_draft_impl(state.inner(), id, draft)
}

pub fn save_composer_draft_impl(
    state: &AppState,
    id: String,
    draft: serde_json::Value,
) -> CmdResult<()> {
    state
        .store
        .save_draft(&id, &serde_json::to_string(&draft).map_err(err)?)
        .map_err(err)
}

/// Persist a composer snapshot for a queued send entry so a terminal failure
/// can restore the draft/attachments after a renderer or app restart.
#[tauri::command]
pub fn save_send_snapshot(
    state: State<'_, AppState>,
    entry_id: i64,
    snapshot: serde_json::Value,
) -> CmdResult<()> {
    save_send_snapshot_impl(state.inner(), entry_id, snapshot)
}

pub fn save_send_snapshot_impl(
    state: &AppState,
    entry_id: i64,
    snapshot: serde_json::Value,
) -> CmdResult<()> {
    state
        .store
        .save_send_snapshot(entry_id, &serde_json::to_string(&snapshot).map_err(err)?)
        .map_err(err)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendSnapshotDto {
    entry_id: i64,
    snapshot: serde_json::Value,
}

#[tauri::command]
pub fn list_send_snapshots(state: State<'_, AppState>) -> CmdResult<Vec<SendSnapshotDto>> {
    list_send_snapshots_impl(state.inner())
}

pub fn list_send_snapshots_impl(state: &AppState) -> CmdResult<Vec<SendSnapshotDto>> {
    // Keep snapshot lifecycle authoritative in Rust, then apply a privacy age
    // bound to snapshots that hold plaintext attachments/password fields.
    let _ = state.store.delete_orphan_send_snapshots();
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or(0);
    const SNAPSHOT_RETENTION_SECS: i64 = 30 * 24 * 60 * 60;
    let _ = state
        .store
        .prune_send_snapshots_before(now.saturating_sub(SNAPSHOT_RETENTION_SECS));
    let rows = state.store.list_send_snapshots().map_err(err)?;
    let mut snapshots = Vec::new();
    for (entry_id, json) in rows {
        match serde_json::from_str::<serde_json::Value>(&json) {
            Ok(snapshot)
                if snapshot
                    .get("message")
                    .map(|message| message.is_object())
                    .unwrap_or(false) =>
            {
                snapshots.push(SendSnapshotDto { entry_id, snapshot })
            }
            _ => {
                // A corrupt/wrong-shaped row can never be restored; prune it
                // instead of leaving un-cleanable attachment/password data.
                let _ = state.store.delete_send_snapshot(entry_id);
            }
        }
    }
    Ok(snapshots)
}

#[tauri::command]
pub fn delete_send_snapshot(state: State<'_, AppState>, entry_id: i64) -> CmdResult<()> {
    delete_send_snapshot_impl(state.inner(), entry_id)
}

pub fn delete_send_snapshot_impl(state: &AppState, entry_id: i64) -> CmdResult<()> {
    state.store.delete_send_snapshot(entry_id).map_err(err)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedComposerDraftDto {
    pub id: String,
    pub draft: serde_json::Value,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedComposerDraftSummaryDto {
    pub id: String,
    pub account_id: Option<String>,
    pub to: String,
    pub cc: String,
    pub bcc: String,
    pub subject: String,
    pub html: String,
    pub attachment_count: usize,
    pub has_remote: bool,
    pub compose_mode: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SavedComposerDraftSummarySource {
    account_id: Option<String>,
    draft: PersistedDraftFields,
    #[serde(default)]
    attachments: Vec<serde::de::IgnoredAny>,
}

/// One unreadable row must not hide every other saved draft; skip it.
fn parse_saved_composer_drafts(rows: Vec<(String, String)>) -> Vec<SavedComposerDraftDto> {
    rows.into_iter()
        .filter_map(|(id, json)| {
            serde_json::from_str(&json)
                .ok()
                .map(|draft| SavedComposerDraftDto { id, draft })
        })
        .collect()
}

fn parse_saved_composer_draft_summaries(
    rows: Vec<(String, String)>,
    has_remote: impl Fn(&str) -> bool,
) -> Vec<SavedComposerDraftSummaryDto> {
    rows.into_iter()
        .filter_map(|(id, json)| {
            let saved: SavedComposerDraftSummarySource = serde_json::from_str(&json).ok()?;
            Some(SavedComposerDraftSummaryDto {
                has_remote: has_remote(&id),
                id,
                account_id: saved.account_id,
                to: saved.draft.to,
                cc: saved.draft.cc,
                bcc: saved.draft.bcc,
                subject: saved.draft.subject,
                html: saved.draft.html,
                attachment_count: saved.attachments.len(),
                compose_mode: saved.draft.compose_mode,
            })
        })
        .collect()
}

#[tauri::command]
pub fn list_composer_drafts(state: State<'_, AppState>) -> CmdResult<Vec<SavedComposerDraftDto>> {
    list_composer_drafts_impl(state.inner())
}

pub fn list_composer_drafts_impl(state: &AppState) -> CmdResult<Vec<SavedComposerDraftDto>> {
    Ok(parse_saved_composer_drafts(
        state.store.list_drafts().map_err(err)?,
    ))
}

#[tauri::command]
pub fn list_composer_draft_summaries(
    state: State<'_, AppState>,
) -> CmdResult<Vec<SavedComposerDraftSummaryDto>> {
    list_composer_draft_summaries_impl(state.inner())
}

pub fn list_composer_draft_summaries_impl(
    state: &AppState,
) -> CmdResult<Vec<SavedComposerDraftSummaryDto>> {
    let rows = state.store.list_drafts().map_err(err)?;
    Ok(parse_saved_composer_draft_summaries(rows, |id| {
        state.store.draft_remote(id).ok().flatten().is_some()
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedComposerDraft {
    account_id: Option<String>,
    draft: PersistedDraftFields,
    #[serde(default)]
    attachments: Vec<PersistedAttachment>,
    #[serde(default)]
    threading: PersistedThreading,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedDraftFields {
    to: String,
    cc: String,
    bcc: String,
    subject: String,
    html: String,
    #[serde(default)]
    compose_mode: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedThreading {
    in_reply_to: Option<String>,
    references: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedAttachment {
    name: String,
    mime: String,
    data_base64: String,
    #[serde(default)]
    content_id: Option<String>,
}

fn split_recipient_segments(value: &str) -> Vec<String> {
    let mut segments = Vec::new();
    let mut start = 0usize;
    let mut quoted = false;
    let mut escaped = false;
    let mut angle = 0usize;
    for (index, ch) in value.char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        if quoted && ch == '\\' {
            escaped = true;
            continue;
        }
        if ch == '"' {
            quoted = !quoted;
            continue;
        }
        if !quoted && ch == '<' {
            angle += 1;
        } else if !quoted && ch == '>' && angle > 0 {
            angle -= 1;
        } else if !quoted && angle == 0 && ch == ',' {
            segments.push(value[start..index].to_string());
            start = index + 1;
        }
    }
    segments.push(value[start..].to_string());
    segments
}

fn recipient_address(raw: &str) -> String {
    let trimmed = raw.trim();
    if let (Some(start), Some(end)) = (trimmed.rfind('<'), trimmed.rfind('>')) {
        if start < end {
            return trimmed[start + 1..end].trim().to_string();
        }
    }
    trimmed.to_string()
}

fn draft_recipients(value: &str) -> Vec<String> {
    split_recipient_segments(value)
        .into_iter()
        .map(|segment| recipient_address(&segment))
        .filter(|address| !address.is_empty())
        .collect()
}

#[tauri::command]
pub async fn sync_composer_draft(state: State<'_, AppState>, id: String) -> CmdResult<()> {
    sync_composer_draft_impl(state.inner(), id).await
}

pub async fn sync_composer_draft_impl(state: &AppState, id: String) -> CmdResult<()> {
    let lock = state.draft_sync_lock(&id);
    let _guard = lock.lock().await;
    let Some(json) = state.store.load_draft(&id).map_err(err)? else {
        return Ok(());
    };
    let saved: PersistedComposerDraft = serde_json::from_str(&json).map_err(err)?;
    if saved.draft.to.trim().is_empty()
        && saved.draft.cc.trim().is_empty()
        && saved.draft.bcc.trim().is_empty()
        && saved.draft.subject.trim().is_empty()
        && saved.draft.html.replace("<p></p>", "").trim().is_empty()
        && saved.attachments.is_empty()
    {
        return Ok(());
    }
    let (account_id, account) = match state.account(saved.account_id.as_deref()) {
        Ok(pair) => pair,
        Err(_) => {
            let Some(raw) = saved.account_id.as_deref() else {
                return Err("account not found".into());
            };
            let Some(config_id) = state.store.account_config_id(raw).map_err(err)? else {
                return Err(format!("account `{raw}` not found"));
            };
            state.account(Some(&config_id)).map_err(err)?
        }
    };
    let remote_hash = origami_core::blob::hex_sha256(json.as_bytes());
    // Content-addressed Message-ID: retries after a failed reconciliation
    // find the already-appended copy instead of appending another one.
    let draft_message_id = format!("origami-draft-{id}-{remote_hash}@origami.local");
    let is_plain = saved.draft.compose_mode.as_deref() == Some("plain");
    let raw = origami_core::compose::build_draft_message_with_id(
        &Draft {
            from_name: Some(account.name.clone()),
            from_addr: account.email.clone(),
            to: draft_recipients(&saved.draft.to),
            cc: draft_recipients(&saved.draft.cc),
            bcc: draft_recipients(&saved.draft.bcc),
            subject: saved.draft.subject,
            html: if is_plain {
                String::new()
            } else {
                saved.draft.html.clone()
            },
            text: if is_plain {
                Some(saved.draft.html)
            } else {
                None
            },
            in_reply_to: saved.threading.in_reply_to,
            references: saved.threading.references,
            attachments: saved
                .attachments
                .into_iter()
                .map(|attachment| DraftAttachment {
                    name: attachment.name,
                    mime: attachment.mime,
                    data_base64: attachment.data_base64,
                    content_id: attachment.content_id,
                })
                .collect(),
        },
        &draft_message_id,
    )
    .map_err(err)?;
    let backend = state.backend(&account_id).await.map_err(err)?;
    let mailboxes = origami_core::sync::with_network_timeout(backend.list_mailboxes())
        .await
        .map_err(err)?;
    let drafts = mailboxes
        .iter()
        .find(|mailbox| mailbox.role == MailboxRole::Drafts)
        .ok_or("Drafts mailbox not found")?;
    let new_uid_validity =
        origami_core::sync::with_network_timeout(backend.select_folder(&drafts.name, false))
            .await
            .map_err(err)?
            .uid_validity;
    let old_remote = state.store.draft_remote(&id).map_err(err)?;
    let existing_uid = origami_core::sync::with_network_timeout(
        backend.search_message_id(&drafts.name, &format!("<{draft_message_id}>")),
    )
    .await
    .ok()
    .and_then(|uids| uids.into_iter().max());
    let new_uid = if let Some(uid) = existing_uid {
        uid
    } else {
        let before_uids: std::collections::HashSet<u32> =
            origami_core::sync::with_network_timeout(backend.search_all_uids(&drafts.name))
                .await
                .map_err(err)?
                .into_iter()
                .collect();
        match origami_core::sync::with_network_timeout(backend.append_message(
            &drafts.name,
            &raw,
            &[Flag::Draft],
        ))
        .await
        .map_err(err)?
        {
            Some(uid) => uid,
            None => {
                // Servers without UIDPLUS return no APPENDUID even though the
                // append succeeded. Match the unique draft Message-ID among newly
                // appended UIDs instead of guessing the highest UID, which could
                // belong to a concurrent append from another device.
                let after =
                    origami_core::sync::with_network_timeout(backend.search_all_uids(&drafts.name))
                        .await
                        .map_err(err)?;
                let candidates: Vec<u32> = after
                    .into_iter()
                    .filter(|uid| !before_uids.contains(uid))
                    .collect();
                if candidates.is_empty() {
                    return Err(
                        "Drafts server did not return APPENDUID and the appended draft was not found"
                            .into(),
                    );
                }
                let envelopes = origami_core::sync::with_network_timeout(
                    backend.fetch_envelopes_by_uids(&drafts.name, &candidates),
                )
                .await
                .map_err(err)?;
                envelopes
                    .iter()
                    .filter(|envelope| {
                        envelope
                            .message_id
                            .as_deref()
                            .map(|message_id| {
                                message_id
                                    .trim()
                                    .trim_matches(['<', '>'])
                                    .eq_ignore_ascii_case(&draft_message_id)
                            })
                            .unwrap_or(false)
                    })
                    .filter_map(|envelope| envelope.server_uid)
                    .max()
                    .or_else(|| (candidates.len() == 1).then_some(candidates[0]))
                    .ok_or(
                        "Drafts server did not return APPENDUID and the appended draft was not found",
                    )?
            }
        }
    };

    // The composer may delete the draft while the upload is in flight. Never
    // link (and thereby resurrect) a row that vanished; remove the copy we
    // just found/appended instead.
    if state.store.load_draft(&id).map_err(err)?.is_none() {
        let _ = origami_core::sync::with_network_timeout(
            backend.delete_messages(&drafts.name, &[new_uid]),
        )
        .await;
        return Ok(());
    }
    // Point the row at the new copy before deleting the old one: a concurrent
    // Drafts sync that sees the old UID vanish must not reconcile this row.
    state
        .store
        .set_draft_remote(
            &id,
            &account_id,
            &drafts.name,
            new_uid,
            Some(&remote_hash),
            new_uid_validity,
        )
        .map_err(err)?;
    if state.store.load_draft(&id).map_err(err)?.is_none() {
        let _ = origami_core::sync::with_network_timeout(
            backend.delete_messages(&drafts.name, &[new_uid]),
        )
        .await;
        return Ok(());
    }
    if let Some(old) = old_remote {
        if old.uid != new_uid {
            let current_validity = if old.account_id == account_id && old.mailbox == drafts.name {
                new_uid_validity
            } else {
                match state.backend(&old.account_id).await {
                    Ok(old_backend) => origami_core::sync::with_network_timeout(
                        old_backend.select_folder(&old.mailbox, false),
                    )
                    .await
                    .ok()
                    .and_then(|info| info.uid_validity),
                    Err(_) => None,
                }
            };
            // A stale or unknown generation may now name a different message;
            // leave the old copy on the server instead of deleting it.
            if same_uid_generation(old.uid_validity, current_validity) {
                if let Ok(old_backend) = state.backend(&old.account_id).await {
                    let _ = origami_core::sync::with_network_timeout(
                        old_backend.delete_messages(&old.mailbox, &[old.uid]),
                    )
                    .await;
                }
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn delete_composer_draft(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> CmdResult<()> {
    let _ = &app;
    delete_composer_draft_impl(state.inner(), id).await
}

pub async fn delete_composer_draft_impl(state: &AppState, id: String) -> CmdResult<()> {
    // Atomic read-and-delete prevents an upload that links between these two
    // steps from leaving an orphaned remote draft with no cleanup target.
    let remote = state
        .store
        .delete_draft_returning_remote(&id)
        .map_err(err)?;
    // Local delete commits immediately and does not wait for an in-flight
    // upload: the send-click path must stay responsive even on slow IMAP.
    let lock = state.draft_sync_lock(&id);
    if let Some(remote) = remote {
        let config = state.read_config();
        let imap = config
            .accounts
            .get(&remote.account_id)
            .and_then(|account| account.imap.clone());
        if let Some(imap) = imap {
            tauri::async_runtime::spawn(async move {
                // Wait for any upload that started before the local delete;
                // that upload re-checks the row and removes its new copy.
                let _guard = lock.lock().await;
                let Ok(backend) = origami_core::sync::with_network_timeout(
                    origami_core::imap::ImapBackend::connect(&remote.account_id, &imap),
                )
                .await
                else {
                    return;
                };
                let current = origami_core::sync::with_network_timeout(
                    backend.select_folder(&remote.mailbox, false),
                )
                .await
                .ok()
                .and_then(|info| info.uid_validity);
                // Never delete a UID whose mailbox has been renumbered.
                if same_uid_generation(remote.uid_validity, current) {
                    let _ = origami_core::sync::with_network_timeout(
                        backend.delete_messages(&remote.mailbox, &[remote.uid]),
                    )
                    .await;
                }
            });
        }
    }
    Ok(())
}

/// One-shot startup notice (for example, a recovered local database).
#[tauri::command]
pub fn startup_notice(state: State<'_, AppState>) -> Option<String> {
    startup_notice_impl(state.inner())
}

pub fn startup_notice_impl(state: &AppState) -> Option<String> {
    state.startup_notice.clone()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageUsageDto {
    pub used_bytes: u64,
    pub data_dir: String,
}

fn directory_size(path: &std::path::Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(path) else {
        return 0;
    };
    let mut total = 0u64;
    for entry in entries.flatten() {
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.is_dir() {
            total += directory_size(&entry.path());
        } else if meta.is_file() {
            total += meta.len();
        }
    }
    total
}

/// Local on-disk mail store size (db + WAL + blobs + secrets) for the
/// sidebar storage meter. The limit is a UI preference (default 10 GB).
#[tauri::command]
pub fn storage_usage() -> StorageUsageDto {
    storage_usage_impl()
}

pub fn storage_usage_impl() -> StorageUsageDto {
    let dir = origami_core::config::data_dir();
    StorageUsageDto {
        used_bytes: directory_size(&dir),
        data_dir: dir.display().to_string(),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendResultDto {
    pub accepted: bool,
    pub entry_id: i64,
}

/// Build a draft and hand it to the background send queue. Returns as soon as
/// the message is durably queued, so the composer can close immediately;
/// delivery outcome arrives via the `sendFinished` sync event.
#[tauri::command]
pub async fn send_message(state: State<'_, AppState>, draft: Draft) -> CmdResult<SendResultDto> {
    send_message_impl(state.inner(), draft).await
}

pub async fn send_message_impl(state: &AppState, draft: Draft) -> CmdResult<SendResultDto> {
    let raw = origami_core::compose::build_message(&draft).map_err(err)?;

    let config = state.read_config();
    // Find the account owning the From address (fallback: default).
    let (account_id, account) = config
        .accounts
        .iter()
        .find(|(_, a)| a.email.eq_ignore_ascii_case(&draft.from_addr))
        .map(|(k, v)| (k.clone(), v.clone()))
        .or_else(|| {
            state::account_from_config(&config, None)
                .ok()
                .map(|(k, v)| (k.to_string(), v.clone()))
        })
        .ok_or("no account configured for sending")?;

    account
        .smtp
        .as_ref()
        .ok_or_else(|| format!("account `{account_id}` has no SMTP configured"))?;
    let account_db_id = state
        .store
        .upsert_account(&account_id, &account.name, &account.email)
        .map_err(err)?;
    let entry_id = state
        .engine
        .queue_send_message(&account_db_id, &raw)
        .map_err(err)?;
    state.engine.spawn_send_flush(account_id, account);
    Ok(SendResultDto {
        accepted: true,
        entry_id,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyImageDto {
    pub content_type: String,
    pub data_base64: String,
    pub tracker: Option<String>,
}

/// 1×1 transparent PNG returned in place of a blocked tracking pixel.
const TRACKER_PLACEHOLDER_PNG_BASE64: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

/// Normalize proxy input URLs: trim, upgrade protocol-relative URLs,
/// and undo accidental percent-encoding of the whole URL.
fn normalize_proxy_url(raw: &str) -> Option<url::Url> {
    let mut candidate = raw.trim().to_string();
    if candidate.is_empty() {
        return None;
    }
    if candidate.starts_with("//") {
        candidate = format!("https:{candidate}");
    }
    for _ in 0..2 {
        if let Ok(parsed) = url::Url::parse(&candidate) {
            return matches!(parsed.scheme(), "http" | "https").then_some(parsed);
        }
        match urlencoding::decode(&candidate) {
            Ok(decoded) => {
                let decoded = decoded.into_owned();
                if decoded == candidate {
                    break;
                }
                candidate = decoded;
                if candidate.starts_with("//") {
                    candidate = format!("https:{candidate}");
                }
            }
            Err(_) => break,
        }
    }
    None
}

async fn fetch_image_bytes(
    client: &reqwest::Client,
    url: &str,
) -> Result<(String, Vec<u8>), String> {
    let response = client
        .get(url)
        .header(
            "Accept",
            "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
        )
        .send()
        .await
        .map_err(|error| format!("image fetch failed: {error}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "image fetch failed with HTTP {}",
            response.status().as_u16()
        ));
    }
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if !content_type.starts_with("image/") {
        return Err("remote response is not an image".into());
    }
    let bytes = response
        .bytes()
        .await
        .map_err(|error| format!("image read failed: {error}"))?
        .to_vec();
    if bytes.is_empty() {
        return Err("remote image is empty".into());
    }
    if bytes.len() > 8 * 1024 * 1024 {
        return Err("remote image is too large".into());
    }
    Ok((content_type, bytes))
}

/// Local privacy proxy for remote message images. Dry runs only classify
/// the URL (for tracker counters); real loads skip trackers and return a
/// transparent placeholder, and fetch allowed images with no cookies and
/// no referrer. If the sender's site blocks local/datacenter fetches
/// (e.g. a Cloudflare challenge), retry once through DuckDuckGo's public
/// image proxy — trackers are classified above and never sent there.
pub async fn proxy_remote_image_impl(url: String, dry_run: bool) -> CmdResult<ProxyImageDto> {
    let parsed = normalize_proxy_url(&url);
    let tracker = parsed
        .as_ref()
        .and_then(|candidate| origami_core::security::classify_tracker_url(candidate.as_str()));
    if dry_run {
        return Ok(ProxyImageDto {
            content_type: String::new(),
            data_base64: String::new(),
            tracker,
        });
    }
    let Some(parsed) = parsed else {
        // Non-network URLs (cid:/data:/blob: or malformed values) are not
        // fetchable through the proxy; return a transparent placeholder
        // instead of breaking the img and triggering error fallbacks.
        return Ok(ProxyImageDto {
            content_type: "image/png".into(),
            data_base64: TRACKER_PLACEHOLDER_PNG_BASE64.into(),
            tracker: None,
        });
    };
    if tracker.is_some() {
        return Ok(ProxyImageDto {
            content_type: "image/png".into(),
            data_base64: TRACKER_PLACEHOLDER_PNG_BASE64.into(),
            tracker,
        });
    }
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(12))
        .redirect(reqwest::redirect::Policy::limited(5))
        .user_agent(
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36",
        )
        .build()
        .map_err(err)?;
    let (content_type, bytes) = match fetch_image_bytes(&client, parsed.as_str()).await {
        Ok(result) => result,
        Err(primary_error) => {
            tracing::warn!(
                url = %parsed,
                %primary_error,
                "primary image fetch failed; trying public image proxy fallback"
            );
            let proxy_url = format!(
                "https://external-content.duckduckgo.com/iu/?u={}&f=1&nofb=1",
                urlencoding::encode(parsed.as_str())
            );
            fetch_image_bytes(&client, &proxy_url)
                .await
                .map_err(|fallback_error| {
                    tracing::warn!(
                        url = %parsed,
                        %fallback_error,
                        "fallback image proxy fetch failed"
                    );
                    primary_error
                })?
        }
    };
    use base64::Engine;
    Ok(ProxyImageDto {
        content_type,
        data_base64: base64::engine::general_purpose::STANDARD.encode(&bytes),
        tracker,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordSecurityDto {
    pub trackers_blocked: u32,
    pub links_cleaned: u32,
}

pub fn record_message_security_impl(
    state: &AppState,
    account_db_id: String,
    message_id: String,
    html: String,
) -> CmdResult<RecordSecurityDto> {
    let analysis = origami_core::security::analyze_message_html(&html);
    state
        .store
        .record_message_security(&account_db_id, &message_id, &analysis)
        .map_err(err)?;
    Ok(RecordSecurityDto {
        trackers_blocked: analysis.trackers_blocked,
        links_cleaned: analysis.links_cleaned,
    })
}

pub fn delete_message_security_impl(
    state: &AppState,
    account_db_id: String,
    message_id: String,
) -> CmdResult<()> {
    state
        .store
        .delete_message_security(&account_db_id, &message_id)
        .map_err(err)
}

pub fn security_stats_impl(
    state: &AppState,
) -> CmdResult<Vec<origami_core::security::AccountSecurityStats>> {
    state.store.security_stats().map_err(err)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn moved_envelope(message_id: Option<&str>, subject: &str, size: u32) -> Envelope {
        Envelope {
            id: "id".into(),
            mailbox_id: "folder".into(),
            subject: subject.into(),
            from: Vec::new(),
            to: Vec::new(),
            date: None,
            received_at: None,
            flags: Vec::new(),
            has_attachment: false,
            size,
            server_uid: Some(1),
            message_id: message_id.map(str::to_string),
            thread_id: None,
            keywords: Vec::new(),
            sources: Vec::new(),
        }
    }

    #[test]
    fn moved_messages_match_by_normalized_message_id_and_fallback_metadata() {
        let source = moved_envelope(Some(" <Move@Example.org> "), "Hello", 42);
        let same = moved_envelope(Some("<move@example.org>"), "Hello", 42);
        let different = moved_envelope(Some("<other@example.org>"), "Hello", 42);
        assert!(same_moved_message(&source, &same));
        assert!(!same_moved_message(&source, &different));

        let no_id = moved_envelope(None, "Hello", 42);
        let no_id_copy = moved_envelope(None, "Hello", 42);
        assert!(same_moved_message(&no_id, &no_id_copy));
    }

    #[test]
    fn draft_recipients_extract_addresses_from_display_names() {
        assert_eq!(
            draft_recipients("Alice Smith <alice@example.org>, bob@example.org"),
            vec!["alice@example.org", "bob@example.org"]
        );
        assert_eq!(
            draft_recipients("\"Doe, John\" <john@example.org>"),
            vec!["john@example.org"]
        );
    }

    #[tokio::test]
    async fn proxy_image_dry_run_classifies_trackers_and_blocks_real_tracker_fetches() {
        let tracker = proxy_remote_image_impl(
            "https://abc.list-manage.com/track/open.php?u=1".into(),
            true,
        )
        .await
        .unwrap();
        assert_eq!(tracker.tracker.as_deref(), Some("Mailchimp"));
        assert!(tracker.data_base64.is_empty());

        let normal = proxy_remote_image_impl("https://cdn.example.com/photo.jpg".into(), true)
            .await
            .unwrap();
        assert!(normal.tracker.is_none());

        let blocked = proxy_remote_image_impl(
            "https://abc.list-manage.com/track/open.php?u=1".into(),
            false,
        )
        .await
        .unwrap();
        assert_eq!(blocked.tracker.as_deref(), Some("Mailchimp"));
        assert_eq!(blocked.content_type, "image/png");
        assert!(!blocked.data_base64.is_empty());

        let non_http = proxy_remote_image_impl("file:///etc/passwd".into(), false)
            .await
            .unwrap();
        assert!(non_http.tracker.is_none());
        assert_eq!(non_http.content_type, "image/png");
        assert!(!non_http.data_base64.is_empty());

        let encoded = proxy_remote_image_impl(
            "https%3A%2F%2Fabc.list-manage.com%2Ftrack%2Fopen.php%3Fu%3D1".into(),
            true,
        )
        .await
        .unwrap();
        assert_eq!(encoded.tracker.as_deref(), Some("Mailchimp"));
    }

    #[test]
    fn uid_generation_guard_rejects_stale_or_unknown_mappings() {
        assert!(same_uid_generation(Some(7), Some(7)));
        assert!(!same_uid_generation(Some(7), Some(8)));
        assert!(!same_uid_generation(None, Some(7)));
        assert!(!same_uid_generation(Some(7), None));
    }

    #[test]
    fn message_dto_serializes_the_verification_code() {
        use origami_core::model::{Address, Envelope};
        use origami_core::verification_code::CodeSource;

        let dto = |verification_code| MessageDto {
            envelope: Envelope {
                id: "message".into(),
                mailbox_id: "inbox".into(),
                subject: "Your code".into(),
                from: vec![Address {
                    name: None,
                    addr: "noreply@example.org".into(),
                }],
                to: vec![],
                date: None,
                received_at: None,
                flags: vec![],
                has_attachment: false,
                size: 100,
                server_uid: Some(7),
                message_id: Some("code@example.org".into()),
                thread_id: None,
                keywords: vec![],
                sources: vec![],
            },
            text: None,
            html: None,
            headers: MessageHeaders::default(),
            attachments: vec![],
            parts: vec![],
            parse_warnings: vec![],
            verification_code,
        };

        let with_code = serde_json::to_value(dto(Some(VerificationCode {
            code: "181083".into(),
            source: CodeSource::Text,
        })))
        .unwrap();
        assert_eq!(
            with_code["verificationCode"],
            serde_json::json!({ "code": "181083", "source": "text" })
        );

        let without_code = serde_json::to_value(dto(None)).unwrap();
        assert_eq!(without_code["verificationCode"], serde_json::Value::Null);
    }

    #[test]
    fn empty_trash_fallback_queues_only_the_snapshot() {
        assert_eq!(
            empty_trash_fallback(false, "Trash", &[3, 7]),
            Some(OutboxOp::DeleteMessages {
                mailbox: "Trash".to_string(),
                server_uids: vec![3, 7],
            })
        );
        assert!(empty_trash_fallback(true, "Trash", &[3]).is_none());
        assert!(empty_trash_fallback(false, "Trash", &[]).is_none());
    }

    #[test]
    fn dropped_file_mime_maps_extensions_case_insensitively() {
        assert_eq!(
            dropped_file_mime(Path::new("/tmp/form.PDF")),
            "application/pdf"
        );
        assert_eq!(
            dropped_file_mime(Path::new("/tmp/guide.docx")),
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        );
        assert_eq!(
            dropped_file_mime(Path::new("/tmp/unknown.bin")),
            "application/octet-stream"
        );
    }

    #[test]
    fn gmail_app_password_failures_explain_the_required_setup() {
        assert!(
            classify_login_error("LOGIN failed: AUTHENTICATIONFAILED", true)
                .contains("16-character app password")
        );
        assert_eq!(
            classify_login_error("authentication failed", false),
            "The server rejected this password."
        );
        assert!(classify_login_error("connection timed out", false).contains("mail server"));
    }

    #[test]
    fn outbox_summary_does_not_expose_message_payload() {
        let payload = "U3ViamVjdDogc2VjcmV0";
        let summary = summarize_outbox_entry(OutboxEntry {
            id: 7,
            account_id: "account".into(),
            op: OutboxOp::SendMessage {
                raw_base64: payload.into(),
            },
            created_at: 1,
            attempts: 0,
            last_error: None,
            failed_at: None,
        });

        assert_eq!(summary.kind, "Send");
        assert!(!summary.detail.contains(payload));
    }

    #[test]
    fn attachment_file_stays_inside_cache_dir() {
        let root = tempfile::tempdir().unwrap();
        let path = write_attachment_file(
            root.path(),
            "../../etc/passwd",
            "application/pdf",
            0,
            b"hello",
        )
        .unwrap();
        let root_canon = root.path().canonicalize().unwrap();
        assert!(path.starts_with(&root_canon));
        assert_eq!(std::fs::read(&path).unwrap(), b"hello");
        assert_eq!(path.file_name().unwrap(), "passwd.pdf");
    }

    #[test]
    fn attachment_file_replaces_dot_name() {
        let root = tempfile::tempdir().unwrap();
        let path =
            write_attachment_file(root.path(), "..", "application/octet-stream", 3, b"x").unwrap();
        assert_eq!(path.file_name().unwrap(), "attachment-3");
    }

    #[test]
    fn single_hop_prefers_lru_then_sqlite_in_source_order() {
        use origami_core::message::ParsedMessage;
        use origami_core::model::{Envelope, EnvelopeSource, Flag, MailboxRole};
        use origami_core::store::Store;

        let store = Store::open_in_memory().unwrap();
        let account = store
            .upsert_account("test", "Test", "t@example.org")
            .unwrap();
        let first = store
            .upsert_folder(&account, "INBOX", MailboxRole::Inbox)
            .unwrap();
        let second = store
            .upsert_folder(&account, "Archive", MailboxRole::Archive)
            .unwrap();
        let third = store
            .upsert_folder(&account, "Sent", MailboxRole::Sent)
            .unwrap();
        for (folder, uid) in [(&first, 1u32), (&second, 2), (&third, 3)] {
            let envelope = Envelope {
                id: format!("m{uid}"),
                mailbox_id: folder.clone(),
                subject: "same".into(),
                from: Vec::new(),
                to: Vec::new(),
                date: None,
                received_at: None,
                flags: vec![Flag::Seen],
                has_attachment: false,
                size: 10,
                server_uid: Some(uid),
                message_id: Some("<same@example.org>".into()),
                thread_id: Some("<same@example.org>".into()),
                keywords: Vec::new(),
                sources: vec![EnvelopeSource {
                    mailbox_id: folder.clone(),
                    server_uid: uid,
                }],
            };
            store.upsert_envelope(folder, &envelope).unwrap();
        }
        let sources = vec![
            MessageSource {
                mailbox_id: first.clone(),
                server_uid: 1,
            },
            MessageSource {
                mailbox_id: second.clone(),
                server_uid: 2,
            },
            MessageSource {
                mailbox_id: third.clone(),
                server_uid: 3,
            },
        ];
        store
            .set_parsed_message(
                &first,
                1,
                &ParsedMessage {
                    text: Some("sqlite-first".into()),
                    ..ParsedMessage::default()
                },
            )
            .unwrap();
        store
            .set_parsed_message(
                &third,
                3,
                &ParsedMessage {
                    text: Some("sqlite-third".into()),
                    ..ParsedMessage::default()
                },
            )
            .unwrap();
        let lru = std::sync::Mutex::new(crate::display_lru::DisplayLru::new(1024, 8));
        lru.lock().unwrap().insert(
            crate::display_lru::display_key(&second, 2),
            ParsedMessage {
                text: Some("lru-second".into()),
                ..ParsedMessage::default()
            },
        );

        // An LRU hit on a later source still beats an SQLite hit on the primary.
        let (index, parsed) = resolve_local_sources(&lru, &store, &sources).unwrap();
        assert_eq!(index, 1);
        assert_eq!(parsed.text.as_deref(), Some("lru-second"));

        // With the LRU cold, SQLite hits resolve in source order and warm the LRU.
        lru.lock().unwrap().clear();
        let (index, parsed) = resolve_local_sources(&lru, &store, &sources).unwrap();
        assert_eq!(index, 0);
        assert_eq!(parsed.text.as_deref(), Some("sqlite-first"));
        assert!(lru
            .lock()
            .unwrap()
            .get(&crate::display_lru::display_key(&first, 1))
            .is_some());

        // No local copy anywhere resolves to None.
        let empty_lru = std::sync::Mutex::new(crate::display_lru::DisplayLru::new(1024, 8));
        let missing = vec![MessageSource {
            mailbox_id: second.clone(),
            server_uid: 99,
        }];
        assert!(resolve_local_sources(&empty_lru, &store, &missing).is_none());
    }

    #[tokio::test]
    async fn first_resolved_tries_sources_in_order_and_surfaces_last_error() {
        let source = |folder: &str, uid: u32| MessageSource {
            mailbox_id: folder.to_string(),
            server_uid: uid,
        };
        let sources = vec![source("a", 1), source("b", 2), source("c", 3)];

        let seen = std::sync::Mutex::new(Vec::new());
        let resolved = first_resolved(&sources, |source| {
            let seen = &seen;
            async move {
                seen.lock()
                    .unwrap()
                    .push((source.mailbox_id.clone(), source.server_uid));
                if source.mailbox_id == "a" {
                    Err("first failed".to_string())
                } else {
                    Ok(source.mailbox_id)
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(resolved.as_deref(), Some("b"));
        assert_eq!(
            *seen.lock().unwrap(),
            vec![("a".to_string(), 1), ("b".to_string(), 2)],
            "resolution must stop at the first successful source"
        );

        let failed = first_resolved(&sources, |source| async move {
            Err::<String, String>(format!("{} failed", source.mailbox_id))
        })
        .await;
        assert_eq!(failed, Err("c failed".to_string()));

        let none = first_resolved::<String, _, _>(&[], |_| async { Ok("unused".to_string()) })
            .await
            .unwrap();
        assert!(none.is_none());
    }

    #[test]
    fn opened_message_uses_the_copy_the_reader_already_showed() {
        use origami_core::message::AttachmentMeta;
        use origami_core::model::{Address, Envelope, Flag, MailboxRole};
        use origami_core::store::Store;

        let store = Store::open_in_memory().unwrap();
        let account = store
            .upsert_account("test", "Test", "t@example.org")
            .unwrap();
        let inbox = store
            .upsert_folder(&account, "INBOX", MailboxRole::Inbox)
            .unwrap();
        let archive = store
            .upsert_folder(&account, "Archive", MailboxRole::Archive)
            .unwrap();
        let mut shown = Envelope {
            id: "shown".into(),
            mailbox_id: String::new(),
            subject: "report".into(),
            from: vec![Address {
                name: None,
                addr: "alice@example.org".into(),
            }],
            to: vec![],
            date: None,
            received_at: None,
            flags: vec![Flag::Seen],
            keywords: vec![],
            has_attachment: true,
            size: 100,
            server_uid: Some(31),
            message_id: Some("same@example.org".into()),
            thread_id: Some("same@example.org".into()),
            sources: vec![],
        };
        let mut cached_copy = shown.clone();
        cached_copy.id = "copy".into();
        cached_copy.server_uid = Some(32);
        store.upsert_envelope(&inbox, &shown).unwrap();
        store.upsert_envelope(&archive, &cached_copy).unwrap();
        shown.server_uid = Some(31);
        store
            .set_parsed_message(
                &archive,
                32,
                &ParsedMessage {
                    attachments: vec![AttachmentMeta {
                        index: 0,
                        part_path: "2".into(),
                        name: Some("report.pdf".into()),
                        mime: "application/pdf".into(),
                        size: 5,
                        inline: false,
                        cid: None,
                    }],
                    ..ParsedMessage::default()
                },
            )
            .unwrap();

        assert!(store.parsed_message(&inbox, 31).unwrap().is_none());
        let mut lru = crate::display_lru::DisplayLru::new(1024, 8);
        let parsed = opened_parsed_message(&mut lru, &store, &inbox, 31).unwrap();
        assert_eq!(parsed.attachments[0].name.as_deref(), Some("report.pdf"));

        lru.insert(
            crate::display_lru::display_key(&inbox, 31),
            ParsedMessage {
                text: Some("from the open view".into()),
                ..ParsedMessage::default()
            },
        );
        let from_view = opened_parsed_message(&mut lru, &store, &inbox, 31).unwrap();
        assert_eq!(from_view.text.as_deref(), Some("from the open view"));
    }

    #[test]
    fn saved_draft_summaries_omit_attachment_payloads_and_flag_remote_copies() {
        let json = r#"{"accountId":"acc-1","draft":{"to":"a@example.org","cc":"","bcc":"","subject":"S","html":"<p>x</p>","composeMode":"plain"},"attachments":[{"name":"big.bin","mime":"application/octet-stream","dataBase64":"QUJD"}]}"#;

        let summaries = parse_saved_composer_draft_summaries(
            vec![("d1".to_string(), json.to_string())],
            |id| id == "d1",
        );

        assert_eq!(summaries.len(), 1);
        let summary = &summaries[0];
        assert_eq!(summary.id, "d1");
        assert_eq!(summary.account_id.as_deref(), Some("acc-1"));
        assert_eq!(summary.attachment_count, 1);
        assert!(summary.has_remote);
        assert_eq!(summary.compose_mode.as_deref(), Some("plain"));
        let serialized = serde_json::to_string(summary).unwrap();
        assert!(!serialized.contains("attachments"));
        assert!(!serialized.contains("QUJD"));
    }

    #[test]
    fn saved_drafts_skip_unparsable_rows() {
        let rows = vec![
            ("good".to_string(), "{\"a\":1}".to_string()),
            ("bad".to_string(), "{oops".to_string()),
        ];

        let parsed = parse_saved_composer_drafts(rows);

        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].id, "good");
    }

    #[test]
    fn attachment_file_keeps_existing_extension() {
        let root = tempfile::tempdir().unwrap();
        let path = write_attachment_file(root.path(), "notes.txt", "text/plain", 1, b"hi").unwrap();
        assert_eq!(path.file_name().unwrap(), "notes.txt");
        assert_eq!(std::fs::read(&path).unwrap(), b"hi");
    }

    #[test]
    fn collapses_sent_mailboxes_per_account_and_sums_counts() {
        let folders = vec![
            Mailbox {
                id: "plain-sent".into(),
                account_id: "account-a".into(),
                name: "Sent".into(),
                role: MailboxRole::Sent,
                subscribed: true,
                total: 4,
                unread: 1,
            },
            Mailbox {
                id: "gmail-sent".into(),
                account_id: "account-a".into(),
                name: "[Gmail]/Sent Mail".into(),
                role: MailboxRole::Sent,
                subscribed: true,
                total: 68,
                unread: 2,
            },
            Mailbox {
                id: "inbox".into(),
                account_id: "account-a".into(),
                name: "INBOX".into(),
                role: MailboxRole::Inbox,
                subscribed: true,
                total: 10,
                unread: 3,
            },
            Mailbox {
                id: "other-account-sent".into(),
                account_id: "account-b".into(),
                name: "Sent".into(),
                role: MailboxRole::Sent,
                subscribed: true,
                total: 7,
                unread: 4,
            },
        ];

        let logical = collapse_folders_with_counts(folders, &HashMap::new());
        let sent = logical
            .iter()
            .find(|folder| folder.account_id == "account-a" && folder.role == MailboxRole::Sent)
            .unwrap();

        assert_eq!(logical.len(), 3);
        assert_eq!(sent.id, "gmail-sent");
        assert_eq!(sent.total, 72);
        assert_eq!(sent.unread, 3);
        assert_eq!(sent.source_ids, vec!["gmail-sent", "plain-sent"]);
        assert_eq!(
            logical
                .iter()
                .filter(|folder| folder.account_id == "account-b")
                .count(),
            1
        );
    }

    #[test]
    fn removed_account_is_absent_from_the_returned_account_list() {
        use origami_core::config::{AccountConfig, Config};
        use origami_core::store::Store;

        let store = Store::open_in_memory().unwrap();
        let account = |name: &str, email: &str| AccountConfig {
            name: name.into(),
            email: email.into(),
            default: false,
            imap: None,
            smtp: None,
            sieve: None,
            signature: None,
            oauth_provider: None,
        };
        let mut config = Config::default();
        config
            .accounts
            .insert("work".into(), account("Work", "w@example.org"));
        config
            .accounts
            .insert("home".into(), account("Home", "h@example.org"));

        assert_eq!(account_dtos_from_config(&store, &config).unwrap().len(), 2);

        config.accounts.remove("work");
        let after = account_dtos_from_config(&store, &config).unwrap();
        assert_eq!(after.len(), 1);
        assert_eq!(after[0].id, "home");

        // A repeated removal of an unknown account is a no-op.
        config.accounts.remove("work");
        assert_eq!(account_dtos_from_config(&store, &config).unwrap().len(), 1);
    }
}
