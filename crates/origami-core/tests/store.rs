//! Store unit tests (in-memory SQLite).

use origami_core::message::ParsedMessage;
use origami_core::model::{Address, Envelope, Flag, MailboxRole, OutboxOp, SyncState};
use origami_core::rules::{Rule, RuleAction};
use origami_core::store::{DraftRemote, Store};

fn envelope(uid: u32, subject: &str) -> Envelope {
    Envelope {
        id: uuid::Uuid::now_v7().to_string(),
        mailbox_id: String::new(),
        subject: subject.to_string(),
        from: vec![Address {
            name: Some("Alice".to_string()),
            addr: "alice@example.org".to_string(),
        }],
        to: vec![],
        date: Some("Sat, 18 Jul 2026 10:00:00 +0000".to_string()),
        received_at: None,
        flags: vec![Flag::Seen],
        keywords: vec![],
        has_attachment: false,
        size: 100,
        server_uid: Some(uid),
        message_id: Some(format!("msg-{uid}@example.org")),
        thread_id: Some(format!("thread-{uid}@example.org")),
        sources: Vec::new(),
    }
}

fn setup() -> (Store, String, String) {
    let store = Store::open_in_memory().unwrap();
    let account = store
        .upsert_account("test", "Test", "t@example.org")
        .unwrap();
    let folder = store
        .upsert_folder(&account, "INBOX", MailboxRole::Inbox)
        .unwrap();
    (store, account, folder)
}

#[test]
fn upsert_account_and_folder_are_idempotent() {
    let store = Store::open_in_memory().unwrap();
    assert_eq!(store.account_db_id("test").unwrap(), None);
    let a1 = store.upsert_account("test", "Test", "t@x.org").unwrap();
    let a2 = store.upsert_account("test", "Test", "t@x.org").unwrap();
    assert_eq!(a1, a2);
    assert_eq!(
        store.account_db_id("test").unwrap().as_deref(),
        Some(a1.as_str())
    );
    assert_eq!(store.account_db_id("missing").unwrap(), None);
    let f1 = store
        .upsert_folder(&a1, "INBOX", MailboxRole::Inbox)
        .unwrap();
    let f2 = store
        .upsert_folder(&a1, "INBOX", MailboxRole::Inbox)
        .unwrap();
    assert_eq!(f1, f2);
    assert_eq!(store.folder_role(&f1).unwrap(), Some(MailboxRole::Inbox));
}

#[test]
fn upsert_folder_refreshes_a_changed_role() {
    let (store, account, folder) = setup();
    assert_eq!(
        store.folder_role(&folder).unwrap(),
        Some(MailboxRole::Inbox)
    );

    // Role detection can improve after a folder was first stored; a sync
    // must be able to reclassify it in place.
    let updated = store
        .upsert_folder(&account, "INBOX", MailboxRole::Trash)
        .unwrap();
    assert_eq!(updated, folder);
    assert_eq!(
        store.folder_role(&folder).unwrap(),
        Some(MailboxRole::Trash)
    );
}

#[test]
fn envelope_upsert_insert_then_update() {
    let (store, _account, folder) = setup();
    let (id1, inserted) = store
        .upsert_envelope(&folder, &envelope(1, "hello"))
        .unwrap();
    assert!(inserted);

    let mut updated = envelope(1, "hello (updated)");
    updated.flags = vec![Flag::Seen, Flag::Flagged];
    let (id2, inserted) = store.upsert_envelope(&folder, &updated).unwrap();
    assert!(!inserted);
    assert_eq!(id1, id2); // app-owned key is stable across updates

    let list = store.list_envelopes(&folder, 1, 10).unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].subject, "hello (updated)");
    assert!(list[0].flags.contains(&Flag::Flagged));

    let found = store.get_envelope(&folder, 1).unwrap().unwrap();
    assert_eq!(found.id, id1);
    assert_eq!(found.subject, "hello (updated)");
    assert_eq!(found.thread_id.as_deref(), Some("thread-1@example.org"));
    assert!(store.get_envelope(&folder, 99).unwrap().is_none());

    assert!(store
        .update_keywords(&folder, 1, &["Work".to_string()])
        .unwrap());
    assert_eq!(
        store.get_envelope(&folder, 1).unwrap().unwrap().keywords,
        vec!["Work"]
    );
}

#[test]
fn account_config_id_resolves_db_ids_for_accounts() {
    let store = Store::open_in_memory().unwrap();
    let db_id = store
        .upsert_account("acc-config", "Test", "t@example.org")
        .unwrap();
    assert_ne!(db_id, "acc-config");
    assert_eq!(
        store.account_config_id(&db_id).unwrap().as_deref(),
        Some("acc-config")
    );
    assert_eq!(store.account_config_id("missing").unwrap(), None);
}

#[test]
fn envelopes_by_ids_match_message_thread_and_scoped_message_id() {
    let (store, account, folder) = setup();
    let message = envelope(1, "labelled");
    let (id, _) = store.upsert_envelope(&folder, &message).unwrap();

    let by_id = store
        .get_envelopes_by_ids(std::slice::from_ref(&id))
        .unwrap();
    assert_eq!(by_id.len(), 1);
    assert_eq!(by_id[0].subject, "labelled");

    let scoped_thread = format!("origami-thread:{account}:thread-1@example.org");
    let by_thread = store.get_envelopes_by_ids(&[scoped_thread]).unwrap();
    assert_eq!(by_thread.len(), 1);
    assert_eq!(by_thread[0].id, id);
    // A legacy raw thread id resolves only while the store proves it belongs
    // to a single account; once duplicated in another account it is ambiguous.
    assert_eq!(
        store
            .get_envelopes_by_ids(&["thread-1@example.org".to_string()])
            .unwrap()
            .len(),
        1
    );

    let scoped = format!("origami-mid:{account}:<MSG-1@EXAMPLE.ORG>");
    let by_message_id = store.get_envelopes_by_ids(&[scoped]).unwrap();
    assert_eq!(by_message_id.len(), 1);
    assert_eq!(by_message_id[0].id, id);
    let counts = store
        .count_envelopes_by_ids(&[format!("origami-mid:{account}:msg-1@example.org")])
        .unwrap();
    assert_eq!(counts, (1, 0));

    // Unscoped Message-IDs do not leak across accounts.
    assert!(store
        .get_envelopes_by_ids(&["<MSG-1@EXAMPLE.ORG>".to_string()])
        .unwrap()
        .is_empty());

    // Another account with the same Message-ID is not returned for this token.
    let other_account = store
        .upsert_account("other", "Other", "o@example.org")
        .unwrap();
    let other_folder = store
        .upsert_folder(&other_account, "INBOX", MailboxRole::Inbox)
        .unwrap();
    let mut duplicate = envelope(9, "other account");
    duplicate.message_id = Some("msg-1@example.org".to_string());
    duplicate.thread_id = Some("thread-1@example.org".to_string());
    store.upsert_envelope(&other_folder, &duplicate).unwrap();
    let scoped = format!("origami-mid:{account}:msg-1@example.org");
    let resolved = store.get_envelopes_by_ids(&[scoped]).unwrap();
    assert_eq!(resolved.len(), 1);
    assert_eq!(resolved[0].subject, "labelled");
    let other_scoped = format!("origami-mid:{other_account}:msg-1@example.org");
    let other_resolved = store.get_envelopes_by_ids(&[other_scoped]).unwrap();
    assert_eq!(other_resolved.len(), 1);
    assert_eq!(other_resolved[0].subject, "other account");
    let other_thread = format!("origami-thread:{other_account}:thread-1@example.org");
    let other_thread_resolved = store.get_envelopes_by_ids(&[other_thread]).unwrap();
    assert_eq!(other_thread_resolved.len(), 1);
    assert_eq!(other_thread_resolved[0].subject, "other account");
    assert!(store
        .get_envelopes_by_ids(&["thread-1@example.org".to_string()])
        .unwrap()
        .is_empty());
    let owners = store
        .thread_account_db_ids(&["thread-1@example.org".to_string()])
        .unwrap();
    assert_eq!(owners.len(), 1);
    assert!(owners[0].1.contains(&account));
    assert!(owners[0].1.contains(&other_account));

    // Unread counting.
    let mut unread = envelope(2, "unread");
    unread.flags = vec![];
    let (unread_id, _) = store.upsert_envelope(&folder, &unread).unwrap();
    assert_eq!(
        store
            .count_envelopes_by_ids(std::slice::from_ref(&unread_id))
            .unwrap()
            .0,
        1
    );
    assert_eq!(store.count_envelopes_by_ids(&[unread_id]).unwrap().1, 1);

    assert!(store
        .get_envelopes_by_ids(&["missing-id".to_string()])
        .unwrap()
        .is_empty());
}

#[test]
fn send_snapshots_roundtrip_and_delete() {
    let store = Store::open_in_memory().unwrap();
    store
        .save_send_snapshot(7, r#"{"message":{"ID":"draft-1"},"attachments":[]}"#)
        .unwrap();
    store
        .save_send_snapshot(7, r#"{"message":{"ID":"draft-1"},"attachments":[]}"#)
        .unwrap();
    let rows = store.list_send_snapshots().unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].0, 7);
    store.delete_send_snapshot(7).unwrap();
    assert!(store.list_send_snapshots().unwrap().is_empty());
}

#[test]
fn send_snapshots_follow_outbox_removal_discard_finish_and_account_delete() {
    let (store, account, _folder) = setup();
    let make_op = || OutboxOp::SendMessage {
        raw_base64: String::new(),
    };

    let removed = store.outbox_add(&account, &make_op()).unwrap();
    store.save_send_snapshot(removed, "{}").unwrap();
    store.outbox_remove(removed).unwrap();
    assert!(store.list_send_snapshots().unwrap().is_empty());

    let discarded = store.outbox_add(&account, &make_op()).unwrap();
    store.save_send_snapshot(discarded, "{}").unwrap();
    store.outbox_fail_permanent(discarded, "boom").unwrap();
    store.outbox_discard_failed(discarded).unwrap();
    assert!(store.list_send_snapshots().unwrap().is_empty());

    let finished = store.outbox_add(&account, &make_op()).unwrap();
    store.save_send_snapshot(finished, "{}").unwrap();
    store
        .finish_send_with_append(&account, finished, "cmF3")
        .unwrap();
    assert!(store.list_send_snapshots().unwrap().is_empty());

    let account_deleted = store.outbox_add(&account, &make_op()).unwrap();
    store.save_send_snapshot(account_deleted, "{}").unwrap();
    store.delete_account_data("test", Some(&account)).unwrap();
    assert!(store.list_send_snapshots().unwrap().is_empty());
}

#[test]
fn send_snapshots_prune_orphans_and_expired_rows() {
    let (store, account, _folder) = setup();
    store.save_send_snapshot(99, "{}").unwrap();
    assert_eq!(store.delete_orphan_send_snapshots().unwrap(), 1);
    assert!(store.list_send_snapshots().unwrap().is_empty());

    let id = store
        .outbox_add(
            &account,
            &OutboxOp::SendMessage {
                raw_base64: String::new(),
            },
        )
        .unwrap();
    store.save_send_snapshot(id, "{}").unwrap();
    assert_eq!(store.prune_send_snapshots_before(i64::MAX).unwrap(), 1);
    assert!(store.list_send_snapshots().unwrap().is_empty());
    assert_eq!(store.delete_orphan_send_snapshots().unwrap(), 0);
}

#[test]
fn delete_draft_returning_remote_is_atomic_and_outbox_reopen_scopes_account() {
    let (store, account, _folder) = setup();
    store.save_draft("draft-a", "{}").unwrap();
    store
        .set_draft_remote("draft-a", "test", "Drafts", 7, None, Some(2))
        .unwrap();
    let remote = store
        .delete_draft_returning_remote("draft-a")
        .unwrap()
        .expect("remote link");
    assert_eq!(remote.mailbox, "Drafts");
    assert_eq!(remote.uid, 7);
    assert!(store.load_draft("draft-a").unwrap().is_none());
    assert!(store
        .delete_draft_returning_remote("missing")
        .unwrap()
        .is_none());

    let entry = store
        .outbox_add(
            &account,
            &OutboxOp::SendMessage {
                raw_base64: String::new(),
            },
        )
        .unwrap();
    store.outbox_fail_permanent(entry, "boom").unwrap();
    assert!(!store.outbox_reopen_for_account(entry, "other").unwrap());
    let still_failed = store.outbox_list(&account).unwrap();
    assert!(still_failed[0].failed_at.is_some());
    assert!(store.outbox_reopen_for_account(entry, "test").unwrap());
    assert!(store.outbox_list(&account).unwrap()[0].failed_at.is_none());
}

