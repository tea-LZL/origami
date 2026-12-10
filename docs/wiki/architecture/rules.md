---
title: Local rules and auto-filing
type: architecture
status: current
updated: 2026-12-10
sources:
  - docs/superpowers/specs/2026-12-01-rules-design.md
  - crates/origami-core/src/rules.rs
  - crates/origami-core/src/sieve.rs
  - crates/origami-core/src/config.rs
  - crates/origami-core/src/store.rs
  - crates/origami-core/src/sync.rs
  - crates/origami-app/src/commands.rs
  - ui/src/lib/RulesSettings.svelte
  - crates/origami-core/tests/store.rs
---

# Local rules and auto-filing

Ordered, local filters that file, label, and flag **newly arrived** mail. An
explicit **Run on existing mail** action applies the enabled rules to cached
mail on demand, and **Sync to server** mirrors the supported subset into a
ManageSieve script. Conditions use the same query language as search; actions
reuse the existing local store and offline outbox. Local evaluation remains the
source of truth; server-side filtering is opt-in ([[sync-engine]]).

## Model

Schema v15 adds `rules` ([[store-and-search]]):

| Column | Meaning |
|---|---|
| `id` | app-owned UUIDv7 |
| `name`, `position` | display name and ordered evaluation position |
| `enabled`, `stop` | toggles; a matching `stop` rule hides its messages from later rules |
| `match_query` | search-language condition |
| `actions_json` | ordered action array |

Actions are `move`, `junk`, `add_labels`, `remove_labels`, `mark_read`, `mark_unread`,
`flag`, and `unflag`. The tag catalogue and rule label picker hide server-managed
keywords (`Junk`, `NonJunk`, `$Forwarded`, `$Phishing`, `$MailFlagBit*`, `$MDNSent`);
those stay matchable with `label:`. Limits: 50 rules, 8 actions per rule, one action per kind (label
actions are separate kinds), one filing target per rule, condition ≤ 512 bytes. The
action vocabulary has no delete, expunge, forward, send, or auto-reply verb.

## Condition language

The compiler is `Store::search_where_mode`; `Rule` mode differs from page search in
exactly one place: a bare token is matched against `subject`, `from_text`, and
`to_text` only. Bodies are not indexed at arrival, so a body-only match can never fire
on new mail. Rule preview (`preview_rule`) compiles in the same mode, so the count the
editor shows is the count the evaluator will act on.

Field filters (`from:`, `to:`, `subject:`, `label:`/`tag:`, `account:`, `folder:`,
`is:unread|read|starred`, `has:attachment`) are identical in both modes. Empty-value
conditions that would match everything are refused at save time.

## Evaluation

`SyncEngine::apply_arrival_rules` runs inside `sync_folder`:

1. Delta sync inserts a batch of envelopes, then evaluates rules **before** emitting
   `NewEnvelope`; initial sync and UIDVALIDITY resync evaluate each page.
2. Enabled rules run in `position` order. One query per rule matches the batch
   (`Store::rule_matching_ids`), never one IMAP request per message.
3. Non-filing actions run first and are combined into one local flag/keyword update plus
   one `StoreFlags` outbox op per message. `move`/`junk` run last: one `MoveMessages` op
   per destination, then the local source rows are deleted. This prevents a flag op from
   targeting a UID a move just removed.
4. `stop` removes matched messages from every later rule's candidate set; filing removes
   them because the source rows are gone.
5. Folder scope: rules do not run in Trash, Junk, Drafts, or Sent unless the condition
   names `folder:` explicitly. Cross-account destinations are skipped. A `junk` action is
   skipped when the account has no Junk-role folder.
6. Filing rules record `(rule_id, logical message key)` in `rule_applications` after the
   move is queued. A destination copy inserted by the later sync carries the same logical
   identity, so the rule does not run twice; overlapping move rules therefore cannot
   ping-pong a message. Records are pruned after 180 days and removed with the rule.
7. The folder checkpoint advances to the highest UID **fetched** in the pass, not the
   highest surviving row, so filing the newest arrival cannot regress `last_uid`
   ([[sync-engine]]).
