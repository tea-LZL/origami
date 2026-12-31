//! Wire-level check for batched display fetches.
//!
//! The display prefetch used to cost two round trips per message. A chunk of
//! UIDs must now cost one BODYSTRUCTURE/header FETCH plus one section FETCH,
//! mirroring Thunderbird's chunked fetch model.

use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};
use std::thread;

use origami_core::blob::BlobStore;
use origami_core::config::{AccountConfig, AuthMechanism, ImapConfig, Secret};
use origami_core::imap::ImapBackend;
use origami_core::model::{Address, Envelope, Flag, MailboxRole};
use origami_core::store::Store;
use origami_core::sync::SyncEngine;

#[derive(Default)]
struct WireState {
    commands: Vec<String>,
}

fn spawn_server(message_count: u32) -> (u16, Arc<Mutex<WireState>>) {
    spawn_server_with(message_count, false)
}

fn spawn_server_with(message_count: u32, fail_batches: bool) -> (u16, Arc<Mutex<WireState>>) {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind test IMAP");
    let port = listener.local_addr().expect("local addr").port();
    let state = Arc::new(Mutex::new(WireState::default()));
    let server_state = Arc::clone(&state);
    thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(stream) = stream else { break };
            if !serve(stream, message_count, fail_batches, &server_state) {
                break;
            }
        }
    });
    (port, state)
}

fn test_config(port: u16) -> ImapConfig {
    ImapConfig {
        host: "127.0.0.1".to_string(),
        port: Some(port),
        tls: false,
        starttls: false,
        auth: AuthMechanism::Login,
        username: "origami".to_string(),
        secret: Some(Secret::Raw {
            raw: "origami".to_string(),
        }),
    }
}

fn serve(
    stream: std::net::TcpStream,
    message_count: u32,
    fail_batches: bool,
    state: &Arc<Mutex<WireState>>,
) -> bool {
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
            Ok(0) => return true,
            Ok(_) => {}
            Err(_) => return true,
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
        state
            .lock()
            .expect("wire state")
            .commands
            .push(format!("{verb} {}", args.join(" ")));

        match verb.as_str() {
            "CAPABILITY" => {
                reply!("* CAPABILITY IMAP4rev1 AUTH=PLAIN AUTH=LOGIN");
                reply!(&format!("{tag} OK CAPABILITY completed"));
            }
            "LOGIN" | "AUTHENTICATE" => reply!(&format!("{tag} OK LOGIN completed")),
            "SELECT" | "EXAMINE" => {
                reply!("* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)");
                reply!(&format!("* {message_count} EXISTS"));
                reply!("* OK [UIDVALIDITY 1] UIDs valid");
                reply!("* OK [UIDNEXT 1] Predicted next UID");
                reply!(&format!("{tag} OK [READ-WRITE] SELECT completed"));
            }
            "FETCH" => {
                let first_pass = args
                    .iter()
                    .any(|arg| arg.to_ascii_uppercase().contains("BODYSTRUCTURE"));
                let uids = parse_uids(
                    args.first().map(String::as_str).unwrap_or(""),
                    message_count,
                );
                if fail_batches && !first_pass && uids.len() > 1 {
                    reply!(&format!("{tag} NO batch of {} rejected", uids.len()));
                    continue;
                }
                for uid in uids {
                    write_fetch(&mut writer, uid, first_pass);
                }
                let _ = writer.flush();
                reply!(&format!("{tag} OK FETCH completed"));
            }
            "LOGOUT" => {
                reply!("* BYE logging out");
                reply!(&format!("{tag} OK LOGOUT completed"));
                return true;
            }
            _ => reply!(&format!("{tag} OK {verb} completed")),
        }
    }
}