#[test]
fn migration_v21_creates_send_snapshots_without_touching_outbox() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("db.sqlite3");
    let (entry, account) = {
        let store = Store::open(&path).unwrap();
        let account = store
            .upsert_account("test", "Test", "t@example.org")
            .unwrap();
        let entry = store
            .outbox_add(
                &account,
                &OutboxOp::SendMessage {
                    raw_base64: String::new(),
                },
            )
            .unwrap();
        store.save_send_snapshot(entry, "{}").unwrap();
        (entry, account)
    };
    {
        let conn = rusqlite::Connection::open(&path).unwrap();
        conn.execute_batch(
            "DROP TABLE send_snapshots;
             DROP INDEX IF EXISTS idx_messages_thread_id;",
        )
        .unwrap();
        conn.pragma_update(None, "user_version", 21_i64).unwrap();
    }
    let store = Store::open(&path).unwrap();
    assert!(store.list_send_snapshots().unwrap().is_empty());
    let rows = store.outbox_list(&account).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].id, entry);
    store.save_send_snapshot(entry, "{}").unwrap();
    assert_eq!(store.list_send_snapshots().unwrap().len(), 1);
}

#[test]
fn migration_v23_adds_prefetch_failures_and_prunes_excluded_folder_cache() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("db.sqlite3");
    let (inbox_id, archive_id, inbox_id_folder, archive_id_folder) = {
        let store = Store::open(&path).unwrap();
        let account = store
            .upsert_account("test", "Test", "t@example.org")
            .unwrap();
        let inbox = store
            .upsert_folder(&account, "INBOX", MailboxRole::Inbox)
            .unwrap();
        let archive = store
            .upsert_folder(&account, "Archive", MailboxRole::Archive)
            .unwrap();
        let mut inbox_msg = envelope(1, "inbox");
        inbox_msg.mailbox_id = inbox.clone();
        let mut archive_msg = envelope(2, "archive");
        archive_msg.mailbox_id = archive.clone();
        let (inbox_id, _) = store.upsert_envelope(&inbox, &inbox_msg).unwrap();
        let (archive_id, _) = store.upsert_envelope(&archive, &archive_msg).unwrap();
        store
            .set_parsed_message(&inbox, 1, &ParsedMessage::default())
            .unwrap();
        store
            .set_parsed_message(&archive, 2, &ParsedMessage::default())
            .unwrap();
        (inbox_id, archive_id, inbox, archive)
    };
    {
        let conn = rusqlite::Connection::open(&path).unwrap();
        conn.execute_batch("DROP TABLE prefetch_failures;").unwrap();
        conn.pragma_update(None, "user_version", 22_i64).unwrap();
    }
    let store = Store::open(&path).unwrap();
    assert!(store.parsed_message(&inbox_id_folder, 1).unwrap().is_some());
    assert!(store
        .parsed_message(&archive_id_folder, 2)
        .unwrap()
        .is_none());
    store
        .record_prefetch_failure(&inbox_id, "temporary failure")
        .unwrap();
    assert!(store
        .recent_uncached_messages("missing-account", 0, 10, None)
        .unwrap()
        .is_empty());
    let _ = archive_id;
}

#[test]
fn envelopes_page_newest_first() {
    let (store, _account, folder) = setup();
    for uid in 1..=5 {
        store
            .upsert_envelope(&folder, &envelope(uid, &format!("m{uid}")))
            .unwrap();
    }
    let page1 = store.list_envelopes(&folder, 1, 2).unwrap();
    let page2 = store.list_envelopes(&folder, 2, 2).unwrap();
    let page3 = store.list_envelopes(&folder, 3, 2).unwrap();
    assert_eq!(
        page1
            .iter()
            .map(|e| e.server_uid.unwrap())
            .collect::<Vec<_>>(),
        vec![5, 4]
    );
    assert_eq!(
        page2
            .iter()
            .map(|e| e.server_uid.unwrap())
            .collect::<Vec<_>>(),
        vec![3, 2]
    );
    assert_eq!(page3.len(), 1);
}

#[test]
fn envelopes_are_ordered_by_received_date_not_insert_order() {
    let (store, _account, folder) = setup();
    let mut newer = envelope(1, "newer date");
    newer.received_at = Some(300);
    newer.date = Some("Fri, 14 Aug 2026 16:53:36 +0800".to_string());
    let mut older = envelope(2, "older date");
    older.received_at = Some(100);
    older.date = Some("Wed, 13 Jan 2016 15:25:14 +0200".to_string());

    // Deliberately insert newest first, then oldest, so rowid order is wrong.
    store.upsert_envelope(&folder, &newer).unwrap();
    store.upsert_envelope(&folder, &older).unwrap();

    let messages = store.list_envelopes(&folder, 1, 10).unwrap();
    assert_eq!(
        messages
            .iter()
            .map(|message| message.subject.as_str())
            .collect::<Vec<_>>(),
        vec!["newer date", "older date"]
    );
}

#[test]
fn date_ordering_normalizes_timezone_offsets() {
    let (store, _account, folder) = setup();
    let mut old_khaki = envelope(1, "Old Khaki");
    old_khaki.date = Some("Fri, 14 Aug 2026 12:32:59 +0000".to_string());
    let mut evetech = envelope(2, "Evetech");
    evetech.date = Some("Fri, 14 Aug 2026 09:22:40 +0000".to_string());
    let mut deepseek = envelope(3, "DeepSeek");
    deepseek.date = Some("Fri, 14 Aug 2026 16:53:36 +0800".to_string());
    let mut fnb = envelope(4, "FNB");
    fnb.date = Some("Fri, 14 Aug 2026 07:22:55 +0100".to_string());

    // Insert in the reverse of the expected display order to prove the sort
    // uses normalized instants rather than SQLite insertion order or text.
    for message in [fnb, deepseek, evetech, old_khaki] {
        store.upsert_envelope(&folder, &message).unwrap();
    }

    let messages = store.list_envelopes(&folder, 1, 10).unwrap();
    assert_eq!(
        messages
            .iter()
            .map(|message| message.subject.as_str())
            .collect::<Vec<_>>(),
        vec!["Old Khaki", "Evetech", "DeepSeek", "FNB"]
    );
}

#[test]
fn search_pages_do_not_repeat_or_skip_results() {
    let (store, _account, folder) = setup();
    for uid in 1..=5 {
        store
            .upsert_envelope(&folder, &envelope(uid, &format!("page {uid}")))
            .unwrap();
    }

    let page1 = store.search_page("page", 1, 2).unwrap();
    let page2 = store.search_page("page", 2, 2).unwrap();
    let page3 = store.search_page("page", 3, 2).unwrap();
    assert_eq!(
        page1
            .iter()
            .map(|message| message.server_uid.unwrap())
            .collect::<Vec<_>>(),
        vec![5, 4]
    );
    assert_eq!(
        page2
            .iter()
            .map(|message| message.server_uid.unwrap())
            .collect::<Vec<_>>(),
        vec![3, 2]
    );
    assert_eq!(
        page3
            .iter()
            .map(|message| message.server_uid.unwrap())
            .collect::<Vec<_>>(),
        vec![1]
    );
}

#[test]
fn search_results_are_ordered_by_received_date_not_insert_order() {
    let (store, _account, folder) = setup();
    let mut newer = envelope(1, "ordered newer");
    newer.received_at = Some(300);
    let mut older = envelope(2, "ordered older");
    older.received_at = Some(100);
    store.upsert_envelope(&folder, &newer).unwrap();
    store.upsert_envelope(&folder, &older).unwrap();

    let messages = store.search_page("ordered", 1, 10).unwrap();
    assert_eq!(
        messages
            .iter()
            .map(|message| message.subject.as_str())
            .collect::<Vec<_>>(),
        vec!["ordered newer", "ordered older"]
    );
}

#[test]
fn unified_inbox_combines_accounts_but_not_other_folders() {
    let store = Store::open_in_memory().unwrap();
    for id in ["one", "two"] {
        let account = store
            .upsert_account(id, id, &format!("{id}@example.org"))
            .unwrap();
        let inbox = store
            .upsert_folder(&account, "INBOX", MailboxRole::Inbox)
            .unwrap();
        store.upsert_envelope(&inbox, &envelope(1, id)).unwrap();
        let sent = store
            .upsert_folder(&account, "Sent", MailboxRole::Sent)
            .unwrap();
        store.upsert_envelope(&sent, &envelope(2, "sent")).unwrap();
    }
    let unified = store.list_unified_inbox(1, 10, false).unwrap();
    assert_eq!(unified.len(), 2);
    assert!(unified.iter().all(|message| message.subject != "sent"));
}

#[test]
fn remote_folder_reconciliation_removes_stale_rows_and_fts() {
    let (store, account, inbox) = setup();
    let stale = store
        .upsert_folder(&account, "Old project", MailboxRole::Other)
        .unwrap();
    store
        .upsert_envelope(&stale, &envelope(7, "stale project"))
        .unwrap();
    store
        .set_body(&stale, 7, "stale-hash", "stale project body")
        .unwrap();

    let removed = store
        .remove_folders_not_in(&account, &["INBOX".to_string()])
        .unwrap();
    assert_eq!(removed, vec!["Old project"]);
    assert!(store.folder_id(&account, "Old project").unwrap().is_none());
    assert_eq!(store.list_envelopes(&inbox, 1, 10).unwrap().len(), 0);
    assert!(store.search("stale project", 10).unwrap().is_empty());
}

#[test]
fn flags_update_and_delete_by_uid() {
    let (store, _account, folder) = setup();
    store.upsert_envelope(&folder, &envelope(1, "a")).unwrap();
    store.upsert_envelope(&folder, &envelope(3, "c")).unwrap();
    assert!(store.update_flags(&folder, 1, &[Flag::Flagged]).unwrap());
    assert!(!store.update_flags(&folder, 99, &[Flag::Flagged]).unwrap());
    assert_eq!(store.message_uids(&folder).unwrap(), vec![1, 3]);
    assert_eq!(store.max_server_uid(&folder).unwrap(), 3);
    assert!(store.delete_message_by_uid(&folder, 1).unwrap());
    assert!(!store.delete_message_by_uid(&folder, 1).unwrap());
    assert_eq!(store.message_uids(&folder).unwrap(), vec![3]);
    assert_eq!(store.max_server_uid(&folder).unwrap(), 3);
}

#[test]
fn sync_state_roundtrip() {
    let (store, _account, folder) = setup();
    assert_eq!(
        store.sync_state(&folder).unwrap(),
        Some(SyncState::default())
    );
    let state = SyncState {
        uid_validity: 42,
        highest_modseq: 1234,
        last_uid: 99,
    };
    store.set_sync_state(&folder, &state).unwrap();
    assert_eq!(store.sync_state(&folder).unwrap(), Some(state));
}

#[test]
fn clear_blob_hash_drops_stale_body_and_parsed_cache() {
    let (store, _account, folder) = setup();
    store
        .upsert_envelope(&folder, &envelope(1, "stale blob"))
        .unwrap();
    store.set_body(&folder, 1, "hash1", "body text").unwrap();
    assert!(store.blob_hash(&folder, 1).unwrap().is_some());
    assert!(store.clear_blob_hash(&folder, 1).unwrap());
    assert!(store.blob_hash(&folder, 1).unwrap().is_none());
    assert!(!store.clear_blob_hash(&folder, 1).unwrap());
}

#[test]
fn clear_folder_messages_wipes_rows_and_fts() {
    let (store, _account, folder) = setup();
    store
        .upsert_envelope(&folder, &envelope(1, "digest"))
        .unwrap();
    store
        .set_body(&folder, 1, "hash1", "weekly digest body")
        .unwrap();
    assert_eq!(store.search("digest", 10).unwrap().len(), 1);
    assert_eq!(store.clear_folder_messages(&folder).unwrap(), 1);
    assert_eq!(store.list_envelopes(&folder, 1, 10).unwrap().len(), 0);
    assert_eq!(store.search("digest", 10).unwrap().len(), 0);
}

