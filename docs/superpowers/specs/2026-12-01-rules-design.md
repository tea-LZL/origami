# Origami — Local Rules (Auto-File) Design

Date: 2026-12-01
Status: design, pending approval and implementation plan
Scope: ordered, previewable local rules that file, label, and flag **newly arrived**
mail using the existing search grammar, with every mutation going through the
existing local store plus offline outbox. No server-side filtering protocol.

## Goals

1. **File new mail automatically** — move to a folder, add/remove labels, mark
   read, star, or send to Junk, in one ordered pass at arrival.
2. **Author with the language the app already speaks** — a rule's condition is the
   same query string as search (`from:`, `to:`, `subject:`, `label:`, `account:`,
   `folder:`, `is:unread`, `is:starred`, `has:attachment`, free text), so the search
   box, saved searches, and rules agree by construction.
3. **Preview before commit** — match count and the first 20 matching messages, so a
   rule cannot silently capture the inbox.
4. **Offline-safe and observable** — every action lands locally at once and queues its
   IMAP op; a failed op shows in the existing Outbox inspector.
5. **Do not fight the user** — rules run only on insert. Existing mail changes only
   through an explicit, confirmed "Run now".

## Non-goals

- No ManageSieve / RFC 5804 server-side filters, no SIEVE script generation.
- No regex, no arbitrary boolean expressions (the search grammar is the limit), no
  cross-account moves.
- No destructive actions: no delete, expunge, forward, auto-reply, or vacation
  responder. Those action kinds do not exist in the model.
- No rules over Trash/Junk/Drafts/Sent by default, and no implicit backfill of old
  mail.
- No per-rule scheduling and no time conditions. No body-text conditions: rule mode
  matches envelope fields only (§2), because bodies are not indexed at arrival.

## Baseline (as-built facts)

- Arrival path: `sync_folder` (`crates/origami-core/src/sync.rs:713`) inserts each new
  envelope with `upsert_envelope` (`store.rs:697`, returns `(id, inserted)`), then at
  `sync.rs:768` (`if inserted {`) pushes the authoritative row and emits
  `SyncEvent::NewEnvelope` (`sync.rs:783`).
- Notifications are decided **after** that event, in the app
  (`crates/origami-app/src/lib.rs:277`), by `should_notify`
  (`crates/origami-app/src/notifications.rs:122`) on folder role + Seen state. A rule
  that files or marks read therefore suppresses the notification for free — no second
  suppression flag is needed.
- The query compiler is `search_where` (`store.rs:1828`): it supports `from:`, `to:`,
  `subject:`, `label:`/`tag:`, `account:`, `folder:`, `is:unread|read|starred`,
  `has:attachment`, and falls back to `LIKE` + FTS for bare tokens, emitting a SQL
  fragment plus bound values. `search_page` (`store.rs:1908`) and saved searches
  (`saved_searches`, `store.rs:192`) already persist such strings.
- **Body text does not exist at arrival.** `messages_fts` is written only when a body
  is fetched (`set_body`, `store.rs:1498`; `set_body_and_cache`, `store.rs:1550`;
  the third writer at `store.rs:1649`), never by `upsert_envelope` (`store.rs:697`).
  A bare-token condition therefore cannot match body text for new mail, while a
  search-page preview over already-fetched mail can — the one place preview and
  behaviour would disagree.
- Both bulk paths insert envelopes: `plan_sync` returns `InitialSync` for a
  never-synced folder (`sync.rs:128`, `:134`) and `FullResync` on a `UIDVALIDITY`
  flip (`sync.rs:131`); `sync_folder` runs the same insert loop for each
  (`sync.rs:735`, `:742`).
- Mutations with offline coverage: `update_flags_with_outbox` (`store.rs:896`,
  returns the outbox id) for flags and keywords; `queue_move_messages`
  (`sync.rs:1058`) plus `delete_messages_by_uids` (`store.rs:976`) for moves — the
  exact pair the `move_messages` command uses (`crates/origami-app/src/commands.rs:879`).
- Catalogs for the editor: folders via `list_folders` (`commands.rs:231`) and tags via
  `list_keywords` (`store.rs:2030`).
- There is no SIEVE/MANAGESIEVE code anywhere; the backend trait is five methods
  (`crates/origami-core/src/backend.rs:20-42`).
- Schema `user_version` is 13 (`store.rs:322`). Calendar invites take v14 and snooze
  v15, so this spec assumes **v16**.

## §1 Model

```sql
-- user_version 16
CREATE TABLE IF NOT EXISTS rules (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  position     INTEGER NOT NULL,
  enabled      INTEGER NOT NULL DEFAULT 1,
  stop         INTEGER NOT NULL DEFAULT 0,
  match_query  TEXT NOT NULL,
  actions_json TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rules_position ON rules(position);
```

No account column: the grammar already has `account:`, and a second scoping dimension
would create two ways to say the same thing.

Actions (JSON array, applied in order):

