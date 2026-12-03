# Origami — Thunderbird stability extraction design

Date: 2026-12-03
Status: approved direction; P0.1 and the store crash harness implemented
Scope: how to obtain Thunderbird-grade reliability while keeping Origami's own
code, custom UI, and privacy posture.

## Decision

**Do not fork Thunderbird. Keep Origami's own Rust + Svelte stack and reimplement
the stability behaviours that matter.**

Thunderbird is a mature, open, non-malicious codebase, but a fork is the wrong
tool for "custom UI + own the code":

- Thunderbird's UI and backend are tightly coupled through XPCOM/XUL and 20+
  years of C++ interfaces. Replacing the UI means owning that coupling.
- It is MPL-2.0 (file-level copyleft). Modified Thunderbird files stay MPL;
  "owning the code" is not what a fork delivers.
- Its attack surface is large and legacy-heavy: Mork databases, per-folder
  summaries, mbox compaction, XUL, extension points, telemetry, remote content.
- Its own future direction (Panorama) is a single global SQLite database with
  app-owned message keys and LiveViews — which is already Origami's architecture
  (`docs/wiki/architecture/store-and-search.md`,
  `docs/wiki/decisions/adr-0001-app-owned-keys.md`).

The useful work is **clean-room extraction of stability mechanisms**, not code
copying. Origami is MIT/Apache-2.0; keep it that way.

## What "stability" means here

Reliability is a set of invariants, not a feature list:

1. **No silent mail loss** — a message the server has is never lost from the
   local model because of a crash, a bad parse, or a schema change.
2. **Bounded damage** — a malformed message, folder, or server response affects
   one item/folder, never the whole account.
3. **Crash consistency** — killing the process at any point leaves SQLite, blobs,
   drafts, and the outbox recoverable; restart converges.
4. **At-least-once delivery with explicit trade-offs** — a send may retry after a
   crash; it must not silently vanish, and the duplicate window must be known.
5. **Protocol resilience** — timeouts, reconnects, UIDVALIDITY changes, QRESYNC
   fallbacks, and stale sessions are routine, not fatal.
6. **Hostile-input containment** — MIME/HTML/attachment parsing is size- and
   shape-bounded; remote content is blocked by default.
7. **Observable failure** — errors are classified, redacted, and surfaced; no
   panic on a network path.

## Thunderbird mechanisms → Origami status

| Stability mechanism | Thunderbird evidence | Origami today | Action |
|---|---|---|---|
| Single global DB, app-owned message keys | `mailnews/db/panorama/docs/index.md`; `docs/adr/records/0002-imap-should-not-use-uid-as-message-key.md` | SQLite/WAL, UUIDv7 logical messages, UID as attribute (`store.rs`) | keep |
| Corrupt-summary recovery | `nsMsgDatabase.cpp:1209` — remove a corrupt summary and rebuild from the store | **Implemented:** `quick_check`, quarantine, backup restore, pre-migration `VACUUM INTO` (`store.rs`) | done |
| Offline operation queue and replay | `nsImapOfflineSync`, `nsMsgOfflineManager.cpp` | Durable `outbox`, per-row retry, poison state (`sync.rs`) | keep; audit crash windows |
| Send-later/outbox | `nsMsgSendLater.cpp` | Durable send queue + Sent copy queue | keep; document duplicate window |
| Cached, time-limited IMAP connections | `nsImapIncomingServer.cpp`: `max_cached_connections`, `ConnectionTimeOut`, busy/free selection | `BackendPool` for UI commands (3/account, NOOP probe, TTL); sync has its own short-lived sessions | keep; extend if needed |
| CONDSTORE/QRESYNC/UIDVALIDITY/IDLE fallbacks | `nsImapProtocol.cpp` | Implemented with delta sync + poll fallback (`sync-engine.md`) | keep |
| Remote-content policy | `nsMsgContentPolicy.cpp` — block by default, per-sender exceptions | Blocked by default, per-origin/sender actions, no tracking pixels | keep |
| Full-text indexing | Gloda/FTS3 | SQLite FTS5 after body fetch | keep |
| Mbox/Mork compaction | `FolderCompactor.cpp` / Mork | Avoided: content-addressed immutable blobs, no compaction | keep (deliberate non-goal) |
| Shutdown/commit | `ForceClosed()`/`CloseMDB(true)` | `stop_all_sync` + `wal_checkpoint(TRUNCATE)` | keep; add crash tests |
| Malformed MIME tolerance | Streaming MIME parser + per-message failure isolation | `mail-parser` + per-message errors + caps | keep; add fuzz corpus |

## Gaps, in failure-impact order

### P0 — data integrity and crash windows

1. **Database integrity guard and pre-migration backup.** *Implemented 2026-12-03.*
   - `Store::open` runs `PRAGMA quick_check` only when the previous run left
     non-empty WAL frames or a schema migration is pending — not on every
     startup. Busy/locked/IO errors are propagated; only
     `DatabaseCorrupt`/`NotADatabase` quarantines.
   - A corrupt file is renamed to `db.sqlite3.corrupt-<nanos>` (sidecars too),
     the newest `db.sqlite3.bak-v*` is restored if present, otherwise a fresh DB
     is created. It never silently deletes the corrupt file and refuses a DB
     newer than the build. The recovery notice is exposed via the
     `startup_notice` command and shown as the startup error toast.
   - Before any schema migration, `VACUUM INTO` writes
     `db.sqlite3.bak-v<from>` (consistent copy including committed WAL frames).
     A backup failure (disk full/locked) logs and continues; it does not block
     startup.
   - Tests: `corrupt_database_is_quarantined_and_recreated`,
     `migration_creates_a_pre_upgrade_backup`,
     `locked_database_is_not_quarantined`, and the UI
     `surfaces_a_recovery_notice_from_startup`.
