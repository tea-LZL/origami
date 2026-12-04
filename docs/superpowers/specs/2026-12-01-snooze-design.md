# Origami — Local Snooze Design

Date: 2026-12-01
Status: design, pending approval and implementation plan
Scope: hide a message — **and every copy of it** — until a chosen time, across
restarts, offline periods, and UIDVALIDITY resyncs; restore it exactly once; mark it
for other clients with one best-effort IMAP keyword per copy. Local-only, no provider
snooze emulation.

## Goals

1. **Snooze from the reading pane or the palette** — later today, tomorrow 08:00,
   this weekend, next week, or a picked date/time.
2. **Hidden everywhere local** — folder page, unified inbox, search, thread view,
   unread counts, and the tray badge — for every stored copy of the message.
3. **Restores on time** — while running, after suspend, and after the app was closed
   (startup sweep), without network access.
4. **Survives a resync** — a `UIDVALIDITY` flip deletes and reinserts message rows;
   the snooze is keyed by normalized `Message-ID` and re-applied to the new rows.
5. **Reversible** — Unsnooze action plus the existing 6-second undo toast.
6. **Never loses mail** — a rejected keyword write, a dead server, or a vanished row
   never drops the message from the account.

## Non-goals

- No emulation of Gmail/Fastmail server snooze (label/folder round-trip), no
  "snooze until reply", no calendar awareness.
- No cross-device sync of snooze times: two devices snooze independently; the keyword
  is the only shared signal.
- No wake notification or sound; reappearance plus the existing unread badge is the
  signal.
- No snoozing of Drafts or Sent (the UI refuses — a snoozed draft would vanish from
  the composer list).
- No `\Snoozed` system flag (reserved IMAP namespace) and no `ANNOTATE` (RFC 5257).
- No server-side discovery of copies we have never synced: a label copy that exists
  only on the server appears on the next sync and inherits the snooze then.

## Baseline (as-built facts)

- Every envelope page funnels through `list_envelopes_in_folders`
  (`crates/origami-core/src/store.rs:1075`); `list_envelopes` (`store.rs:1056`) and
  `list_unified_inbox` (`store.rs:1445`) delegate to it. Search uses `search_page`
  (`store.rs:1908`), thread view uses `thread_envelopes` (`store.rs:430`).
- **Copies are separate rows.** Provider labels are distinct IMAP mailboxes with their
  own UIDs, so one logical message can be several `messages` rows; the store hydrates
  and dedupes them by a normalized `Message-ID` (`normalized_message_id`,
  `store.rs:2435`; the SQL side at `store.rs:2467`, `:2496`), backed by
  `idx_messages_message_id_normalized` on `lower(trim(trim(message_id), '<>'))`
  (`store.rs:306`). Hiding one physical row would leave the label copy visible in
  search, the unified inbox, and thread view.
- There is **no foreign key** on any per-message side table; `messages` rows are
  deleted wholesale by `clear_folder_messages` on a full resync, so a
  `REFERENCES messages(id) ON DELETE CASCADE` would destroy snoozes exactly when they
  must be re-applied (goal 4).
- `update_flags_with_outbox` (`store.rs:896`) writes flags/keywords locally **and**
  queues `OutboxOp::StoreFlags` in one call, returning the outbox row id.
- Unread counts are SQL-derived (`store.rs:387`, `:410`), the tray badge reads the
  store, and notifications are decided in the app from `SyncEvent::NewEnvelope`
  (`crates/origami-app/src/lib.rs:277`) via `should_notify`
  (`crates/origami-app/src/notifications.rs:122`). Hiding must therefore touch the
  count queries, not the notification code.
- `upsert_envelope` (`store.rs:697`, returns `(id, inserted)`) is the single insert
  path for new mail, so it is the one place a newly arrived copy can inherit an
  existing snooze.
- Schema `user_version` is 13 (`store.rs:322`); migrations are idempotent blocks
  (`store.rs:158-320`). Calendar invites take v14, so this spec assumes **v15**.
- Existing background-loop precedents: OAuth refresh every 45 minutes
  (`crates/origami-app/src/state.rs:192`), sync poll (`sync.rs:1518`), reconnect
  backoff (`sync.rs:1777`).
