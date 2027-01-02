//! Origami core sidecar for the Chromium (Electron) shell.
//!
//! Speaks JSON-lines on stdin/stdout:
//!   request:  {"id":1,"cmd":"list_folders","args":{"accountDbId":null}}
//!   response: {"id":1,"ok":true,"result":[...]}
//!          or {"id":1,"ok":false,"error":"...message..."}
//!
//! The Electron shell forwards every Tauri-style invoke from the lifted
//! Proton frontend here; this binary owns the same AppState (store, sync
//! engine, IMAP pools) the Tauri app uses. Logs go to stderr only, so
//! stdout stays a clean protocol channel.

use std::sync::Arc;

use origami_app_lib::commands;
use origami_app_lib::state::AppState;
use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

type DispatchResult = Result<Value, String>;

/// Serialize one response as a single JSON line. U+2028/U+2029 are valid raw
/// JSON string characters, but Node's readline treats them as line terminators
/// (ECMAScript line endings), which would split a response and hang the
/// caller. Escape them so the framing delimiter is only `\n`.
fn encode_response(response: &Value) -> String {
    let line = response.to_string();
    if line.contains(['\u{2028}', '\u{2029}']) {
        line.replace('\u{2028}', "\\u2028")
            .replace('\u{2029}', "\\u2029")
    } else {
        line
    }
}

fn req<T: DeserializeOwned>(args: &Value, key: &str) -> Result<T, String> {
    let v = args
        .get(key)
        .ok_or_else(|| format!("missing argument `{key}`"))?;
    serde_json::from_value(v.clone()).map_err(|e| format!("invalid argument `{key}`: {e}"))
}

fn opt<T: DeserializeOwned>(args: &Value, key: &str) -> Option<T> {
    args.get(key)
        .and_then(|v| if v.is_null() { None } else { Some(v.clone()) })
        .and_then(|v| serde_json::from_value(v).ok())
}

fn ok<T: serde::Serialize>(r: commands::CmdResult<T>) -> DispatchResult {
    let v = r?;
    Ok(serde_json::to_value(v).unwrap_or(Value::Null))
}

