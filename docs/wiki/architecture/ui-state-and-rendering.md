---
title: UI state and rendering
type: architecture
status: current
updated: 2026-12-31
sources:
  - ui/src/lib/ComposePane.svelte
  - ui/src/lib/ComposeTabs.svelte
  - ui/src/lib/ActionIcon.svelte
  - ui/src/lib/reply.ts
  - ui/src/lib/messageHtml.ts
  - ui/src/lib/messageHtml.test.ts
  - ui/src/lib/stores.composer.test.ts
  - docs/superpowers/specs/2026-10-08-compose-tabs-and-drafts-design.md
  - ui/src/lib/stores.svelte.ts
  - ui/src/lib/ThreadList.svelte
  - ui/src/lib/VirtualList.svelte
  - ui/src/lib/searchHighlight.ts
  - ui/src/lib/unreadList.ts
  - ui/src/lib/incoming.ts
  - ui/src/lib/folderNav.ts
  - ui/src/lib/Sidebar.svelte
  - ui/src/lib/tags.ts
  - ui/src/lib/prefetch.ts
  - ui/src/lib/stores.test.ts
  - ui/scripts/check-contrast.mjs
  - ui/index.html
  - ui/src/lib/trapFocus.ts
  - ui/src/lib/AddAccount.svelte
  - ui/src/lib/OrigamiArtwork.svelte
  - ui/src/lib/MessageView.svelte
  - ui/src/lib/navigation.ts
  - ui/src/lib/forward.ts
  - ui/src/lib/attachmentOpen.ts
  - ui/src/lib/formatDate.ts
  - ui/src/app.css
  - crates/origami-app/src/commands.rs
  - ui/src/lib/remoteContent.ts
  - crates/origami-core/src/store.rs
  - ui/package.json
  - docs/IMPROVEMENT_PLAN.md
---

# UI state and rendering

## State

`ui/src/lib/stores.svelte.ts` owns UI state: requests to the shell, optimistic actions, and
persisted UI preferences (themes, density, motion, pane visibility and widths, the
unread-only list flag, notification settings). Preferences live in `localStorage` key `origami-preferences`.
`ui/src/lib/api.ts` wraps the typed Tauri commands; `ui/src/lib/types.ts` mirrors the DTOs.
The UI reads normalized DTOs only and must not contain provider-specific logic
([[backend-seam]]).

Supporting modules: `threads.ts` (conversation projection), `tags.ts`, `navigation.ts`,
`folderNav.ts`, `searchHighlight.ts`, `unreadList.ts`, `trapFocus.ts`,
`remoteContent.ts`.

Key components: `App.svelte`, `Sidebar.svelte`, `ThreadList.svelte`, `MessageView.svelte`,
`ComposePane.svelte`, `ComposeTabs.svelte`, `Outbox.svelte`, `VirtualList.svelte`, `PaneSplitter.svelte`,
`Preferences.svelte`, `AccountSettings.svelte`, `AddAccount.svelte`,
`ActionIcon.svelte` (inline-SVG action glyphs), `OrigamiArtwork.svelte` (empty/setup art).

Mail list and rendering stay provider-neutral ([[backend-seam]]). Provider-specific copy
is confined to onboarding ([[accounts-and-secrets]]).

## Unread-only list view

`State.unreadOnly` (`boolean`, default `false`) is a sticky **current-view** filter, not a
saved search. `ThreadList.svelte` exposes it as a header **Unread** toggle (`aria-pressed`,
pressed chrome, tooltip swaps between "Show unread only" and "Show all messages"). The
header count uses the mailbox `unread` total (or the sum of Inbox `unread` under unified
Inbox), not the loaded page length.

The flag is restored in `loadPreferences` before the first folder fetch and written by
`savePreferences` / `setUnreadOnly`. Folder snapshots are keyed
`${folderId}:unread|all` so toggling does not flash the other mode's cached page.

Folder and unified-Inbox paging pass `unreadOnly` into
`list_envelopes` / `list_unified_inbox` (`unread_only: Option<bool>` at the command edge,
default false). The store stops scanning once enough logical envelopes are collected,
hydrates label copies that sort outside the page window, then filters unread **after**
dedupe and **before** skip/take (`crates/origami-core/src/store.rs`). A logical envelope is
unread when the merged flags lack `Seen` — any retained physical copy unseen, via
`merge_envelope_sources`. Filtering on SQL `flags_json` before dedupe would drop label
copies from `sources` ([[logical-vs-physical-message]]). Search does not use that argument:
`withUnreadToken` appends `is:unread` to the invoke string only, leaving `searchQuery` as
typed, and skips the token if the query already has `is:read` / `is:unread`.