| kind | payload | effect |
|---|---|---|
| `move` | `folder` (folder id) | Move, then remove the local source row |
| `add_labels` / `remove_labels` | `labels: [string]` | Keyword store, labels created on demand |
| `mark_read` / `mark_unread` | — | `Seen` flag |
| `flag` / `unflag` | — | `Flagged` flag |
| `junk` | — | Move to the account's Junk-role folder; skipped if absent |

Limits: 50 rules, 8 actions per rule, query ≤ 512 bytes, name ≤ 80 chars, one action
per kind except labels (rejected at save time).

Within a rule, non-move actions apply first and `move`/`junk` last, regardless of
the order they appear in the editor: a flag op queued after the source row is gone
would target a vanished UID.

## §2 Evaluation

**Where.** Inside `sync_folder`, after `upsert_envelope` reports `inserted == true`
and **before** the `NewEnvelope` emit (`sync.rs:768-786`), so the row the UI receives
is already filed, and `should_notify` sees the final role/Seen state.

**How.**

1. Load enabled rules ordered by `position` once per sync pass.
2. For the whole new-arrival batch, run **one query per rule**:
   `SELECT m.id FROM messages m JOIN folders f … JOIN accounts a … WHERE m.id IN (<batch ids>) AND <rule clause>`.
   Rules are the outer loop, messages the inner: cost is O(rules) queries per batch,
   never per-message IMAP.
   `<rule clause>` comes from the same compiler in **rule mode**, which differs from
   search mode in exactly one way: a bare token matches `subject`/`from`/`to` but
   drops the `messages_fts` subquery (no body index exists for new mail, §Baseline).
   `preview_rule` and the editor's live count compile in rule mode too, so
   **preview equals behaviour**; body matching is an explicit non-goal, not a silent
   miss.
3. Apply actions in rule order (non-move actions before `move`/`junk` within a rule,
   per §1). A `stop` rule removes its matched ids from every later rule's match set.
4. Mutations go through `update_flags_with_outbox` and
   `queue_move_messages`/`delete_messages_by_uids`; `MoveMessages` ops are batched per
   `(source, destination)` across the batch so one rule that files 20 messages queues
   one op.
5. Emit `SyncEvent::RulesApplied { account_id, folder, applied: u32 }` for the rules
   view ("filed 12 today"). The existing folder refresh already follows `NewEnvelope`.

**Idempotence and bulk paths.** Only inserts trigger evaluation; a re-sync of the same
UID returns `inserted == false` and is skipped. Both bulk paths — a first sync of a
new account (`InitialSync`, `sync.rs:128`) and a `UIDVALIDITY` resync (`FullResync`,
`sync.rs:131`) — insert whole mailboxes, so the evaluator skips messages older than
`RULE_BACKFILL_WINDOW` (7 days) whenever the pass is bulk. Adding an account must not
reorganise its archive through rules; `run_rule_now` is the explicit exception.

**Folder scope.** Evaluation skips folders whose role is Trash, Junk, Drafts, or Sent,
unless the rule's query names `folder:` explicitly.

**Failure isolation.** A rule whose query fails to compile is skipped for the run and
reported through the existing account-error channel; the sync never aborts. A rule
whose target folder no longer exists skips that action and applies the rest.

## §3 Authoring UI

Preferences gains a **Rules** tab:

- List ordered by position: enable toggle, stop marker, name, condition text, action
  summary, match count, and drag handles (same persistence pattern as pane widths).
- Editor: name; condition field with a debounced live match count; actions with
  folder picker (`list_folders`) and tag picker (`list_keywords`); "Preview 20".
- Both the live count and the preview come from one rule-mode command,
  `preview_rule(condition, limit) -> { total, rows }`, which reuses
  `search_where_mode(.., Mode::Rule)` — never `search_page`/`search_count`
  (`commands.rs:1799`), which are page mode and would count body-only hits that can
  never fire on arrival (§2). One compile path, so the number the user sees is the
  number the evaluator will act on.
- Guard rails: a save that matches more than 500 current messages shows a warning
  ("rules only apply to new mail"), and a condition matching everything is refused.
- Empty state explains the two facts users get wrong: new mail only, and folder
  ordering follows the list.

## §4 Safety

- The action vocabulary contains no destructive or outbound verb — delete, expunge,
  forward, and send are structurally impossible.
- Conditions are compiled by `search_where` with bound values; no string
  interpolation, no regex, and `%`/`_` are escaped by `like_pattern`.
- Rules cannot move across accounts: the destination folder is resolved from the
  source account and the action is skipped if the account differs.
