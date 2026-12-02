---
title: Thunderbird protocol and performance lessons
type: concept
status: current
updated: 2026-12-02
sources:
  - crates/origami-core/src/imap.rs
  - crates/origami-core/src/sync.rs
  - crates/origami-app/src/state.rs
  - crates/origami-core/tests/display_batch_wire.rs
---

# Thunderbird protocol and performance lessons

Study of the Thunderbird desktop tree at `/home/tea/repos/thunderbird-desktop`
(1.5 GB source checkout, not a shipped artifact) against Origami's IMAP path.
REA was not used: its own guidance says to skip reverse-engineering tooling for
ordinary source-repository analysis, and only use it when a claim depends on a
built artifact or runtime evidence. Claims below cite Thunderbird source paths
and the Origami files that implement the adopted mechanism.

## Mechanisms and status

| Mechanism | Thunderbird evidence | Origami before | Status |
|---|---|---|---|
| App-owned message keys, one global DB | `docs/adr/records/0002-imap-should-not-use-uid-as-message-key.md` | Already adopted ([[adr-0001-app-owned-keys]], [[store-and-search]]) | kept |
| CONDSTORE/QRESYNC delta sync, IDLE watch | `mailnews/imap/src/nsImapProtocol.cpp` (`UseCondStore`, `EnableCondStore`, IDLE paths) | Already adopted ([[sync-engine]], [[condstore-qresync]]) | kept |
| Cached IMAP connections per server | `mailnews/imap/src/nsImapIncomingServer.cpp` — `GetMaximumConnectionsNumber` (`max_cached_connections`, default 5), `ConnectionTimeOut` (idle timeout), busy/selected-connection preference in `GetImapConnection` | `AppState::backend` dialed TCP+TLS+SASL for every UI command | **adopted** |
| Chunked header/body FETCH | `nsImapProtocol.cpp` `mail.imap.chunk_*` adaptive chunk sizes for large fetches | Display prefetch cost `SELECT` + two FETCHes **per message** | **adopted** |
| Offline flag/move coalescing | `mailnews/base/src/nsImapMoveCoalescer.cpp` | Already adopted ([[offline-outbox]] bulk flag writes) | kept |
| COMPRESS=DEFLATE (RFC 4978) | `nsImapProtocol.cpp` `StartCompressDeflate`, `UseCompressDeflate` | Not supported by the pinned `io-imap` | not adopted |
| Command pipelining / URL queue | `nsImapIncomingServer` queues URLs across connections | `io-imap` is one blocking command per session | not adopted |
| `STATUS`-based biff | `nsImapIncomingServer::PerformBiff`, `mail.imap.use_status_for_biff` | Poll mode `SELECT`s INBOX every 60 s | not adopted |
| Streaming whole-body fetch | not the default in Thunderbird either (chunked reads) | `io-imap` exposes `fetch_body_stream`; Origami still reads into memory | not adopted |

## Adopted: cached IMAP sessions

`crates/origami-app/src/state.rs::BackendPool` keeps up to **3 authenticated
sessions per account** for the UI command layer (message open, attachments,
search, thread actions). Selection mirrors Thunderbird's cache:

- prefer a session whose internal mutex is free (`ImapBackend::is_busy` uses
  `try_lock`);
- when all are busy, share the least recently used one instead of exceeding the
  cap;
- close sessions idle beyond **10 minutes**;
- before reusing a session idle beyond **60 seconds**, send `NOOP`
  (`ImapBackend::noop`); a failed probe clears the account's cache and dials
  fresh;
- `stop_account_sync` (called by account update/removal) clears the pool so
  credential and host changes never reuse an old session.

`get_message` retries once on a fresh session after a backend failure, so a
server-side idle close costs a reconnect instead of a failed open. The sync
engine's own connections (full sync, IDLE watch, recent prefetch, poll) remain
short-lived and separate; the pool only removes handshake cost from interactive
commands.

## Adopted: chunked display FETCH

`ImapBackend::fetch_display_messages` fetches a UID set in **two commands**:

1. `UID FETCH <set> (UID BODYSTRUCTURE BODY.PEEK[HEADER])` — one structure and
   header literal per message, keyed by the response `UID` item.
2. `UID FETCH <subset> (UID BODY.PEEK[<path>.MIME] BODY.PEEK[<path>] ...)` —
   messages are grouped by their exact display-path signature (for example
   `["1"]` for a single part, `["1","2"]` for a two-part multipart). Each shape
   gets one section FETCH; responses are keyed back to their UID and section.
   Grouping by shape rather than unioning paths keeps `BODY[1]` from meaning
   different things on single-part and multipart messages — a union could pull
   an attachment body for the wrong shape.

`fetch_display_message` is now the single-UID wrapper. Background
`SyncEngine::prefetch_recent` groups candidates by mailbox and sends chunks of
`PREFETCH_BATCH_SIZE = 25`, writing each decoded display payload to every
retained physical source. A 25-message chunk now costs one `SELECT`, one
structure/header FETCH, and one section FETCH per distinct shape (usually one
or two) — instead of `SELECT` + two FETCHes for every message. If a chunk
fails, prefetch falls back to per-UID fetches and caches the successes, so one
malformed message cannot block the rest of the chunk. The existing 8 MiB
per-message prefetch filter still bounds each chunk.

`crates/origami-core/tests/display_batch_wire.rs` pins the wire shape against an
in-process IMAP server: two same-shape messages produce one `BODYSTRUCTURE` FETCH
and one section FETCH covering both UIDs; a single-part plus a multipart message
produce one structure FETCH and two shape-scoped section FETCHes, with headers
and sections paired by UID.

## Deliberately not adopted

- **COMPRESS DEFLATE** would need stream wrapping inside the pinned `io-imap`
  client; the crate has no compression hook. Tracked as an upstream dependency
  gap, not an Origami queue item.
- **Pipelining / URL queue** would need a multi-command coroutine layer;
  `io-imap`'s std client runs one blocking command per session. The connection
  pool delivers the practical concurrency win without forking the protocol
  crate.
- **`STATUS` biff** is one `SELECT` per minute today; changing it touches the
  poll/error semantics of [[sync-engine]] for a small round-trip win.
- **Streaming body fetch** (`fetch_body_stream`) would avoid whole-message
  memory spikes, but `BlobStore` has no streaming write path yet; the hostile-
  MIME caps in [[store-and-search]] bound the damage.

## Verification

- `cargo test -p origami-core --test display_batch_wire` (batched shape + per-UID fallback)
- `cargo test -p origami-app --lib backend_pool` (reuse and clear-on-account-change, against an in-process IMAP server)
- `cargo test -p origami-core --lib`, `cargo test -p origami-app --lib`
- `cargo check -p origami-app`

## Related

- [[sync-engine]] · [[display-cache-and-prefetch]] · [[backend-seam]] ·
  [[condstore-qresync]] · [[store-and-search]]