- Snooze has no IETF mailbox standard: RFC 9078 is *Reactions*, and snooze appears
  only as a Sieve filter-action draft (Cyrus ships one). Fastmail and Gmail implement
  snooze server-side as their own label/folder mechanics.

## §1 Model and hiding

Two pieces: an authority table keyed by message identity, and a materialized column
on `messages` so the hot query paths stay a plain predicate.

```sql
-- user_version 15
ALTER TABLE messages ADD COLUMN snoozed_until INTEGER;   -- mirror of snoozes.wake_at
CREATE INDEX IF NOT EXISTS idx_messages_snoozed
  ON messages(snoozed_until) WHERE snoozed_until IS NOT NULL;

CREATE TABLE IF NOT EXISTS snoozes (
  account_id        TEXT NOT NULL,
  message_key       TEXT NOT NULL,  -- normalized Message-ID, else "app:"||messages.id
  wake_at           INTEGER NOT NULL,
  created_at        INTEGER NOT NULL,
  source_folder_id  TEXT NOT NULL,  -- the copy the user snoozed (Snoozed view/labels)
  source_server_uid INTEGER NOT NULL,
  outbox_id         INTEGER,        -- first keyword STORE row, for "queued" display
  PRIMARY KEY (account_id, message_key)
);
CREATE INDEX IF NOT EXISTS idx_snoozes_due ON snoozes(wake_at);
```

No foreign key: `messages` rows are recreated by resync, and the snooze must outlive
them. Pruning is explicit (§3).

**Hiding** is one predicate, identical in every list path:

```sql
AND (m.snoozed_until IS NULL OR m.snoozed_until <= unixepoch())
```

Used by `list_envelopes_in_folders` (before page slicing, so a hidden row never
consumes a slot), `search_page`, `thread_envelopes`, and both unread-count queries
(`store.rs:387`, `:410`) so an invisible message never badges.

**Binding all copies.** The column is written for every stored row of the logical
message, in the same account, matching
`lower(trim(trim(message_id), '<>')) = message_key` — the existing normalized index
(`store.rs:306`). Two hooks keep it correct:

- `upsert_envelope`: after inserting a row, if a `snoozes` row exists for
  `(account, message_key)`, copy `wake_at` into the new row's `snoozed_until`. A label
  copy that arrives later inherits the snooze immediately.
- `reapply_snoozes(account_db_id)`: called at startup and after every bulk pass
  (`InitialSync`/`FullResync`, `sync.rs:735`, `:742`), it re-materializes
  `snoozed_until` from `snoozes` for all rows whose normalized id matches. Resync
  recreates rows with `NULL`, so this is the only repair step needed.

Messages without a `Message-ID` fall back to `app:<messages.id>`; that id is
recreated on a full resync, so such snoozes cannot be re-applied and are dropped at
the next sweep with a log line (documented limitation; the message reappears). A row
whose snooze target no longer exists on the server is pruned the same way. Failure is
fail-open: a NULL column hides nothing.

## §2 Snooze and unsnooze

`snooze_message(folder_id, server_uid, wake_at)`

1. Resolve folder and envelope (same path as `get_message`, `commands.rs:443`);
   refuse `MailboxRole::Drafts`/`Sent`, `wake_at <= now`, `wake_at > now + 366d`, and
   a cap of 5,000 active snoozes.
2. Compute `message_key`; insert the `snoozes` row (`INSERT … ON CONFLICT
   (account_id, message_key) DO UPDATE` so re-snoozing reschedules rather than
   duplicates).
3. Set `snoozed_until` on all copies of the message; collect their
   `(folder, mailbox, server_uid)` triples (bounded to 8 copies).
4. Apply `$Snoozed` to each copy through `update_flags_with_outbox(account, folder,
   mailbox, server_uid, flags unchanged, Some(existing keywords + "$Snoozed"))`;
   keep the first returned outbox id on the row. Keyword failures are non-fatal.
5. Emit `SyncEvent::SnoozesChanged { account_id }`; the UI removes the row and shows
   "Snoozed until <time> — Undo".