Opening an unread row still flips Seen. `ui/src/lib/unreadList.ts`
(`retainForUnreadFilter`, `applyUnreadListReload`) keeps `selectedEnvelope` /
`selectedMessageIds` in the unread-only list until the selection moves or the filter is
toggled — otherwise first-open auto-Seen would make the filter look broken.

After a folder sync while that row is still selected, `mergeSelectedIntoUnreadPage` can
overwrite a patched Seen extra with a stale unseen `selectedEnvelope`. The open row may
then keep looking unread and remain in the unread-only list after leaving it. See
[[known-drift]].

New mail is inserted without a refetch. `onSyncEvent` handles `newEnvelope`, coalesces
bursts for 100 ms, and `incoming.ts` (`insertIncomingEnvelope`) splices the row into page 1
only when the event's folder belongs to the view, the row is unseen under the unread-only
filter, and neither its row id nor a physical `(mailbox, UID)` source is already present;
received-time order matches the store and a new row wins a tie. The push carries the stored
row identity (`id`, `mailbox_id`, `sources`), so the row opens without a refetch.
`folderSynced` stays the authoritative reconciliation. `bootstrap()` paints from
accounts/folders/statuses first; saved searches, correspondents, and the tag catalog load
beside the first folder load, so their full-table scans never gate the first page. The
keyword catalog refreshes on account convergence, not on every folder sync event.

Empty folders render `OrigamiArtwork` (`variant="empty"`) plus
`No unread messages` / `No messages here`. `.list-body` is a row flex container;
`.empty` grows (`flex: 1`, `width: 100%`) so the artwork and copy center in the Inbox
column rather than shrink-wrapping left.

## Unread row chrome

Unread rows keep bold sender/subject (`.row-content.unread`). `VirtualList` also takes
`isUnread` and tints `.row.unread` (accent mix on `--bg-raised`; hover/active reuse the
existing fills). `ThreadList` draws a 7 px accent **pip** at `left: 26px` (checkbox padding)
plus a screen-reader "Unread" label. The active-row marker remains `.row.active::before` at
`left: 5px` — the pip is not a second rail. Under `forced-colors`, the tint is cleared and
the pip uses `Highlight` with `forced-color-adjust: none`. Compact density only nudges pip
`top`.

## Sidebar folders and tags

`folderNav.ts` builds the account folder tree: special-role folders first (Inbox, Drafts,
Sent, Archive, Junk, Trash), then nested `Other` folders using the IMAP delimiter. Role
order is fixed; `Other` labels sort with an `Intl.Collator` (numeric, case-insensitive),
so `Projects 2` precedes `Projects 10` and casing does not scramble the list.
Collapsed parents roll unread/total up from children. Expand state is per-account in
`localStorage` key `origami-sidebar-expanded`. Other-role leaves named All Mail,
Important, or Starred (Gmail namespace stripped) are hidden from the tree; they remain
in the store.

Account context menu: Sync now, Create folder, Settings, Remove account. Folder
context menu offers **Mark all as read** on any folder with unread mail; **Other-role**
folders add Rename, Delete, and Subscribe/Unsubscribe. A read special-role folder opens
no menu. Mark-all-read runs `mark_folder_read`, which sends one mailbox-wide
`STORE 1:* +FLAGS (\Seen)` per physical source (covering messages not yet cached)
and falls back to one batched outbox write offline. Dialogs use `trapFocus`.

The tag catalog lists `app.value.keywords` alphabetically (`list_keywords` orders by
name, not count, so the list does not jump as counts change) with hashed palette colors
(`tagColor`) and counts. Server-managed protocol keywords (`Junk`, `NonJunk`,
`$Forwarded`, `$Phishing`, `$MailFlagBit*`, `$MDNSent`) are filtered out of the catalog
and rule label picker but remain searchable with `label:`; a click runs search `tag:<name>`. Thread-list chips share the
same colors. Rules authoring lives in Preferences → Rules ([[rules]]).
Details: [[sidebar-folders-tags-onboarding]].

