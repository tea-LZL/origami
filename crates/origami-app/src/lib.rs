pub mod commands;
pub mod display_lru;
mod notifications;
mod oauth_flow;
#[cfg(desktop)]
mod single_instance;
pub mod state;

use origami_core::model::Flag;
use tauri::Manager;

#[cfg(desktop)]
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
#[cfg(desktop)]
use tauri::tray::TrayIconBuilder;
#[cfg(desktop)]
use tauri::DragDropEvent;
#[cfg(desktop)]
use tauri::WindowEvent;

fn is_navigation_allowed(url: &url::Url) -> bool {
    matches!(url.scheme(), "tauri")
        || url.host_str() == Some("tauri.localhost")
        || (cfg!(debug_assertions)
            && matches!(url.host_str(), Some("localhost" | "127.0.0.1")))
        // Sandboxed email `srcdoc` documents navigate as about:srcdoc.
        || url.as_str() == "about:srcdoc"
}

/// Link protocols a page is allowed to hand to the desktop.
///
/// The email frame's sandbox enables scripting so the parent-side click
/// interceptor (`MessageView`) runs — WebKitGTK drops JS listeners on a
/// script-disabled document. Email scripts stay dead because the frame's own
/// CSP keeps `script-src 'none'`. This guard is the backstop for activations
/// the interceptor does not see: keyboard activation, modifier clicks, and
/// anything that still resolves to a frame navigation.
fn is_external_link(url: &url::Url) -> bool {
    matches!(url.scheme(), "http" | "https" | "mailto")
}

/// Hand an external link to the system handler; the app webview stays put.
fn open_external_link(url: &url::Url) {
    match open::that_detached(url.as_str()) {
        Ok(()) => tracing::info!(%url, "opened external link"),
        Err(error) => tracing::warn!("cannot open external link {url}: {error}"),
    }
}

/// Minimum gap between tray badge refreshes during a new-mail burst. The
/// unread count is a full-table scan; bursts must not run one per message.
const BADGE_MIN_INTERVAL: std::time::Duration = std::time::Duration::from_millis(500);

fn badge_update_due(last: Option<std::time::Instant>, now: std::time::Instant) -> bool {
    last.is_none_or(|at| now.saturating_duration_since(at) >= BADGE_MIN_INTERVAL)
}

