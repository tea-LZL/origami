//! Crash-consistency harness: abort a child process inside a SQLite
//! transaction, then reopen the database in the parent and assert that the
//! transaction rolled back atomically and the next attempt converges.
//!
//! The child is this same test binary, filtered to `crash_child` with
//! `ORIGAMI_CRASH_AT` naming a hook compiled into the store.

use std::path::{Path, PathBuf};
use std::process::Command;

use origami_core::message::parse;
use origami_core::model::{Address, Envelope, Flag, MailboxRole};
use origami_core::store::Store;

const ACCOUNT: &str = "crash";

fn envelope(folder: &str, uid: u32) -> Envelope {
    Envelope {
        id: format!("msg-{uid}"),
        mailbox_id: folder.to_string(),
        subject: format!("message {uid}"),
        from: vec![Address {
            name: Some("Sender".into()),
            addr: "sender@example.org".into(),
        }],
        to: vec![],
        date: None,
        received_at: Some(1_700_000_000),
        flags: vec![],
        has_attachment: false,
        size: 100,
        server_uid: Some(uid),
        message_id: Some(format!("<crash-{uid}@example.org>")),
        thread_id: Some(format!("<crash-{uid}@example.org>")),
        keywords: vec![],
        sources: vec![],
    }
}

fn seed(path: &Path, with_message: bool) -> (String, String) {
    let store = Store::open(path).expect("seed store");
    let account = store
        .upsert_account(ACCOUNT, "Crash", "crash@example.org")
        .expect("account");
    let folder = store
        .upsert_folder(&account, "INBOX", MailboxRole::Inbox)
        .expect("folder");
    if with_message {
        store
            .upsert_envelopes(&folder, &[envelope(&folder, 1)])
            .expect("seed message");
    }
    drop(store);
    (account, folder)
}

fn run_crash(path: &Path, scenario: &str, point: &str) {
    let exe = std::env::current_exe().expect("current test binary");
    let output = Command::new(exe)
        .args(["--exact", "crash_child", "--nocapture"])
        .env("ORIGAMI_CRASH_SCENARIO", scenario)
        .env("ORIGAMI_CRASH_DB", path)
        .env("ORIGAMI_CRASH_AT", point)
        .output()
        .expect("spawn crash child");
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        assert_eq!(
            output.status.signal(),
            Some(6),
            "crash child must abort (stdout: {}; stderr: {})",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }
    #[cfg(not(unix))]
    assert!(!output.status.success(), "crash child must fail");
}

/// Child entry point. Runs only when the parent supplies a scenario and a DB.
#[test]
fn crash_child() {
    let Ok(scenario) = std::env::var("ORIGAMI_CRASH_SCENARIO") else {
        return;
    };
    let path = PathBuf::from(std::env::var("ORIGAMI_CRASH_DB").expect("crash db path"));
    let store = Store::open(&path).expect("child store");
    let account = store
        .upsert_account(ACCOUNT, "Crash", "crash@example.org")
        .expect("child account");
    let folder = store
        .upsert_folder(&account, "INBOX", MailboxRole::Inbox)
        .expect("child folder");

    match scenario.as_str() {
        "envelopes" => {
            store
                .upsert_envelopes(&folder, &[envelope(&folder, 10), envelope(&folder, 11)])
                .expect("upsert envelopes");
        }
        "flags" => {
            store
                .update_flags_batch(&folder, &[(1, vec![Flag::Seen])])
                .expect("flag batch");
        }
        "flags-outbox" => {
            store
                .update_flags_with_outbox(&account, &folder, "INBOX", 1, &[Flag::Seen], None)
                .expect("flag + outbox");
        }
        "body" => {
            let raw = b"From: sender@example.org\r\nTo: me@example.org\r\nSubject: crash body\r\n\r\nbody";
            let parsed = parse(raw).expect("parse message");
            store
                .set_body_and_cache(
                    &folder,
                    1,
                    &"a".repeat(64),
                    &parsed,
                    "<crash-1@example.org>",
                )
                .expect("body cache");
        }
        other => panic!("unknown crash scenario {other}"),
    }
    panic!("crash point did not fire for {scenario}");
}