`unsnooze_message(account_id, message_key)` and `wake_due_snoozes(now)` share one
routine: for each due or requested row, delete the `snoozes` row, clear
`snoozed_until` on all matching rows, remove `$Snoozed` from each known copy with the
same helper, then emit `SnoozesChanged`. `wake_due_snoozes` is idempotent — a second
call finds no rows and queues nothing.

Presets are computed in the app layer with `chrono` (already a dependency there) and
stored only as epoch seconds:

| Preset | Rule |
|---|---|
| Later today | now + 3h, rounded up to the next hour |
| Tomorrow | tomorrow 08:00 local |
| This weekend | next Saturday 08:00 local |
| Next week | next Monday 08:00 local |
| Pick… | date/time picker, defaulting to tomorrow 08:00 |

## §3 Wake scheduler and pruning

- `SyncEngine::spawn_snooze_worker(cancel: CancellationToken)`: one worker per
  process, `tokio::select!` over cancellation and `sleep(min(next_due − now, 60s))`,
  then `wake_due_snoozes(unix_now())`.
- Wall-clock comparison each tick (`wake_at <= unixepoch()`), so suspend, clock
  changes, and a missed tick cause a late wake, never an early or lost one.
- Startup order: `reapply_snoozes` → `wake_due_snoozes` → first page query. Snoozes
  that came due while the app was closed restore before first paint.
- Pruning happens in the same sweep: a `snoozes` row with no remaining `messages` row
  matching its key is deleted (message deleted or never re-applied).
- Event: `SyncEvent::SnoozesChanged { account_id }`, handled like `FlagsChanged`
  (`sync.rs:49`) — the UI refetches the page, sidebar counts, and the Snoozed view.

## §4 Keyword semantics

- `$Snoozed` is written best-effort per copy (≤ 8 stores per snooze, queued). Servers
  accepting arbitrary keywords (Dovecot, Cyrus, Fastmail) store it; a rejected STORE
  leaves the local snooze active and surfaces as a failed outbox op with the existing
  retry path.
- The local row plus `snoozed_until` are authoritative; the keyword alone never hides
  anything.
- Startup sweep cleans the inverse inconsistency: messages carrying `$Snoozed` with no
  live snooze row get the keyword removed (crash between STORE and DB write).
- The keyword is never written to Drafts or Sent.

## §5 UI

- Action bar: snooze icon beside archive/trash opens a small menu (presets +
  "Pick date…").
- Sidebar: a **Snoozed** view under Saved searches, listing `summary`, `from`,
  `wake_at`, with per-row Unsnooze and an "until" sort.
- Palette: `Snooze…`, `Unsnooze`, `Go to Snoozed` in the existing catalog
  (`ui/src/lib/commands.ts`).
- Toast: existing 6-second undo toast (`stores.svelte.ts` `scheduleMessageAction`
  family) with "Snoozed until Tue 08:00 — Undo".
- Accessibility: menu is keyboard reachable; each row's accessible name includes the
  wake time ("Snoozed, returns 2 Dec 08:00").

## §6 Errors, limits, and honesty

| Situation | Behaviour |
|---|---|
| Wake time in the past or > 366 days | Rejected with a message; nothing written |
| Drafts/Sent | Refused; menu hidden for those folders |
| 5,000 active snoozes | Refused with "unsnooze something first" |
| Re-snooze of an already snoozed message | Reschedules the existing row |
| Snoozing one copy of a labelled message | All known copies hidden; later copies inherit on insert |
| Keyword STORE rejected | Local snooze stays; failed outbox row visible with retry |
| Full resync | Re-applied by normalized `Message-ID` via `reapply_snoozes` |
| Message without `Message-ID` | Snooze cannot survive a resync; dropped with a log line |
| Message deleted on the server | Sweep prunes the snooze row |
| Offline | Snooze, wake, and keyword changes all work locally; STOREs queue |
| Two devices | Independent snoozes; the keyword is advisory to the other client |

Known limitation for the release note: other clients and the provider's web UI still
show a snoozed message until they honour `$Snoozed`, and snooze times do not sync
between devices.

## §7 Files and tests

Files

