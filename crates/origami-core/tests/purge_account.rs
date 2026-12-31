//! Account removal: the store rows and the cached bodies only that account
//! owned are deleted, while another account's copies keep working.

use std::time::Duration;

use origami_core::blob::BlobStore;
use origami_core::config::AccountConfig;
use origami_core::model::{Address, Envelope, MailboxRole};
use origami_core::store::Store;
use origami_core::sync::SyncEngine;

fn envelope(uid: u32, subject: &str, message_id: &str) -> Envelope {
    Envelope {
        id: format!("row-{uid}-{message_id}"),
        mailbox_id: String::new(),
        subject: subject.to_string(),
        from: vec![Address {
            name: None,
            addr: "sender@example.org".into(),
        }],
        to: vec![],
        date: Some("Sat, 18 Jul 2026 10:00:00 +0000".into()),
        received_at: Some(1_700_000_000 + uid as i64),
        flags: vec![],
        keywords: vec![],
        has_attachment: false,
        size: 64,
        server_uid: Some(uid),
        message_id: Some(message_id.to_string()),
        thread_id: Some(message_id.to_string()),
        sources: vec![],
    }
}

#[tokio::test]
async fn purge_account_removes_exclusive_blobs_and_keeps_shared_ones() {
    let dir = tempfile::tempdir().unwrap();
    let blobs = BlobStore::open(&dir.path().join("blobs")).unwrap();
    let store = Store::open_in_memory().unwrap();
    let engine = std::sync::Arc::new(SyncEngine::new(store.clone(), blobs));

    let removed = store
        .upsert_account("work", "Work", "w@example.org")
        .unwrap();
    let kept = store
        .upsert_account("home", "Home", "h@example.org")
        .unwrap();
    let removed_folder = store
        .upsert_folder(&removed, "INBOX", MailboxRole::Inbox)
        .unwrap();
    let kept_folder = store
        .upsert_folder(&kept, "INBOX", MailboxRole::Inbox)
        .unwrap();

    let shared = engine.blobs().put(b"shared body").unwrap();
    let exclusive = engine.blobs().put(b"exclusive body").unwrap();

    // The same body cached by both accounts.
    store
        .upsert_envelope(
            &removed_folder,
            &envelope(1, "shared", "<shared@example.org>"),
        )
        .unwrap();
    store
        .set_body(&removed_folder, 1, &shared, "shared body")
        .unwrap();
    store
        .upsert_envelope(&kept_folder, &envelope(1, "shared", "<shared@example.org>"))
        .unwrap();
    store
        .set_body(&kept_folder, 1, &shared, "shared body")
        .unwrap();

    // A body only the removed account references.
    store
        .upsert_envelope(
            &removed_folder,
            &envelope(2, "exclusive", "<exclusive@example.org>"),
        )
        .unwrap();
    store
        .set_body(&removed_folder, 2, &exclusive, "exclusive body")
        .unwrap();

    let removed_count = engine.purge_account("work", Some(&removed)).await.unwrap();

    assert_eq!(removed_count, 1, "only the exclusive body is deleted");
    assert!(
        !engine.blobs().contains(&exclusive),
        "exclusive cached body is gone"
    );
    assert!(
        engine.blobs().contains(&shared),
        "body still referenced by the remaining account is kept"
    );
    assert_eq!(store.account_db_id("work").unwrap(), None);
    assert!(store.list_folders(&removed).unwrap().is_empty());
    assert!(store.get_envelope(&removed_folder, 1).unwrap().is_none());
    assert!(store.get_envelope(&kept_folder, 1).unwrap().is_some());
    store.assert_invariants().unwrap();

    // A prefetch task queued around removal must not re-create the account.
    let config = AccountConfig {
        name: "Work".into(),
        email: "w@example.org".into(),
        default: false,
        imap: None,
        smtp: None,
        sieve: None,
        signature: None,
        oauth_provider: None,
    };
    engine.spawn_recent_prefetch("work".to_string(), config, None);
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(
        store.account_db_id("work").unwrap().is_none(),
        "a late background prefetch must not resurrect a removed account"
    );
}