async fn dispatch(state: &AppState, cmd: &str, args: &Value) -> DispatchResult {
    match cmd {
        "app_info" => Ok(serde_json::to_value(commands::app_info()).unwrap_or(Value::Null)),
        "list_accounts" => ok(commands::list_accounts_impl(state)),
        "list_folders" => ok(commands::list_folders_impl(state, opt(args, "accountDbId"))),
        "list_unified_inbox" => ok(commands::list_unified_inbox_impl(
            state,
            opt(args, "page").unwrap_or(1),
            opt(args, "pageSize").unwrap_or(50),
            opt(args, "unreadOnly"),
        )
        .await),
        "get_envelopes_by_ids" => {
            ok(commands::get_envelopes_by_ids_impl(state, req(args, "ids")?).await)
        }
        "count_envelopes_by_ids" => {
            ok(commands::count_envelopes_by_ids_impl(state, req(args, "ids")?).await)
        }
        "resolve_legacy_label_threads" => {
            ok(commands::resolve_legacy_label_threads_impl(state, req(args, "threadIds")?).await)
        }
        "list_label_envelopes" => ok(commands::list_label_envelopes_impl(
            state,
            req(args, "folderIds")?,
            opt(args, "page").unwrap_or(1),
            opt(args, "pageSize").unwrap_or(50),
            opt(args, "unreadOnly"),
            opt(args, "begin"),
            opt(args, "end"),
            opt(args, "attachmentsOnly"),
            opt(args, "starredOnly"),
            opt(args, "readOnly"),
            opt(args, "category"),
        )
        .await),
        "count_label_envelopes" => ok(commands::count_label_envelopes_impl(
            state,
            req(args, "folderIds")?,
            opt(args, "begin"),
            opt(args, "end"),
            opt(args, "unreadOnly"),
            opt(args, "attachmentsOnly"),
            opt(args, "starredOnly"),
            opt(args, "readOnly"),
            opt(args, "category"),
        )),
        "category_counts" => ok(commands::category_counts_impl(
            state,
            req(args, "folderIds")?,
        )),
        "category_overrides" => ok(commands::category_overrides_impl(state)),
        "set_category_overrides" => ok(commands::set_category_overrides_impl(
            state,
            req(args, "entries")?,
            req(args, "category")?,
        )),
        "replace_category_overrides" => ok(commands::replace_category_overrides_impl(
            state,
            req(args, "rows")?,
        )),
        "delete_category_override" => ok(commands::delete_category_override_impl(
            state,
            req(args, "scope")?,
            req(args, "key")?,
        )),
        "clear_category_overrides" => ok(commands::clear_category_overrides_impl(state)),
        "mail_date_counts" => ok(commands::mail_date_counts_impl(
            state,
            req(args, "begin")?,
            req(args, "end")?,
            opt(args, "unreadOnly"),
        )),
        "list_envelopes" => ok(commands::list_envelopes_impl(
            state,
            req(args, "folderId")?,
            opt(args, "page").unwrap_or(1),
            opt(args, "pageSize").unwrap_or(50),
            opt(args, "unreadOnly"),
        )
        .await),
        "thread_envelopes" => ok(commands::thread_envelopes_impl(
            state,
            req(args, "folderId")?,
            req(args, "threadId")?,
        )),
        "get_cached_message" => ok(commands::get_cached_message_impl(
            state,
            req(args, "folderId")?,
            req(args, "serverUid")?,
        )),
        "get_message" => {
            ok(
                commands::get_message_impl(state, req(args, "folderId")?, req(args, "serverUid")?)
                    .await,
            )
        }
        "get_message_any" => ok(commands::get_message_any_impl(state, req(args, "sources")?).await),
        "search" => ok(commands::search_impl(
            state,
            req(args, "query")?,
            opt(args, "limit"),
        )),
        "search_count" => {
            let query = req(args, "query")?;
            match opt(args, "category") {
                Some(category) => ok(commands::search_count_category_impl(state, query, category)),
                None => ok(commands::search_count_impl(state, query)),
            }
        }
        "search_page" => {
            let query = req(args, "query")?;
            let page = opt(args, "page").unwrap_or(1);
            let page_size = opt(args, "pageSize").unwrap_or(200);
            match opt(args, "category") {
                Some(category) => ok(commands::search_page_category_impl(
                    state, query, page, page_size, category,
                )),
                None => ok(commands::search_page_impl(state, query, page, page_size)),
            }
        }
        "save_composer_draft" => ok(commands::save_composer_draft_impl(
            state,
            req(args, "id")?,
            req(args, "draft")?,
        )),
        "list_composer_drafts" => ok(commands::list_composer_drafts_impl(state)),
        "list_composer_draft_summaries" => ok(commands::list_composer_draft_summaries_impl(state)),
        "sync_composer_draft" => {
            ok(commands::sync_composer_draft_impl(state, req(args, "id")?).await)
        }
        "adopt_server_draft" => ok(commands::adopt_server_draft_impl(
            state,
            req(args, "folderId")?,
            req(args, "serverUid")?,
        )
        .await),
        "delete_composer_draft" => {
            ok(commands::delete_composer_draft_impl(state, req(args, "id")?).await)
        }
        "send_message" => ok(commands::send_message_impl(state, req(args, "draft")?).await),
        "save_send_snapshot" => ok(commands::save_send_snapshot_impl(
            state,
            req(args, "entryId")?,
            req(args, "snapshot")?,
        )),
        "list_send_snapshots" => ok(commands::list_send_snapshots_impl(state)),
        "delete_send_snapshot" => ok(commands::delete_send_snapshot_impl(
            state,
            req(args, "entryId")?,
        )),
        "store_flags" => ok(commands::store_flags_impl(
            state,
            req(args, "folderId")?,
            req(args, "serverUid")?,
            req(args, "flags")?,
        )
        .await),
        "move_messages" => ok(commands::move_messages_impl(
            state,
            req(args, "folderId")?,
            req(args, "destinationFolderId")?,
            req(args, "serverUids")?,
        )
        .await),
        "delete_messages" => ok(commands::delete_messages_impl(
            state,
            req(args, "folderId")?,
            req(args, "serverUids")?,
        )
        .await),
        "list_correspondents" => {
            ok(commands::list_correspondents_impl(state, opt(args, "limit")).await)
        }
        "account_statuses" => ok(commands::account_statuses_impl(state).await),
        "get_notification_settings" => ok(commands::get_notification_settings_impl(state)),
        "update_notification_settings" => ok(commands::update_notification_settings_impl(
            state,
            req(args, "settings")?,
        )),
        "startup_notice" => {
            Ok(serde_json::to_value(commands::startup_notice_impl(state)).unwrap_or(Value::Null))
        }
        "storage_usage" => {
            Ok(serde_json::to_value(commands::storage_usage_impl()).unwrap_or(Value::Null))
        }
        "get_attachment" => ok(commands::get_attachment_impl(
            state,
            req(args, "folderId")?,
            req(args, "serverUid")?,
            req(args, "index")?,
        )
        .await),
        "prefetch_messages" => {
            ok(commands::prefetch_messages_impl(state, req(args, "requests")?).await)
        }
        "download_progress" => ok(commands::download_progress_impl(state).await),
        "prefetch_history" => ok(commands::prefetch_history_impl(state, opt(args, "limit")).await),
        "clear_prefetch_failures" => ok(commands::clear_prefetch_failures_impl(state)),
        "proxy_remote_image" => ok(commands::proxy_remote_image_impl(
            req(args, "url")?,
            opt(args, "dryRun").unwrap_or(false),
        )
        .await),
        "record_message_security" => ok(commands::record_message_security_impl(
            state,
            req(args, "accountDbId")?,
            req(args, "messageId")?,
            req(args, "html")?,
        )),
        "delete_message_security" => ok(commands::delete_message_security_impl(
            state,
            req(args, "accountDbId")?,
            req(args, "messageId")?,
        )),
        "security_stats" => ok(commands::security_stats_impl(state)),
        "add_account" => ok(commands::add_account_impl(
            state,
            req(args, "accountId")?,
            req(args, "name")?,
            req(args, "email")?,
            opt(args, "imapHost"),
            opt(args, "imapPort"),
            opt(args, "smtpHost"),
            opt(args, "smtpPort"),
            req(args, "auth")?,
            req(args, "username")?,
            opt(args, "password"),
            opt(args, "oauthAccessToken"),
            opt(args, "oauthRefreshToken"),
            opt(args, "oauthProvider"),
        )
        .await),
        "remove_account" => ok(commands::remove_account_impl(state, req(args, "accountId")?).await),
        "update_account" => ok(commands::update_account_impl(
            state,
            req(args, "accountId")?,
            opt(args, "name"),
            opt(args, "email"),
            opt(args, "imapHost"),
            opt(args, "imapPort"),
            opt(args, "smtpHost"),
            opt(args, "smtpPort"),
            opt(args, "auth"),
            opt(args, "username"),
            opt(args, "password"),
            opt(args, "oauthAccessToken"),
            opt(args, "oauthRefreshToken"),
            opt(args, "signature"),
            opt(args, "oauthProvider"),
        )
        .await),
        "get_account_settings" => ok(commands::get_account_settings_impl(
            state,
            req(args, "accountId")?,
        )),
        "sync_now" => ok(commands::sync_now_impl(state, opt(args, "accountId")).await),
        "retry_outbox" => {
            let entry_id = args.get("entryId").and_then(Value::as_i64);
            ok(commands::retry_outbox_impl(state, req(args, "accountId")?, entry_id).await)
        }
        "list_outbox" => ok(commands::list_outbox_impl(state, req(args, "accountId")?)),
        "reopen_outbox_entry" => ok(commands::reopen_outbox_entry_impl(state, req(args, "id")?)),
        "discard_outbox_entry" => ok(commands::discard_outbox_entry_impl(state, req(args, "id")?)),
        "create_folder" => {
            ok(
                commands::create_folder_impl(state, req(args, "accountId")?, req(args, "name")?)
                    .await,
            )
        }
        "rename_folder" => {
            ok(
                commands::rename_folder_impl(state, req(args, "folderId")?, req(args, "name")?)
                    .await,
            )
        }
        "delete_folder" => ok(commands::delete_folder_impl(state, req(args, "folderId")?).await),
        "set_folder_subscribed" => ok(commands::set_folder_subscribed_impl(
            state,
            req(args, "folderId")?,
            req(args, "subscribed")?,
        )
        .await),
        "provider_hints" => Ok(serde_json::to_value(commands::provider_hints_impl(req(
            args, "email",
        )?))
        .unwrap_or(Value::Null)),
        "list_rules" => ok(commands::list_rules_impl(state)),
        "run_rules_now" => ok(commands::run_rules_now_impl(state, opt(args, "accountId")).await),
        _ => Err(format!("unknown command `{cmd}`")),
    }
}