2. **Crash-consistency fault injection.** *Store transaction boundaries implemented 2026-12-03.*
   - `origami_core::crash_point(name)` aborts a debug/test child at a named
     hook (`ORIGAMI_CRASH_AT`), so SQLite is killed without unwinding.
   - `crates/origami-core/tests/crash_consistency.rs` seeds a DB, aborts a
     child inside each transaction, reopens in the parent, and asserts rollback
     plus convergence:
     - `envelope_batch_rolls_back_and_resumes` (no partial envelope rows)
     - `flag_batch_rolls_back`
     - `flags_and_outbox_are_atomic_across_a_crash` (never flags without their
       replay row)
     - `body_cache_rolls_back_with_fts` (blob hash/FTS/parse cache atomic; refetch works)
   - `crates/origami-core/src/sync.rs` (unit tests) drives a fake local SMTP
     server and aborts the child at send boundaries:
     - `smtp_crash_before_finish_keeps_the_send_queued` (after SMTP 250,
       before completion: the send row survives and a retry resends, the
       documented at-least-once window)
     - `smtp_crash_after_finish_keeps_the_sent_copy_queued` (row gone,
       `AppendSent` present)
     - `sent_copy_queue_is_atomic_with_the_send_removal` (abort before commit:
       the send row is still there and no half-queued Sent copy)
   - Still owed: draft-save boundaries.
3. **Send duplicate window made explicit and bounded.** *Implemented 2026-12-03.*
   - Background flush ordering is now SMTP 250 → one transaction that inserts
     the `AppendSent` op and removes the send row (`finish_send_with_append`).
     A crash before that commit resends; a crash after it leaves the Sent copy
     queued, never lost.
   - The direct-IMAP path is still SMTP 250 → APPEND Sent → remove the row; a
     crash after APPEND duplicates the Sent copy.
   - A crash between SMTP 250 and completion resends (at-least-once, never
     lose mail). Do not "fix" this by dropping the queue before SMTP.
4. **Blob/FTS/cache recovery.**
   - A missing or truncated blob must degrade to refetch, not a stuck message.
     Missing FTS rows are rebuildable from blobs. Add a repair command/test.

### P1 — protocol and hostile-input bounds

5. Server-quirk matrix: Gmail labels/`X-GM-MSGID`, namespace/delimiter variants,
   Fastmail/Dovecot QRESYNC quirks, missing UIDPLUS, servers that reject
   multi-message BODYSTRUCTURE batches. Each gets a fixture and a fallback.
6. MIME/HTML hostile corpus: deeply nested multipart, huge headers, invalid
   base64/QP, zip-bomb attachments, remote-content URLs. Per-message caps already
   exist; add the corpus as a regression gate.
7. Resource bounds: concurrent fetches, DB size/cache eviction, blob growth
   diagnostics, connection count.
8. Diagnostics: one redacted error taxonomy (transient/permanent/auth/config),
   surfaced in UI without secrets; no telemetry.

### P2 — optional maturity work

9. Full offline body store / retention policies (Thunderbird's offline manager).
10. COMPRESS=DEFLATE / pipelining — blocked on the pinned `io-imap`; not
    stability-critical.
11. Reproducible builds and signed release artifacts; SBOM.

## Architecture invariants to preserve

- One global SQLite DB; no per-folder databases; no Mork/mbox.
- App-owned IDs; server UID/UIDVALIDITY are attributes.
- Envelope-first sync; bodies are content-addressed blobs; FTS is rebuildable.
- Every network operation is timeout-bounded; every folder failure is isolated.
- The protocol crate stays behind `MailBackend`; the UI never imports IMAP types.
- Remote content is blocked by default; secrets live in the keyring; logs are
  redacted.
- The UI is replaceable: Tauri commands + events are the seam. A different UI
  does not require touching the store or sync engine.

## Privacy, ownership, and supply chain

- Reimplement behaviours; do not copy Thunderbird source. That keeps Origami
  MIT/Apache and avoids MPL obligations.
- No telemetry, crash reporting, or remote configuration in Origami. Diagnostics
  stay local.
- Remote content blocked; per-sender/origin exceptions are explicit and local.
- Secrets only in the Secret Service keyring; config stores indirections.
- Dependencies are pinned and audited (`cargo-audit`, `cargo-deny` in CI); the
  IMAP/SMTP crates are git-pinned behind one module.
- Release assets are built by the project's own CI; Windows installer is
  unsigned today (documented). Signing/reproducibility is a P2 hardening item.

## Milestones

1. **M1 (P0):** ~~DB backup + integrity/recovery tests~~ (done), ~~store crash-injection harness~~ (done),
   documented send duplicate window. No new features.
2. **M2 (P1):** server-quirk matrix + hostile MIME corpus in CI.
3. **M3 (P2):** offline retention, resource/diagnostics dashboard, signing.

Each milestone ships with a runnable regression test; no milestone may widen the
UI surface or add a background daemon.

## Non-goals

- Forking or embedding Thunderbird.
- Recreating XUL, Mork, per-folder summaries, or mbox compaction.
- Provider-specific UI or backend abstractions.
- Telemetry or cloud diagnostics.
