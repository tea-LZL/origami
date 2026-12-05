---
title: Sync engine
type: architecture
status: current
updated: 2026-12-05
sources:
  - docs/adr/0003-sync-algorithm.md
  - docs/PLAN.md
  - crates/origami-core/src/sync.rs
  - crates/origami-core/src/imap.rs
---

# Sync engine

Per-account actor loops in `crates/origami-core/src/sync.rs` keep the local SQLite store
converged with the server. The algorithm is CONDSTORE-first and envelope-first
([[adr-0003-sync-algorithm]]).

## Per-folder algorithm

1. `ENABLE QRESYNC` → `SELECT (CONDSTORE)`; compare stored **UIDVALIDITY**. A mismatch
   drops that folder's rows and triggers a full resync **of that folder only**.
2. **Delta pull**: new messages via `UID FETCH <last_uid+1>:*`; flag changes via
   `UID FETCH 1:* (FLAGS) (CHANGEDSINCE <modseq>)`. Upsert into SQLite, then emit UI events.
3. **Live updates**: `run_account_loop` picks a mode per cycle. QRESYNC-capable servers use
   the IDLE watch stream on INBOX; everything else — and any watch that dies mid-stream —
   falls back to polling INBOX. Poll mode `SELECT`s INBOX every 60 s and runs a folder sync
   only when `(UIDVALIDITY, HIGHESTMODSEQ, EXISTS)` changed (`inbox_needs_sync`,
   `poll_inbox`), so an idle account costs one `SELECT` per minute; CONDSTORE servers skip
   the whole-folder logical count and compare modseqs directly.
   **An IDLE event converges INBOX only** (`sync_inbox`: connect, `SELECT`, delta, outbox
   replay — no `LIST`). The full account pass runs at startup and when
   `wake_action` sees the last full pass older than the 25-minute window, so a busy INBOX
   that re-arms the watch every few seconds cannot starve non-INBOX folders. INBOX sorts
   first inside a full pass. After a wake, a background pass (`sync_non_inbox`) converges
   every other folder at most once per 5-minute window, so filters, labels, and archive
   folders do not wait for the 25-minute full pass; it shares the account lock with a full
   sync and skips INBOX. With no INBOX wake traffic (quiet account or poll mode), those
   folders still converge only on the 25-minute full pass. Account loops start staggered (2 s apart) so later accounts do not
   collide with the first paint. A failed **or unsupported** watch resets the full-sync marker so
   reconnect backoff and `Error` events still apply. `watch_mailbox_blocking` returns `None`
   when the server lacks QRESYNC, so "unsupported" is distinct from "watch error".
4. **Envelope-first, body-on-demand**: headers sync eagerly; bodies fetch on open, with
   bounded background prefetch of the newest N messages for display cache. Recent warming
   batches display FETCHes in 25-UID chunks (one structure/header FETCH plus one section
   FETCH per distinct shape) and falls back to per-UID fetches if a chunk fails
   ([[thunderbird-protocol-lessons]]). Raw RFC 822 goes to the content-addressed blob
   store; FTS5 is indexed after body fetch.
5. **Offline ops** (flags, moves, deletes, sends) apply to SQLite immediately and queue in
   `outbox`; replay in order on reconnect ([[offline-outbox]]).
6. **No CONDSTORE**: detected via `CAPABILITY`; fall back to `UID FETCH 1:* (FLAGS)` polls
   comparing a flags digest.

Per-folder `(UIDVALIDITY, HIGHESTMODSEQ, last_uid)` is stored in `sync_state`. The
checkpoint is the **highest UID fetched this pass**, monotonic across passes — not
`MAX(server_uid)` of the surviving rows. Rules delete a source row when they file the
newest arrival; deriving `last_uid` from the table would regress the checkpoint, re-fetch
that UID, and re-fire the rule. A UIDVALIDITY reset is the one case that starts over.
Filing rules also persist `(rule_id, logical message key)` in `rule_applications`; when
the queued move lands and the destination sync inserts a fresh row, the rule is skipped
there, so two overlapping move rules cannot ping-pong a message between folders.

## Failure isolation and retry policy

- **Folder isolation**: `sync_account_inner` accumulates per-folder errors and keeps
  syncing the rest; one failing folder never kills the account sync.
- **Classification**: `is_transient` (`crates/origami-core/src/sync.rs`) treats IO and
  network-flavored backend errors (`timeout`, `connection`, `reset`, `BYE`, `watch error`)
  as transient; auth/config/data errors are permanent.