## Rendering and the trust boundary

`ui/src/lib/messageHtml.ts` builds the isolated message document. Email HTML is sanitized
with **DOMPurify** (a production dependency) and rendered under a restrictive CSP
(`default-src 'none'; img-src data: cid:`). The rules:

- keep HTML email script-free, sandboxed, sanitized, and CSP-restricted;
- block remote images, external CSS, tracking resources, and attachments from automatic
  download; expose per-origin controls via `remoteContent.ts`;
- open a listed attachment on request: images and plain text (`text/plain`, `text/csv`)
  preview in the reading pane from a `data:` URL built only from a MIME token
  (`attachmentOpen.ts`). Other types, and oversized previews, are written under the app
  cache and opened with the system handler (`open_attachment`). The webview download
  attribute is not used. Open and view resolve the message the reader is showing:
  the in-memory display cache for this folder and UID, then a cached parse of
  another physical copy of the same mail (`opened_parsed_message` in
  `commands.rs`). Bytes still come from this copy's stored body, or an IMAP
  section fetch of this mailbox and UID. Filenames are reduced to one path
  segment before the write;
- intercept links, validate external URLs, open them through the **system** handler, and
  never navigate the app webview. Two layers do it. The frame's sandbox includes
  `allow-scripts` because WebKitGTK drops JS listeners on a script-disabled document;
  the email document keeps its own CSP with `script-src 'none'`, so a mail script still
  cannot run while `MessageView` binds its click interceptor (`allowedLinkHref` then
  `api.openExternalUrl`, backed by the `open_external_url` command) on the frame document.
  The Tauri navigation guard is the backstop: `http`, `https`, and `mailto` navigations
  (keyboard activation, modifier clicks, anything the interceptor misses) are handed to
  the same system opener helper and denied. The sanitizer drops hrefs that are not absolute
  http/https/mailto so a relative mail link cannot resolve against the app origin;
- serve `cid:` through a Tauri custom protocol scoped per message.

Sanitized output is cached per message id and remote-content policy (bounded entry and
byte budget), so reopening a message or toggling HTML/Text does not re-run DOMPurify.
The sanitizer extracts style blocks first, then sanitizes the body in one DOM pass.

The HTML body scrolls **inside** the sandboxed iframe document, not in a nested wrapper
scroller: `MessageView.svelte` sizes the frame to the pane and the email document owns
its scrollbar (the composited fast path on WebKitGTK), so the reading pane no longer
paints a giant cross-document iframe on the main thread. Plain-text bodies keep the
wrapper scroller. `navigation.ts` `scrollMessageBody` dispatches to whichever surface is
active, and `MessageView` forwards wheel events over the header/footer plus keydown from
the frame document so the pane behaves as one scroll surface and `J`/`K`, zoom, and
`Alt+3` keep working after focus enters the email.

## Composer sessions

Compose is a docked surface in the read column, not a modal: `ComposePane.svelte`
renders the active session and `ComposeTabs.svelte` pins one tab per open session to
the bottom of the read pane. `State.composerSessions` holds independent sessions
(`ComposerSession`: own account, draft fields, attachments, threading, save/sync
state); new / reply / forward each create a session. Selecting a message sets
`activeComposerId = null`, so the strip stays while the message takes the pane.

Drafts persist per session id in the SQLite `drafts` table (local source of truth)
through `save_composer_draft(id, draft)` / `list_composer_drafts` /
`sync_composer_draft(id)` / `delete_composer_draft(id)`
(`crates/origami-app/src/commands.rs`). Autosave debounces 400 ms per session and
skips blank sessions; every stored draft reopens as a minimized tab on bootstrap
(the legacy single `"composer"` row and `origami-composer-draft` localStorage key
are migrated once, and blank ghosts are deleted). Restore runs beside the first
folder load and merges into the current session list, so a composer opened while
drafts are still loading survives. Send and discard delete the row and its remote copy.

