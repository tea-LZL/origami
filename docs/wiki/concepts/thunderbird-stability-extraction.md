---
title: Thunderbird stability extraction
type: concept
status: current
updated: 2026-12-03
sources:
  - docs/superpowers/specs/2026-12-03-thunderbird-stability-extraction-design.md
  - crates/origami-core/src/store.rs
  - crates/origami-core/src/sync.rs
  - crates/origami-app/src/state.rs
---

# Thunderbird stability extraction

Decision: **own the stack; do not fork Thunderbird.** Origami keeps its
MIT/Apache Rust + Svelte code and clean-room reimplements Thunderbird's
stability behaviours. Thunderbird's UI/backend coupling, MPL file-level
copyleft, Mork/mbox legacy, and large attack surface make a fork a poor fit for
"custom UI + own the code". Its own Panorama direction — one global SQLite DB,
app-owned keys, LiveViews — is already Origami's architecture.

Design: [[thunderbird-stability-extraction-design]] (spec).

## Mechanisms kept vs missing

| Mechanism | Thunderbird | Origami |
|---|---|---|
| Global DB, app-owned keys | Panorama, ADR 0002 | already |
| Corrupt-summary recovery | `nsMsgDatabase.cpp` removes/rebuilds | gated `quick_check` + quarantine + restored backup + pre-migration `VACUUM INTO`; recovery notice in UI |
| Offline outbox/replay | `nsMsgOfflineManager`, `nsImapOfflineSync` | already; envelope/flag/outbox crash transactions roll back and converge (`crash_consistency.rs`) |
| Send-later queue | `nsMsgSendLater` | already; Sent copy queued atomically with send-row removal, at-least-once window pinned by test |
| Cached IMAP sessions | `nsImapIncomingServer` (5 default, 29 min timeout) | `BackendPool`, 3/account, NOOP probe, 10 min TTL |
| CONDSTORE/QRESYNC/IDLE fallback | `nsImapProtocol` | already |
| Remote content blocked | `nsMsgContentPolicy` | already |
| Full-text index | Gloda/FTS3 | FTS5 |
| Mbox/Mork compaction | `FolderCompactor` | avoided via immutable blobs |

## Priorities

1. **P0:** ~~pre-migration DB backup + gated `PRAGMA quick_check` recovery~~
   (implemented; busy/locked/IO errors are not corruption, backup failure does
   not block startup, recovery is surfaced at startup);
   ~~store crash-injection harness~~ (`crash_consistency.rs`: envelope/flag/
   flag+outbox/body+FTS transactions roll back and converge);
   ~~SMTP/Sent boundaries~~ (fake SMTP child aborts after 250, after finish, and
   before the Sent-copy commit; at-least-once send window pinned by test; the
   background path queues the Sent copy atomically with removing the send row);
   still owed: draft-save boundaries, blob/FTS repair command.
2. **P1:** server-quirk matrix, hostile MIME corpus, resource bounds, redacted
   error taxonomy.
3. **P2:** offline retention, diagnostics, reproducible/signed releases.

Privacy: no telemetry, remote content blocked, keyring-only secrets, audited
pinned dependencies, release assets from project CI.

## Related

- [[thunderbird-protocol-lessons]] · [[store-and-search]] · [[sync-engine]] ·
  [[offline-outbox]] · [[release-readiness]]