- **Backoff**: exponential from 2 s to a 300 s cap with ±20 % jitter
  (`backoff_delay`, clamped at the cap). Permanent errors skip straight to a 60 s slow
  mode — **the account loop never dies and never hot-retries**, so a fixed config
  self-heals. `ReconnectLimiter` caps reconnect churn: from the 10th consecutive failure
  the wait is a fixed 60 s, reset on success. Watch-stream errors do **not** feed this
  backoff; they switch the loop to poll mode, so a watch that dies (e.g. io-imap's fatal
  5 s read timeout) no longer triggers a full resync every 2 s. When poll mode ends, the
  loop forces the next pass to be a full sync, so reconnect backoff and `Error` events
  resume.
- **Network bounds**: every long-pole IMAP/SMTP operation (connect, list, fetch, search,
  select, flag/move/delete, append, SMTP send) runs under `with_network_timeout`
  (60 s); a timeout surfaces as a transient error so the retry policy applies. Per-message
  body locks use `acquire_bounded` (30 s) — a stuck fetch can no longer wedge later work
  forever; the recent-prefetch lock skips when busy instead of queueing.
- **Account health**: the app layer skips prefetch for accounts in the error map; sync
  events drive the UI "syncing" marker (the loop itself never clears it on exit, avoiding a
  restart race).

## Outbox replay

Replay runs oldest-first with the same classification. On failure the op is marked with an
incremented attempt count and a redacted error string (patterns plus the account's resolved
secrets). Permanent failures — and transient ones that reach the 5-attempt bound — move to
a terminal `failed_at` state that replay skips; the Outbox inspector surfaces them with a
per-row **Retry** that reopens the op (`outbox_reopen` resets attempts). Details:
[[offline-outbox]].

Adjacent keyword-free `StoreFlags` entries for the same mailbox replay as **one**
`store_flags_many` call — one `FETCH FLAGS` plus one `STORE` per distinct delta — instead
of one `SELECT` + `FETCH` + `STORE` per message. Ordering is preserved because only
contiguous flag runs coalesce; moves, deletes, and sends break the run.

## Bulk flag writes

`setSelectedFlag` is a single-flag intent, so `store_flags_batch` sends
`{folderId, flag, enabled, updates}` and the wire op is
`ImapBackend::store_flag_batch` (`crates/origami-core/src/imap.rs`): one `SELECT` and
one `UID STORE +FLAGS`/`-FLAGS` per 500-UID chunk, **no `FETCH`**. Only the named flag is
touched, so `\Answered` or `\Flagged` set on another device — absent from a stale local
envelope — is never stripped the way a `Replace` of the local set would. The app layer
still mirrors the resulting full flag sets into SQLite (`update_flags_batch`) and only
falls back to per-message outbox rows when the store fails.

Queued replay has no intent, just stored desired sets, so it uses
`ImapBackend::store_flags_many`: one `FETCH FLAGS` over the chunk, then one
`STORE` per distinct `(add, remove)` delta. Measured effect: marking 208 messages read
went from ~600 serialized round trips (minutes) to one store.

## Consequences

- Convergence is O(delta), not O(folder).
- All sync decisions live in one module, with a journal table for debugging.
- Trade-off: QRESYNC `VANISHED` handling adds complexity to the delete path.

## Test surface

`crates/origami-core/tests/sync_harness.rs` proves against Dovecot: initial sync populates
the store; the second sync is a cheap delta (0 added, 0 changed); `ensure_body` fetches,
blobs, and FTS-indexes a message; outbox flag ops replay to the server; and the QRESYNC/IDLE
watch stream observes an APPEND from a second session. `sync_plan.rs` and `sync_status.rs`
cover planning and status; `prefetch_runtime.rs` guards the runtime-less prefetch path and
the queued-display write path. `display_batch_wire.rs` pins the batched display FETCH
shape without Docker. Wake-scope decisions are unit-tested in `sync.rs`
(`wake_action` for recent/window/none, `non_inbox_sync_due` for the 5-minute window,
`sort_inbox_first`); startup staggering is unit-tested in `state.rs`, and
`sync_non_inbox` skips INBOX against Dovecot in the harness. The end-to-end wake path against
Dovecot is covered by the harness only when Docker is available. Retry primitives
(`is_transient`, `backoff_delay`, `ReconnectLimiter`, `retry_wait_for`, `acquire_bounded`)
have in-module unit tests. `tests/flags_batch_wire.rs` runs an in-process IMAP server and
pins the direct bulk intent to one `STORE` and no `FETCH` (208 messages, add and remove),
queued replay to one `FETCH` + one `STORE` with keyword preservation and divergent-delta
grouping, so it runs without Docker. The
failure-isolation and poison-replay **end-to-end** runs
against Docker are still owed — see [[release-readiness]]. See also [[test-suite-md]].

## Related

- [[condstore-qresync]] · [[offline-outbox]] · [[store-and-search]] ·
  [[display-cache-and-prefetch]] · [[known-drift]]