- `crates/origami-core/src/store.rs` — migration v15 (column, partial index, `snoozes`
  table); `insert_snooze`/`reschedule_snooze`, `delete_snooze`, `due_snoozes`,
  `snoozed_copies(account_id, message_key)`, `reapply_snoozes`,
  `prune_orphan_snoozes`; the `snoozed_until` predicate in
  `list_envelopes_in_folders`, `search_page`, `thread_envelopes`, and both count
  queries; the inherit-on-insert hook inside `upsert_envelope`.
- `crates/origami-core/src/sync.rs` — `wake_due_snoozes`, `spawn_snooze_worker`,
  `SyncEvent::SnoozesChanged`.
- `crates/origami-app/src/state.rs` — startup `reapply_snoozes` + `wake_due_snoozes`,
  spawn the worker.
- `crates/origami-app/src/commands.rs` — `snooze_message`, `unsnooze_message`,
  `list_snoozes`; register in `crates/origami-app/src/lib.rs`.
- `ui/src/lib/api.ts` — `SnoozeDto`, `snoozeMessage`, `unsnoozeMessage`,
  `listSnoozes`; `stores.svelte.ts` — menu state, toast, view refresh;
  `SnoozeMenu.svelte` (new), `Sidebar.svelte` (Snoozed view), `MessageView.svelte`
  (action), `commands.ts` (palette entries).
- `docs/wiki/architecture/snooze.md` + `index.md`/`log.md`, an
  `docs/IMPROVEMENT_PLAN.md` entry, release note.

Store/sync tests (explicit `now`, never sleeping)

- **Copy hiding**: two rows with the same `Message-ID` in different folders; snoozing
  one hides both from the folder page, unified inbox, search, and thread view, and
  unsnoozing restores both.
- **Inherit on insert**: a label copy inserted *after* the snooze carries
  `snoozed_until` immediately (asserted through `upsert_envelope`).
- **Resync reap**: `clear_folder_messages` + reinsert leaves rows with
  `snoozed_until = NULL` until `reapply_snoozes` runs, which restores the hide; a row
  whose `Message-ID` is absent is dropped and logged.
- **Counts**: unread count and badge count exclude snoozed mail (invisible row must
  not badge).
- **Wake**: clears `snoozed_until` on every copy, deletes the row, queues one
  `StoreFlags` without `$Snoozed` per known copy, and is idempotent on a second call.
- **No FK**: deleting a message row directly leaves the `snoozes` row until
  `prune_orphan_snoozes` removes it — snoozes must not cascade away on resync.
- **Snooze basics**: preserves existing labels/flags while adding `$Snoozed`;
  re-snooze reschedules; refusals (Drafts/Sent, past time, > 366 days, 5,000 cap).
- **Keyword failure**: a stubbed failing STORE leaves the local row and reports the
  outbox failure.

UI tests

- Vitest with a frozen clock: each preset maps to the expected epoch; snooze hides the
  row and shows the toast; Undo restores it; Snoozed view lists wake times.

## §8 Implementation order

1. **Hide/restore in the store** — migration, `snoozed_until` predicate, copy
   binding, counts, with tests. No keyword, no worker: immediately correct locally.
2. **Keyword + outbox** — `$Snoozed` per copy through `update_flags_with_outbox`.
3. **Wake worker + startup sweep + `SnoozesChanged`** — the feature becomes real.
4. **UI** — action bar menu, palette, sidebar view, toast, a11y.
5. **Docs** — wiki page, improvement-plan entry, release note with the limitation.

## §9 Open questions

1. Action bar menu, palette only, or both? (Recommendation: both, one shared
   component.)
2. Show a count on the Snoozed sidebar view? (Recommendation: yes, matching the
   unread-rollup pattern.)
3. Is a `$Snoozed` keyword worth up to 8 queued STOREs? (Recommendation: yes, but cap
   at the copies known locally — a copy discovered later gets no keyword retroactively
   and is hidden locally only.)

## §10 Why this candidate

Snooze is the highest-value capability that needs no protocol work: the store, the
offline outbox, and the event loop already exist, and hiding reduces to one indexed
predicate once the identity is materialized. Its real hazards are the two this design
fixes head-on — label copies are separate rows, and resync recreates rows — which is
why hiding is keyed by normalized `Message-ID` and failures fail open.
