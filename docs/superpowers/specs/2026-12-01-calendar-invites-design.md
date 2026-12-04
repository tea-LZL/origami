# Origami — Calendar Invitations (iMIP/iTIP) Design

Date: 2026-12-01
Status: design, pending approval and implementation plan
Scope: detect `text/calendar` parts, render a read-only invitation card, and send
a standards-correct iTIP `REPLY` for accept / tentative / decline — offline-capable,
provider-neutral, no local calendar.

## Goals

1. **An invite reads as an invite** — summary, when (in the user's local time),
   where, organizer, attendee count, cancellation and recurrence state — instead
   of an unexplained block of `BEGIN:VCALENDAR` text or a bare `.ics` chip.
2. **RSVP from the reading pane** — Accept / Maybe / Decline sends an iMIP
   `METHOD:REPLY` with `PARTSTAT` to the organizer, through the existing durable
   outbox, so it works offline and retries like any other send.
3. **Never lie about state** — the card shows the local response and the
   `SEQUENCE` it answered; a newer update makes the buttons live again and says so.
4. **No new attack surface** — invitation text is never rendered as HTML, no
   `ATTACH` URI is ever fetched, and no reply is ever sent without a click.

## Non-goals

- No CalDAV, no local calendar store, no agenda/reminder view, no free-busy.
- No recurrence expansion (`RRULE`/`RDATE`/`EXDATE`): show a "recurring" chip and
  the raw rule, expand nothing. `RECURRENCE-ID` overrides are not edited; the
  master event is shown.
- No organizing events: we never send `REQUEST`/`CANCEL`/`COUNTER`. An incoming
  `METHOD:REPLY` is displayed read-only.
- No attendee management, no comment/`COUNTER` proposals, no delegated RSVP for
  another address.
- No provider-side calendar interop: replying does not touch Google/Outlook
  calendar state beyond the reply mail the organizer applies. Documented as a
  known limitation, not a bug.
- No change to how `.ics` attachments download or open (that path already works).

## Baseline (as-built facts)

- `collect_display_structure` (`crates/origami-core/src/imap.rs:1246`) classifies a
  leaf as `displayable = text && !marked_attachment` (`imap.rs:1330`) where `text`
  is any `SpecificFields::Text` leaf (`imap.rs:1313`). So a `text/calendar` part
  with no `filename`/disposition — the usual Gmail shape — lands in
  `display_paths` and is fetched as a body section; one with
  `Content-Disposition: attachment; filename="invite.ics"` (the Outlook shape)
  lands in `attachments` instead.
- `parse_display` (`crates/origami-core/src/message.rs:254`) feeds every fetched
  section through the `part.text` branch and may assign it to `text` when no
  `text/plain` alternative was visited first (the `part.text` branch, `message.rs:283`). A calendar
  part is therefore a latent body-leak, and there is no invite awareness anywhere.
- `MimePart` (`message.rs:42`) carries `mime`, `disposition`, `filename`,
  `encoded_size`; `ParsedMessage` (`message.rs:60`) is the cached unit
  (`message_cache.parsed_json`, schema v6, `store.rs:222`). Schema version is
  currently **13** (`store.rs:313`); v8 already shows the "drop the parse cache
  when the parser's meaning changes" precedent (`store.rs:265`).
- `MessageDto` (`ui/src/lib/api.ts:70`) is assembled field by field in
  `message_dto` (`crates/origami-app/src/commands.rs:385`) from `ParsedMessage`;
  `get_message` serves it from the display LRU, the parse cache, the blob store,
  or a single `BODYSTRUCTURE`+section fetch (`commands.rs:443`).
- Outbox ops are `SendMessage { raw_base64 }` / `AppendSent { raw_base64 }`
  (`crates/origami-core/src/model.rs:240`); `SyncEngine::queue_send_message` and
  `queue_append_sent` (`sync.rs:1094`, `:1105`) enqueue them, and `send_message`
  (`commands.rs:2034`) queues then calls `spawn_send_flush`. The outbox inspector
  already retries and surfaces failures.
- `compose::build_message` (`compose.rs:46`) only composes text/html/attachments,
  but the pinned `mail-builder 0.4` already exposes `MessageBuilder::body(MimePart)`
  and `mime::MimePart::new(content_type, contents)` / `add_part`, so the iMIP reply
  can be built with the existing dependency — a custom `text/calendar;
  method=REPLY` part — instead of a new MIME writer.
- Account identity: `Account { id, name, email }` (`model.rs:11`),
  `AccountConfig { name, email, .. }` (`config.rs:138`); `resolve_folder`
  (`crates/origami-app/src/state.rs:276`) yields the account config id for a
  folder, which is enough to match `ATTENDEE` against the account address.
- No calendar, iTIP, snooze, or rules code exists (`rg -i 'text/calendar|
  vcalendar|PARTSTAT|VEVENT'` over `crates/` and `ui/src/` returns nothing).

---

## §1 Classification: a calendar leaf is its own thing

Add `calendar: bool` to `MimePart` (`#[serde(default)]`, so old cached JSON still
deserializes) and set it in `collect_display_structure` for
`text/calendar` and `application/ics`.

The leaf branch becomes:

```
let calendar = mime == "text/calendar" || mime == "application/ics";
let text = text_leaf && !calendar;                 // calendar never counts as a body
let displayable = text && !marked_attachment;
let attachment = if calendar { marked_attachment } // named .ics stays downloadable
                 else { !displayable };            // other leaves unchanged
let fetch_calendar = calendar && size <= MAX_CALENDAR_BYTES;

if displayable || fetch_calendar { display_paths.push(path) }
if attachment { attachments.push(...) }            // existing indices/ordering preserved
```

`attachment = marked_attachment` for calendar leaves matters: an unnamed,
non-disposition invite (the Gmail shape) must **not** become a nameless attachment
entry, or every invite would grow an "unknown attachment" chip and shift the
indices the existing attachment list depends on.

Consequences:

- A Gmail-shaped invite is fetched with the same `FETCH` as the bodies — no extra
  round trip, and it is cached in `message_cache`, so it renders offline.
- An Outlook-shaped invite stays in the attachment list **and** is fetched, so the
  card and the `.ics` download both work.
- `parse_display` skips calendar sections in the text/html branches and never lets
  them populate `text`; oversized parts are skipped with a warning
  (`"calendar part too large"`).

`parse` (full-blob path, `message.rs:96`) must produce the same `Invite`: it
locates the calendar leaf via `mail-parser`, decodes it, and calls the same
`calendar::extract`. Both paths are covered by tests so a message opened from the
blob cache and from display sections yields identical DTOs.

## §2 Invite model

New module `crates/origami-core/src/calendar.rs`:

```rust
pub const MAX_CALENDAR_BYTES: usize = 256 * 1024;
pub const MAX_ATTENDEES: usize = 50;
pub const MAX_TEXT_FIELD: usize = 512;
pub const MAX_RAW_PROPERTY: usize = 512;

pub enum InviteMethod { Request, Cancel, Reply, Publish, Counter, Other }
pub enum PartStat { Accepted, Tentative, Declined }   // the ones we send

pub struct Invite {
    pub method: InviteMethod,
    pub method_matches_param: bool,   // Content-Type method= vs METHOD property
    pub uid: String,                  // required; absent => no Invite
    pub sequence: i64,
    pub summary: Option<String>,
    pub location: Option<String>,
    pub organizer: Option<Address>,   // mailto: only
    pub attendees: Vec<InviteAttendee>,
    pub start: Option<InviteWhen>,
    pub end: Option<InviteWhen>,
    pub all_day: bool,
    pub recurring: Option<String>,    // RRULE text, capped
    pub status: Option<String>,       // CONFIRMED | CANCELLED | TENTATIVE
    pub warnings: Vec<String>,
}

pub struct InviteWhen {
    pub iso: String,          // UTC instant when resolved, else the wall time as written
    pub tz_id: Option<String>,
    pub tz_resolved: bool,    // false: shown as wall time, never silently shifted
    pub date_only: bool,
    pub floating: bool,       // no TZID and no Z suffix
}

pub struct InviteAttendee {
    pub name: Option<String>,
    pub addr: String,
    pub partstat: Option<String>,
    pub role: Option<String>,
}

pub fn extract(raw: &[u8]) -> Option<Invite>;
```

Parsing uses `icalendar = { version = "0.16", default-features = false, features = ["parser"] }`
(structure, folding, escaping, unknown-property preservation) plus `chrono` and
`chrono-tz = "0.10"` for time resolution.

Version note: `icalendar 0.16.17` declares `rust-version = 1.60`, edition 2021, and
its `parser` feature is on by default. **0.17.x is not usable here** — it declares
`rust-version = 1.88` and edition 2024 while the workspace pins
`rust-version = "1.85"` (`Cargo.toml`). Bumping the workspace MSRV (and CI
toolchain) to 1.88 is a separate decision, not a side effect of this slice; if a
0.17-only API turns out to be required, stop and raise it rather than silently
raising the floor.

`extract` returns `None` (leaving the
part as a plain attachment) when: the part is not a `VCALENDAR`, `METHOD` is absent,
`UID` is absent, more than one master `VEVENT` survives selection (after dropping
`RECURRENCE-ID` overrides), or the calendar fails to parse. Every such `None` is visible — the UI falls back to the `.ics` chip, never
to a silent nothing.

Selection rules inside a `VCALENDAR`:

- Candidate `VEVENT`s: skip ones with `RECURRENCE-ID`; take the highest `SEQUENCE`,
  ties broken by document order.
- `METHOD` from the content-type parameter is compared case-insensitively with the
  `METHOD` property. A mismatch sets `method_matches_param = false`, adds a warning,
  and makes the invite non-actionable (CalConnect DEVGUIDE: many clients ignore
  mismatched method, so we render but do not offer RSVP).
- `ATTENDEE` values: `mailto:` only; calendar-user addresses are lowercased; at
  most `MAX_ATTENDEES`.
- Text fields (`SUMMARY`, `LOCATION`) are truncated to `MAX_TEXT_FIELD` on char
  boundaries; `DESCRIPTION` is not carried at all.
- `ORGANIZER` is accepted only as a single addr-spec or `mailto:` URI; anything with
  `\r`, `\n`, `,`, or a group construct is dropped with a warning.
- `DTSTART`/`DTEND`: `TZID` resolved through `chrono-tz`; unknown `TZID` ⇒
  `tz_resolved = false` and the wall time is preserved verbatim (`iso` then carries
  the naive local time and the UI labels it). `Z`-suffixed values are UTC. `VALUE=DATE`
  ⇒ `date_only`. No `TZID` and no `Z` ⇒ `floating = true`; ISO carries the wall time
  and the UI says "time zone not specified".
- `VALARM`, `VTODO`, `VJOURNAL`, `ATTACH`, and `X-*` properties are counted or
  ignored, never fetched, never rendered.

## §3 The card

New `ui/src/lib/InviteCard.svelte`, rendered by `MessageView.svelte` between the
header block and the body when `message.invite` is present.

- Layout: paper-card aligned with the reading pane; `--surface`/`--border`/`--accent`
  tokens only, so all five themes inherit it (contrast gate covers it).
- Content: summary (or "Untitled event"); when (localized, with the invite's own
  zone label when `tzResolved`); location as plain text; organizer name/email;
  "N attendees" plus the first five; chips for cancelled, recurring, all-day.
- Actions: **Accept**, **Maybe**, **Decline** — rendered only when
  `actionable && addressedToMe && method == "request" && status != "CANCELLED"`.
  Plus **Open .ics** when the message carries the calendar leaf as an attachment
  (reuses `api.openAttachment`, so the system handler decides).
- State line: `aria-live="polite"`. `queued` comes from the DTO
  (`SyncEngine::outbox_entry_pending`), refreshed when `respond_to_invite` returns
  and on the existing `SyncEvent::OutboxChanged` — no new event type. Shows "Queued" → "Sent",
  or "Accepted — an earlier version (seq 3)" when
  `localResponse.sequence < invite.sequence`.
- Warnings render as a subdued line ("Time zone Europe/Kyiv2 unknown — shown as
  local wall time"), never as a blocking dialog.
- Accessibility: card is a labelled `role="group"`; buttons are ordinary focusable
  buttons in tab order; no keyboard shortcut is bound (invites are destructive to
  send, and the triage keys must not fire blind).

## §4 Local response state

Schema v14, additive:

```sql
CREATE TABLE IF NOT EXISTS invite_responses (
  account_id TEXT NOT NULL,
  event_uid  TEXT NOT NULL,
  sequence   INTEGER NOT NULL,
  partstat   TEXT NOT NULL,      -- accepted | tentative | declined
  message_id TEXT,
  replied_at INTEGER NOT NULL,
  outbox_id  INTEGER,
  PRIMARY KEY (account_id, event_uid)
);
```

Store methods: `record_invite_response(...) -> Result<()>` (upsert) and
`invite_response(account_id, uid) -> Result<Option<InviteResponse>>`.

`outbox_id` has no separate bind/clear step: `store.outbox_add` already returns
`last_insert_rowid()` (`store.rs:2166`), `SyncEngine::queue_send_message` /
`queue_append_sent` are widened to `Result<i64>` to pass it through (`sync.rs:1094`,
`:1105`; existing callers ignore the value). `queued` is then derived from the
helper that already exists for the send path — `outbox_entry_pending(account_db_id,
id)` (`sync.rs:362`), made `pub` instead of private. When the outbox row is removed
at any of its four removal sites (`sync.rs:1165`, `:1241`, `:1300`, `:1447`) the
response row simply stops reporting as queued: no new hook, no new SQL, and no way
to report a stale "queued" forever.

Migration is idempotent like its neighbours (`store.rs:158-320`); v14 also drops
`message_cache` so previously-cached parses are rebuilt with the `calendar` field
(`store.rs:265` precedent).

The row is local bookkeeping, not authority: it lets the UI say what *we* sent and
when, and it suppresses double-replying to the same `SEQUENCE`.

## §5 RSVP send

New command `respond_to_invite(folder_id, server_uid, partstat)` in
`crates/origami-app/src/commands.rs`:

1. Load the parsed invite through the same path as `get_message` (LRU → cache →
   blob → display fetch). Reject when absent, when `method != Request`, when
   `method_matches_param` is false, when `status == CANCELLED`, or when the account
   address is not among the attendees (case-insensitive).
2. `calendar::build_reply(&invite, me, &reply_context, partstat)` returns RFC 822
   bytes:
   - `To:` the `ORGANIZER` address only (RFC 5546: replies go to the organizer).
   - `Subject: <Accepted|Tentative|Declined>: <summary>` (summary truncated, CR/LF
     stripped).
   - `In-Reply-To` / `References` from the original message headers, so the reply
     threads.
   - `MIME-Version: 1.0`; body is a `text/calendar; charset=utf-8; method=REPLY`
     part built through `MessageBuilder::body(MimePart::new(..))`. Prefer
     `multipart/alternative` with a short `text/plain` summary first (in the
     CalConnect shape); a single-part calendar reply is valid iMIP and is the
     fallback if the alternative composes awkwardly. Transfer encoding is
     mail-builder's choice — the unit test asserts CRLF endings and ≤ 76-octet
     lines, not a specific encoding.
   - `VEVENT`: `UID`, `SEQUENCE` (copied verbatim), `DTSTAMP` (now, UTC),
     `DTSTART` (resolved instant when `tz_resolved`, else the original property
     echoed), `ORGANIZER` (copied), and exactly **one** `ATTENDEE` — ours, with
     `PARTSTAT=<state>` and `RSVP=FALSE`. No other attendees, no `SUMMARY`
     duplication needed, no `ATTENDEE` for anyone else (RFC 5546 §3.2.3).
   - Escaping: TEXT values escaped per RFC 5545 (`\\`, `\,`, `\;`, `\n`); caret
     encoding (RFC 6868 `^n`, `^^`, `^'`) decoded on the way in.
3. Enqueue `OutboxOp::SendMessage` then `OutboxOp::AppendSent` via
   `queue_send_message` / `queue_append_sent`, take the **first** returned row id
   as `outbox_id`, upsert `invite_responses { sequence, partstat, replied_at,
   outbox_id }`, then call `spawn_send_flush` — identical to `send_message`, so the
   offline queue, retry, poison handling, and Sent copy all apply.
4. Return `{ queued: bool, partstat, sequence }` for the optimistic card state.

No flag is set implicitly: RSVP does not mark the message `\Answered` or `\Seen`.
The user's unread state is theirs.

## §6 Errors and offline behaviour

| Situation | Behaviour |
|---|---|
| Calendar part > 256 KiB, unparsable, or no `UID`/`METHOD` | No card; a named `.ics` stays as an attachment chip; warning line in `parseWarnings` |
| `METHOD` mismatch | Card renders read-only, warning, no buttons |
| `METHOD:CANCEL` / `STATUS:CANCELLED` | Card shows "Cancelled", no buttons |
| Not addressed to us (forwarded invite) | Card renders, buttons hidden, line "You are not an attendee of this event" |
| No organizer address | Buttons hidden, warning "Invitation has no usable organizer" |
| Offline | Reply queued; card says "Queued"; outbox retries with its existing policy; failure surfaces in the Outbox inspector with per-row retry |
| Second click on the same sequence | Rejected in the command (`already_responded`) and disabled in the UI |
| Newer `SEQUENCE` arrives | Card shows the previous response with its sequence and re-enables the buttons |

## §7 Files and tests

Files

- `crates/origami-core/Cargo.toml` — add `icalendar 0.16 (parser)`, `chrono`,
  `chrono-tz 0.10` (0.17 needs rustc 1.88; see §2).
- `crates/origami-core/src/calendar.rs` (new) — model, `extract`, `build_reply`,
  caps, folding/escaping helpers.
- `crates/origami-core/src/message.rs` — `MimePart.calendar`, `ParsedMessage.invite`,
  classification-aware `parse_display`, `parse` extraction.
- `crates/origami-core/src/imap.rs` — `collect_display_structure` calendar leaf.
- `crates/origami-core/src/store.rs` — migration v14, response CRUD.
- `crates/origami-core/src/sync.rs` — `queue_send_message` / `queue_append_sent`
  return the inserted outbox row id (existing callers unaffected), and
  `outbox_entry_pending` becomes `pub`.
- `crates/origami-core/src/lib.rs` — `pub mod calendar;`.
- `crates/origami-app/src/commands.rs` — `message_dto` invite projection (account
  address match + local response merge), `respond_to_invite`, outbox-id capture.
- `crates/origami-app/src/lib.rs` — register the command.
- `ui/src/lib/api.ts` — `InviteDto` types + `respondToInvite`.
- `ui/src/lib/InviteCard.svelte` (new), `MessageView.svelte` (mount),
  `ui/src/lib/formatDate.ts` (invite range formatter), `InviteCard.test.ts` (new).
- `tests/fixtures/invites/*.eml` — Gmail `REQUEST`, Outlook named `.ics`, `CANCEL`,
  `SEQUENCE` bump, unknown `TZID`, all-day, floating time, mismatch, missing `METHOD`.

Core unit tests (`calendar.rs`, `message.rs`)

- A `text/calendar` sibling of `text/plain` never becomes the message body
  (regression for the current leak); same for a calendar-only message (body stays
  empty rather than showing `BEGIN:VCALENDAR`).
- Named `.ics` invite is both an attachment and an extracted invite.
- `collect_display_structure` on an unnamed, non-disposition `text/calendar` leaf
  yields `calendar = true`, **zero** attachment entries, one display path; on the
  named `.ics` shape it yields one attachment whose `index`/`part_path` are the
  same as before the change.
- Missing `METHOD` ⇒ `None`; mismatch ⇒ `Some` with `method_matches_param = false`.
- `Europe/Berlin` invite across the DST boundary resolves to the right UTC instant.
- Unknown `TZID` ⇒ `tz_resolved = false` and wall time preserved.
- `VALUE=DATE` all-day; floating time; `RECURRENCE-ID` override ignored in favour
  of the master; highest `SEQUENCE` wins; > `MAX_ATTENDEES` truncated.
- Escaped text and RFC 6868 caret encoding decode correctly; oversize part skipped.
- `build_reply`: parses back through `mail-parser`; has `multipart/alternative`
  with a `text/calendar; method=REPLY` part; exactly one `ATTENDEE` with the right
  `PARTSTAT`; `SEQUENCE` preserved; `To:` is only the organizer; CRLF everywhere;
  every line ≤ 76 octets.
- Proptest: arbitrary `SUMMARY`/`LOCATION` strings never inject CR/LF into headers
  or produce a line > 76 octets in the built reply.

Store/app tests

- Migration 13 → 14 creates the table, is idempotent, and drops `message_cache`
  once.
- `respond_to_invite` on a non-invite returns an error and enqueues nothing.
- Responding enqueues exactly one `SendMessage` + one `AppendSent`, writes one
  response row, and a repeat for the same sequence is rejected; the same UID at a
  new sequence is accepted and updates the row.
- `queued` derives from the outbox row: `outbox_entry_pending` is `true` while the
  `SendMessage` row exists and flips to `false` after `store.outbox_remove(id)` —
  no separate clear call, and a removed row never reports queued again.
- Offline (`spawn_send_flush` cannot connect) leaves the reply queued and the
  command still returns success.

UI tests

- Vitest: card renders summary/when/location/organizer; Accept calls
  `respondToInvite` with `"accepted"`; buttons hidden for forwarded, cancelled,
  mismatched, and already-answered-same-sequence cases; unknown-zone warning shown;
  stale-sequence note shown.
- Playwright + axe: invite card in all five themes, keyboard-reachable, `aria-live`
  text after a click, no contrast regressions (`ui/e2e/a11y.spec.ts` pattern).

## §8 Implementation order

1. **Parse + surface (no sending)** — classification, `calendar.rs` extract,
   DTO, read-only card, fixtures, migration + cache drop. Verifiable on its own and
   immediately useful.
2. **Reply construction** — `build_reply` with unit tests, still not wired.
3. **Command + outbox + state** — `respond_to_invite`, response table, card wiring,
   outbox-id capture and `queued` derivation.
4. **Polish** — warnings, stale-sequence note, axe/themes, wiki page
   (`docs/wiki/architecture/calendar-invites.md`) with `docs/wiki/index.md` and
   `docs/wiki/log.md` entries per `docs/wiki/SCHEMA.md`, an
   `docs/IMPROVEMENT_PLAN.md` entry, and a release note.

## §9 Open questions

1. Should **Open .ics** offer "add to system calendar" via the xdg-desktop-portal
   when available, or stay a plain file open? (Recommendation: plain open first.)
2. Do we want the thread-list row to hint at unanswered invites (a small chip)?
   That needs an envelope-level flag and a sync-time probe — deferred.
3. `application/ics` also appears as `application/octet-stream; name=invite.ics`
   from older Outlook. Do we sniff by filename extension as a fallback? (Current
   answer: no — extension sniffing invites false positives.)
4. Is the account's `email` enough for attendee matching for users with aliases?
   (Current answer: yes for v1; aliases are a config feature.)

## §10 Why this candidate

Invitations are the highest-frequency rich content a mail client still cannot
represent, and Origami currently mishandles them in two specific ways — the body
leak (§1) and the inert `.ics` chip. The slice reuses existing infrastructure
(FETCH section selection, parse cache, outbox, retry, Sent copy, attachment open)
rather than adding a subsystem, and it is deterministic enough to prove with
fixtures. Standards: RFC 5545 (iCalendar), RFC 5546 (iTIP), RFC 6047 (iMIP), RFC
6868 (caret encoding). Guidance for the method/`ATTENDEE`/`SEQUENCE` rules follows
the CalConnect iMIP best-practice guide.

## §11 Deferred alternatives (for the record)

Local snooze, a local rules/filters engine, one-click unsubscribe, contacts/vCard,
PGP, JMAP, and on-device summarisation were considered and are not in this slice.
The comparison that led here lives in the implementation plan discussion, not in
this document.