**Server drafts.** A message in the Drafts mailbox (or carrying `\Draft`) can be
resumed with **Edit draft** (reader button, command palette, `adopt_server_draft`).
The command parses the raw message and converts To/Cc/Bcc, subject, the HTML or
plain-text body, `In-Reply-To`/`References`, and non-inline attachments into a
composer snapshot, then links the row to the remote UID. `draft_by_remote` makes
re-adoption return the existing tab instead of creating duplicates. Deleting the
server draft from the Drafts folder removes the linked local row; a composer tab
still open re-saves its own snapshot and re-uploads it. When a Drafts delta sync
detects a UID that was local and is now absent from the server, it reconciles
that one linked row (`reconcile_vanished_draft`): a snapshot hash matching the
last upload (`remote_hash`, schema v16) deletes it, while local edits detach it
from the dead remote and re-upload it on the next composer sync. Uploads set
the new mapping before deleting the old remote, so a concurrent expunge sync
can never reconcile the row against the stale UID. A UIDVALIDITY change forces
a full resync; before refetching, `detach_remote_drafts` clears the account,
mailbox, UID, and hash on every linked row for that mailbox (local snapshots
are kept) so the next composer sync uploads fresh copies instead of deleting a
renumbered UID. Every mapping also records the UID's UIDVALIDITY generation
(`remote_uid_validity`, schema v17); draft uploads and discards delete the old
UID only while that generation still matches the server, so even an autosave
that runs before a folder sync observes a reset cannot remove an unrelated
message. Schema v18 adds a partial unique index on the remote link, so one
server draft maps to one composer row even if adoption is triggered twice.

**Forward** (`ui/src/lib/forward.ts`, `stores.svelte.ts forwardMessage`) builds a real
forwarded message before opening the composer: original `From`/`Date`/`Subject`/`To`/`Cc`
header block, sanitized original HTML (remote `http(s)` images preserved, inline `cid:`
images fetched and inlined as `data:` URLs up to 5 MB), and copied non-inline attachments.
Parts that cannot be fetched are reported and skipped.

**Forward as attachment** (`stores.svelte.ts forwardAsAttachment`) attaches the
original raw message as `message/rfc822` (fetched via `get_message_raw`, which
reuses the body blob or fetches it once) with a sanitized `<subject>.eml`
filename and an empty body. The same `$Forwarded` origin is recorded. Available
from Shift+F, the command palette, and the single-message context menu.

**Reply** (`ui/src/lib/reply.ts`, `stores.svelte.ts openReplyComposer`) quotes the
original HTML through the same sanitizer: formatting survives, while scripts, styles,
hidden preheaders, and tracking scaffolding are dropped. Inline `cid:` images are fetched
and inlined as `data:` URLs under the same 5 MB cap; parts that cannot be fetched are
reported and removed. Plain-text-only mail falls back to the escaped text body. The
attribution line (`On <date>, <author> wrote:`) uses the same localized date as the
reader, and the Reply/Reply all buttons show a brief **Preparing reply…** state while
inline parts are fetched.

**Undo send, then background delivery.** Send closes the composer on the click (the tab
is hidden while sending and returns only on failure). With a hold configured, the message
stays queued behind a countdown **Undo** pill beside Compose; the composer is already gone,
and only **Undo send** reopens the saved draft. Recipients are validated before the hold and
again at delivery; quitting during the hold cancels it and leaves the autosaved draft. After the window `send_message` builds the raw message,
durably queues it (`queue_send_message`), and returns immediately
(`SendResultDto { accepted }`), and the composer closes. `SyncEngine::spawn_send_flush`
delivers it in the background
(SMTP first, then a Sent copy — local Sent lookup before any `LIST`), serialized on a
per-account send lock against the sync loop's `replay_outbox` so a message can never be
sent twice. A `sendFinished` sync event carries the outcome (toast / Outbox). Deleting a
draft now commits locally first and removes the remote copy best-effort in the background,
so the send-click path never waits on IMAP.