#[test]
fn body_indexing_feeds_fts() {
    let (store, _account, folder) = setup();
    store
        .upsert_envelope(&folder, &envelope(7, "Quarterly report"))
        .unwrap();
    assert!(store.blob_hash(&folder, 7).unwrap().is_none());
    // Envelope metadata is searchable before the body is downloaded.
    assert_eq!(store.search("quarterly", 10).unwrap().len(), 1);
    assert_eq!(store.search("alice@example.org", 10).unwrap().len(), 1);
    store
        .set_body(&folder, 7, "abc123", "revenue grew by twelve percent")
        .unwrap();
    assert_eq!(
        store.blob_hash(&folder, 7).unwrap().as_deref(),
        Some("abc123")
    );

    // FTS matches body, subject, and sender address text.
    assert_eq!(store.search("revenue", 10).unwrap().len(), 1);
    assert_eq!(store.search("quarterly", 10).unwrap().len(), 1);
    assert_eq!(store.search("alice@example.org", 10).unwrap().len(), 1);
    assert_eq!(store.search("nonexistent", 10).unwrap().len(), 0);
    assert_eq!(store.search("subject:quarterly", 10).unwrap().len(), 1);
    assert_eq!(store.search("from:alice@example.org", 10).unwrap().len(), 1);
    assert_eq!(store.search("is:read", 10).unwrap().len(), 1);
    assert_eq!(store.search("is:unread", 10).unwrap().len(), 0);
    store.update_flags(&folder, 7, &[]).unwrap();
    store
        .update_keywords(&folder, 7, &["Finance".to_string()])
        .unwrap();
    assert_eq!(
        store.search("is:unread label:Finance", 10).unwrap().len(),
        1
    );
}

#[test]
fn search_indexes_metadata_before_the_body_and_keeps_it_after_rename() {
    let (store, _account, folder) = setup();
    let mut message = envelope(9, "Quarterly invoice");
    store
        .upsert_envelopes(&folder, std::slice::from_ref(&message))
        .unwrap();

    // Prefix search and field filters use the metadata index immediately.
    assert_eq!(store.search("invoi", 10).unwrap().len(), 1);
    assert_eq!(store.search("from:ali", 10).unwrap().len(), 1);
    assert_eq!(store.search("subject:quarter", 10).unwrap().len(), 1);

    store
        .set_body(&folder, 9, "hash9", "uniquebodytoken")
        .unwrap();
    assert_eq!(store.search("uniquebodytoken", 10).unwrap().len(), 1);

    message.subject = "Renamed digest".to_string();
    store.upsert_envelope(&folder, &message).unwrap();
    assert_eq!(store.search("quarterly", 10).unwrap().len(), 0);
    assert_eq!(store.search("renamed", 10).unwrap().len(), 1);
    // A metadata update must preserve the indexed body.
    assert_eq!(store.search("uniquebodytoken", 10).unwrap().len(), 1);
}

#[test]
fn migration_backfills_metadata_search_for_existing_messages() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("db.sqlite3");
    {
        let store = Store::open(&path).unwrap();
        let account = store
            .upsert_account("test", "Test", "t@example.org")
            .unwrap();
        let folder = store
            .upsert_folder(&account, "INBOX", MailboxRole::Inbox)
            .unwrap();
        store
            .upsert_envelope(&folder, &envelope(1, "legacy invoice"))
            .unwrap();
        store
            .upsert_envelope(&folder, &envelope(2, "legacy digest"))
            .unwrap();
    }
    {
        // Simulate a v13 database: messages exist, but the metadata index does
        // not. The v14 migration must backfill it on the next open.
        let conn = rusqlite::Connection::open(&path).unwrap();
        conn.execute("DELETE FROM messages_fts", []).unwrap();
        conn.pragma_update(None, "user_version", 13_i64).unwrap();
    }
    let store = Store::open(&path).unwrap();
    assert_eq!(store.search("legacy", 10).unwrap().len(), 2);
    assert_eq!(store.search("subject:invoice", 10).unwrap().len(), 1);
    assert_eq!(store.search("from:alic", 10).unwrap().len(), 2);
}

#[test]
fn uncached_display_count_tracks_display_cache_gaps() {
    let (store, account, folder) = setup();
    let mut huge = envelope(4, "huge");
    huge.size = origami_core::sync::PREFETCH_MAX_MESSAGE_SIZE + 1;
    store
        .upsert_envelopes(
            &folder,
            &[
                envelope(1, "one"),
                envelope(2, "two"),
                envelope(3, "three"),
                huge,
            ],
        )
        .unwrap();
    // The oversized message is never fetched, so it must not keep the
    // offline-cache worker polling.
    assert_eq!(
        store
            .uncached_display_count(&account, 0, origami_core::sync::PREFETCH_MAX_MESSAGE_SIZE)
            .unwrap(),
        3
    );

    store
        .set_parsed_message(
            &folder,
            1,
            &ParsedMessage {
                text: Some("cached".to_string()),
                ..ParsedMessage::default()
            },
        )
        .unwrap();
    assert_eq!(
        store
            .uncached_display_count(&account, 0, origami_core::sync::PREFETCH_MAX_MESSAGE_SIZE)
            .unwrap(),
        2
    );

    store.set_body(&folder, 2, "hash2", "body two").unwrap();
    assert_eq!(
        store
            .uncached_display_count(&account, 0, origami_core::sync::PREFETCH_MAX_MESSAGE_SIZE)
            .unwrap(),
        1
    );
}

#[test]
fn parsed_message_cache_roundtrips() {
    let (store, _account, folder) = setup();
    store
        .upsert_envelope(&folder, &envelope(11, "cached"))
        .unwrap();
    let parsed = ParsedMessage {
        text: Some("cached body".to_string()),
        ..ParsedMessage::default()
    };

    assert!(store.parsed_message(&folder, 11).unwrap().is_none());
    store.set_parsed_message(&folder, 11, &parsed).unwrap();
    assert_eq!(
        store.parsed_message(&folder, 11).unwrap().unwrap().text,
        parsed.text
    );
}

#[test]
fn display_cache_is_invalidated_after_mime_selection_fix() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("db.sqlite3");
    let (folder, uid) = {
        let store = Store::open(&path).unwrap();
        let (_account, folder) = {
            let account = store
                .upsert_account("test", "Test", "t@example.org")
                .unwrap();
            let folder = store
                .upsert_folder(&account, "INBOX", MailboxRole::Inbox)
                .unwrap();
            (account, folder)
        };
        let message = envelope(41, "cached before parser fix");
        store.upsert_envelope(&folder, &message).unwrap();
        store
            .set_parsed_message(
                &folder,
                41,
                &ParsedMessage {
                    html: Some("<html><body>stale</body></html>".to_string()),
                    ..ParsedMessage::default()
                },
            )
            .unwrap();
        (folder, 41)
    };

    let connection = rusqlite::Connection::open(&path).unwrap();
    connection
        .pragma_update(None, "user_version", 7_i64)
        .unwrap();
    drop(connection);

    let migrated = Store::open(&path).unwrap();
    assert!(migrated.parsed_message(&folder, uid).unwrap().is_none());
}

#[test]
fn recent_uncached_messages_use_received_time_and_skip_cached_rows() {
    let (store, account, folder) = setup();
    let mut recent = envelope(21, "recent");
    recent.received_at = Some(1_800_000_000);
    let mut old = envelope(22, "old");
    old.received_at = Some(1_700_000_000);
    let mut cached = envelope(23, "cached");
    cached.received_at = Some(1_800_000_100);

    store.upsert_envelope(&folder, &recent).unwrap();
    store.upsert_envelope(&folder, &old).unwrap();
    store.upsert_envelope(&folder, &cached).unwrap();
    store
        .set_parsed_message(&folder, 23, &ParsedMessage::default())
        .unwrap();

    let candidates = store
        .recent_uncached_messages(&account, 1_750_000_000, 20, None)
        .unwrap();
    assert_eq!(
        candidates
            .iter()
            .map(|candidate| candidate.envelope.server_uid)
            .collect::<Vec<_>>(),
        vec![Some(21)]
    );
    assert_eq!(candidates[0].mailbox, "INBOX");
}

#[test]
fn list_keywords_counts_distinct_tags_in_name_order() {
    let (store, _account, folder) = setup();
    let mut first = envelope(51, "first");
    first.keywords = vec![
        "zulu".into(),
        "alpha".into(),
        "NonJunk".into(),
        "$MailFlagBit0".into(),
        "$Phishing".into(),
        "$Forwarded".into(),
    ];
    let mut second = envelope(52, "second");
    second.keywords = vec!["zulu".into(), "Junk".into(), "$NotJunk".into()];
    store.upsert_envelope(&folder, &first).unwrap();
    store.upsert_envelope(&folder, &second).unwrap();
    let tags = store.list_keywords().unwrap();
    // Alphabetical, not by count, and protocol keywords are not user tags.
    assert_eq!(
        tags.iter()
            .map(|tag| (tag.name.as_str(), tag.count))
            .collect::<Vec<_>>(),
        vec![("alpha", 1), ("zulu", 2)]
    );
    // They remain matchable through the search language.
    assert_eq!(store.search_count("label:NonJunk").unwrap(), 1);
    assert_eq!(store.search_count("label:$Phishing").unwrap(), 1);
}

#[test]
fn rule_application_records_follow_the_rule_lifecycle() {
    let store = Store::open_in_memory().unwrap();
    let rule = Rule {
        id: uuid::Uuid::now_v7().to_string(),
        name: "File".into(),
        position: 0,
        enabled: true,
        stop: false,
        match_query: "from:alice".into(),
        actions: vec![RuleAction::Move {
            folder: "target".into(),
        }],
        created_at: 0,
        updated_at: 0,
    };
    store.save_rule(&rule).unwrap();
    assert!(!store.rule_applied(&rule.id, "loop@example.org").unwrap());
    store
        .record_rule_application(&rule.id, "loop@example.org")
        .unwrap();
    store
        .record_rule_application(&rule.id, "loop@example.org")
        .unwrap();
    assert!(store.rule_applied(&rule.id, "loop@example.org").unwrap());
    assert_eq!(store.prune_rule_applications(i64::MAX).unwrap(), 1);
    assert!(!store.rule_applied(&rule.id, "loop@example.org").unwrap());

    store
        .record_rule_application(&rule.id, "loop@example.org")
        .unwrap();
    store.delete_rule(&rule.id).unwrap();
    assert!(!store.rule_applied(&rule.id, "loop@example.org").unwrap());
}

#[test]
fn rules_crud_reorder_and_validation() {
    let store = Store::open_in_memory().unwrap();
    let make = |name: &str, query: &str, position: i64| Rule {
        id: uuid::Uuid::now_v7().to_string(),
        name: name.into(),
        position,
        enabled: true,
        stop: false,
        match_query: query.into(),
        actions: vec![RuleAction::MarkRead],
        created_at: 0,
        updated_at: 0,
    };
    let inbox = make("Inbox", "is:unread", 0);
    let archive = make("Archive", "from:boss@example.org", 1);
    store.save_rule(&inbox).unwrap();
    store.save_rule(&archive).unwrap();
    assert_eq!(
        store
            .list_rules()
            .unwrap()
            .into_iter()
            .map(|rule| rule.id)
            .collect::<Vec<_>>(),
        vec![inbox.id.clone(), archive.id.clone()]
    );

    store
        .reorder_rules(&[archive.id.clone(), inbox.id.clone()])
        .unwrap();
    assert_eq!(store.list_rules().unwrap()[0].id, archive.id);

    let mut edited = store.list_rules().unwrap()[0].clone();
    edited.name = "Boss".into();
    edited.enabled = false;
    store.save_rule(&edited).unwrap();
    assert_eq!(store.list_rules().unwrap()[0].name, "Boss");
    assert!(!store.list_rules().unwrap()[0].enabled);

    let mut invalid = make("Empty", "  ", 2);
    invalid.actions = vec![RuleAction::MarkRead];
    assert!(store.save_rule(&invalid).is_err());
    let mut duplicate = make("Duplicate", "from:a@b.c", 2);
    duplicate.actions = vec![RuleAction::Flag, RuleAction::Flag];
    assert!(store.save_rule(&duplicate).is_err());

    store.delete_rule(&archive.id).unwrap();
    assert_eq!(store.list_rules().unwrap().len(), 1);
    assert_eq!(store.list_rules().unwrap()[0].position, 0);
}

#[test]
fn rule_mode_never_matches_indexed_body_text() {
    let (store, _account, folder) = setup();
    store
        .upsert_envelope(&folder, &envelope(1, "Quarterly invoice"))
        .unwrap();
    store
        .set_body(&folder, 1, "hash1", "uniquebodytoken")
        .unwrap();

    // User search sees indexed bodies; a rule on new mail cannot.
    assert_eq!(store.search_count("uniquebodytoken").unwrap(), 1);
    let (total, rows) = store.rule_preview("uniquebodytoken", 20).unwrap();
    assert_eq!(total, 0);
    assert!(rows.is_empty());

    // Metadata conditions agree in both modes.
    assert_eq!(store.rule_preview("subject:invoi", 20).unwrap().0, 1);
    assert_eq!(store.rule_preview("quarterly", 20).unwrap().0, 1);
    assert_eq!(store.rule_preview("from:ali", 20).unwrap().0, 1);

    let ids = store
        .search("subject:invoice", 10)
        .unwrap()
        .into_iter()
        .map(|message| message.id)
        .collect::<Vec<_>>();
    assert_eq!(
        store.rule_matching_ids("invoi", &ids, None).unwrap().len(),
        1
    );
    assert!(store
        .rule_matching_ids("uniquebodytoken", &ids, None)
        .unwrap()
        .is_empty());
}