fn sync_event_payload(
    event: Result<origami_core::sync::SyncEvent, tokio::sync::broadcast::error::RecvError>,
) -> Option<Value> {
    match event {
        Ok(event) => Some(json!({"event": "sync-event", "payload": event})),
        // The renderer missed events while stdout was busy. Tell it to do a
        // full refresh instead of silently dropping updates.
        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
            Some(json!({"event": "sync-event", "payload": {"type": "resync"}}))
        }
        Err(tokio::sync::broadcast::error::RecvError::Closed) => None,
    }
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "origami=info".into()),
        )
        .with_writer(std::io::stderr)
        .init();
    // Route tauri::async_runtime spawns (sync loops, blocking scans) onto
    // this runtime instead of Tauri's lazily-created global one.
    tauri::async_runtime::set(tokio::runtime::Handle::current());

    let state = Arc::new(AppState::new().expect("failed to initialize Origami state"));
    let stdout = Arc::new(tokio::sync::Mutex::new(tokio::io::stdout()));
    // Forward core sync/send/outbox events to the Electron shell so the
    // renderer can refresh lists/counters and surface send failures live.
    let mut sync_events = state.engine.subscribe();
    let event_stdout = stdout.clone();
    tauri::async_runtime::spawn(async move {
        while let Some(payload) = sync_event_payload(sync_events.recv().await) {
            let line = encode_response(&payload);
            let mut out = event_stdout.lock().await;
            let _ = out.write_all(format!("{line}\n").as_bytes()).await;
            let _ = out.flush().await;
        }
    });
    state.spawn_sync_loops();
    state.ensure_prefetch_workers();

    let stdin = tokio::io::stdin();
    let mut lines = BufReader::new(stdin).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let request: Value = match serde_json::from_str(line) {
            Ok(v) => v,
            Err(e) => {
                eprintln!("sidecar: ignoring malformed request: {e}");
                continue;
            }
        };
        let id = request.get("id").cloned().unwrap_or(Value::Null);
        let cmd = request
            .get("cmd")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let args = request.get("args").cloned().unwrap_or(json!({}));
        let state = state.clone();
        let stdout = stdout.clone();
        tokio::spawn(async move {
            let response = match dispatch(&state, &cmd, &args).await {
                Ok(result) => json!({"id": id, "ok": true, "result": result}),
                Err(error) => json!({"id": id, "ok": false, "error": error}),
            };
            let line = encode_response(&response);
            let mut out = stdout.lock().await;
            let _ = out.write_all(format!("{line}\n").as_bytes()).await;
            let _ = out.flush().await;
        });
    }
    state.shutdown();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sync_event_line_serializes_send_finish_metadata() {
        let event = origami_core::sync::SyncEvent::SendFinished {
            account_id: "acc".into(),
            entry_id: Some(7),
            delivered: false,
            terminal: true,
            error: Some("Connection refused".into()),
        };
        let line = encode_response(&json!({"event": "sync-event", "payload": event}));
        let parsed: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(parsed["event"], "sync-event");
        assert_eq!(parsed["payload"]["type"], "sendFinished");
        assert_eq!(parsed["payload"]["entryId"], 7);
        assert_eq!(parsed["payload"]["terminal"], true);
        assert_eq!(parsed["payload"]["delivered"], false);
    }

    #[test]
    fn lagged_sync_event_maps_to_resync_payload() {
        let payload = sync_event_payload(Err(tokio::sync::broadcast::error::RecvError::Lagged(3)))
            .expect("lagged event should emit resync");
        assert_eq!(payload["event"], "sync-event");
        assert_eq!(payload["payload"]["type"], "resync");
        assert!(
            sync_event_payload(Err(tokio::sync::broadcast::error::RecvError::Closed)).is_none()
        );
    }

    #[test]
    fn response_line_escapes_unicode_line_separators() {
        let response = json!({
            "id": 7,
            "ok": true,
            "result": {"html": "before\u{2028}middle\u{2029}after"}
        });
        let line = encode_response(&response);
        assert!(!line.contains('\u{2028}'));
        assert!(!line.contains('\u{2029}'));
        assert!(!line.contains('\n'));
        let parsed: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(
            parsed["result"]["html"],
            "before\u{2028}middle\u{2029}after"
        );
    }
}