- Tag creation uses the same keyword path as manual tagging, so reserved `\`-prefixed
  names are refused.
- Caps (§1) bound both the query cost and the blast radius of one bad rule.

## §5 Errors, limits, and honesty

| Situation | Behaviour |
|---|---|
| Condition fails to compile | Rule skipped this run, account error surfaced, sync continues |
| Target folder deleted | That action skipped with a warning; remaining actions apply |
| `junk` with no Junk role | Action skipped |
| Duplicate action kind | Refused at save time |
| 200 new messages in one pass | One query per rule for the batch; no per-message IMAP |
| Offline | Local state changes immediately; moves/flags queue and replay |
| Full resync | Only messages inside the 7-day window are evaluated |
| Rule disabled mid-sync | Next pass ignores it; in-flight pass finishes |

## §6 Files and tests

Files

- `crates/origami-core/src/store.rs` — migration v16, rule CRUD,
  `search_where_mode(query, Mode::{Page, Rule})` (the existing `search_where`
  becomes the `Page` wrapper for `search_page`), and
  `matching_ids_in_batch(folder_ids, query, ids) -> Vec<String>`.
- `crates/origami-core/src/rules.rs` (new) — `Rule`, `RuleAction` (serde), validation,
  `evaluate(batch, rules, now) -> Vec<Applied>`, action application through the queue
  helpers.
- `crates/origami-core/src/sync.rs` — call the evaluator at `sync.rs:768`, emit
  `SyncEvent::RulesApplied`, apply the resync window.
- `crates/origami-app/src/commands.rs` — `list_rules`, `save_rule`, `delete_rule`,
  `reorder_rules`, `preview_rule(condition, limit) -> { total, rows }` (rule mode),
  `run_rule_now`; register in `lib.rs`.
- `ui/src/lib/api.ts` and `Preferences.svelte` — Rules tab; `RulesEditor.svelte` (new);
  `commands.ts` palette entry "New rule…".
- `docs/wiki/architecture/rules.md` + `index.md`/`log.md`, `docs/IMPROVEMENT_PLAN.md`
  entry, release note.

Core tests (seeded SQLite, deterministic)

- **Grammar parity**: for a matrix of *field-prefixed* condition strings,
  `matching_ids_in_batch` returns exactly the ids `search_page` returns (no second
  dialect).
- **Body is not a rule surface**: for a message whose match is body-only (indexed via
  `set_body`), `search_page` finds it while rule mode previews and evaluates zero —
  the two cannot silently diverge.
- Bare tokens still match subject/sender/recipient at arrival.
- Ordering and `stop`: two rules matching one message apply in position order; a `stop`
  rule hides the message from later rules.
- Insert-only: re-running the sync for the same UID applies nothing twice.
- Bulk windows: both `InitialSync` (new account) and `FullResync` skip messages older
  than 7 days.
- Folder scope: a rule without `folder:` never fires on Sent/Drafts/Trash/Junk.
- Cross-account `move` is skipped, not attempted.
- `move` batches one `MoveMessages` op per destination and deletes local source rows;
  `add_labels` + `mark_read` queue exactly one `StoreFlags` each with keywords/flags
  preserved.
- Bad condition disables only that rule; the pass completes.
- Caps: 51st rule, 9th action, duplicate action kind rejected.
- `junk` skips when the account has no Junk role.

App/UI tests

- `save_rule`/`reorder_rules` round-trip positions and reject invalid queries.
- `preview_rule` on a body-only condition returns `total = 0` and no rows, while
  `search_page` on the same string finds the message — the UI cannot show a preview
  that the evaluator would never act on.
- Notification effect: a move-to-Archive rule and a mark-read rule both make
  `should_notify` return false for the arrival; an audit-only rule does not.
- Vitest: editor preview count debounces; warning appears above 500 matches; action
  rows expose folder/tag pickers; a11y scan of the Rules tab.

## §7 Implementation order

1. **Store + evaluator, no wiring** — migration, CRUD, `matching_ids_in_batch`,
   `evaluate` with unit tests on a seeded DB.
2. **Sync hook** — call it before `NewEnvelope`, add `RulesApplied`, test the
   notification effect end to end in the app.
3. **Preferences UI** — list, editor, preview, reorder.
4. **Run now** — explicit confirmation, uses the same evaluator over existing rows and
   skips messages already in the destination.
5. **Docs** — wiki page, improvement-plan entry, release note.

## §8 Open questions

1. Account column vs `account:` in the condition? (Recommendation: condition only.)
2. Should `run_rule_now` be offered at all? (Recommendation: yes, but behind a typed
   confirmation showing the match count, since it is the only backfill path.)
3. Should a rule be able to set `flag` and `mark_read` on a message it also moves?
   (Recommendation: yes — actions follow the MIME-agnostic order above; the move is
   applied last regardless of position, so flag ops never target a vanished UID.)
4. Body-text conditions later? They would need a body prefetch at arrival, which costs
   bandwidth on every new message — parked until a budget exists.

## §9 Why this candidate

Rules are the deterministic half of "the client should handle my inbox": no model, no
cloud, and the condition language, mutation paths, and offline queue already exist.
The risky parts are naming and blast radius, which the spec pins with grammar parity,
a preview, insert-only evaluation, a resync window, folder-role scope, and a
destructive-free action vocabulary.