#[test]
fn rule_batch_window_filters_old_messages() {
    let (store, _account, folder) = setup();
    let mut recent = envelope(1, "recent invoice");
    recent.received_at = Some(1_000);
    let mut old = envelope(2, "old invoice");
    old.received_at = Some(100);
    store.upsert_envelope(&folder, &recent).unwrap();
    store.upsert_envelope(&folder, &old).unwrap();
    let ids = store
        .list_envelopes(&folder, 1, 10)
        .unwrap()
        .into_iter()
        .map(|message| message.id)
        .collect::<Vec<_>>();

    let matched = store
        .rule_matching_ids("subject:invoice", &ids, Some(500))
        .unwrap();
    assert_eq!(matched.len(), 1);
    assert_eq!(
        matched[0],
        store.search("subject:recent", 10).unwrap()[0].id
    );
}

#[test]
fn recent_uncached_messages_prefer_selected_folder_then_inbox() {
    let (store, account, inbox) = setup();
    let archive = store
        .upsert_folder(&account, "Archive", MailboxRole::Archive)
        .unwrap();
    let lists = store
        .upsert_folder(&account, "Lists", MailboxRole::Other)
        .unwrap();
    let mut inbox_mail = envelope(41, "inbox");
    inbox_mail.received_at = Some(1_800_000_000);
    let mut archive_mail = envelope(42, "archive");
    archive_mail.received_at = Some(1_800_000_000);
    let mut lists_mail = envelope(43, "lists");
    lists_mail.received_at = Some(1_800_000_000);
    store.upsert_envelope(&inbox, &inbox_mail).unwrap();
    store.upsert_envelope(&archive, &archive_mail).unwrap();
    store.upsert_envelope(&lists, &lists_mail).unwrap();

    let candidates = store
        .recent_uncached_messages(&account, 1_750_000_000, 20, Some(&lists))
        .unwrap();
    assert_eq!(
        candidates
            .iter()
            .map(|candidate| candidate.mailbox.as_str())
            .collect::<Vec<_>>(),
        vec!["INBOX"]
    );
}

#[test]
fn prefetch_candidates_and_counts_skip_archive_spam_trash_and_custom_folders() {
    let (store, account, inbox) = setup();
    for uid in 1..=3 {
        let mut fixture = envelope(uid, &format!("inbox-{uid}"));
        fixture.mailbox_id = inbox.clone();
        fixture.received_at = Some(1000 + uid as i64);
        store.upsert_envelope(&inbox, &fixture).unwrap();
    }
    let sent = store
        .upsert_folder(&account, "Sent", MailboxRole::Sent)
        .unwrap();
    let drafts = store
        .upsert_folder(&account, "Drafts", MailboxRole::Drafts)
        .unwrap();
    let archive = store
        .upsert_folder(&account, "Archive", MailboxRole::Archive)
        .unwrap();
    let junk = store
        .upsert_folder(&account, "Junk", MailboxRole::Junk)
        .unwrap();
    let trash = store
        .upsert_folder(&account, "Trash", MailboxRole::Trash)
        .unwrap();
    let custom = store
        .upsert_folder(&account, "Projects", MailboxRole::Other)
        .unwrap();
    for (index, (folder_name, folder)) in [
        ("Sent", &sent),
        ("Drafts", &drafts),
        ("Archive", &archive),
        ("Junk", &junk),
        ("Trash", &trash),
        ("Projects", &custom),
    ]
    .into_iter()
    .enumerate()
    {
        let mut message = envelope(10 + index as u32, &format!("m{index}"));
        message.mailbox_id = folder.clone();
        message.received_at = Some(2000 + index as i64);
        store.upsert_envelope(folder, &message).unwrap();
        let _ = folder_name;
    }

    let max_size = origami_core::sync::PREFETCH_MAX_MESSAGE_SIZE;
    let (total, remaining) = store.downloadable_counts(&account, max_size).unwrap();
    // Three fixture INBOX rows plus Sent and Drafts; Archive/Junk/Trash/custom skipped.
    assert_eq!((total, remaining), (5, 5));
    let candidates = store
        .recent_uncached_messages(&account, 0, 50, None)
        .unwrap();
    assert_eq!(candidates.len(), 5);
    assert!(candidates
        .iter()
        .all(|candidate| candidate.mailbox == "INBOX"
            || candidate.mailbox == "Sent"
            || candidate.mailbox == "Drafts"));
}

#[test]
fn prefetch_failure_backoff_skips_candidate_and_clear_restores_it() {
    let (store, account, folder) = setup();
    let mut message = envelope(77, "fails to prefetch");
    message.received_at = Some(1000);
    let (id, _) = store.upsert_envelope(&folder, &message).unwrap();
    store.record_prefetch_failure(&id, "fetch failed").unwrap();
    assert!(store
        .recent_uncached_messages(&account, 0, 20, None)
        .unwrap()
        .is_empty());
    store.clear_prefetch_failure(&id).unwrap();
    assert_eq!(
        store
            .recent_uncached_messages(&account, 0, 20, None)
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn prefetch_progress_and_candidates_count_logical_label_copies_once() {
    let (store, account, inbox) = setup();
    let all_mail = store
        .upsert_folder(&account, "[Gmail]/All Mail", MailboxRole::Archive)
        .unwrap();
    let mut primary = envelope(61, "label copy");
    primary.received_at = Some(1_800_000_000);
    let mut copy = envelope(62, "label copy");
    copy.message_id = primary.message_id.clone();
    copy.thread_id = primary.thread_id.clone();
    copy.received_at = Some(1_800_000_000);
    store.upsert_envelope(&inbox, &primary).unwrap();
    store.upsert_envelope(&all_mail, &copy).unwrap();

    let max_size = origami_core::sync::PREFETCH_MAX_MESSAGE_SIZE;
    assert_eq!(
        store.downloadable_counts(&account, max_size).unwrap(),
        (1, 1)
    );
    assert_eq!(
        store.uncached_display_count(&account, 0, max_size).unwrap(),
        1
    );
    let candidates = store
        .recent_uncached_messages(&account, 0, 20, None)
        .unwrap();
    assert_eq!(candidates.len(), 1);
    assert_eq!(candidates[0].envelope.server_uid, Some(61));

    // Caching the INBOX copy satisfies the whole logical message, including
    // the All Mail label copy.
    store
        .set_parsed_message(&inbox, 61, &ParsedMessage::default())
        .unwrap();
    assert_eq!(
        store.downloadable_counts(&account, max_size).unwrap(),
        (1, 0)
    );
    assert_eq!(
        store.uncached_display_count(&account, 0, max_size).unwrap(),
        0
    );
    assert!(store
        .recent_uncached_messages(&account, 0, 20, None)
        .unwrap()
        .is_empty());
}

#[test]
fn logical_cache_lookup_reuses_a_cached_copy_from_another_folder() {
    let (store, account, inbox) = setup();
    let archive = store
        .upsert_folder(&account, "Archive", MailboxRole::Archive)
        .unwrap();
    let primary = envelope(31, "logical cache");
    let mut copy = envelope(32, "logical cache");
    copy.message_id = primary.message_id.clone();
    copy.thread_id = primary.thread_id.clone();
    store.upsert_envelope(&inbox, &primary).unwrap();
    store.upsert_envelope(&archive, &copy).unwrap();
    store
        .set_parsed_message(
            &archive,
            32,
            &ParsedMessage {
                text: Some("cached through another label".to_string()),
                ..ParsedMessage::default()
            },
        )
        .unwrap();

    let parsed = store
        .parsed_message_for_logical_message(&inbox, 31)
        .unwrap()
        .unwrap();
    assert_eq!(parsed.text.as_deref(), Some("cached through another label"));
}

#[test]
fn display_cache_indexes_without_a_complete_blob() {
    let (store, _account, folder) = setup();
    store
        .upsert_envelope(&folder, &envelope(12, "display cache"))
        .unwrap();
    let parsed = ParsedMessage {
        text: Some("display-only body".to_string()),
        ..ParsedMessage::default()
    };

    store
        .set_parsed_message_and_index(&folder, 12, &parsed, "root@example.org")
        .unwrap();
    assert!(store.blob_hash(&folder, 12).unwrap().is_none());
    assert_eq!(
        store
            .get_envelope(&folder, 12)
            .unwrap()
            .unwrap()
            .thread_id
            .as_deref(),
        Some("root@example.org")
    );
    assert_eq!(store.search("display-only", 10).unwrap().len(), 1);
}

#[test]
fn outbox_lifecycle() {
    let (store, account, _folder) = setup();
    let other_account = store
        .upsert_account("other", "Other", "other@example.org")
        .unwrap();
    assert_eq!(store.outbox_count(&account).unwrap(), 0);
    let op = OutboxOp::StoreFlags {
        mailbox: "INBOX".to_string(),
        server_uid: 3,
        flags: vec![Flag::Seen],
        keywords: None,
    };
    let id = store.outbox_add(&account, &op).unwrap();
    assert_eq!(store.outbox_count(&account).unwrap(), 1);
    assert_eq!(store.outbox_count(&other_account).unwrap(), 0);
    assert!(store.outbox_has_pending(&account).unwrap());
    assert!(!store.outbox_has_pending(&other_account).unwrap());
    assert!(store.outbox_entry_pending(id).unwrap());
    let entries = store.outbox_list(&account).unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].op, op);
    assert_eq!(entries[0].attempts, 0);

    store.outbox_mark_failed(id, "connection refused").unwrap();
    let entries = store.outbox_list(&account).unwrap();
    assert_eq!(entries[0].attempts, 1);
    assert_eq!(entries[0].last_error.as_deref(), Some("connection refused"));
    assert_eq!(store.outbox_count(&account).unwrap(), 1);
    assert!(store.outbox_entry_pending(id).unwrap());

    store.outbox_remove(id).unwrap();
    assert!(store.outbox_list(&account).unwrap().is_empty());
    assert_eq!(store.outbox_count(&account).unwrap(), 0);
    assert!(!store.outbox_entry_pending(id).unwrap());
    assert!(!store.outbox_has_pending(&account).unwrap());
}

#[test]
fn move_and_delete_outbox_ops_roundtrip() {
    let (store, account, _folder) = setup();
    let operations = [
        OutboxOp::MoveMessages {
            source_mailbox: "INBOX".to_string(),
            destination_mailbox: "Archive".to_string(),
            server_uids: vec![4, 7],
        },
        OutboxOp::DeleteMessages {
            mailbox: "Trash".to_string(),
            server_uids: vec![9],
        },
        OutboxOp::SendMessage {
            raw_base64: "bWVzc2FnZQ==".to_string(),
        },
        OutboxOp::AppendSent {
            raw_base64: "c2VudA==".to_string(),
        },
    ];
    for operation in &operations {
        store.outbox_add(&account, operation).unwrap();
    }
    let entries = store.outbox_list(&account).unwrap();
    assert_eq!(
        entries
            .into_iter()
            .map(|entry| entry.op)
            .collect::<Vec<_>>(),
        operations
    );
}