fn write_fetch(writer: &mut std::net::TcpStream, uid: u32, first_pass: bool) {
    // UID 2 is multipart/alternative; UID 1 is a single text part. The
    // shapes differ so the batched section pass must split them.
    let multipart = uid == 2;
    if first_pass {
        let header = format!("Subject: message {uid}\r\n\r\n");
        let structure = if multipart {
            "(\"TEXT\" \"PLAIN\" (\"CHARSET\" \"UTF-8\") NIL NIL \"7BIT\" 13 1)(\"TEXT\" \"HTML\" (\"CHARSET\" \"UTF-8\") NIL NIL \"7BIT\" 15 1) \"ALTERNATIVE\"".to_string()
        } else {
            format!(
                "\"TEXT\" \"PLAIN\" (\"CHARSET\" \"UTF-8\") NIL NIL \"7BIT\" {} 1",
                format!("Hello {uid}").len()
            )
        };
        let _ = write!(
            writer,
            "* {uid} FETCH (UID {uid} BODYSTRUCTURE ({structure}) BODY[HEADER] {{{}}}\r\n",
            header.len()
        );
        let _ = writer.write_all(header.as_bytes());
    } else if multipart {
        let plain = "Content-Type: text/plain; charset=utf-8\r\n\r\n";
        let plain_body = "Hello 2 plain";
        let html = "Content-Type: text/html; charset=utf-8\r\n\r\n";
        let html_body = "<p>Hello 2</p>";
        let _ = write!(
            writer,
            "* {uid} FETCH (UID {uid} BODY[1.MIME] {{{}}}\r\n",
            plain.len()
        );
        let _ = writer.write_all(plain.as_bytes());
        let _ = write!(writer, " BODY[1] {{{}}}\r\n", plain_body.len());
        let _ = writer.write_all(plain_body.as_bytes());
        let _ = write!(writer, " BODY[2.MIME] {{{}}}\r\n", html.len());
        let _ = writer.write_all(html.as_bytes());
        let _ = write!(writer, " BODY[2] {{{}}}\r\n", html_body.len());
        let _ = writer.write_all(html_body.as_bytes());
    } else {
        let mime = "Content-Type: text/plain; charset=utf-8\r\n\r\n";
        let body = format!("Hello {uid}");
        let _ = write!(
            writer,
            "* {uid} FETCH (UID {uid} BODY[1.MIME] {{{}}}\r\n",
            mime.len()
        );
        let _ = writer.write_all(mime.as_bytes());
        let _ = write!(writer, " BODY[1] {{{}}}\r\n", body.len());
        let _ = writer.write_all(body.as_bytes());
    }
    let _ = writer.write_all(b")\r\n");
}

/// Parse an IMAP sequence set (`1:208`, `3,9`, `1:*`) into UIDs.
fn parse_uids(spec: &str, message_count: u32) -> Vec<u32> {
    let mut uids = Vec::new();
    for part in spec.split(',') {
        match part.split_once(':') {
            Some((start, end)) => {
                let start: u32 = start.parse().unwrap_or(1);
                let end = if end == "*" {
                    message_count
                } else {
                    end.parse().unwrap_or(start)
                };
                for uid in start..=end.max(start) {
                    uids.push(uid);
                }
            }
            None => {
                if let Ok(uid) = part.parse() {
                    uids.push(uid);
                }
            }
        }
    }
    uids
}

#[tokio::test]
async fn chunks_share_one_structure_and_one_section_fetch() {
    // UIDs 1 and 3 are both single-part, so they share one section FETCH.
    let (port, state) = spawn_server(3);
    let backend = ImapBackend::connect("wire", &test_config(port))
        .await
        .expect("connect");

    let rows = backend
        .fetch_display_messages("INBOX", &[1, 3])
        .await
        .expect("batched display fetch");

    assert_eq!(rows.len(), 2, "both messages decode");
    let mut rows = rows;
    rows.sort_by_key(|(uid, _)| *uid);
    assert_eq!(rows[0].0, 1);
    assert_eq!(rows[1].0, 3);
    assert!(
        String::from_utf8_lossy(&rows[0].1.headers).contains("Subject: message 1"),
        "headers keep their UID pairing"
    );
    assert_eq!(rows[0].1.sections.len(), 1);
    assert_eq!(rows[0].1.sections[0].body, b"Hello 1");
    assert!(!rows[0].1.sections[0].mime_headers.is_empty());

    let commands = state.lock().expect("wire state").commands.clone();
    let fetches: Vec<&String> = commands
        .iter()
        .filter(|command| command.starts_with("FETCH "))
        .collect();
    assert_eq!(
        fetches.len(),
        2,
        "two round trips for the whole chunk: {commands:?}"
    );
    assert!(
        fetches[0].contains("BODYSTRUCTURE"),
        "first pass: {}",
        fetches[0]
    );
    assert!(
        fetches[1].contains("BODY.PEEK[1.MIME]") && fetches[1].contains("BODY.PEEK[1]"),
        "second pass fetches both sections: {}",
        fetches[1]
    );
    assert!(
        fetches[0].contains('1') && fetches[0].contains('3'),
        "both UIDs share the first FETCH: {}",
        fetches[0]
    );
}