#[test]
fn envelope_batch_rolls_back_and_resumes() {
    let dir = tempfile::tempdir().expect("temp dir");
    let path = dir.path().join("db.sqlite3");
    seed(&path, false);

    run_crash(&path, "envelopes", "envelopes-before-commit");

    let store = Store::open(&path).expect("reopen after crash");
    let account = store
        .upsert_account(ACCOUNT, "Crash", "crash@example.org")
        .unwrap();
    let folder = store
        .upsert_folder(&account, "INBOX", MailboxRole::Inbox)
        .unwrap();
    let page = store
        .list_envelopes_in_folders(std::slice::from_ref(&folder), 1, 10, false)
        .unwrap();
    assert!(page.is_empty(), "aborted batch left no partial rows");

    store
        .upsert_envelopes(&folder, &[envelope(&folder, 10), envelope(&folder, 11)])
        .unwrap();
    let page = store
        .list_envelopes_in_folders(std::slice::from_ref(&folder), 1, 10, false)
        .unwrap();
    assert_eq!(page.len(), 2, "rerun converges both messages");
}

#[test]
fn flag_batch_rolls_back() {
    let dir = tempfile::tempdir().expect("temp dir");
    let path = dir.path().join("db.sqlite3");
    let (_, folder) = seed(&path, true);

    run_crash(&path, "flags", "flags-before-commit");

    let store = Store::open(&path).expect("reopen after crash");
    let envelope = store.get_envelope(&folder, 1).unwrap().expect("message");
    assert!(
        !envelope.flags.contains(&Flag::Seen),
        "aborted flag batch is invisible"
    );
    store
        .update_flags_batch(&folder, &[(1, vec![Flag::Seen])])
        .unwrap();
    let envelope = store.get_envelope(&folder, 1).unwrap().expect("message");
    assert!(envelope.flags.contains(&Flag::Seen), "rerun applies");
}

#[test]
fn flags_and_outbox_are_atomic_across_a_crash() {
    let dir = tempfile::tempdir().expect("temp dir");
    let path = dir.path().join("db.sqlite3");
    let (account, folder) = seed(&path, true);

    run_crash(&path, "flags-outbox", "flags-outbox-before-commit");

    let store = Store::open(&path).expect("reopen after crash");
    let envelope = store.get_envelope(&folder, 1).unwrap().expect("message");
    assert!(
        !envelope.flags.contains(&Flag::Seen),
        "flag update rolled back with the outbox row"
    );
    assert!(
        store.outbox_list(&account).unwrap().is_empty(),
        "no outbox row without the local flag change"
    );
}

#[test]
fn body_cache_rolls_back_with_fts() {
    let dir = tempfile::tempdir().expect("temp dir");
    let path = dir.path().join("db.sqlite3");
    let (_, folder) = seed(&path, true);

    run_crash(&path, "body", "body-before-commit");

    let store = Store::open(&path).expect("reopen after crash");
    assert!(
        store.blob_hash(&folder, 1).unwrap().is_none(),
        "blob hash update rolled back"
    );
    assert!(
        store.parsed_message(&folder, 1).unwrap().is_none(),
        "parse cache rolled back with FTS"
    );
    assert!(
        store.search("body", 10).unwrap().is_empty(),
        "FTS row rolled back with the body transaction"
    );

    let raw = b"From: sender@example.org\r\nTo: me@example.org\r\nSubject: crash body\r\n\r\nbody";
    let parsed = parse(raw).expect("parse message");
    store
        .set_body_and_cache(
            &folder,
            1,
            &"a".repeat(64),
            &parsed,
            "<crash-1@example.org>",
        )
        .unwrap();
    assert_eq!(
        store.blob_hash(&folder, 1).unwrap().as_deref(),
        Some("a".repeat(64).as_str())
    );
    assert!(store.parsed_message(&folder, 1).unwrap().is_some());
    assert_eq!(
        store.search("body", 10).unwrap().len(),
        1,
        "reapplied body is searchable"
    );
}