#[test]
fn composer_draft_roundtrip() {
    let store = Store::open_in_memory().unwrap();
    assert!(store.load_draft("composer").unwrap().is_none());
    store
        .save_draft("composer", r#"{"subject":"first"}"#)
        .unwrap();
    assert_eq!(
        store.load_draft("composer").unwrap().as_deref(),
        Some(r#"{"subject":"first"}"#)
    );
    store
        .save_draft("composer", r#"{"subject":"updated"}"#)
        .unwrap();
    assert_eq!(
        store.load_draft("composer").unwrap().as_deref(),
        Some(r#"{"subject":"updated"}"#)
    );
    store
        .set_draft_remote("composer", "account", "Drafts", 42, None, Some(7))
        .unwrap();
    assert_eq!(
        store.draft_remote("composer").unwrap(),
        Some(DraftRemote {
            account_id: "account".to_string(),
            mailbox: "Drafts".to_string(),
            uid: 42,
            uid_validity: Some(7),
        })
    );
    store.delete_draft("composer").unwrap();
    assert!(store.load_draft("composer").unwrap().is_none());
}

#[test]
fn draft_clean_orphans_are_deleted_and_dirty_ones_detached() {
    let store = Store::open_in_memory().unwrap();
    let clean = r#"{"subject":"clean"}"#;
    let dirty = r#"{"subject":"dirty"}"#;
    let present = r#"{"subject":"present"}"#;
    let clean_hash = origami_core::blob::hex_sha256(clean.as_bytes());
    let stale_hash = origami_core::blob::hex_sha256(br#"{"subject":"older"}"#);

    store.save_draft("clean", clean).unwrap();
    store.save_draft("dirty", dirty).unwrap();
    store.save_draft("present", present).unwrap();
    store
        .set_draft_remote("clean", "account", "Drafts", 1, Some(&clean_hash), Some(1))
        .unwrap();
    store
        .set_draft_remote("dirty", "account", "Drafts", 2, Some(&stale_hash), Some(1))
        .unwrap();
    store
        .set_draft_remote(
            "present",
            "account",
            "Drafts",
            3,
            Some(&stale_hash),
            Some(1),
        )
        .unwrap();

    // UIDs 1 and 2 vanished from the server; UID 3 is still present and is
    // never passed to reconciliation.
    let clean_result = store
        .reconcile_vanished_draft("account", "Drafts", 1)
        .unwrap();
    let dirty_result = store
        .reconcile_vanished_draft("account", "Drafts", 2)
        .unwrap();

    assert_eq!(clean_result.deleted, 1);
    assert_eq!(dirty_result.detached, 1);
    assert!(store.load_draft("clean").unwrap().is_none());
    assert_eq!(store.load_draft("dirty").unwrap().as_deref(), Some(dirty));
    assert_eq!(store.draft_remote("dirty").unwrap(), None);
    assert_eq!(
        store.load_draft("present").unwrap().as_deref(),
        Some(present)
    );
    assert_eq!(
        store.draft_remote("present").unwrap(),
        Some(DraftRemote {
            account_id: "account".to_string(),
            mailbox: "Drafts".to_string(),
            uid: 3,
            uid_validity: Some(1),
        })
    );
}

#[test]
fn uid_validity_reset_detaches_linked_drafts() {
    let store = Store::open_in_memory().unwrap();
    store.save_draft("a", "{}").unwrap();
    store.save_draft("b", "{}").unwrap();
    store.save_draft("c", "{}").unwrap();
    store
        .set_draft_remote("a", "account", "Drafts", 1, Some("h"), Some(1))
        .unwrap();
    store
        .set_draft_remote("b", "account", "Drafts", 2, Some("h"), Some(1))
        .unwrap();
    store
        .set_draft_remote("c", "account", "Other", 3, Some("h"), Some(1))
        .unwrap();

    assert_eq!(
        store
            .detach_remote_drafts("account", "Drafts", Some(2))
            .unwrap(),
        2
    );

    // Local rows survive; only their remote links are cleared.
    assert_eq!(store.load_draft("a").unwrap().as_deref(), Some("{}"));
    assert_eq!(store.load_draft("b").unwrap().as_deref(), Some("{}"));
    assert_eq!(store.draft_remote("a").unwrap(), None);
    assert_eq!(store.draft_remote("b").unwrap(), None);
    assert_eq!(
        store.draft_remote("c").unwrap(),
        Some(DraftRemote {
            account_id: "account".to_string(),
            mailbox: "Other".to_string(),
            uid: 3,
            uid_validity: Some(1),
        })
    );
}

#[test]
fn detach_keeps_links_from_the_current_generation() {
    let store = Store::open_in_memory().unwrap();
    for id in ["same", "old", "unknown"] {
        store.save_draft(id, "{}").unwrap();
    }
    store
        .set_draft_remote("same", "account", "Drafts", 1, Some("h"), Some(5))
        .unwrap();
    store
        .set_draft_remote("old", "account", "Drafts", 2, Some("h"), Some(4))
        .unwrap();
    store
        .set_draft_remote("unknown", "account", "Drafts", 3, Some("h"), None)
        .unwrap();

    assert_eq!(
        store
            .detach_remote_drafts("account", "Drafts", Some(5))
            .unwrap(),
        2
    );
    assert!(store.draft_remote("same").unwrap().is_some());
    assert!(store.draft_remote("old").unwrap().is_none());
    assert!(store.draft_remote("unknown").unwrap().is_none());

    // Without a server generation, everything remains conservatively detached.
    assert_eq!(
        store
            .detach_remote_drafts("account", "Drafts", None)
            .unwrap(),
        1
    );
    assert!(store.draft_remote("same").unwrap().is_none());
}

#[test]
fn one_server_draft_links_to_one_composer_row() {
    let store = Store::open_in_memory().unwrap();
    store.save_draft("first", "{}").unwrap();
    store.save_draft("second", "{}").unwrap();
    store
        .set_draft_remote("first", "account", "Drafts", 7, Some("h"), Some(1))
        .unwrap();

    assert!(store
        .set_draft_remote("second", "account", "Drafts", 7, Some("h"), Some(1))
        .is_err());
    assert!(store.draft_remote("second").unwrap().is_none());
}

#[test]
fn migrating_a_v15_drafts_table_adds_remote_columns() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("db.sqlite3");
    drop(Store::open(&path).unwrap());

    // Simulate a database written by schema v15, before `remote_hash` and
    // `remote_uid_validity`.
    {
        let conn = rusqlite::Connection::open(&path).unwrap();
        conn.execute_batch(
            "ALTER TABLE drafts DROP COLUMN remote_hash;
             ALTER TABLE drafts DROP COLUMN remote_uid_validity;",
        )
        .unwrap();
        conn.pragma_update(None, "user_version", 15).unwrap();
    }

    let store = Store::open(&path).unwrap();
    store.save_draft("d", "{}").unwrap();
    store
        .set_draft_remote("d", "account", "Drafts", 1, Some("hash"), Some(9))
        .unwrap();
    assert_eq!(
        store.draft_remote("d").unwrap(),
        Some(DraftRemote {
            account_id: "account".to_string(),
            mailbox: "Drafts".to_string(),
            uid: 1,
            uid_validity: Some(9),
        })
    );
}

#[test]
fn saved_search_lifecycle() {
    let store = Store::open_in_memory().unwrap();
    let saved = store.save_search("Unread", "is:unread").unwrap();
    assert_eq!(store.list_saved_searches().unwrap(), vec![saved.clone()]);
    store.delete_saved_search(&saved.id).unwrap();
    assert!(store.list_saved_searches().unwrap().is_empty());
}

#[test]
fn correspondents_are_ranked_from_message_history() {
    let (store, _account, folder) = setup();
    store.upsert_envelope(&folder, &envelope(1, "one")).unwrap();
    store.upsert_envelope(&folder, &envelope(2, "two")).unwrap();
    let contacts = store.list_correspondents(10).unwrap();
    assert_eq!(contacts[0].addr, "alice@example.org");
    assert_eq!(contacts[0].name.as_deref(), Some("Alice"));
    assert_eq!(contacts[0].message_count, 2);
}

#[test]
fn correspondents_rank_recent_contacts_above_frequent_ones() {
    let (store, _account, folder) = setup();
    let mut old = envelope(1, "old");
    old.received_at = Some(100);
    let mut recent = envelope(2, "recent");
    recent.from = vec![Address {
        name: None,
        addr: "tea@tealzl.com".to_string(),
    }];
    recent.received_at = Some(2_000);
    store.upsert_envelope(&folder, &old).unwrap();
    store.upsert_envelope(&folder, &recent).unwrap();

    let contacts = store.list_correspondents(10).unwrap();
    assert_eq!(contacts[0].addr, "tea@tealzl.com");
    assert_eq!(contacts[0].last_seen, 2_000);
    let alice = contacts
        .iter()
        .find(|contact| contact.addr == "alice@example.org")
        .unwrap();
    assert_eq!(alice.last_seen, 100);
}

#[test]
fn correspondents_rank_sent_to_contacts_above_recent_senders() {
    let (store, account, inbox) = setup();
    let sent = store
        .upsert_folder(&account, "Sent", MailboxRole::Sent)
        .unwrap();
    let mut outgoing = envelope(1, "sent to tea");
    outgoing.from = vec![Address {
        name: None,
        addr: "me@example.org".to_string(),
    }];
    outgoing.to = vec![Address {
        name: None,
        addr: "tea@tealzl.com".to_string(),
    }];
    outgoing.received_at = Some(100);
    let mut newsletter = envelope(2, "newsletter");
    newsletter.from = vec![Address {
        name: None,
        addr: "news@example.org".to_string(),
    }];
    newsletter.received_at = Some(2_000);
    store.upsert_envelope(&sent, &outgoing).unwrap();
    store.upsert_envelope(&inbox, &newsletter).unwrap();

    let contacts = store.list_correspondents(10).unwrap();
    assert_eq!(contacts[0].addr, "tea@tealzl.com");
    assert_eq!(contacts[0].sent_count, 1);
    let news = contacts
        .iter()
        .find(|contact| contact.addr == "news@example.org")
        .unwrap();
    assert_eq!(news.sent_count, 0);
}

#[test]
fn logical_sent_sources_list_together_without_losing_mailbox_identity() {
    let store = Store::open_in_memory().unwrap();
    let account = store
        .upsert_account("test", "Test", "t@example.org")
        .unwrap();
    let sent = store
        .upsert_folder(&account, "Sent", MailboxRole::Sent)
        .unwrap();
    let gmail_sent = store
        .upsert_folder(&account, "[Gmail]/Sent Mail", MailboxRole::Sent)
        .unwrap();

    store.upsert_envelope(&sent, &envelope(1, "plain")).unwrap();
    store
        .upsert_envelope(&gmail_sent, &envelope(2, "gmail"))
        .unwrap();

    let sources = store.folder_source_ids(&sent).unwrap();
    assert_eq!(sources.len(), 2);
    assert!(sources.contains(&sent));
    assert!(sources.contains(&gmail_sent));

    let messages = store
        .list_envelopes_in_folders(&sources, 1, 10, false)
        .unwrap();
    assert_eq!(messages.len(), 2);
    assert_eq!(messages[0].subject, "gmail");
    assert_eq!(messages[0].mailbox_id, gmail_sent);
    assert_eq!(messages[1].mailbox_id, sent);
}

#[test]
fn logical_counts_deduplicate_copies_across_source_folders() {
    let store = Store::open_in_memory().unwrap();
    let account = store
        .upsert_account("test", "Test", "t@example.org")
        .unwrap();
    let sent = store
        .upsert_folder(&account, "Sent", MailboxRole::Sent)
        .unwrap();
    let gmail_sent = store
        .upsert_folder(&account, "[Gmail]/Sent Mail", MailboxRole::Sent)
        .unwrap();

    let mut first = envelope(1, "same sent message");
    first.message_id = Some("<same-sent@example.org>".into());
    first.flags = vec![Flag::Seen];
    let mut second = first.clone();
    second.server_uid = Some(2);
    second.flags = Vec::new();
    store.upsert_envelope(&sent, &first).unwrap();
    store.upsert_envelope(&gmail_sent, &second).unwrap();

    let (total, unread) = store.logical_envelope_counts(&[sent, gmail_sent]).unwrap();
    assert_eq!((total, unread), (1, 1));
}

#[test]
fn label_copies_are_one_logical_envelope_with_one_unread_state() {
    let store = Store::open_in_memory().unwrap();
    let account = store
        .upsert_account("test", "Test", "t@example.org")
        .unwrap();
    let inbox = store
        .upsert_folder(&account, "INBOX", MailboxRole::Inbox)
        .unwrap();
    let archive = store
        .upsert_folder(&account, "[Gmail]/All Mail", MailboxRole::Archive)
        .unwrap();
    let important = store
        .upsert_folder(&account, "[Gmail]/Important", MailboxRole::Other)
        .unwrap();

    let mut first = envelope(10, "same message");
    first.message_id = Some("<same@example.org>".into());
    first.flags = vec![Flag::Seen];
    let mut second = first.clone();
    second.server_uid = Some(20);
    let mut third = first.clone();
    third.server_uid = Some(30);
    third.flags = Vec::new();
    store.upsert_envelope(&inbox, &first).unwrap();
    store.upsert_envelope(&archive, &second).unwrap();
    store.upsert_envelope(&important, &third).unwrap();

    let folders = vec![inbox.clone(), archive.clone(), important.clone()];
    let messages = store
        .list_envelopes_in_folders(&folders, 1, 10, false)
        .unwrap();
    assert_eq!(messages.len(), 1);
    assert!(!messages[0].flags.contains(&Flag::Seen));
    assert_eq!(messages[0].sources.len(), 3);
}

#[test]
fn single_folder_listing_keeps_copies_in_other_folders_as_sources() {
    let store = Store::open_in_memory().unwrap();
    let account = store
        .upsert_account("test", "Test", "t@example.org")
        .unwrap();
    let inbox = store
        .upsert_folder(&account, "INBOX", MailboxRole::Inbox)
        .unwrap();
    let archive = store
        .upsert_folder(&account, "[Gmail]/All Mail", MailboxRole::Archive)
        .unwrap();

    let mut first = envelope(10, "same message");
    first.message_id = Some("<same-single-folder@example.org>".into());
    let mut copy = first.clone();
    copy.server_uid = Some(20);
    store.upsert_envelope(&inbox, &first).unwrap();
    store.upsert_envelope(&archive, &copy).unwrap();

    let messages = store
        .list_envelopes_in_folders(std::slice::from_ref(&inbox), 1, 10, false)
        .unwrap();
    assert_eq!(messages.len(), 1);
    assert_eq!(
        messages[0].sources.len(),
        2,
        "copies in other folders stay in sources"
    );
    assert!(messages[0]
        .sources
        .iter()
        .any(|source| source.mailbox_id == inbox));
    assert!(messages[0]
        .sources
        .iter()
        .any(|source| source.mailbox_id == archive));
}

#[test]
fn page_keeps_label_copy_far_beyond_the_scan_window() {
    let store = Store::open_in_memory().unwrap();
    let account = store
        .upsert_account("test", "Test", "t@example.org")
        .unwrap();
    let inbox = store
        .upsert_folder(&account, "INBOX", MailboxRole::Inbox)
        .unwrap();
    let archive = store
        .upsert_folder(&account, "[Gmail]/All Mail", MailboxRole::Archive)
        .unwrap();

    let mut newest = envelope(1, "same message");
    newest.message_id = Some("<same-far@example.org>".into());
    newest.received_at = Some(10_000);
    newest.flags = vec![Flag::Seen];
    let mut oldest_copy = newest.clone();
    oldest_copy.server_uid = Some(2);
    oldest_copy.received_at = Some(1);
    oldest_copy.flags = Vec::new();
    store.upsert_envelope(&inbox, &newest).unwrap();
    store.upsert_envelope(&archive, &oldest_copy).unwrap();

    for uid in 100..600 {
        let mut filler = envelope(uid, &format!("filler {uid}"));
        filler.received_at = Some(i64::from(uid));
        store.upsert_envelope(&inbox, &filler).unwrap();
    }

    let page = store
        .list_envelopes_in_folders(&[inbox, archive], 1, 10, false)
        .unwrap();
    assert_eq!(page.len(), 10);
    let target = page
        .iter()
        .find(|message| message.subject == "same message")
        .expect("newest copy belongs on page one");
    assert_eq!(target.sources.len(), 2);
    assert!(!target.flags.contains(&Flag::Seen));
}

#[test]
fn unread_page_uses_late_copy_state_beyond_the_scan_window() {
    let store = Store::open_in_memory().unwrap();
    let account = store
        .upsert_account("test", "Test", "t@example.org")
        .unwrap();
    let inbox = store
        .upsert_folder(&account, "INBOX", MailboxRole::Inbox)
        .unwrap();
    let archive = store
        .upsert_folder(&account, "[Gmail]/All Mail", MailboxRole::Archive)
        .unwrap();

    let mut read_copy = envelope(1, "late unread copy");
    read_copy.message_id = Some("<late-unread@example.org>".into());
    read_copy.received_at = Some(10_000);
    read_copy.flags = vec![Flag::Seen];
    let mut unread_copy = read_copy.clone();
    unread_copy.server_uid = Some(2);
    unread_copy.received_at = Some(1);
    unread_copy.flags = Vec::new();
    store.upsert_envelope(&inbox, &read_copy).unwrap();
    store.upsert_envelope(&archive, &unread_copy).unwrap();

    for uid in 100..600 {
        let mut filler = envelope(uid, &format!("read filler {uid}"));
        filler.received_at = Some(i64::from(uid));
        filler.flags = vec![Flag::Seen];
        store.upsert_envelope(&inbox, &filler).unwrap();
    }

    let page = store
        .list_envelopes_in_folders(&[inbox, archive], 1, 1, true)
        .unwrap();
    assert_eq!(page.len(), 1);
    assert_eq!(page[0].subject, "late unread copy");
    assert_eq!(page[0].sources.len(), 2);
}

#[test]
fn late_same_mailbox_duplicate_stays_a_separate_envelope() {
    let store = Store::open_in_memory().unwrap();
    let account = store
        .upsert_account("test", "Test", "t@example.org")
        .unwrap();
    let inbox = store
        .upsert_folder(&account, "INBOX", MailboxRole::Inbox)
        .unwrap();

    let mut first = envelope(1, "duplicated id");
    first.message_id = Some("<late-duplicate@example.org>".into());
    first.received_at = Some(10_000);
    let mut duplicate = first.clone();
    duplicate.server_uid = Some(2);
    duplicate.received_at = Some(1);
    store.upsert_envelope(&inbox, &first).unwrap();
    store.upsert_envelope(&inbox, &duplicate).unwrap();

    for uid in 100..300 {
        let mut filler = envelope(uid, &format!("filler {uid}"));
        filler.received_at = Some(i64::from(uid));
        store.upsert_envelope(&inbox, &filler).unwrap();
    }

    let page = store
        .list_envelopes_in_folders(std::slice::from_ref(&inbox), 1, 400, false)
        .unwrap();
    let duplicates = page
        .iter()
        .filter(|message| message.subject == "duplicated id")
        .count();
    assert_eq!(duplicates, 2);
}

#[test]
fn page_keeps_copy_with_normalized_message_id_difference() {
    let store = Store::open_in_memory().unwrap();
    let account = store
        .upsert_account("test", "Test", "t@example.org")
        .unwrap();
    let inbox = store
        .upsert_folder(&account, "INBOX", MailboxRole::Inbox)
        .unwrap();
    let archive = store
        .upsert_folder(&account, "[Gmail]/All Mail", MailboxRole::Archive)
        .unwrap();

    let mut newest = envelope(1, "normalized id");
    newest.message_id = Some("<same-normalized@example.org>".into());
    newest.received_at = Some(10_000);
    newest.flags = vec![Flag::Seen];
    let mut oldest_copy = newest.clone();
    oldest_copy.server_uid = Some(2);
    oldest_copy.message_id = Some("  <SAME-NORMALIZED@example.org>  ".into());
    oldest_copy.received_at = Some(1);
    oldest_copy.flags = Vec::new();
    store.upsert_envelope(&inbox, &newest).unwrap();
    store.upsert_envelope(&archive, &oldest_copy).unwrap();

    for uid in 100..600 {
        let mut filler = envelope(uid, &format!("normalized filler {uid}"));
        filler.received_at = Some(i64::from(uid));
        store.upsert_envelope(&inbox, &filler).unwrap();
    }

    let page = store
        .list_envelopes_in_folders(&[inbox, archive], 1, 10, false)
        .unwrap();
    let target = page
        .iter()
        .find(|message| message.subject == "normalized id")
        .expect("newest copy belongs on page one");
    assert_eq!(target.sources.len(), 2);
    assert!(!target.flags.contains(&Flag::Seen));
}

#[test]
fn page_keeps_metadata_copy_without_a_message_id() {
    let store = Store::open_in_memory().unwrap();
    let account = store
        .upsert_account("test", "Test", "t@example.org")
        .unwrap();
    let inbox = store
        .upsert_folder(&account, "INBOX", MailboxRole::Inbox)
        .unwrap();
    let archive = store
        .upsert_folder(&account, "[Gmail]/All Mail", MailboxRole::Archive)
        .unwrap();

    let mut newest = envelope(1, "no message id");
    newest.message_id = None;
    newest.received_at = Some(10_000);
    newest.flags = vec![Flag::Seen];
    let mut oldest_copy = newest.clone();
    oldest_copy.server_uid = Some(2);
    oldest_copy.received_at = Some(1);
    oldest_copy.flags = Vec::new();
    store.upsert_envelope(&inbox, &newest).unwrap();
    store.upsert_envelope(&archive, &oldest_copy).unwrap();

    for uid in 100..600 {
        let mut filler = envelope(uid, &format!("metadata filler {uid}"));
        filler.received_at = Some(i64::from(uid));
        store.upsert_envelope(&inbox, &filler).unwrap();
    }

    let page = store
        .list_envelopes_in_folders(&[inbox, archive], 1, 10, false)
        .unwrap();
    let target = page
        .iter()
        .find(|message| message.subject == "no message id")
        .expect("newest copy belongs on page one");
    assert_eq!(target.sources.len(), 2);
    assert!(!target.flags.contains(&Flag::Seen));
}

#[test]
fn duplicate_message_ids_in_one_folder_are_not_merged() {
    let (store, _account, folder) = setup();
    let mut first = envelope(40, "same metadata");
    first.message_id = Some("<duplicated@example.org>".into());
    let mut second = first.clone();
    second.server_uid = Some(41);

    store.upsert_envelope(&folder, &first).unwrap();
    store.upsert_envelope(&folder, &second).unwrap();

    let messages = store.list_envelopes(&folder, 1, 10).unwrap();
    assert_eq!(messages.len(), 2);
    assert!(messages.iter().all(|message| message.sources.len() == 1));
}

#[test]
fn unread_only_list_skips_seen_and_paginates_unread() {
    let (store, _account, folder) = setup();
    let mut unread_new = envelope(3, "unread new");
    unread_new.flags.clear();
    unread_new.received_at = Some(300);
    let mut read = envelope(2, "read");
    read.received_at = Some(200);
    let mut unread_old = envelope(1, "unread old");
    unread_old.flags.clear();
    unread_old.received_at = Some(100);
    store.upsert_envelope(&folder, &unread_new).unwrap();
    store.upsert_envelope(&folder, &read).unwrap();
    store.upsert_envelope(&folder, &unread_old).unwrap();

    let all = store
        .list_envelopes_in_folders(std::slice::from_ref(&folder), 1, 10, false)
        .unwrap();
    assert_eq!(
        all.iter().map(|e| e.subject.as_str()).collect::<Vec<_>>(),
        vec!["unread new", "read", "unread old"]
    );

    let page1 = store
        .list_envelopes_in_folders(std::slice::from_ref(&folder), 1, 1, true)
        .unwrap();
    let page2 = store
        .list_envelopes_in_folders(std::slice::from_ref(&folder), 2, 1, true)
        .unwrap();
    assert_eq!(page1[0].subject, "unread new");
    assert_eq!(page2[0].subject, "unread old");
    assert_eq!(
        store
            .list_envelopes_in_folders(&[folder], 1, 10, true)
            .unwrap()
            .len(),
        2
    );
}

#[test]
fn unseen_flags_lists_only_unread_messages_in_uid_order() {
    let (store, _account, folder) = setup();
    let mut unread_high = envelope(20, "unread high");
    unread_high.flags.clear();
    let mut unread_flagged = envelope(15, "unread flagged");
    unread_flagged.flags = vec![Flag::Flagged];
    let read = envelope(10, "read");
    store.upsert_envelope(&folder, &unread_high).unwrap();
    store.upsert_envelope(&folder, &unread_flagged).unwrap();
    store.upsert_envelope(&folder, &read).unwrap();

    assert_eq!(
        store.unseen_flags(&folder).unwrap(),
        vec![(15, vec![Flag::Flagged]), (20, vec![])]
    );
}

#[test]
fn batch_flag_outbox_writes_one_entry_per_message() {
    let (store, account, folder) = setup();
    let mut unread = envelope(7, "unread");
    unread.flags.clear();
    store.upsert_envelope(&folder, &unread).unwrap();

    store
        .update_flags_batch_with_outbox(
            &account,
            &folder,
            "INBOX",
            &[(7, vec![Flag::Seen]), (8, vec![Flag::Seen, Flag::Flagged])],
        )
        .unwrap();

    assert!(store
        .get_envelope(&folder, 7)
        .unwrap()
        .unwrap()
        .flags
        .contains(&Flag::Seen));
    assert_eq!(store.outbox_list(&account).unwrap().len(), 2);
}

#[test]
fn unread_only_keeps_logical_unread_when_one_copy_is_seen() {
    let store = Store::open_in_memory().unwrap();
    let account = store
        .upsert_account("test", "Test", "t@example.org")
        .unwrap();
    let inbox = store
        .upsert_folder(&account, "INBOX", MailboxRole::Inbox)
        .unwrap();
    let important = store
        .upsert_folder(&account, "[Gmail]/Important", MailboxRole::Other)
        .unwrap();

    let mut seen = envelope(10, "same message");
    seen.message_id = Some("<same@example.org>".into());
    seen.flags = vec![Flag::Seen];
    let mut unseen = seen.clone();
    unseen.server_uid = Some(30);
    unseen.flags.clear();
    store.upsert_envelope(&inbox, &seen).unwrap();
    store.upsert_envelope(&important, &unseen).unwrap();

    let folders = vec![inbox, important];
    let unread = store
        .list_envelopes_in_folders(&folders, 1, 10, true)
        .unwrap();
    assert_eq!(unread.len(), 1);
    assert!(!unread[0].flags.contains(&Flag::Seen));
    assert_eq!(unread[0].sources.len(), 2);
}

#[test]
fn unread_only_unified_inbox_skips_seen() {
    let store = Store::open_in_memory().unwrap();
    let account = store
        .upsert_account("one", "one", "one@example.org")
        .unwrap();
    let inbox = store
        .upsert_folder(&account, "INBOX", MailboxRole::Inbox)
        .unwrap();
    let mut unread = envelope(1, "inbox unread");
    unread.flags.clear();
    store.upsert_envelope(&inbox, &unread).unwrap();
    store
        .upsert_envelope(&inbox, &envelope(2, "inbox read"))
        .unwrap();

    let all = store.list_unified_inbox(1, 10, false).unwrap();
    let only_unread = store.list_unified_inbox(1, 10, true).unwrap();
    assert_eq!(all.len(), 2);
    assert_eq!(only_unread.len(), 1);
    assert_eq!(only_unread[0].subject, "inbox unread");
}

#[cfg(unix)]
#[test]
fn existing_data_perms_tightened() {
    use origami_core::blob::BlobStore;
    use origami_core::config;
    use std::os::unix::fs::PermissionsExt;
    use std::sync::Mutex;

    static ENV_LOCK: Mutex<()> = Mutex::new(());

    fn mode_of(path: &std::path::Path) -> u32 {
        std::fs::metadata(path).unwrap().permissions().mode() & 0o777
    }
    fn loosen(path: &std::path::Path, mode: u32) {
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
    }

    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();

    // Database fixture: valid store first, then loosen perms like legacy data.
    let db_dir = root.join("db");
    let db_path = db_dir.join("db.sqlite3");
    drop(Store::open(&db_path).unwrap());
    loosen(&db_dir, 0o755);
    loosen(&db_path, 0o644);

    // Blob fixture with pre-existing loose files.
    let blob_root = root.join("blobs");
    let hash = format!("dead{}", "0".repeat(60));
    let blob_path = blob_root.join("de").join("ad").join(&hash);
    std::fs::create_dir_all(blob_path.parent().unwrap()).unwrap();
    std::fs::write(&blob_path, b"blob-bytes").unwrap();
    loosen(&blob_root, 0o755);
    loosen(&blob_root.join("de"), 0o755);
    loosen(&blob_root.join("de").join("ad"), 0o755);
    loosen(&blob_path, 0o644);

    // Config fixture under an isolated XDG_CONFIG_HOME.
    let xdg = root.join("xdg");
    let config_dir = xdg.join("origami");
    let config_file = config_dir.join("config.toml");
    std::fs::create_dir_all(&config_dir).unwrap();
    let config_bytes = toml::to_string_pretty(&config::Config::default()).unwrap();
    std::fs::write(&config_file, &config_bytes).unwrap();
    loosen(&config_dir, 0o755);
    loosen(&config_file, 0o644);

    let _env_guard = ENV_LOCK.lock().unwrap();
    let previous_xdg = std::env::var("XDG_CONFIG_HOME").ok();
    std::env::set_var("XDG_CONFIG_HOME", &xdg);

    // Open paths exactly as the app does.
    let store = Store::open(&db_path).unwrap();
    let blobs = BlobStore::open(&blob_root).unwrap();
    let loaded = config::load().unwrap();

    if let Some(previous) = previous_xdg {
        std::env::set_var("XDG_CONFIG_HOME", previous);
    } else {
        std::env::remove_var("XDG_CONFIG_HOME");
    }
    drop(_env_guard);

    // Roots are 0700, files 0600, including WAL sidecars and blob subtrees.
    assert_eq!(mode_of(&db_dir), 0o700, "db dir root");
    assert_eq!(mode_of(&db_path), 0o600, "database file");
    for sidecar in ["db.sqlite3-wal", "db.sqlite3-shm", "db.sqlite3-journal"] {
        let path = db_dir.join(sidecar);
        if path.exists() {
            assert_eq!(mode_of(&path), 0o600, "{sidecar}");
        }
    }
    assert_eq!(mode_of(&blob_root), 0o700, "blob root");
    assert_eq!(mode_of(&blob_root.join("de")), 0o700, "blob shard aa");
    assert_eq!(
        mode_of(&blob_root.join("de").join("ad")),
        0o700,
        "blob shard bb"
    );
    assert_eq!(mode_of(&blob_path), 0o600, "blob file");
    assert_eq!(mode_of(&config_dir), 0o700, "config dir root");
    assert_eq!(mode_of(&config_file), 0o600, "config file");

    // File contents are never altered by permission tightening.
    assert_eq!(std::fs::read(&blob_path).unwrap(), b"blob-bytes");
    assert_eq!(std::fs::read_to_string(&config_file).unwrap(), config_bytes);
    drop(loaded);

    drop(store);
    drop(blobs);
}

fn cache_display_row(store: &Store, folder: &str, uid: u32, received_at: i64) {
    let mut envelope = envelope(uid, &format!("subject {uid}"));
    envelope.received_at = Some(received_at);
    store.upsert_envelope(folder, &envelope).unwrap();
    store
        .set_parsed_message_and_index(folder, uid, &ParsedMessage::default(), "thread")
        .unwrap();
}

#[test]
fn evict_display_cache_age() {
    let (store, _account, folder) = setup();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64;
    let day = 24 * 60 * 60;
    cache_display_row(&store, &folder, 1, now - 40 * day);
    cache_display_row(&store, &folder, 2, now - day);

    let removed = store.evict_display_cache(2000, 30).unwrap();
    assert_eq!(removed, 1, "only the stale row is age-evicted");
    assert!(store.parsed_message(&folder, 2).unwrap().is_some());
    assert!(store.parsed_message(&folder, 1).unwrap().is_none());
}

#[test]
fn evict_display_cache_count() {
    let (store, _account, folder) = setup();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64;
    cache_display_row(&store, &folder, 1, now - 3000);
    cache_display_row(&store, &folder, 2, now - 2000);
    cache_display_row(&store, &folder, 3, now - 1000);

    let removed = store.evict_display_cache(2, 3650).unwrap();
    assert_eq!(removed, 1, "oldest received is evicted first");
    assert!(store.parsed_message(&folder, 1).unwrap().is_none());
    assert!(store.parsed_message(&folder, 2).unwrap().is_some());
    assert!(store.parsed_message(&folder, 3).unwrap().is_some());
}

#[test]
fn outbox_last_error_redacted() {
    let (store, account, _folder) = setup();
    let id = store
        .outbox_add(
            &account,
            &OutboxOp::StoreFlags {
                mailbox: "INBOX".into(),
                server_uid: 1,
                flags: vec![Flag::Seen],
                keywords: None,
            },
        )
        .unwrap();

    store
        .outbox_mark_failed(
            id,
            "login failed: password=hunter2 Authorization: Bearer tok-99",
        )
        .unwrap();

    let entry = store
        .outbox_list(&account)
        .unwrap()
        .into_iter()
        .find(|entry| entry.id == id)
        .unwrap();
    let error = entry.last_error.unwrap();
    assert!(!error.contains("hunter2"), "password leaked: {error}");
    assert!(!error.contains("tok-99"), "token leaked: {error}");
    assert!(error.contains("[redacted]"), "mask missing: {error}");
}

#[test]
fn blob_path_rejects_traversal() {
    use origami_core::blob::BlobStore;

    let temp = tempfile::tempdir().unwrap();
    let blobs = BlobStore::open(&temp.path().join("blobs")).unwrap();

    for hostile in [
        "../../etc/passwd",
        "aa/../../x",
        "..",
        "deadbeef",
        &"z".repeat(64),
        &"a".repeat(63),
        &"a".repeat(65),
    ] {
        assert!(
            blobs.get(hostile).is_err(),
            "hostile hash must be rejected: {hostile}"
        );
        assert!(
            !blobs.contains(hostile),
            "contains must be false: {hostile}"
        );
    }

    // Legitimate content-addressed access still works.
    let hash = blobs.put(b"legit bytes").unwrap();
    assert_eq!(blobs.get(&hash).unwrap(), b"legit bytes");
    assert!(blobs.contains(&hash));
}

#[test]
fn outbox_poison_goes_terminal() {
    let (store, account, _folder) = setup();
    let id = store
        .outbox_add(
            &account,
            &OutboxOp::StoreFlags {
                mailbox: "INBOX".into(),
                server_uid: 1,
                flags: vec![Flag::Seen],
                keywords: None,
            },
        )
        .unwrap();

    store.outbox_fail_permanent(id, "auth failed").unwrap();

    let entry = store
        .outbox_list(&account)
        .unwrap()
        .into_iter()
        .find(|entry| entry.id == id)
        .unwrap();
    assert!(entry.failed_at.is_some(), "poisoned op must be terminal");
    assert_eq!(
        store.outbox_count(&account).unwrap(),
        0,
        "failed rows are not pending"
    );
    assert!(!store.outbox_entry_pending(id).unwrap());
    assert!(!store.outbox_has_pending(&account).unwrap());
}

#[test]
fn outbox_reopen_resets() {
    let (store, account, _folder) = setup();
    let id = store
        .outbox_add(
            &account,
            &OutboxOp::StoreFlags {
                mailbox: "INBOX".into(),
                server_uid: 1,
                flags: vec![Flag::Seen],
                keywords: None,
            },
        )
        .unwrap();
    store.outbox_fail_permanent(id, "auth failed").unwrap();

    store.outbox_reopen(id).unwrap();

    let entry = store
        .outbox_list(&account)
        .unwrap()
        .into_iter()
        .find(|entry| entry.id == id)
        .unwrap();
    assert!(entry.failed_at.is_none(), "reopened row is active again");
    assert_eq!(entry.attempts, 0);
    assert_eq!(store.outbox_count(&account).unwrap(), 1);
    assert!(store.outbox_entry_pending(id).unwrap());
    assert!(store.outbox_has_pending(&account).unwrap());
}

#[test]
fn outbox_discard_removes_only_terminal_rows() {
    let (store, account, _folder) = setup();
    let op = OutboxOp::StoreFlags {
        mailbox: "INBOX".into(),
        server_uid: 1,
        flags: vec![Flag::Seen],
        keywords: None,
    };
    let failed = store.outbox_add(&account, &op).unwrap();
    store.outbox_fail_permanent(failed, "auth failed").unwrap();
    let pending = store.outbox_add(&account, &op).unwrap();

    store.outbox_discard_failed(failed).unwrap();
    store.outbox_discard_failed(pending).unwrap();

    let ids: Vec<i64> = store
        .outbox_list(&account)
        .unwrap()
        .into_iter()
        .map(|entry| entry.id)
        .collect();
    assert_eq!(ids, [pending], "only the failed row is discarded");
}

#[test]
fn outbox_failed_count_counts_terminal() {
    let (store, account, _folder) = setup();
    let id = store
        .outbox_add(
            &account,
            &OutboxOp::StoreFlags {
                mailbox: "INBOX".into(),
                server_uid: 1,
                flags: vec![Flag::Seen],
                keywords: None,
            },
        )
        .unwrap();
    assert_eq!(store.outbox_failed_count(&account).unwrap(), 0);

    store.outbox_fail_permanent(id, "auth failed").unwrap();
    assert_eq!(
        store.outbox_failed_count(&account).unwrap(),
        1,
        "terminal rows must be reachable for the Outbox entry points"
    );
    assert_eq!(store.outbox_count(&account).unwrap(), 0);
}

fn seeded_flags(store: &Store, folder: &str) {
    for uid in [1u32, 2, 3] {
        let mut envelope = envelope(uid, &format!("m{uid}"));
        envelope.flags.clear();
        store.upsert_envelope(folder, &envelope).unwrap();
    }
}

#[test]
fn shutdown_flush_checkpoints() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("db.sqlite3");
    {
        let store = Store::open(&db_path).unwrap();
        let account = store
            .upsert_account("test", "Test", "t@example.org")
            .unwrap();
        let folder = store
            .upsert_folder(&account, "INBOX", MailboxRole::Inbox)
            .unwrap();
        seeded_flags(&store, &folder);
        store.shutdown_flush().unwrap();
    }
    let wal = dir.path().join("db.sqlite3-wal");
    if wal.exists() {
        assert_eq!(
            std::fs::metadata(&wal).unwrap().len(),
            0,
            "wal must be truncated by shutdown_flush"
        );
    }
    // Data survives the checkpoint.
    let store = Store::open(&db_path).unwrap();
    let account = store
        .upsert_account("test", "Test", "t@example.org")
        .unwrap();
    let folder = store
        .folder_id(&account, "INBOX")
        .unwrap()
        .expect("folder survives");
    assert_eq!(store.message_uids(&folder).unwrap(), vec![1, 2, 3]);
}

#[test]
fn thread_envelopes_spans_folders_within_account() {
    let (store, account, inbox) = setup();
    let sent = store
        .upsert_folder(&account, "Sent", MailboxRole::Sent)
        .unwrap();

    // Same thread in two folders + an unrelated message.
    for (id, folder, uid, subject, thread) in [
        ("m-inbox", inbox.clone(), 1u32, "Re: plan", "thread-plan"),
        ("m-sent", sent.clone(), 2, "Re: plan", "thread-plan"),
        ("m-other", inbox.clone(), 3, "lunch", "thread-lunch"),
    ] {
        let mut envelope = envelope(uid, subject);
        envelope.id = id.into();
        envelope.mailbox_id = folder.clone();
        envelope.thread_id = Some(thread.into());
        envelope.message_id = Some(format!("<{id}@example.org>"));
        store.upsert_envelope(&folder, &envelope).unwrap();
    }

    let members = store.thread_envelopes(&account, "thread-plan").unwrap();
    assert_eq!(members.len(), 2, "cross-folder members found");
    assert!(members
        .iter()
        .all(|envelope| envelope.thread_id.as_deref() == Some("thread-plan")));
    assert!(members.iter().any(|envelope| envelope.mailbox_id == inbox));
    assert!(members.iter().any(|envelope| envelope.mailbox_id == sent));

    // Account boundary respected.
    let other_account = store
        .upsert_account("other", "Other", "o@example.org")
        .unwrap();
    let other_folder = store
        .upsert_folder(&other_account, "INBOX", MailboxRole::Inbox)
        .unwrap();
    let mut stray = envelope(9, "Re: plan");
    stray.mailbox_id = other_folder.clone();
    stray.thread_id = Some("thread-plan".into());
    store.upsert_envelope(&other_folder, &stray).unwrap();
    assert_eq!(
        store
            .thread_envelopes(&account, "thread-plan")
            .unwrap()
            .len(),
        2
    );
}

#[test]
fn thread_envelopes_merge_label_copies_into_one_member() {
    let (store, account, inbox) = setup();
    let archive = store
        .upsert_folder(&account, "[Gmail]/All Mail", MailboxRole::Archive)
        .unwrap();
    let mut first = envelope(1, "Re: copied thread");
    first.thread_id = Some("thread-copy".into());
    first.message_id = Some("<copied-thread@example.org>".into());
    let mut second = first.clone();
    second.server_uid = Some(2);
    store.upsert_envelope(&inbox, &first).unwrap();
    store.upsert_envelope(&archive, &second).unwrap();

    let members = store.thread_envelopes(&account, "thread-copy").unwrap();
    assert_eq!(members.len(), 1, "label copies collapse into one member");
    assert_eq!(members[0].sources.len(), 2);
}

#[test]
fn total_unread_counts_logical_messages_not_label_copies() {
    let (store, account, inbox) = setup();
    let archive = store
        .upsert_folder(&account, "[Gmail]/All Mail", MailboxRole::Archive)
        .unwrap();
    let mut first = envelope(1, "unread copy");
    first.message_id = Some("<unread-copy@example.org>".into());
    first.flags.clear();
    let mut second = first.clone();
    second.server_uid = Some(2);
    store.upsert_envelope(&inbox, &first).unwrap();
    store.upsert_envelope(&archive, &second).unwrap();

    assert_eq!(store.total_unread().unwrap(), 1);
    let mut seen = first.clone();
    seen.flags = vec![Flag::Seen];
    store.upsert_envelope(&inbox, &seen).unwrap();
    assert_eq!(
        store.total_unread().unwrap(),
        1,
        "one unseen copy keeps the logical message unread"
    );
    let mut seen_copy = second.clone();
    seen_copy.flags = vec![Flag::Seen];
    store.upsert_envelope(&archive, &seen_copy).unwrap();
    assert_eq!(store.total_unread().unwrap(), 0);
}

#[test]
fn folder_subscriptions_toggle_and_persist() {
    let (store, account, folder) = setup();

    let folders = store.list_folders(&account).unwrap();
    assert!(folders[0].subscribed, "new folders default to subscribed");

    store.set_folder_subscribed(&folder, false).unwrap();
    let folders = store.list_folders(&account).unwrap();
    assert!(!folders[0].subscribed);

    // A later sync upsert must not reset the user's choice.
    store
        .upsert_folder(&account, "INBOX", MailboxRole::Inbox)
        .unwrap();
    let folders = store.list_folders(&account).unwrap();
    assert!(!folders[0].subscribed, "subscription survives re-sync");

    store.set_folder_subscribed(&folder, true).unwrap();
    assert!(store.list_folders(&account).unwrap()[0].subscribed);
}

#[test]
fn search_count_matches_page_total() {
    let (store, account, folder) = setup();
    for (uid, subject) in [
        (1u32, "invoice from acme"),
        (2, "invoice from glob"),
        (3, "lunch plans"),
    ] {
        let mut envelope = envelope(uid, subject);
        envelope.flags.clear();
        store.upsert_envelope(&folder, &envelope).unwrap();
    }
    let _ = account;

    let bodies = ["invoice from acme", "invoice from glob", "lunch plans"];
    for (uid, body) in [(1u32, bodies[0]), (2, bodies[1]), (3, bodies[2])] {
        store
            .set_parsed_message_and_index(
                &folder,
                uid,
                &ParsedMessage {
                    text: Some(body.to_string()),
                    ..Default::default()
                },
                "thread",
            )
            .unwrap();
    }

    assert_eq!(store.search_count("invoice").unwrap(), 2);
    assert_eq!(
        store.search_page("invoice", 1, 10).unwrap().len(),
        store.search_count("invoice").unwrap() as usize
    );
    // Field filters and tokens share the count.
    assert_eq!(store.search_count("subject:acme").unwrap(), 1);
    assert_eq!(store.search_count("is:unread").unwrap(), 3);
    assert_eq!(store.search_count("is:read").unwrap(), 0);
    assert_eq!(store.search_count("nonsense-zzz").unwrap(), 0);
}

#[test]
fn search_count_category_matches_page_for_duplicate_message_ids() {
    let (store, _account, folder) = setup();
    let mut first = envelope(1, "sale invoice one");
    first.message_id = Some("<shared@example.org>".into());
    first.size = 100;
    let mut second = envelope(2, "sale invoice two");
    second.message_id = Some("<shared@example.org>".into());
    second.size = 200;
    store.upsert_envelope(&folder, &first).unwrap();
    store.upsert_envelope(&folder, &second).unwrap();
    let parsed = ParsedMessage {
        text: Some("invoice".to_string()),
        ..Default::default()
    };
    store
        .set_parsed_message_and_index(&folder, 1, &parsed, "thread-1")
        .unwrap();
    store
        .set_parsed_message_and_index(&folder, 2, &parsed, "thread-2")
        .unwrap();

    let page = store
        .search_page_category(
            "invoice",
            1,
            10,
            origami_core::store::EnvelopeCategory::Promotions,
        )
        .unwrap();
    let count = store
        .search_count_category("invoice", origami_core::store::EnvelopeCategory::Promotions)
        .unwrap();
    assert_eq!(page.len(), 2);
    assert_eq!(count, page.len() as u32);
}

#[test]
fn search_count_matches_page_for_label_copies() {
    let (store, account, inbox) = setup();
    let archive = store
        .upsert_folder(&account, "[Gmail]/All Mail", MailboxRole::Archive)
        .unwrap();
    let mut first = envelope(1, "invoice label copy");
    first.message_id = Some("<search-copy@example.org>".into());
    let mut second = first.clone();
    second.server_uid = Some(2);
    store.upsert_envelope(&inbox, &first).unwrap();
    store.upsert_envelope(&archive, &second).unwrap();
    let parsed = ParsedMessage {
        text: Some("invoice label copy".to_string()),
        ..Default::default()
    };
    store
        .set_parsed_message_and_index(&inbox, 1, &parsed, "thread-copy")
        .unwrap();
    store
        .set_parsed_message_and_index(&archive, 2, &parsed, "thread-copy")
        .unwrap();

    let page = store.search_page("invoice", 1, 10).unwrap();
    assert_eq!(page.len(), 1);
    assert_eq!(store.search_count("invoice").unwrap(), 1);
}

#[test]
fn delete_account_data_purges_only_the_target_account() {
    let store = Store::open_in_memory().unwrap();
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

    let mut work = envelope(1, "work message");
    work.message_id = Some("<work@example.org>".into());
    store.upsert_envelope(&removed_folder, &work).unwrap();
    let mut home = envelope(1, "home message");
    home.message_id = Some("<home@example.org>".into());
    store.upsert_envelope(&kept_folder, &home).unwrap();

    for (folder, uid, body) in [
        (&removed_folder, 1u32, "workbody"),
        (&kept_folder, 1, "homebody"),
    ] {
        store
            .set_parsed_message_and_index(
                folder,
                uid,
                &ParsedMessage {
                    text: Some(body.to_string()),
                    ..Default::default()
                },
                "thread",
            )
            .unwrap();
    }
    store
        .set_body(&removed_folder, 1, "work-hash", "workbody")
        .unwrap();
    store
        .set_body(&kept_folder, 1, "home-hash", "homebody")
        .unwrap();
    store
        .set_sync_state(
            &removed_folder,
            &SyncState {
                uid_validity: 7,
                highest_modseq: 9,
                last_uid: 1,
            },
        )
        .unwrap();

    let flag_op = |uid: u32| OutboxOp::StoreFlags {
        mailbox: "INBOX".into(),
        server_uid: uid,
        flags: vec![Flag::Seen],
        keywords: None,
    };
    store.outbox_add(&removed, &flag_op(1)).unwrap();
    store.outbox_add(&kept, &flag_op(1)).unwrap();

    store.save_draft("draft-work", "{\"v\":1}").unwrap();
    store
        .set_draft_remote("draft-work", "work", "Drafts", 4, Some("hash"), Some(2))
        .unwrap();
    store.save_draft("draft-home", "{\"v\":2}").unwrap();
    store
        .set_draft_remote("draft-home", "home", "Drafts", 5, Some("hash"), Some(2))
        .unwrap();

    let hashes = store.delete_account_data("work", Some(&removed)).unwrap();
    assert_eq!(hashes, vec!["work-hash".to_string()]);

    // Removed account: every owned row is gone, including the hand-maintained
    // FTS entry and the outbox rows that have no foreign key.
    assert_eq!(store.account_db_id("work").unwrap(), None);
    assert!(store.list_folders(&removed).unwrap().is_empty());
    assert!(store.sync_state(&removed_folder).unwrap().is_none());
    assert!(store.parsed_message(&removed_folder, 1).unwrap().is_none());
    assert!(store.outbox_list(&removed).unwrap().is_empty());
    assert_eq!(store.search_count("workbody").unwrap(), 0);

    // Other account: untouched.
    assert_eq!(store.list_folders(&kept).unwrap().len(), 1);
    assert!(store.parsed_message(&kept_folder, 1).unwrap().is_some());
    assert_eq!(store.outbox_list(&kept).unwrap().len(), 1);
    assert_eq!(store.search_count("homebody").unwrap(), 1);

    // Drafts survive but lose the dead remote link.
    let drafts = store.list_drafts().unwrap();
    assert!(drafts.iter().any(|(id, _)| id == "draft-work"));
    assert_eq!(store.draft_remote("draft-work").unwrap(), None);
    assert!(store.draft_remote("draft-home").unwrap().is_some());

    store.assert_invariants().unwrap();

    // A repeated purge (unknown account) is a no-op.
    assert!(store
        .delete_account_data("work", Some(&removed))
        .unwrap()
        .is_empty());
    store.assert_invariants().unwrap();
}

#[test]
fn blob_reference_check_tracks_surviving_messages() {
    let (store, _account, folder) = setup();
    store.upsert_envelope(&folder, &envelope(1, "one")).unwrap();
    store
        .set_body(&folder, 1, "shared-hash", "body one")
        .unwrap();

    assert!(store.blob_referenced("shared-hash").unwrap());
    assert!(!store.blob_referenced("other-hash").unwrap());
}