#[cfg(desktop)]
fn show_main_window<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    let Some(window) = app.get_webview_window("main") else {
        tracing::warn!("cannot restore Origami: main window is missing");
        return;
    };
    if let Err(error) = window.show() {
        tracing::warn!("cannot show Origami window: {error}");
    }
    if let Err(error) = window.unminimize() {
        tracing::warn!("cannot unminimize Origami window: {error}");
    }
    if let Err(error) = window.set_focus() {
        tracing::warn!("cannot focus Origami window: {error}");
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "origami=info".into()),
        )
        .init();

    let builder = tauri::Builder::default();

    builder
        .plugin(
            tauri::plugin::Builder::<tauri::Wry, ()>::new("navigation-guard")
                .on_navigation(|webview, url| {
                    if webview.label() != "main" {
                        return true;
                    }
                    tracing::debug!(%url, "webview navigation request");
                    if is_navigation_allowed(url) {
                        return true;
                    }
                    // A mail anchor click lands here. Open it in the desktop
                    // handler, then refuse the navigation so the webview keeps
                    // showing the message.
                    if is_external_link(url) {
                        open_external_link(url);
                    }
                    false
                })
                .build(),
        )
        .setup(|app| {
            #[cfg(desktop)]
            single_instance::init(app, |app, _args, _cwd| show_main_window(app));

            let app_state = state::AppState::new().map_err(|error| {
                std::io::Error::other(format!("cannot initialize Origami state: {error}"))
            })?;
            app.manage(app_state);

            let tray_slot: std::sync::Arc<std::sync::Mutex<Option<tauri::tray::TrayIcon>>> =
                std::sync::Arc::new(std::sync::Mutex::new(None));

            #[cfg(desktop)]
            {
                let window = app
                    .get_webview_window("main")
                    .ok_or_else(|| "main window was not created".to_string())?;
                let hidden_window = window.clone();
                let state_handle = app.handle().clone();
                window.on_window_event(move |event| match event {
                    WindowEvent::CloseRequested { api, .. } => {
                        api.prevent_close();
                        if let Err(error) = hidden_window.hide() {
                            tracing::warn!("cannot hide Origami window: {error}");
                        }
                    }
                    // Native drag-drop replaces HTML5 file drops, which the
                    // GTK handler would swallow. Authorize the dropped paths
                    // so the composer can read exactly these files.
                    WindowEvent::DragDrop(DragDropEvent::Enter { paths, .. })
                    | WindowEvent::DragDrop(DragDropEvent::Drop { paths, .. }) => {
                        tracing::debug!(?paths, "native drag-drop paths");
                        state_handle
                            .state::<state::AppState>()
                            .dropped_paths
                            .authorize(paths.clone());
                    }
                    _ => {}
                });

                let open =
                    MenuItem::with_id(app, "open-origami", "Open Origami", true, None::<&str>)?;
                let separator = PredefinedMenuItem::separator(app)?;
                let quit =
                    MenuItem::with_id(app, "quit-origami", "Quit Origami", true, None::<&str>)?;
                let menu = Menu::with_items(app, &[&open, &separator, &quit])?;
                let open_id = open.id().clone();
                let quit_id = quit.id().clone();
                let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/icon.png"))?;
                let tray = TrayIconBuilder::with_id("origami-tray")
                    .icon(icon)
                    .menu(&menu)
                    .tooltip("Origami")
                    .on_menu_event(move |app, event| {
                        if event.id == open_id {
                            show_main_window(app);
                        } else if event.id == quit_id {
                            app.state::<state::AppState>().shutdown();
                            app.exit(0);
                        }
                    })
                    .build(app)?;
                tray_slot.lock().unwrap().replace(tray);
            }

            let state = app.state::<state::AppState>();
            let mut events = state.engine.subscribe();
            let handle = app.handle().clone();
            let account_errors = state.account_errors.clone();
            let syncing_accounts = state.syncing_accounts.clone();
            let badge_tray = tray_slot.clone();
            tauri::async_runtime::spawn(async move {
                use tauri::Emitter;
                let mut bookkeeping = notifications::NotificationBookkeeping::new(1);
                let mut last_badge_at: Option<std::time::Instant> = None;

                fn update_unread_badge(
                    handle: &tauri::AppHandle,
                    tray: &std::sync::Mutex<Option<tauri::tray::TrayIcon>>,
                ) {
                    let state = handle.state::<state::AppState>();
                    let unread = state.store.total_unread().unwrap_or(0);
                    let tooltip = if unread > 0 {
                        format!("Origami — {unread} unread")
                    } else {
                        "Origami".to_string()
                    };
                    if let Some(tray) = tray.lock().unwrap().as_ref() {
                        let _ = tray.set_tooltip(Some(tooltip));
                    }
                }

                fn account_name(handle: &tauri::AppHandle, account_id: &str) -> String {
                    handle
                        .state::<state::AppState>()
                        .read_config()
                        .accounts
                        .get(account_id)
                        .map(|account| account.name.clone())
                        .unwrap_or_else(|| account_id.to_string())
                }

                // Trailing badge refresh: a burst that lands inside the debounce
                // window still ends with an accurate count.
                let badge_dirty = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
                {
                    let handle = handle.clone();
                    let tray = badge_tray.clone();
                    let dirty = badge_dirty.clone();
                    tauri::async_runtime::spawn(async move {
                        loop {
                            tokio::time::sleep(BADGE_MIN_INTERVAL).await;
                            if dirty.swap(false, std::sync::atomic::Ordering::Relaxed) {
                                update_unread_badge(&handle, &tray);
                            }
                        }
                    });
                }
                loop {
                    match events.recv().await {
                        Ok(event) => {
                            let received = std::time::Instant::now();
                            tracing::debug!(
                                target: "origami::timing",
                                phase = "event_received",
                                "timing"
                            );
                            // Status bookkeeping lands before the UI is told:
                            // the event makes the UI poll these maps.
                            match &event {
                                origami_core::sync::SyncEvent::AccountSyncStarted {
                                    account_id,
                                } => {
                                    syncing_accounts.lock().unwrap().insert(account_id.clone());
                                }
                                origami_core::sync::SyncEvent::Error {
                                    account_id,
                                    message,
                                    ..
                                } => {
                                    syncing_accounts.lock().unwrap().remove(account_id);
                                    account_errors
                                        .lock()
                                        .unwrap()
                                        .insert(account_id.clone(), message.clone());
                                }
                                origami_core::sync::SyncEvent::AccountSynced {
                                    account_id, ..
                                } => {
                                    syncing_accounts.lock().unwrap().remove(account_id);
                                    account_errors.lock().unwrap().remove(account_id);
                                    bookkeeping.forget_account(account_id);
                                }
                                // An INBOX-only wake emits FolderSynced but no
                                // AccountSynced; a successful folder sync is
                                // proof the account is reachable again.
                                origami_core::sync::SyncEvent::FolderSynced {
                                    account_id, ..
                                } => {
                                    account_errors.lock().unwrap().remove(account_id);
                                }
                                _ => {}
                            }
                            if let Err(e) = handle.emit("sync-event", &event) {
                                tracing::warn!("cannot emit sync event: {e}");
                            }
                            tracing::debug!(
                                target: "origami::timing",
                                phase = "event_forwarded",
                                forward_ms = received.elapsed().as_millis() as u64,
                                "timing"
                            );
                            // Notifications and the badge are advisory. Never
                            // let DBus or the unread count delay the list.
                            if let origami_core::sync::SyncEvent::NewEnvelope {
                                account_id,
                                folder,
                                envelope,
                            } = &event
                            {
                                let state = handle.state::<state::AppState>();
                                let settings = state.read_config().notifications;
                                let folder_role = state.store.folder_role(folder).ok().flatten();
                                let logical_id = envelope.logical_id(account_id);
                                let unread = !envelope.flags.contains(&Flag::Seen);
                                let from = envelope
                                    .from
                                    .first()
                                    .map(|a| a.name.clone().unwrap_or_else(|| a.addr.clone()))
                                    .unwrap_or_default();
                                let mut show = |draft: notifications::NotificationDraft| {
                                    // notify_rust blocks on DBus; keep it off
                                    // the event loop.
                                    std::mem::drop(tauri::async_runtime::spawn_blocking(
                                        move || {
                                            notifications::show_notification(&draft);
                                        },
                                    ));
                                };
                                let notified = notifications::notify_new_mail(
                                    &mut bookkeeping,
                                    &settings,
                                    &account_name(&handle, account_id),
                                    account_id,
                                    &logical_id,
                                    folder_role,
                                    unread,
                                    &envelope.subject,
                                    &from,
                                    &mut show,
                                );
                                let now = std::time::Instant::now();
                                if notified {
                                    if badge_update_due(last_badge_at, now) {
                                        update_unread_badge(&handle, &badge_tray);
                                        last_badge_at = Some(now);
                                        badge_dirty
                                            .store(false, std::sync::atomic::Ordering::Relaxed);
                                    } else {
                                        // Suppressed by the debounce: let the
                                        // ticker correct the count.
                                        badge_dirty
                                            .store(true, std::sync::atomic::Ordering::Relaxed);
                                    }
                                }
                            }
                            if let origami_core::sync::SyncEvent::AccountSynced { .. } = &event {
                                update_unread_badge(&handle, &badge_tray);
                                last_badge_at = Some(std::time::Instant::now());
                            }
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                            tracing::warn!("UI lagged {n} sync events behind");
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
            });
            // Subscribe before starting sync so initial lifecycle events
            // cannot be missed by the status tracker.
            state.spawn_sync_loops();
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::app_info,
            commands::list_accounts,
            commands::list_folders,
            commands::create_folder,
            commands::set_folder_subscribed,
            commands::rename_folder,
            commands::delete_folder,
            commands::list_envelopes,
            commands::get_envelopes_by_ids,
            commands::count_envelopes_by_ids,
            commands::resolve_legacy_label_threads,
            commands::list_unified_inbox,
            commands::get_cached_message,
            commands::get_message,
            commands::get_message_any,
            commands::get_message_raw,
            commands::adopt_server_draft,
            commands::get_attachment,
            commands::open_attachment,
            commands::open_external_url,
            commands::store_flags,
            commands::store_flags_batch,
            commands::mark_folder_read,
            commands::store_keywords_batch,
            commands::move_messages,
            commands::delete_messages,
            commands::empty_trash,
            commands::sync_now,
            commands::prefetch_display,
            commands::prefetch_messages,
            commands::prefetch_selected_folder,
            commands::prefetch_history,
            commands::clear_prefetch_failures,
            commands::download_progress,
            commands::trim_display_cache,
            commands::search,
            commands::search_count,
            commands::thread_envelopes,
            commands::search_page,
            commands::list_saved_searches,
            commands::save_search,
            commands::delete_saved_search,
            commands::list_rules,
            commands::preview_rule,
            commands::save_rule,
            commands::delete_rule,
            commands::reorder_rules,
            commands::run_rules_now,
            commands::sync_sieve,
            commands::list_keywords,
            commands::list_correspondents,
            commands::save_composer_draft,
            commands::list_composer_drafts,
            commands::list_composer_draft_summaries,
            commands::sync_composer_draft,
            commands::delete_composer_draft,
            commands::send_message,
            commands::save_send_snapshot,
            commands::list_send_snapshots,
            commands::delete_send_snapshot,
            commands::provider_hints,
            commands::oauth_client_id,
            commands::oauth_sign_in,
            commands::add_account,
            commands::remove_account,
            commands::account_statuses,
            commands::list_outbox,
            commands::reopen_outbox_entry,
            commands::discard_outbox_entry,
            commands::read_dropped_file,
            commands::startup_notice,
            commands::retry_outbox,
            commands::get_notification_settings,
            commands::update_notification_settings,
            commands::get_account_settings,
            commands::update_account,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Origami")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                #[cfg(desktop)]
                single_instance::destroy(app);
            }
            // Cover every exit path, not just tray quit: Tauri ends the process
            // with std::process::exit, so this is the last chance to checkpoint.
            if matches!(
                event,
                tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit
            ) {
                app.state::<state::AppState>().shutdown();
            }
        });
}

#[cfg(test)]
mod tests {
    use super::{badge_update_due, is_external_link, is_navigation_allowed, BADGE_MIN_INTERVAL};
    use std::time::{Duration, Instant};

    #[test]
    fn first_badge_update_is_due() {
        assert!(badge_update_due(None, Instant::now()));
    }

    #[test]
    fn badge_update_is_debounced_between_burst_messages() {
        let now = Instant::now();
        assert!(!badge_update_due(Some(now), now));
        assert!(!badge_update_due(
            Some(now),
            now + BADGE_MIN_INTERVAL - Duration::from_millis(1)
        ));
        assert!(badge_update_due(Some(now), now + BADGE_MIN_INTERVAL));
    }

    #[test]
    fn allows_sandboxed_email_srcdoc_navigation() {
        assert!(is_navigation_allowed(
            &url::Url::parse("about:srcdoc").unwrap()
        ));
    }

    #[test]
    fn still_rejects_untrusted_navigation() {
        assert!(!is_navigation_allowed(
            &url::Url::parse("https://example.com").unwrap()
        ));
    }

    #[test]
    fn classifies_external_link_targets() {
        for target in [
            "http://example.com/a",
            "https://example.com/a?b=1#c",
            "mailto:someone@example.com",
        ] {
            assert!(
                is_external_link(&url::Url::parse(target).unwrap()),
                "{target} should open outside the app"
            );
            assert!(
                !is_navigation_allowed(&url::Url::parse(target).unwrap()),
                "{target} must not navigate the webview"
            );
        }
        for target in [
            "javascript:alert(1)",
            "data:text/html,<p>x</p>",
            "file:///etc/passwd",
            "about:srcdoc",
            "tauri://localhost/index.html",
        ] {
            assert!(
                !is_external_link(&url::Url::parse(target).unwrap()),
                "{target} is not a desktop link target"
            );
        }
    }
}