`ComposePane.svelte` uses **TipTap** (`@tiptap/core`, `@tiptap/pm`,
`@tiptap/starter-kit`; Link/Underline/UndoRedo come from StarterKit v3), serialized
by `origami-core::compose` into a multipart message. Its surface is styled as stationery:
serif compose heading, a quiet sender capsule, ruled recipient/subject rows, an inset
paper editor with a margin rule, and folded-corner attachment chips. Formatting verbs are
`ActionIcon` SVG buttons (bold, italic, underline, heading, lists, quote, code, link,
undo/redo, image) with constant accessible names; Rich/Plain remains text mode chrome.
Recipient chips flag invalid addresses, Cc/Bcc collapse, attachments support drag-and-drop
with image thumbnails, and the footer reports local save and server-sync state per session.
Recipient completion uses a themed combobox over the local address book. Outgoing
contacts rank first (`Correspondent.sent_count`, addresses in Sent To fields), then recency
(`last_seen`), then message count, so a personal address outranks high-volume newsletters.
Sending merges the To/Cc/Bcc recipients into the in-memory list until the Sent copy syncs;
the store scan runs in `spawn_blocking` and is refreshed at most once a minute.
The server Drafts copy is replaced via APPENDUID per draft. A linked server draft can be
reopened in the composer with **Edit draft** (`adopt_server_draft`): the row is deduped by
mailbox/UID, mapped back to composer fields, and reused until it is sent or discarded.

## Keyboard commands

`ui/src/lib/commands.ts` is the single catalog for triage, compose, folder, and help
commands (id, title, group, chords, availability predicate, action). `Ctrl`/`Cmd`+`K` opens
the command palette; `Ctrl`/`Cmd`+`B` toggles the sidebar (the chord is inert while a
composer is open, so TipTap keeps it for bold); `?` opens the **Keyboard shortcuts** sheet
(`ShortcutsDialog.svelte`), which renders the catalog's chords plus list navigation (`j`/`k`,
Enter, Space, `t`, Alt+1/2/3, Esc). Both are focus-trapped dialogs; the palette adds folder
jumps and moves to the catalog.

## Workspace panes and selection

`State.layout` is a persisted preset label (`three-pane`, `two-pane`, `reading`) surfaced in
Preferences, but App renders the panes from independent flags: `sidebarCollapsed` and
`listCollapsed`. The titlebar's two pane buttons toggle those flags separately, so the list
can collapse while the sidebar stays visible. Preferences saves both flags; preferences
written before they existed derive them from the saved layout. `Back to messages` in the
reader expands a collapsed list.

Opening a message is not a bulk selection. `selectEnvelopeExclusive` loads the message and
moves `selectionAnchorId`, but leaves `selectedMessageIds` empty, so the "N selected" toolbar
appears only for checkbox clicks, Space, Ctrl/Shift range gestures, and Select all. Single-
message actions keep working without checkboxes because `selectedTargets()` — and the
command catalog's `hasSelection` / `selectedEnvelopes` — fall back to the open envelope;
reply/forward availability compares the loaded message with `selectedEnvelope`. The reader
header's Archive/Trash/Junk/Star call envelope-targeted helpers (`moveEnvelopeToRole`,
`deleteEnvelopePermanently`, `setEnvelopeFlag`), so rows checked while another message is
open never hijack those buttons. `VirtualList`'s `aria-selected` reflects checked rows
only; the open row is conveyed by focus and the `.active` row class.

## Themes and the palette system

Theme preference (`State.theme`) is one of
`system | light | dark | ember | cyberpunk | synthwave`; unknown saved values normalize to
`system`. Resolution moved into JS (`resolveTheme`,
`applyThemePreference` in `stores.svelte.ts`): the app always sets a **concrete**
`data-theme` attribute and re-resolves live on OS `prefers-color-scheme` flips, which let
the duplicated `@media (prefers-color-scheme: dark)` CSS block be deleted. A pre-paint
bootstrap in `ui/index.html` resolves the saved preference before first paint so dark-OS
users get no light flash. **Ember** is a warm charcoal/amber dark theme alongside the
paper-light and midnight-blue defaults; **cyberpunk** is acid yellow + electric cyan on
near-black with a faint scanline grid, and **synthwave** is hot magenta + electric blue over
deep violet. `<OrigamiArtwork>` treats both neon schemes as dark surfaces.