#[tokio::test]
async fn mixed_shapes_split_the_section_fetch() {
    let (port, state) = spawn_server(2);
    let backend = ImapBackend::connect("wire", &test_config(port))
        .await
        .expect("connect");

    let mut rows = backend
        .fetch_display_messages("INBOX", &[1, 2])
        .await
        .expect("batched display fetch");
    rows.sort_by_key(|(uid, _)| *uid);
    assert_eq!(rows.len(), 2);
    assert_eq!(
        rows[0].1.sections.len(),
        1,
        "single-part message asks for part 1 only"
    );
    assert_eq!(
        rows[1].1.sections.len(),
        2,
        "multipart message asks for its two leaves"
    );

    let commands = state.lock().expect("wire state").commands.clone();
    let fetches: Vec<&String> = commands
        .iter()
        .filter(|command| command.starts_with("FETCH "))
        .collect();
    assert_eq!(
        fetches.len(),
        3,
        "one structure pass plus one per distinct shape: {commands:?}"
    );
    let multi = fetches
        .iter()
        .find(|command| command.contains("BODY.PEEK[2.MIME]"))
        .expect("multipart section fetch");
    assert!(
        multi.contains("BODY.PEEK[1.MIME]") && multi.contains("BODY.PEEK[2]"),
        "multipart fetch requests both of its parts: {multi}"
    );
    let single = fetches
        .iter()
        .find(|command| command.contains("BODY.PEEK[1.MIME]") && !command.contains("BODY.PEEK[2"))
        .expect("single-part section fetch");
    assert!(
        !single.contains("BODY.PEEK[2"),
        "single-part fetch must not request the other shape's parts: {single}"
    );
}

#[tokio::test]
async fn failed_batch_falls_back_to_per_message_fetches() {
    // Both UIDs are single-part so they share one section FETCH, which the
    // server rejects below to exercise the fallback.
    const MESSAGES: u32 = 3;
    const UIDS: [u32; 2] = [1, 3];
    let (port, state) = spawn_server_with(MESSAGES, true);
    let dir = tempfile::tempdir().expect("temp dir");
    let store = Store::open_in_memory().expect("in-memory store");
    let blobs = BlobStore::open(&dir.path().join("blobs")).expect("blob store");
    let engine = SyncEngine::new(store, blobs);

    let account = engine
        .store()
        .upsert_account("wire", "Wire", "wire@example.org")
        .unwrap();
    let folder = engine
        .store()
        .upsert_folder(&account, "INBOX", MailboxRole::Inbox)
        .unwrap();
    let received_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64;
    for uid in UIDS {
        let mut envelope = Envelope {
            id: uuid::Uuid::now_v7().to_string(),
            mailbox_id: folder.clone(),
            subject: format!("message {uid}"),
            from: vec![Address {
                name: Some("Sender".into()),
                addr: "sender@example.org".into(),
            }],
            to: vec![],
            date: None,
            received_at: Some(received_at),
            flags: vec![Flag::Seen],
            keywords: vec![],
            has_attachment: false,
            size: 100,
            server_uid: Some(uid),
            message_id: Some(format!("<message-{uid}@example.org>")),
            thread_id: Some(format!("<message-{uid}@example.org>")),
            sources: Vec::new(),
        };
        envelope.sources.push(origami_core::model::EnvelopeSource {
            mailbox_id: folder.clone(),
            server_uid: uid,
        });
        engine.store().upsert_envelope(&folder, &envelope).unwrap();
    }

    let config = AccountConfig {
        name: "Wire".into(),
        email: "wire@example.org".into(),
        default: false,
        imap: Some(test_config(port)),
        smtp: None,
        sieve: None,
        signature: None,
        oauth_provider: None,
    };
    let cached = engine
        .prefetch_recent("wire", &config, None)
        .await
        .expect("prefetch");

    assert_eq!(cached, 2, "one bad batch must not drop the chunk");
    for uid in UIDS {
        let parsed = engine.store().parsed_message(&folder, uid).unwrap();
        assert!(parsed.is_some(), "UID {uid} cached by the fallback");
    }

    let commands = state.lock().expect("wire state").commands.clone();
    let section_fetches: Vec<&String> = commands
        .iter()
        .filter(|command| command.starts_with("FETCH ") && command.contains("BODY.PEEK[1"))
        .collect();
    assert_eq!(
        section_fetches.len(),
        3,
        "one failed batch plus two per-UID retries: {commands:?}"
    );
    assert!(
        section_fetches
            .iter()
            .any(|command| command.contains(':') || command.contains(',')),
        "the fast path was attempted first: {section_fetches:?}"
    );
}