6. Bulk arrival passes skip messages older than seven days (`RULE_BACKFILL_WINDOW_SECS`), so
   connecting a large account cannot reorganise its archive. Existing mail is only touched
   by the explicit **Run on existing mail** action (`run_rules_now`), which evaluates every
   cached folder with `since: None`; filing rules skip logical messages already recorded, so
   repeated runs are idempotent. Non-filing actions (flags, labels) simply re-apply.

A moved message emits no `NewEnvelope`, so desktop notifications cannot fire for mail
that was filed away. A mark-read rule emits the final row, and the existing
`should_notify` policy suppresses the notification. Rule failures surface through
`SyncEvent::Error` and never abort the folder sync.

## Server-side Sieve sync

`crates/origami-core/src/sieve.rs` renders the enabled rules into a ManageSieve
script named `origami`, uploads it (`PUTSCRIPT`) and activates it (`SETACTIVE`).
The server compiles the script during upload, so a rejected script surfaces as an
error. Only the `origami` script is ever touched.

Connection details default to the account's IMAP host and credentials on port
4190 with STARTTLS. An optional `[accounts.<name>.sieve]` block overrides `host`,
`port`, `tls`, `starttls`, `auth`, `username`, and `secret`
(`crates/origami-core/src/config.rs`). Cleartext authentication is refused unless
both `tls` and `starttls` are explicitly false.

The mapping is conservative and rule-atomic: each rule is either rendered
completely or reported as skipped with a reason.

- Conditions: `from:`/`to:`/`subject:` become `header :contains`; bare terms
  match any of From/To/Subject; `is:unread`/`is:read`/`is:starred` use `hasflag`;
  `folder:INBOX` is dropped (delivery runs at INBOX). `label:`/`tag:`,
  `account:`, non-INBOX `folder:`, and `has:attachment` are unsupported.
- Actions: `move` → `fileinto`; `junk` → `fileinto` plus `$Junk`/`- $NotJunk`;
  mark read/unread/flag/unflag and labels → `addflag`/`removeflag`; `stop` → `stop`.
- A filing rule (move or junk) always ends with `stop;`, matching the local engine,
  which hides filed messages from later rules.
- `junk` adds `$Junk`/`- $NotJunk` only when the server advertises `imap4flags`;
  without it the rule still files to Junk and is reported as synced, with the
  keyword steps omitted.
- The server's `SIEVE` capability list gates extensions: `fileinto` for moves,
  `imap4flags` for flag/label conditions and actions.
- If no enabled rule maps, nothing is uploaded and the existing server script is
  left untouched; the report carries `uploaded: false`.

## Authoring UI

Preferences → **Rules** (`ui/src/lib/RulesSettings.svelte`): ordered list with enable,
stop badge, condition and action summary, move up/down, edit, delete; editor with
debounced rule-mode preview (count + five rows), folder and label pickers, and the
same caps as the backend. The message context menu's **Create rule from sender…** opens
the Rules tab with a `from:<address>` condition and the sender's name; the action starts
as mark-read and can be changed to move, Junk, or labels. Arrival evaluation is
new-mail-only; the header's **Run on existing mail** button applies the enabled rules
to already-cached mail and reports how many messages matched. **Sync to server**
uploads the enabled rules as the active `origami` Sieve script (account selector
when there are several) and lists skipped rules with reasons.

Commands: `list_rules`, `save_rule`, `delete_rule`, `reorder_rules`, `preview_rule`,
`run_rules_now`, `sync_sieve` (`crates/origami-app/src/commands.rs`).

## Tests

- `rules.rs`: empty conditions, duplicate action kinds, two filing actions, action
  ordering, folder-scope detection.
- `tests/store.rs`: CRUD/reorder/validation, rule-mode body exclusion, metadata parity,
  and the seven-day batch window.
- `sync::rule_tests`: labels + read state, move (one outbox op, source removed), `stop`,
  special-folder scope, and Junk skipped without a role.
- `ui/e2e/rules.spec.ts`: renders the Rules tab, authors a rule, previews matches, and
  verifies the `save_rule` payload.

Related: [[sync-engine]] · [[store-and-search]] · [[ui-state-and-rendering]] ·
[[offline-outbox]].