The window keeps the original paper-grain backdrop (two dot layers over `--bg`); the
earlier coloured radial lights were removed because they read as a bright synthetic
wallpaper. Surfaces are near-opaque frosted glass: `--glass-bg` / `--glass-strong` mix the
raised colour at 98%, so only a hint of the backdrop shows. Only the static titlebar keeps
`backdrop-filter: var(--glass-blur)` (blur 22 px, saturate 160 %); the sidebar, thread
list, dialogs, menus, and outbox rely on the 98% tint alone. Blurring a
scrolling or hovered surface costs WebKitGTK a repaint per frame, and at 98% opacity the
blur is invisible anyway. Hover fills are instant - interactive surfaces transition only
`border-color`, `opacity`, and `transform`, never `background-color`/`color`. `VirtualList`
keeps its surface transparent so the surface tint reaches the rows, and it ignores hover
prefetch for 200 ms after a scroll because WebKit re-reports hover as rows slide under a
stationary pointer. Geometry is Apple-like:
`--radius-sm/md/lg/xl` are 6/10/18/28 px.

The reader is deliberately flat rather than a floating sheet: the message header, body,
and attachments sit directly on the app background with no card border, radius, or
shadow. The subject, sender/address line, and a one-line `to:` summary are compact, the
date sits at the right edge, and the details chevron beside recipients opens the full
header table. Message actions are borderless icon buttons that gain a soft fill on hover.
Email HTML keeps its own colours (no theme recoloring filter, because inverting
newsletter art distorted brand colours). When the mail paints no background of its own, the
sanitizer blends it: `:root` gets the active theme `--bg`, `body` is transparent, and the
fallback text colour is derived from the canvas luminance so it stays readable on dark and
light themes. Authored wrapper and card fills are preserved; a message that paints any page
background instead keeps an opaque white sheet with a dark fallback colour, because a
canvas-derived text colour would land on its own light card. Blocked images keep a
`Remote image blocked` placeholder unless they are provably 1x1 beacons (width/height
attributes or inline 1px pairs), which are dropped instead of painting white boxes. The blocked-remote-content and parse-warning bands
are compact rounded notice strips above the body. Wheel scrolling is immediate:
`html` has no `scroll-behavior: smooth`, HTML bodies scroll with `behavior: "auto"`, and
list-row hover fills have no background transition, so neither trails the pointer.

Tokens live in `ui/src/app.css`: surfaces, text, borders, accent scales, status hues
(`--success` / `--warning` / `--info` / `--danger` with `-fg` pairs), and twelve
`--tag-*` hues used by `tags.ts` `TAG_PALETTE` (hash-distributed, stable). Folder roles get
a decorative hue dot (`folderRoleHue` in `folderNav.ts` — Inbox blue, Drafts amber, Sent
teal, Junk rose, Archive violet, Trash muted) beside the always-present text label. Outbox
rows carry text chips: **Pending** (info) and **Failed** (danger), never color alone.

`ui/scripts/check-contrast.mjs` (`npm run check:contrast`) is a WCAG AA gate over every
theme block: body/raised/muted text at 4.5:1, accent/danger/success/warning/info label
pairs and all tag hues at 3:1, with tag hues discovered dynamically so new ones cannot
escape. It caught a real `--fg-muted` failure during the palette work. `forced-colors`
blocks are untouched by theming.

## Font scale

`State.fontScale` (percent, default 100, clamped to 85–150) persists with the other
preferences and is applied by `applyFontScale` as the root `--ui-font-scale` multiplier.
Every UI type size — in `ui/src/app.css` and the Svelte components — goes through the
`--fs-9` … `--fs-20` tokens, each `calc(Npx * var(--ui-font-scale))`, so the preference
scales labels, list rows, dialogs, and chrome together. `ThreadList` derives its virtual
row height from both scale preferences
(`Math.round(baseRowHeight * (fontScale / 100) * (interfaceScale / 100))`, base 64 px or
56 px compact) and the skeleton rows use both multipliers in CSS, so scaled text never
clips and the virtualization window math stays consistent. Message-body zoom
(`State.messageZoom`) remains a separate control for the reading pane. Invalid saved
values fall back to 100.

## Interface scale

`State.interfaceScale` (percent, default 110, clamped to 90–140) persists with the other
preferences and is applied by `applyInterfaceScale` as the root `--ui-scale` multiplier
(`stores.svelte.ts`). It sizes the chrome, not the text: `--control-sm` … `--control-xl`
and `--space-1` … `--space-6` in `ui/src/app.css` are each `calc(Npx * var(--ui-scale))`,
so buttons, hit targets, padding, and gaps grow together while every `--fs-*` token stays
on `--ui-font-scale`. The two preferences compose independently (text scale × interface
scale) and are both consumed by the `ThreadList` row-height math above. Invalid saved
values fall back to 110.

## Predictive and viewport prefetch

`ui/src/lib/prefetch.ts` schedules display prefetch (see
[[display-cache-and-prefetch]] for the Rust side): row **hover** and selection movement
enqueue predictive fetches (150 ms debounce, batched), and `VirtualList` reports its visible
index range via `onVisibleRange` so the viewport plus one neighbor viewport per side is
enqueued (200 ms debounce). Folder switches, unified-inbox switches, searches, and selection
changes cancel pending batches. The prefetcher is a singleton exported from
`stores.svelte.ts`; it only ever calls `api.prefetchDisplay` — the UI contains no
provider logic.

`MessageView.svelte` paints the header (subject, sender, date, snippet) from
`selectedEnvelope` immediately while the body loads — the skeleton is confined to the body
region — and switches to the message DTO when it arrives. Message-dependent controls stay
gated on the loaded message; reply clicks during load are safe no-ops. Envelope `date`
headers (RFC 5322) are parsed and shown in the runtime locale and local timezone in the
thread list, the reading pane, and reply attribution (`formatDate.ts`); a trailing zone
comment such as `(UTC)` is not displayed.

## Motion and accessibility

From the project's UI rules ([[memory-md]]): theme tokens define light, dark, ember, and
system resolution together; interaction motion ~120 ms, surface entry ~220 ms; animate opacity,
color, and small transforms — not list geometry or email layout; every animation respects
both OS reduced motion and Origami's motion preference; keep focus-visible and
forced-colors behavior intact; plain text labels over decorative emoji.

## Thread-row context menu

Right-clicking a message row (or `Shift+F10` / the Menu key) opens
`MessageContextMenu.svelte`: **Mark as read/unread** (the row's current state), then
**Archive**, **Junk**, and **Trash**. If the row is part of a multi-selection the actions
apply to the whole selection and the menu is named “N message actions”; otherwise they
apply to that row and any unrelated selection is cleared first. The menu is a
`role="menu"` with `menuitem` buttons, focuses its first action, supports
Arrow/Home/End, and closes on Escape, Tab, outside pointer-down, scroll, or resize while
returning focus to the row. It is fixed-positioned and clamped to the viewport.

Hover/active rows switch `.date`/`.subject` from `--fg-muted` to `--fg`: the accent-tinted
row fill drops muted metadata below 4.5:1, which axe catches once a row is hovered.
Coverage: `MessageContextMenu.test.ts`, the ThreadList right-click tests,
`e2e/context-menu.spec.ts`, and the axe scan in `a11y.spec.ts`.

## Message action bar

The message toolbar (`MessageView.svelte`) is **icon-first** and occupies its **own
full-width row** beneath the subject — the subject takes the whole row above it, so
neither wraps into the other. Reply, Reply all, Forward, Archive, Trash, Junk, and Star
render as 30 px icon buttons drawn by
`ui/src/lib/ActionIcon.svelte` (inline SVG, no icon dependency). The rule applied is
**icons for verbs, text for modes** — the HTML/Text format control and the Details toggle keep
their short text labels, because no glyph conveys them unambiguously.

Density is not bought with discoverability or state:

- every icon button carries a constant `aria-label` plus a matching `title` tooltip;
- Star's accessible name is always "Star"; its state is exposed through `aria-pressed` and a
  filled glyph instead of a label swap;
- Details and the format buttons also expose `aria-pressed`;
- thin separators group view controls, respond, file, and state;
- `flex-wrap: wrap` remains the narrow-width fallback.

Command verbs are unchanged: the icons call the same `openReplyComposer`,
`moveSelectedToRole`, and `setSelectedFlag` handlers as before. Coverage lives in
`ui/src/lib/MessageView.test.ts` — accessible name and tooltip presence, handler routing,
`aria-pressed` transitions, and that Details and the format control remain operable.

The thread-list bulk bar (`ThreadList.svelte`) still uses text chips; adopting
`ActionIcon` there is a known follow-up, not part of this change.

## Related

- [[ui-frontend]] · [[store-and-search]] · [[logical-vs-physical-message]] · [[accounts-and-secrets]] · [[unread-only-list-filter]] · [[sidebar-folders-tags-onboarding]] · [[release-readiness]]
