---
title: Log
type: log
status: current
updated: 2026-12-13
---

# Log

Append-only chronology. Entries begin with `## [YYYY-MM-DD] <kind> | <title>` so the
file stays greppable: `grep "^## \[" docs/wiki/log.md | tail -5`.

## [2026-09-12] init | Wiki instantiated
Created the wiki at `docs/wiki/` with [[SCHEMA]] as the governing schema and root
`AGENTS.md` as the discovery pointer. Established categories: architecture, decisions,
concepts, entities, status, sources.

## [2026-09-12] migrate | MEMORY.md superseded
Reduced `MEMORY.md` to a pointer. Migrated its verified content into [[overview]],
[[runtime-and-layers]], [[sync-engine]], [[store-and-search]], [[message-model-and-threading]],
[[ui-state-and-rendering]], [[accounts-and-secrets]], [[release-readiness]],
[[build-and-verification]], and [[known-drift]].

## [2026-09-12] ingest | Repository docs (batch)
Ingested `README.md`, `docs/PLAN.md`, `docs/IMPROVEMENT_PLAN.md`, `docs/TEST_SUITE.md`,
`docs/GITLAB_CICD.md`, `docs/adr/0001-0003`, and both `.hermes/plans/` artifacts.
Summary pages filed under `sources/`; distilled into the architecture, decisions,
concepts, and status pages. See each source page for what it fed.

## [2026-09-12] fix | Synchronous prefetch command aborted the app on startup
`prefetch_selected_folder` was a synchronous `#[tauri::command]` while
`SyncEngine::spawn_recent_prefetch` calls `tokio::spawn`. Tauri runs synchronous commands
on the GTK main thread with no runtime, so the panic crossed the FFI callback boundary and
aborted the process (SIGABRT) whenever a folder was selected. Introduced by `59fb84b`
(2026-09-06); unrelated to the icon-first toolbar change. Fixed by making the command
`async` and by having the prefetch skip with a debug log when no runtime is present. New
regression test `crates/origami-core/tests/prefetch_runtime.rs` fails without the guard and
reproduces the exact production panic. Recorded the command-layer rule in [[origami-app]].

## [2026-09-12] change | Message action bar is icon-first
Implemented `.hermes/plans/2026-09-12_231307-message-action-bar-icon-first.md`. Reply, Reply
all, Forward, Archive, Trash, Junk, and Star are now icon-only buttons rendered by the new
`ui/src/lib/ActionIcon.svelte`; the HTML/Text format control and Details keep their text
labels (icons for verbs, text for modes). Every icon button has a constant `aria-label` and
`title`, Star uses `aria-pressed` instead of a label swap, and separators group the
clusters. Updated [[ui-state-and-rendering]] and [[ui-frontend]]. Gates: svelte-check 0
errors/0 warnings, 50 UI tests passing (MessageView 6 → 11), production build OK.

Two layout follow-ups after seeing it live: the subject and its action bar now occupy
**separate full-width rows** (`.subject-row` is a column; the `h1` lost `flex: 1 1 260px`,
which would have become a 260 px *height* basis in a column), and the message sheet width is
now `min(100%, var(--message-measure))` with `--message-measure: 1100px` on `.message`.
The old fixed 760 px cap in six places left the email frame ~700 px of content, so mail wider
than that scrolled horizontally while the pane had room to spare. The `overflow-x: auto`
fallback inside the email document (`messageHtml.ts`) is unchanged and still pinned by test.

## [2026-09-12] lint | First pass
Scripted check over 34 pages: 0 unresolved wikilinks, 0 orphans, 0 missing `sources:`
paths, 0 pages absent from [[index]]. The only flagged items were literal `[[wikilinks]]`
and `[[basename]]` mentioned inside code spans in [[SCHEMA]], which Obsidian does not
resolve as links. Structural files (SCHEMA, index, log) added to the catalog under Meta.
Open items — none blocking; content freshness is bounded by the source dates recorded in
[[build-and-verification]] and [[known-drift]].

## [2026-09-18] ingest | Unread-only list filter
Recorded the sticky thread-list Unread view (`unreadOnly`, `origami-preferences`), store-level
unread paging after logical dedupe, search `is:unread` composition, keep-selected-on-Seen, and
unread row chrome (pip + tint + bold) in [[ui-state-and-rendering]]. No new wiki page.

## [2026-09-19] ingest | Unread-only list filter (complete)
Filed [[unread-only-list-filter]]. Distilled keep-selected (`unreadList.ts`), empty-state
centering (`OrigamiArtwork` + `.empty` grow in a row-flex `.list-body`), store unread paging,
and logical-unread (`merge_envelope_sources`) into [[ui-state-and-rendering]],
[[store-and-search]], [[logical-vs-physical-message]], [[ui-frontend]], and [[overview]].
Recorded the parked Seen-merge residual in [[known-drift]]. Completes the 2026-09-18 note.

## [2026-09-19] ingest | Sidebar folders, tags, and onboarding
Filed [[sidebar-folders-tags-onboarding]]. Distilled nested folder tree and Gmail All Mail
hiding, tag catalog, account/folder menus, trap-focus dialogs, and the app-password wizard
(Gmail/iCloud/Yahoo/Fastmail app passwords; Microsoft OAuth; Google OAuth not offered in the
wizard) into [[ui-state-and-rendering]], [[accounts-and-secrets]], [[ui-frontend]], and
[[overview]]. Gmail OAuth-vs-app-password split recorded in [[known-drift]].

## [2026-09-19] lint | After catch-up ingest
Scripted check over 36 pages: 0 unresolved wikilinks (same SCHEMA/log code-span false
positives as 2026-09-12), 0 orphans, 0 missing `sources:` paths, 0 pages absent from
[[index]].

## [2026-09-22] ingest | CI moved back to GitHub
Repo moved back to GitHub (`github.com/tea-LZL/origami`) from GitLab for larger free CI
compute minutes. `.gitlab-ci.yml` removed; `.github/workflows/ci.yml` now carries the full
pipeline (rust, ui, package_arch in an Arch container; publish_arch uploads the Arch
package + checksum as a GitHub Release for `vX.Y.Z` tags). Source page renamed
[[github-cicd-md]] (was `gitlab-cicd-md`, superseded); claims distilled into
[[build-and-verification]], [[release-readiness]], [[known-drift]], [[overview]], and
[[readme]]. `docs/GITLAB_CICD.md` replaced by `docs/GITHUB_CICD.md`; `PKGBUILD` url and
README install links point at GitHub Releases. Historical excerpts (e.g. the gitlab remote
in [[hermes-arch-local-release]]) left verbatim as record.

## [2026-09-26] update | GitHub move executed, first pipeline green
Repo created and pushed: `github.com/tea-LZL/origami` (public), master + `v0.1.0`.
Commit `cca0328` ("ci(CICD): move CI/CD back to GitHub Actions") carries the migration.
First GitHub Actions run 36269969749 green: ui (1m), rust (6m), package_arch (13m,
artifact `origami-master` 9.2 MB); publish_arch correctly skipped on branch push.
Updated [[known-drift]] Remote CI row, [[release-readiness]], and [[build-and-verification]]
to record the verified run. Tag publish path still unproven. GitLab repo left standing
(archive/delete is a human call).

## [2026-09-27] ingest | Windows NSIS packaging + release asset fix
Release bug root cause: `v0.1.0` tag pointed at pre-workflow commit, so publish never
ran and no GitHub Release existed. Fix approved: force-move `v0.1.0` to new HEAD after
CI green. Ported `ci/windows-nsis` branch work onto master: `@tauri-apps/cli` pin
(cherry-pick 42c0179), Windows-safe harness mail paths (cherry-pick 1a99128 — `:` in
filenames breaks checkout on NTFS), and `package_windows`/`publish` jobs in
`.github/workflows/ci.yml` (unsigned NSIS `*-setup.exe` on `windows-latest`; single
publish job emits 4 release assets). Distilled into [[github-cicd-md]], [[overview]],
[[build-and-verification]]. Windows installer stays unsigned/experimental per the
`ci/windows-nsis` docs stance.

## [2026-09-27] update | v0.1.0 released with 4 assets
Tag `v0.1.0` force-moved to `47b92a2` (was pre-workflow `f892ff9`, never delivered
anything — user approved option A). Tag pipeline 36278995728 green end-to-end:
rust, ui, package_arch, package_windows, publish. GitHub Release v0.1.0 carries
`origami-0.1.0-8-x86_64.pkg.tar.zst` (9.2 MB) + sha256 and
`Origami_0.1.0_x64-setup.exe` (7.4 MB) + sha256. One mid-flight fix: Windows job
pinned rustc 1.85.0 but current lockfile needs >=1.89 (notify-rust) — switched to
stable, matching Arch jobs. [[known-drift]] Remote CI row and [[release-readiness]]
now record the proven tag path.

## [2026-09-27] update | license texts added
Distribution blocker closed: `LICENSE-MIT` (copy of the prior root LICENSE) and the
standard Apache-2.0 text borrowed in as `LICENSE-APACHE`, matching the dual
`license = "MIT OR Apache-2.0"` declaration in `Cargo.toml` and
`license=('MIT' 'Apache-2.0')` in the PKGBUILD. Root `LICENSE` stays the MIT copy.
[[release-readiness]] blocker updated.
## [2026-09-27] ingest | PR #1 — open-speed caching, hardening, palette
Merged `harden-cache-palette` (39 commits, merge `7389968`) covering the three-track spec
(`docs/superpowers/specs/2026-09-26-hardening-caching-palette-design.md`). New pages:
[[display-cache-and-prefetch]] (LRU → SQLite → network open path, priority prefetch queue,
budgets/eviction) and [[hardening-caching-palette-spec]] (source summary with Track B
outcome table and carried gaps). Updated [[sync-engine]] (transient/permanent classification,
jittered backoff, reconnect limiter, network timeouts, bounded locks, terminal outbox replay),
[[store-and-search]] (`message_cache` eviction, transactional batch writes, WAL checkpoint,
FK invariants, permissions smoke landed, blob hash gate), [[ui-state-and-rendering]] (JS
theme resolution + ember + pre-paint bootstrap, contrast gate, role hues/chips, prefetch UI,
instant header paint), [[offline-outbox]] (terminal `failed_at` + per-row Retry),
[[content-addressed-store]] (hash gate + decode caps), entities for the new modules,
[[overview]], [[release-readiness]] (blockers 3/4 updated), [[known-drift]] (permissions row
resolved), [[build-and-verification]] (gates + PR run 36308544416 + cached-open budget),
[[index]]. CI green on all four jobs; Docker-harness end-to-end and the manual
GUI/forced-colors pass remain owed.
(docs(wiki): ingest PR #1 caching, hardening, and palette work)

## [2026-09-27] update | search context label + result count
QoL item delivered: global search now labels the list header ("Search" / "Tag" + the
quoted query) and shows the total match count. Store gained `search_count` (shared
`search_where` clause builder with `search_page`); `searchTotal` state carries it with the
same unread token; fallback to loaded length when the count call fails.
[[release-readiness]] QoL order item 3 delivered.
## [2026-09-27] update | composer draft discard/keep
QoL item delivered: recovered composer drafts now surface a notice with Discard (deletes
stored + legacy copies, blanks the editor, close skips re-save) and Keep editing actions.
`composerRecovered`/`composerDiscarded` state in `stores.svelte.ts`; tests in
`ui/src/lib/stores.draft.test.ts` and `ui/src/lib/Composer.test.ts`.
[[release-readiness]] QoL order item 2 delivered.

## [2026-09-27] update | unread-only stale-selection defect fixed
Root cause and product fix (product code): first-open Seen now refreshes `selectedEnvelope`
from the freshly patched page, and `mergeSelectedIntoUnreadPage` no longer lets a stale
selection overwrite an extra already taken from `previous`. Regression:
`keeps_the_patched_seen_row_when_selection_state_is_stale`
(`ui/src/lib/unreadList.test.ts`). [[known-drift]] follow-up resolved;
[[unread-only-list-filter]] defect note flipped to resolved.

## [2026-09-27] update | delayed mark-as-read + message zoom
QoL item delivered: `markReadDelay` preference (immediately / 3 s / 10 s / never) gates the
first-open Seen flip — delayed flips fire only while the same message stays selected, and
the pending timer is cancelled on selection change. `messageZoom` preference (50–300 %,
persisted) scales the reading pane: text mode via body font-size, HTML mode via the iframe
document root font-size, with Ctrl+= / Ctrl+- / Ctrl+0 shortcuts in the message view and a
Preferences select for both. Tests: `stores.markread.test.ts` (6) +
`applies_message_zoom_to_text_body`. [[release-readiness]] QoL order item 4 delivered.

## [2026-09-27] update | recipient chips in composer
QoL item delivered: To/Cc/Bcc are chip inputs (`RecipientInput.svelte`) fed by the learned
correspondents datalist — Enter/comma commits, Backspace removes the last chip, per-chip
remove, dedupe, and address-shape validation. Draft model unchanged (comma-separated
strings), so existing drafts stay compatible. Tests: `RecipientInput.test.ts` (5) +
Composer focus tests preserved. [[release-readiness]] QoL order item 5 delivered.

## [2026-09-27] update | dialog Escape handling + focus test coverage
QoL item 6 (keyboard half): `trapFocus` accepts `{ onEscape }` and all five dialogs
(Outbox, Preferences, AccountSettings, AddAccount, Composer) close on Escape; focus
restoration on close was already implemented and is pinned by the harness test plus a new
Outbox integration test (`escape_closes_the_outbox`). Entry/trap/restore covered in
`trapFocus.test.ts` (3 tests).

## [2026-09-27] update | folder subscriptions
QoL item delivered: folders carry a `subscribed` flag (migration v10, default subscribed),
toggled per Other-role folder from the sidebar context menu (Subscribe/Unsubscribe) with a
best-effort IMAP SUBSCRIBE/UNSUBSCRIBE (`subscribe_mailbox`/`unsubscribe_mailbox` in the
backend; offline keeps the local choice and surfaces the error). Unsubscribed folders
render dimmed. Sync upserts preserve the user's choice. Store test:
`folder_subscriptions_toggle_and_persist`. [[release-readiness]] QoL order item 7 delivered.

## [2026-09-27] update | signatures + plain-text compose
QoL item delivered: per-account plain-text signature (`AccountConfig.signature`, editable in
AccountSettings, appended escaped to fresh/reply compositions) and a Rich/Plain compose
toggle — plain mode swaps the TipTap editor for a monospace textarea and sends a text-only
message (`compose.rs` now omits `html_body` when the HTML body is empty; test
`builds_text_only_when_html_empty`). `composeMode` round-trips through stored drafts.
[[release-readiness]] QoL order item 8 delivered (signatures + plain-text compose).

## [2026-09-27] update | cross-folder thread query
Daily-driver gap delivered: conversations now span folders. `Store::thread_envelopes`
queries all envelopes sharing a thread id within the account (newest first); the message
view merges loaded-page members with the cross-folder results
(`mergeThreadMembers` in `threads.ts`, loaded entries win on id collisions). Thread-id-less
messages keep page-local grouping. Tests: `thread_envelopes_spans_folders_within_account`
(store) + `mergeThreadMembers` (UI).

## [2026-09-27] update | grouped notifications + unread badge
Daily-driver gap delivered: `NotificationConfig.grouped_per_account` groups desktop
notifications per account — one replace-style notification (XDG id reuse) shows a running
"N new" count instead of stacking per-message toasts, reset on full account sync. The tray
tooltip now carries an unread badge (`total_unread()` across all accounts, updated on
NewEnvelope/AccountSynced). Preferences gains a "Group per account" toggle. Config
round-trip test extended.

## [2026-09-27] update | per-folder view restoration at startup
Daily-driver gap delivered: the last-viewed folder (or unified Inbox) persists in
`localStorage` key `origami-last-folder` and bootstrap restores it — falling back to the
first Inbox when the folder vanished. In-memory per-folder snapshots (envelopes, selection,
scroll) continue to cover in-session switches. Tests: `stores.startup.test.ts` (4).

## [2026-09-27] update | inline images in composer
Daily-driver gap delivered: the composer toolbar gains an insert-image action (rich mode) —
files are validated (image type, 5 MB cap) and embedded as `data:` URLs in the HTML body via
TipTap's Image node (`@tiptap/extension-image`). The reading-side sanitizer already permits
`img-src data:`, so sent/received inline images render inside the sandboxed frame. Tests:
`inlineImage.test.ts` (3).

## [2026-09-28] update | 10k-row performance budgets
Blocker-3 item delivered: `perf_budget.rs` seeds 10,000 envelopes (batched upserts + FTS
index) and asserts generous CI-safe budgets — list page, unread-only dedupe/filter page,
search page + count, cross-folder thread query, tray unread count, display-cache eviction,
folder listing. Full pass runs in ~4 s. Cached-open budget previously landed
(`open_latency.rs`). Sync runtime remains network-bound and is not budgeted.

## [2026-09-28] update | search fuzz gate + FTS under-index invariant
Blocker-3/4 items delivered: a proptest fuzz gate over the search boundary (256 cases of
arbitrary query strings — SQL metacharacters, stray colons, filter tokens — with
`search_count`/`search_page` consistency and per-field filter execution) and idempotent
repeated upserts. `assert_store_invariants` now also catches FTS under-indexing: a fetched
body without a search-index row fails the check.

## [2026-10-03] change | Purelymail onboarding recognized
Added `purelymail.com` to `provider_hints::for_domain` (IMAP `imap.purelymail.com:993`,
SMTP `smtp.purelymail.com:465`, `auth: login`) and a wizard hint in `AddAccount.svelte`
noting an app password is required only with 2FA. TDD regression test
`provider_hints::tests::purelymail_hints_fill_imap_smtp_login`. Distilled into
[[accounts-and-secrets]] and [[overview]].

## [2026-10-03] release | v0.2.0 published
Version bumped to `0.2.0` in `Cargo.toml`, `crates/origami-app/tauri.conf.json`,
`ui/package.json`, and `packaging/arch/PKGBUILD`. Tag `v0.2.0` (commit `9510002`)
published 4 assets via run 37146060642: `origami-0.2.0-8-x86_64.pkg.tar.zst` + sha256
(9.8 MB) and `Origami_0.2.0_x64-setup.exe` + sha256 (7.9 MB). Distilled into
[[release-readiness]] and [[github-cicd-md]].

## [2026-10-06] fix | Attachment list can be viewed and opened
Listed attachments previously tried to download through an `<a download>` blob URL.
The desktop webview never completes that download, so the row looked clickable and
did nothing. Images and plain text now preview in the reading pane. Other types are
written under the app cache (single path segment) and opened with the system handler.
Recorded in [[ui-state-and-rendering]].

## [2026-10-07] fix | Open attachment uses the on-screen message
Opening a listed attachment looked up only this folder's cache row. The reader
can show a message from the display cache or from another physical copy, so
Open reported "message not opened yet" while that message was on screen. Open
and view now use the same lookup as the reader. Recorded in
[[ui-state-and-rendering]].

## [2026-10-07] change | Message timestamps use local time
The thread list and reading pane printed the raw RFC 5322 Date header, so UTC
mail showed `+0000 (UTC)`. Dates now parse to an instant and render with
`Intl.DateTimeFormat` in the runtime locale and local timezone. Recorded in
[[ui-state-and-rendering]].

## [2026-10-08] change | Compose sessions replace the single draft modal
Compose is now a docked read-pane surface with one tab per open session
(`ComposePane.svelte`, `ComposeTabs.svelte`). Drafts persist per session id in
the SQLite `drafts` table, restore as minimized tabs on launch, and blank
ghost drafts / the "Recovered draft" banner are gone. Send and discard delete
the local row plus its server Drafts copy. Spec:
`docs/superpowers/specs/2026-10-08-compose-tabs-and-drafts-design.md`.
Recorded in [[ui-state-and-rendering]].

## [2026-10-08] fix | Duplicate desktop notification per new mail
The sync event loop called `new_mail_notification` unconditionally after the
grouped/single branch, so every inbox mail produced two notifications. The
per-envelope decision now lives in `notifications::notify_new_mail` (single
call site, grouped or single exactly once, logical-id dedupe retained) with
regression test `one_notification_per_new_mail_in_both_modes`.

## [2026-10-06] release | v0.2.1 published
Version bumped to `0.2.1` (commit `1eb65f7`) shipping the attachment open/view fix
(`c61b903`, above). Tag `v0.2.1` published the full four-asset set on 2026-10-06T22:05Z.
Distilled into [[release-readiness]].

## [2026-10-10] fix | HTML mail scrolls inside the email frame
The reading pane scrolled a content-height iframe inside an auto-scrolling wrapper,
repainting a giant cross-document iframe every frame on WebKitGTK. The iframe now fills
the pane and the email document owns its scrollbar (plain text keeps the wrapper
scroller); wheel over the header/footer and keydown inside the frame are forwarded so
`J`/`K`, zoom, and `Alt+3` keep working, with regression tests for the scroll helper and
wheel forwarding (commit `fbd2276`). Recorded in [[ui-state-and-rendering]].

## [2026-10-10] fix | Watch failures poll INBOX instead of tight-resyncing
QRESYNC-less servers (Gmail) failed the watch immediately, and established watches died
after ~5 s when io-imap surfaced EAGAIN as a fatal stream error; because every cycle
began with a successful full sync, the reconnect limiter reset each cycle and the
account loop full-swept every 2 s forever. `watch_mailbox_blocking` now returns
`Ok(None)` when the server lacks QRESYNC, and `run_account_loop` picks a mode per cycle,
falling back to a 60 s INBOX poll (`SELECT` plus `UIDVALIDITY`/`HIGHESTMODSEQ`/`EXISTS`
compare, folder sync only on change) with a full account sync every 25 min; watch errors
no longer feed the backoff (commit `545af3f`). Recorded in [[sync-engine]].

## [2026-10-11] change | Proper forward and background send
Forward quoted only `message.text`, so HTML-only mail forwarded just the subject and
attachments were dropped. Forward now builds a header block, sanitizes the original
HTML, inlines `cid:` images as data URLs, and copies non-inline attachments before the
composer opens. Send blocked the UI on SMTP plus the Sent copy and remote draft delete;
`send_message` now durably queues and returns immediately, and a background flush
delivers under a per-account send lock shared with outbox replay (one `sendFinished`
event carries the outcome). Recorded in [[ui-state-and-rendering]] (commit `6c99552`).

## [2026-10-11] release | v0.3.0 published
Version bumped to `0.3.0` (commit `caa85ef`); tag `v0.3.0` published the full four-asset
set on 2026-10-11T11:14Z, shipping the per-draft compose sessions recorded on
2026-10-08. Distilled into [[release-readiness]].

## [2026-10-11] release | v0.4.0 published
Version bumped to `0.4.0` (commit `4a659b5`); tag `v0.4.0` published the full four-asset
set on 2026-10-11T15:42Z, shipping proper forward and background send. Distilled into
[[release-readiness]].

## [2026-10-22] change | Faster page loads, cached sanitization, stationery composer
`list_envelopes_in_folders` now merges indexed per-folder scans and stops at the page,
hydrating label copies by normalized Message-ID (or batched metadata for no-ID mail)
instead of reading every physical row; the 40k-row label-copy benchmark fell from ~771 ms
to ~45 ms debug (~8 ms release), and a 2k no-Message-ID page runs in ~16 ms release with
deeper pages staying under 25 ms. Counts keep their own one-pass path after the chunked
list scan proved slower for whole-folder aggregation.
Sanitized HTML is cached per message and remote-content policy, and the sanitizer uses one
body pass. `get_message` and prefetch share a per-message fetch gate, and `selectEnvelope`
probes physical sources in parallel. Startup no longer waits for draft restore before the
first folder load, and restored drafts merge around any composer opened meanwhile. The
composer was restyled as Origami stationery with icon formatting controls. Recorded in
[[store-and-search]], [[display-cache-and-prefetch]], and [[ui-state-and-rendering]].

## [2026-10-24] change | New-mail fast path: INBOX-only wake, pushed list row, deferred startup scans
An IDLE wake no longer runs a whole-account sync. `sync_inbox` converges INBOX only
(connect, SELECT, delta, outbox replay — no LIST); the full account pass runs at startup and
when `wake_action` sees the previous full pass older than the 25-minute window, so a busy
INBOX cannot starve non-INBOX folders, and INBOX sorts first in a full pass. A failed watch
resets the full-sync marker so reconnect backoff and Error events still apply, and
`poll_inbox` skips the whole-folder logical count on CONDSTORE servers. Debug-level
`origami::timing` spans record watch wait, per-folder phases, event forwarding, and UI
receipt/paint (new `report_timing` command) for the baseline gate.
The UI now inserts a pushed `newEnvelope` directly into page 1 (`incoming.ts`, 100 ms burst
coalescing) instead of waiting for `folderSynced`; the sync event is forwarded before
notification work, notify_rust runs on `spawn_blocking`, and the tray badge is debounced.
`bootstrap()` paints from accounts/folders/statuses before the saved-search, correspondent,
and keyword scans, and the tag catalog no longer rescans on every folder sync. Recorded in
[[sync-engine]] and [[ui-state-and-rendering]].

## [2026-10-26] change | Background non-INBOX refresh and staggered startup syncs
An IDLE wake still converges INBOX only, but now starts a background `sync_non_inbox` pass
for every other folder, gated to at most once per 5-minute window. It shares the per-account
lock with a full sync, skips INBOX, and re-arms the watch before the sweep begins, so
filters, labels, and archive folders no longer wait for the 25-minute full pass. Account sync
loops also start 2 s apart so three TLS+AUTH+folder passes do not all land during the first
paint. Unit tests cover the sweep window and stagger; the Dovecot harness checks that
`sync_non_inbox` never returns INBOX. The temporary UI `report_timing` probe was removed now
that the sync path has its own timing spans. Recorded in [[sync-engine]].

## [2026-10-27] change | Font scale preference
`State.fontScale` (85–150, default 100) joins the persisted appearance preferences and is
applied as the root `--ui-font-scale` multiplier. `ui/src/app.css` now expresses every UI
type size through `--fs-9` … `--fs-20` tokens (`calc(Npx * var(--ui-font-scale))`), so the
Preferences control scales labels, dialogs, chrome, and the message list together;
`ThreadList` scales its virtual row height from the same value and the skeleton rows scale
in CSS, so text never clips. Message-body zoom stays a separate control. `applyFontScale`
clamps out-of-range values; `stores.markread.test.ts` covers the bounds, persistence, and
the root multiplier. Recorded in [[ui-state-and-rendering]].

## [2026-10-27] test | Playwright workflows and accessibility gates
`ui/e2e` adds a Playwright suite over the built UI (`vite preview`); `e2e/tauri.ts` stubs the
Tauri bridge before page scripts run, serves scenario fixtures, and records every invoke.
Covered: open a message (cached body, mark-read), compose/send, global search, `j`/`k` list
navigation with Enter, Escape and the Tab focus trap in Preferences, and axe scans of the
message list in light, dark, and ember plus Preferences and Compose in the light theme. `npm run test:e2e` builds
and previews on its own; `test:e2e:install` fetches Chromium; `vitest.config.ts` scopes unit
collection to `src/`; CI gained `ui-e2e` (Arch `chromium`) and now runs `check:contrast`.
Axe drove real fixes: `--fg-subtle`/`--fg-placeholder` meet 4.5:1 in every theme (including
ember unread rows, and the palette gate now checks those tokens), the list title is the page
`h1`, row selection is carried by `aria-selected` with a presentational check affordance (no
focusable control inside the option), Select triggers name their value, the Preferences
header is no longer a second banner, recipient chips are a group around a combobox, the
compose editor is labelled, and composer tabs are a named group with `aria-current`.
Visual-regression baselines remain open because they need a container-pinned renderer.
Recorded in [[build-and-verification]], [[ui-state-and-rendering]], and
[[release-readiness]].

## [2026-10-28] fix | Unread pages filter in SQL and leave the IPC thread
An unread envelope page used to scan every row in each folder and hydrate label copies
before discarding `Seen` rows in Rust, and `list_envelopes` / `list_unified_inbox` ran as
sync commands inline in the IPC handler. With mostly-read mail a sparse unread page (the real
account had 0 unread Inbox rows out of 38k messages) meant seconds of work on the UI thread:
7.8 s debug / ~650 ms release at 20k read rows, enough to freeze the window ("Not
responding") when Unread was toggled on Unified Inbox.
The predicate now rides the per-folder scan (`instr(flags_json, '"Seen"') = 0`), schema
migration 13 adds the matching partial index (`idx_messages_unread_scan`), and both list
commands run on the blocking pool via `spawn_blocking`. The same unified unread page is
~40 ms debug / ~9 ms release on the synthetic 20k set and ~0.2 ms against the real 38k
database. Copy-merge semantics are unchanged; the Rust-side filter still runs after
hydration. Regression: `sparse_unread_unified_page_budget` in
`crates/origami-core/tests/perf_budget.rs` (fails at 7.8 s without the SQL predicate).
Recorded in [[store-and-search]].

## [2026-10-28] change | Undo send and a keyboard shortcut sheet
Adopts two conventions from mainstream mail clients. Sending holds the message for a
configurable window (`State.sendDelay`: Off/5/10/20/30 s, default 5); the composer footer
counts down and offers **Undo send**, recipients are validated before the hold and again at
delivery, and quitting during the window cancels the hold and keeps the autosaved draft.
`?` now opens a keyboard-shortcuts sheet (list navigation plus every catalog command and its
chords) instead of the command palette, which stays on `Ctrl`/`Cmd`+`K`; the palette gained a
Help group. Coverage: unit tests for the hold/undo/clamping and e2e for the countdown/undo
flow plus an axe scan of the sheet. Recorded in [[ui-state-and-rendering]].

## [2026-10-29] release | v0.5.0 published
Tag `v0.5.0` (commit `8d28139`) published the four-asset set in run 40931739272:
`origami-0.5.0-8-x86_64.pkg.tar.zst` (9.9 MB) + sha256 and
`Origami_0.5.0_x64-setup.exe` (8.0 MB) + sha256. Since `v0.4.0`: INBOX-only IDLE wake with a
5-minute non-INBOX sweep and faster first pages, the command palette and keyboard triage,
a persisted font scale, the Playwright e2e suite with axe accessibility gates and the
contrast/ARIA fixes they drove, plus npm and RustSec dependency updates. Distilled into
[[release-readiness]].

## [2026-10-29] release | v0.5.1 published
Tag `v0.5.1` (commit `7306f72`) published the four-asset set in run 40935229136:
`origami-0.5.1-8-x86_64.pkg.tar.zst` (9.9 MB) + sha256 and
`Origami_0.5.1_x64-setup.exe` (8.0 MB) + sha256. Adds the unread-page fix (SQL predicate,
partial index, list commands off the IPC thread) and undo send with the keyboard shortcut
sheet on top of `v0.5.0`. Distilled into [[release-readiness]].

## [2026-10-29] change | Neon themes and a consistent rounded reading sheet
Adds two dark schemes to the theme preference: **Cyberpunk neon** (acid yellow + electric
cyan on near-black, faint scanline grid, accent-tinted shadows) and **Synthwave sunset**
(hot magenta + electric blue over deep violet with a horizon glow). Both define the full
token set (tags, selects, checkbox, status hues) and pass the WCAG AA contrast gate, which
now covers five themes; axe scans cover the message list and threaded rows in both.
The window reads as frosted paper over coloured light: each scheme paints four soft
radial lights from its palette, and the sidebar, list, titlebar, message sheet, and dialogs
are translucent glass (`--glass-*`, `backdrop-filter: blur(22px) saturate(160%)`) with
Apple-like 6/10/18/28 px radii. The reading sheet always rounds the body bottom, the
attachments card is fully rounded, and the email HTML sits in a clipped `.frame-wrap`
paper card so the message is rounded on all four corners. Recorded in
[[ui-state-and-rendering]].

## [2026-10-29] change | Near-opaque glass and a connected remote-content band
Tuned the glass pass: the coloured radial backdrop was replaced by the original paper-grain
background and the surface tokens now mix at 98 %, keeping a heavy backdrop blur so the
frost reads without turning panes into see-through sheets. The blocked-remote-content notice
became a full-width segment of the reading sheet (side/bottom hairline, no radius) instead of
a floating rounded card, so head, notice, and body connect. Recorded in
[[ui-state-and-rendering]].

## [2026-10-29] change | Instant hover, snappy scrolling, pinned Preferences header
Hover no longer animates `background-color`/`color`: interactive surfaces transition only
`border-color`, `opacity`, and `transform`, so the fill snaps under the pointer. Backdrop
blur is now titlebar-only; the message sheet, attachment card, and dialogs keep the 98 %
tint without `backdrop-filter`, which removes a per-frame WebKitGTK repaint from every
scroll and hover. `VirtualList` suppresses hover prefetch for 200 ms after scrolling because
WebKit re-reports hover as rows slide under a stationary pointer. Preferences became a
fixed header / scrollable body / fixed version footer, so the close button stays clickable
at any scroll offset. Recorded in [[ui-state-and-rendering]] and
[[display-cache-and-prefetch]].

## [2026-10-29] change | Independent pane collapses and checkbox-only bulk selection
The titlebar's layout-cycle button became two independent pane buttons: one collapses the
sidebar, one collapses the message list, and either can be hidden without the other.
`State.sidebarCollapsed` / `State.listCollapsed` drive rendering; `layout` remains the
Preferences preset label, with old saved layouts deriving the flags. Opening a message now
sets only the reader selection (`selectedEnvelope` + anchor), so the "N selected" bar appears
only for checkbox/⌘/Shift selections; single-message triage falls back to the open envelope.
Reader-header Archive/Trash/Junk/Star target the open envelope explicitly so checked rows
cannot hijack them, and listbox `aria-selected` now reflects checks only (focus marks the
open row). Recorded in [[ui-state-and-rendering]].

## [2026-10-30] release | Prepare v0.6.0
Bumped all four version surfaces to 0.6.0 (neon themes, snappier chrome, independent pane
collapse, checkbox-only bulk selection) and refreshed the Cargo and npm lockfiles. Tag
pipeline and asset verification recorded in [[release-readiness]] after publication.

## [2026-10-30] release | v0.6.0 published
GitHub published `v0.6.0` at 2026-10-29T22:23Z from tag run 40963935760 (`package_arch`,
`package_windows`, `publish` green). Assets: `origami-0.6.0-8-x86_64.pkg.tar.zst` (9.9 MB),
`Origami_0.6.0_x64-setup.exe` (8.0 MB, unsigned), and both sha256 files. The parallel
master-branch run for the bump push reported `skipped`; the tag run is the release evidence.

## [2026-11-03] fix | Email links open in the default browser
Clicking a link in HTML mail did nothing. Two layers were involved: `MessageView` registered
its click interceptor on the sandboxed frame's document, and WebKitGTK never dispatches JS
listeners on a script-disabled document (`sandbox` omits `allow-scripts`), so the interceptor
never ran; the click then reached the Tauri navigation guard as a navigation attempt, which
denied it. The guard now hands `http`, `https`, and `mailto` attempts to the opener plugin and
denies the navigation, so the link opens in the desktop handler while the webview keeps
showing the message. Two facts pin the mechanism: on webkit2gtk 2.54 a JS listener attached to
a script-disabled `srcdoc` document never fires, and wry's `decide-policy` hook is not
main-frame-filtered, so a frame anchor surfaces only as a navigation attempt. The dead click
listener is gone from
`MessageView`; the sanitizer now drops hrefs that are not absolute http/https/mailto, because
a relative href would resolve against the app origin and navigate the webview. Recorded in
[[ui-state-and-rendering]].

## [2026-11-03] release | Prepare v0.6.1
Bumped the four version surfaces to 0.6.1 for the mail-link fix (system-browser handoff in
the navigation guard) and refreshed `Cargo.lock` and `ui/package-lock.json`. Tag pipeline run
and asset verification recorded in [[release-readiness]] after publication.

## [2026-11-03] release | v0.6.1 published
GitHub published `v0.6.1` at 2026-11-03T16:58:15Z from tag run 41677593878 (`package_arch`,
`package_windows`, `publish` green). Assets: `origami-0.6.1-8-x86_64.pkg.tar.zst` (9.9 MB),
`Origami_0.6.1_x64-setup.exe` (8.0 MB, unsigned), and both sha256 files. The parallel
master-branch run for the two fix commits reported `skipped`; the tag run is the release
evidence.

## [2026-11-03] fix | Mail link clicks: restore the frame interceptor
The v0.6.1 build did not open links, while `cargo tauri dev` did. The guard-only path
depended on a click inside a `sandbox="allow-same-origin"` frame surfacing as a navigation
attempt; the packaged build produced none, so nothing reached the guard. The frame now uses
`sandbox="allow-same-origin allow-scripts"`, which makes WebKitGTK dispatch the parent-side
click interceptor on the frame document (verified in a webkit2gtk 2.54 probe: a trusted
click reaches the interceptor and also raises `decide-policy`). `MessageView` restores that
interceptor (`allowedLinkHref` then `openUrl`, `preventDefault`), and the Tauri navigation
guard stays as the backstop for keyboard activation and modifier clicks. Email markup is
still inert: the document's own CSP keeps `script-src 'none'` and DOMPurify strips scripts,
handlers, and non-absolute hrefs. Recorded in [[ui-state-and-rendering]].

## [2026-11-03] release | Prepare v0.6.2
Bumped the four version surfaces to 0.6.2 for the mail-link click fix (frame scripting flag
plus the restored interceptor, navigation guard as backstop) and refreshed `Cargo.lock` and
`ui/package-lock.json`. Tag pipeline run and asset verification recorded in
[[release-readiness]] after publication.

## [2026-11-03] release | v0.6.2 published
GitHub published `v0.6.2` at 2026-11-03T18:47:50Z from tag run 41695322844 (`package_arch`,
`package_windows`, `publish` green). Assets: `origami-0.6.2-8-x86_64.pkg.tar.zst` (9.9 MB),
`Origami_0.6.2_x64-setup.exe` (8.0 MB, unsigned), and both sha256 files. This supersedes
`v0.6.1`, whose guard-only link path did not fire in packaged builds.

## [2026-11-20] fix | Bulk flag writes batched to two commands
Marking 208 unread messages read took >5 minutes because `store_flags_batch` issued
SELECT + FETCH + STORE per message. `ImapBackend::store_flags_many` now diffs the desired
flags against one `FETCH FLAGS` and writes each distinct `+FLAGS`/`-FLAGS` delta with a
single `UID STORE`; keyword-free outbox flag runs coalesce into one call on replay.
`tests/flags_batch_wire.rs` (in-process IMAP server) pins 208 messages to one FETCH plus
one STORE, keyword preservation, divergent-delta grouping, and batched replay. Recorded in
[[sync-engine]].

## [2026-11-20] update | Bulk flag store is intent-based
`store_flags_batch` now takes `{flag, enabled}` alongside the per-row desired sets:
the wire op is one `SELECT` + one `UID STORE +FLAGS`/`-FLAGS` per 500-UID chunk with no
`FETCH`, so flags another device set are not stripped from a stale local set. The
delta-based `store_flags_many` remains for outbox replay, where only desired sets are
stored. Wire test covers both paths. Recorded in [[sync-engine]].

## [2026-11-20] release | Prepare v0.6.3
Bumped the four version surfaces to 0.6.3 (patch: bulk-flag batching is a fix) and
refreshed `Cargo.lock` and `ui/package-lock.json`. Carries the batched bulk flag store
([[sync-engine]] § Bulk flag writes).

## [2026-11-20] release | v0.6.3 published
GitHub published `v0.6.3` at 2026-11-20T17:49:33Z from tag run 44785086593 (`package_arch`,
`package_windows`, `publish` green; `rust`/`ui`/`ui-e2e` skipped on the tag ref as usual).
Assets: `origami-0.6.3-8-x86_64.pkg.tar.zst` (9.5 MB), `Origami_0.6.3_x64-setup.exe`
(7.7 MB, unsigned), and both sha256 files. Carries the batched bulk flag store
([[sync-engine]] § Bulk flag writes).

## [2026-12-02] study | Thunderbird protocol and performance mechanisms
Studied the Thunderbird checkout at `/home/tea/repos/thunderbird-desktop` with normal
repository tools (REA is for shipped artifacts, not a source tree). Adopted two
mechanisms in Origami: a Thunderbird-style cached IMAP connection pool for interactive
commands (`BackendPool`: 3 sessions/account, 60 s NOOP probe, 10 min TTL, clear on
account change) and chunked display FETCH (`fetch_display_messages`: one structure FETCH plus
one shape-scoped section FETCH per 25-UID chunk, instead of a SELECT + two
FETCHes per message; a failed chunk falls back to per-UID fetches). Pinned by
`crates/origami-core/tests/display_batch_wire.rs` and the `backend_pool` test in
`crates/origami-app/src/state.rs`. COMPRESS DEFLATE, pipelining,
STATUS biff, and streaming body fetch remain unadopted with reasons recorded in
[[thunderbird-protocol-lessons]].

## [2026-12-02] fix | Composer autosave no longer steals Subject focus
The "restored session focuses the pane" effect depended on `session.saveState`.
Autosave flips `saving` → `saved` (and the 4 s draft-sync timer forces a save
while the user types), so the effect refocused the compose pane and blurred the
Subject input roughly every 4–5 s. It now focuses the pane once per composer id;
`ComposePane.test.ts::autosave_state_changes_do_not_steal_subject_focus` pins it.

## [2026-12-02] fix | Sent copies surface immediately; sent composer closes
Two send-path fixes. The Sent APPEND now uses the server's APPENDUID to fetch
exactly the appended message and emit `NewEnvelope`/`FolderSynced` instead of
waiting for the 5-minute non-INBOX sweep or 25-minute full pass; without
UIDPLUS it falls back to a normal Sent folder sync. Sending a composer no longer
activates the next draft tab — the window closes. Regression tests:
`sync_harness.rs::queued_sent_append_refreshes_the_sent_folder` (Docker) and
`stores.composer.test.ts::send_closes_the_composer_without_activating_another_draft`.

## [2026-12-03] release | Prepare v0.7.0
Bumped the four version surfaces to 0.7.0 (minor: native drag-drop attachments,
pooled IMAP sessions, batched display FETCH, immediate Sent refresh, composer
focus and send-close fixes, Outbox discard) and refreshed `Cargo.lock` and
`ui/package-lock.json`.

## [2026-12-02] release | v0.7.0 published
GitHub published `v0.7.0` at 2026-12-02T22:49:55Z from tag run 46986928158 (`package_arch`,
`package_windows`, `publish` green; `rust`/`ui`/`ui-e2e` skipped on the tag ref as usual).
Assets: `origami-0.7.0-8-x86_64.pkg.tar.zst` (9.6 MB), `Origami_0.7.0_x64-setup.exe`
(7.7 MB, unsigned), and both sha256 files. Carries native drag-drop attachments, pooled
IMAP sessions, batched display FETCH, and the Sent refresh/race fix.

## [2026-12-03] study | Thunderbird stability extraction design
Wrote `docs/superpowers/specs/2026-12-03-thunderbird-stability-extraction-design.md`:
do not fork Thunderbird; keep Origami's own MIT/Apache stack and reimplement its
stability behaviours. Logged the P0 gaps — DB backup/`quick_check` recovery,
crash fault injection, at-least-once send window, blob/FTS repair — with the
Thunderbird evidence and acceptance tests. Summary: [[thunderbird-stability-extraction]].

## [2026-12-03] fix | Recover from a corrupt database without losing the file
`Store::open` runs `PRAGMA quick_check` only after an unclean shutdown (non-empty
WAL) or when a migration is pending; busy/locked/IO errors are propagated, only
`DatabaseCorrupt`/`NotADatabase` quarantine. A corrupt DB (and WAL sidecars) is
renamed to `db.sqlite3.corrupt-<nanos>`, the newest `db.sqlite3.bak-v*` is
restored if present, and a fresh DB is created otherwise; the notice reaches the
UI through `startup_notice`. Migrations first write a consistent `VACUUM INTO`
backup; backup failure logs and continues. A database newer than the build is
refused. Tests: `corrupt_database_is_quarantined_and_recreated`,
`migration_creates_a_pre_upgrade_backup`, `locked_database_is_not_quarantined`,
`surfaces_a_recovery_notice_from_startup`. Part of the Thunderbird stability
extraction ([[thunderbird-stability-extraction]]).

## [2026-12-03] test | Crash-injection harness for store transactions
Added `origami_core::crash_point` (debug/test builds abort when
`ORIGAMI_CRASH_AT` names a hook) and `crates/origami-core/tests/
crash_consistency.rs`. The child aborts inside the envelope, flag, flag+outbox,
and body/FTS transactions; the parent reopens the DB and asserts rollback and
convergence. SMTP/Sent and draft boundaries remain for a follow-up harness. See
[[thunderbird-stability-extraction]].

## [2026-12-03] fix | Atomic SMTP/Sent completion and its crash harness
`deliver_queued_send` gained `smtp-after-send-before-finish` and
`smtp-after-finish` hooks; the background path now finishes through
`Store::finish_send_with_append`, one transaction that queues `AppendSent` and
removes the send row (`sent-copy-queued-before-commit`), so a crash can no longer
lose the Sent copy. A crash after SMTP 250 before completion still resends
(at-least-once, pinned by test). Fake-SMTP child tests:
`smtp_crash_before_finish_keeps_the_send_queued`,
`smtp_crash_after_finish_keeps_the_sent_copy_queued`, and
`sent_copy_queue_is_atomic_with_the_send_removal`. Part of
[[thunderbird-stability-extraction]].

## [2026-12-03] feat | Double-click opens a message in the full-app reader
Double-clicking a row (anywhere but the selection checkbox or thread count)
selects the message and switches to the `reading` layout, hiding the sidebar and
list so the reading pane owns the window; single-click still opens the pane in
place. "Back to messages" returns to the list.

## [2026-12-03] fix | Back to messages restores the layout it replaced
`openEnvelopeFullApp` remembers the layout before switching to `reading`, and
`closeFullAppReader` restores it: opening from three-pane returns to three-pane
(sidebar and list), not two-pane with a hidden sidebar. The state lives in the
store so it survives the list unmounting.

## [2026-12-04] feat | Full-app reader polish
Enter on a focused row now opens the full-app reader (same as double-click), and
Escape returns to the messages list. Entry focuses the message body so keyboard
scrolling works immediately; the reader fades in with the motion preference
respected. Opening is transient: it no longer rewrites the saved workspace
layout, so relaunching from the reader keeps the user's three-pane preference.
Manual layout toggles clear the remembered return layout.

## [2026-12-04] fix | Reader exit restores focus and the saved layout
Escape/Back hand focus to the message list after the body unmounts, so j/k and
Enter keep working without a click. The titlebar "Show message list" control
now restores the layout the reader replaced (sidebar and list) and keeps the
open message, instead of leaving a two-pane view with a stale return layout.

## [2026-12-04] feat | Reader header polish
The action toolbar (format switch, Details, reply/forward, filing, star) moved to
a compact row above the subject, with Back on the left; the subject keeps the
full header width and balances its lines. Meta gained hierarchy: sender in the
foreground, address muted, dot separators, quieter local-storage status. Toolbar
controls share one 30px height, the HTML/Text switch fills the active side with
the accent, and thread chips expose `aria-current`.

## [2026-12-04] feat | Reader body polish
Short HTML messages now end the white sheet after their content (180px
minimum) instead of painting a full-height blank page; long messages still fill
the pane and scroll inside the frame, and the sheet follows content, zoom, and
window changes. Plain text is capped at 78ch with a roomier line height. The
no-displayable-body state is centered and muted.

## [2026-12-04] feat | Sidebar polish
Folder rows now use role icons (inbox, sent, drafts, archive, junk, trash,
folder) in the role hue instead of coloured dots; custom folders get a folder
glyph. Unified Inbox gains an inbox icon and the same accent unread pill as
folders. Account headers drop the always-on Online/Syncing text and show only a
pulsing dot while syncing. Nested folders use a CSS chevron and counts use
tabular numerals.

## [2026-12-04] feat | Message list polish
Row dates are compact (time today, month/day this year, year when older) with
the full timestamp in the tooltip. The search box uses an SVG magnifier, the
count badge has tabular numerals plus a descriptive title, the bulk-select
checkbox stays quiet until the row is hovered or selected, and rows fade their
hover background.

## [2026-12-04] feat | Compose window polish
Moved From into the fields block as a normal sender row, leaving the header to
title, Cc/Bcc, and minimize. The sender select hugs its account label, the
editor focus frame is softer, the plain-text editor has a placeholder, the
Rich/Plain switch exposes `aria-pressed` inside a labelled group, and Send
documents Ctrl/Cmd+Enter.

## [2026-12-04] fix | Cap compose width and mirror draft status in the dot
Compose content lives in a centered 1040px sheet, so fields, subject, toolbar,
paper editor, and footer stay readable on fullscreen widths while the pane
background remains full-width. The footer status dot now pulses in the accent
while saving/syncing and turns danger red on a save failure instead of always
showing success green.

## [2026-12-04] feat | Tabbed preferences
Preferences is now a 760×640 dialog with a section rail (horizontal on narrow
widths) and one scrollable panel at a time: Appearance, Reading, Sending,
Remote content, Notifications. Tabs use roving tabindex, arrow/Home/End keys,
and a responsive `aria-orientation`. The focus trap now ignores controls inside
hidden panels so Tab cannot escape the dialog.

## [2026-12-04] feat | Command palette polish
The palette search is a bordered field with a magnifier and larger type;
option titles highlight the typed match, the active row carries an accent bar
and tint, and the selected option scrolls into view as you move. Options expose
the plain title as their accessible name; the footer hints ↑↓/Enter/Esc.

## [2026-12-04] fix | Valid listbox structure for the command palette
Palette groups are now `role="group"` blocks labelled by their visible heading,
and the no-results message sits outside the listbox; axe covers both the grouped
and empty palette. Option labels include the visible chord so the accessible
name still matches the rendered text.

## [2026-12-04] feat | Filterable shortcuts dialog
The keyboard-shortcuts sheet gains a focused filter field (autofocus via a
`data-autofocus` trap target), hides empty sections, and shows a no-results
state; the scrollable body is keyboard focusable for axe. Navigation and catalog
chords all match the filter, including formatted chord text.

## [2026-12-05] perf | Outbox point lookups and scoped retry
The IDLE wake probe and the send/replay double-delivery guard now use
`SELECT EXISTS` point lookups (`outbox_has_pending`, `outbox_entry_pending`)
instead of listing and JSON-parsing the whole queue each wake and each queued
send; terminal rows no longer count as pending. `account_statuses` now reads the
account id with `Store::account_db_id` and only upserts on a first sighting, so
the 5 s poll no longer rewrites `name`/`email` every tick; the command is async,
moving it off the main thread. `retry_outbox` now calls a new
`SyncEngine::replay_outbox_now`, which takes the per-account lock but skips the
full convergence sync, so the Outbox "Retry now" action flushes the queue
without rescanning every folder. Store tests assert the pending predicates
across add, retryable failure, terminal poison, reopen, and removal.

## [2026-12-05] perf | Composer draft digest and attachment debounce
`composerPayloadHash` hashes the saved payload field by field (two 32-bit FNV
accumulators) instead of `JSON.stringify`-ing it, so attachment base64 is never
duplicated into a second string retained as `lastSyncedHash`. Attachment bodies
are sampled by length/prefix/suffix rather than walked end to end, since they are
immutable once added and a multi-megabyte JS loop would jank the UI thread.
Remote draft sync coalesces over a 10 s idle when the draft carries attachments
(4 s otherwise), because each sync APPENDs the whole message and deletes the
previous copy.

## [2026-12-05] feat | Setup wizard polish and end-to-end coverage
The add-account wizard now shows setup artwork, restores focus on every step
(`data-autofocus` + keyed step transition), submits the configuration step from
the keyboard via the form's submit button, and offers Reconnect when the new
account lands in an error state. The email field carries browser autocomplete
hints and the outbox dialog is `aria-modal`. `e2e/add-account.spec.ts` drives the
whole flow in real Chromium against the stubbed bridge and asserts the recorded
`add_account` arguments; axe now scans both wizard steps (waiting out the step
fade, which otherwise makes axe sample blended text colors).

## [2026-12-05] fix | Cached-body probing and reduced-motion pulses
Opening a message now probes cached physical copies in order and stops at the
first hit instead of waiting for every source; the prefetch tests pin both the
continue-on-miss and stop-on-hit contracts. Explicit `data-motion="reduced"` now
also disables smooth scrolling and stops the composer/tab saving dots, which the
0.01 ms duration override previously left pulsing at frame rate.

## [2026-12-05] release | Prepare v0.8.0
Bumped `Cargo.toml`, `crates/origami-app/tauri.conf.json`, `ui/package.json`, and
`packaging/arch/PKGBUILD` to 0.8.0 and refreshed `Cargo.lock` and
`ui/package-lock.json`. The release carries the outbox point-lookup and scoped-retry
work, the composer draft digest/attachment debounce, cached-body probe, the read-only
account-status poll, setup-wizard polish, reduced-motion fixes, and the add-account
e2e/axe coverage recorded above.

## [2026-12-05] release | Published v0.8.0
Tag `v0.8.0` published at 2026-12-05T00:06:36Z from run
[47450407743](https://github.com/tea-LZL/origami/actions/runs/47450407743)
(`package_arch`, `package_windows`, and `publish` green; `rust`, `ui`, and `ui-e2e`
reported skipped on the tag ref, as designed). Assets: Arch package
`origami-0.8.0-8-x86_64.pkg.tar.zst` 9.6 MB (10,040,054 B) and unsigned NSIS installer
`Origami_0.8.0_x64-setup.exe` 7.7 MB (8,126,860 B), each with sha256. Release URL:
https://github.com/tea-LZL/origami/releases/tag/v0.8.0

## [2026-12-05] release | Prepare v0.8.1
Patch release for the release-gate and dependency work: `rust`/`ui`/`ui-e2e` now run
on master and tag pushes and gate `publish`; `dompurify` 3.5.1; `rusqlite` 0.43 with
bundled SQLite 3.54.1 (MSRV 1.89); refreshed `cookie`, `quinn`, `url`, and yanked
crates; the `chrono` unmaintained exception is documented in `deny.toml`. Version
surfaces and both lockfiles are at 0.8.1.

## [2026-12-05] release | Published v0.8.1
Tag `v0.8.1` published at 2026-12-05T10:17:16Z from run
[47507546333](https://github.com/tea-LZL/origami/actions/runs/47507546333). Unlike
v0.8.0, the tag run executed `rust`, `ui`, and `ui-e2e` and `publish` depended on
them: all jobs green. Assets: Arch package `origami-0.8.1-8-x86_64.pkg.tar.zst`
9.6 MB (10,078,096 B) and unsigned NSIS installer `Origami_0.8.1_x64-setup.exe`
7.8 MB (8,172,617 B), each with sha256.

## [2026-12-05] feat | Indexed search and optional full-history cache
Search now indexes subject/from/to at envelope upsert (schema v14 backfills existing
mailboxes), and free-text plus `from:`/`to:`/`subject:` filters compile to FTS prefix
queries. On a 38,977-message copy the v14 backfill took 2.0 s; a rare-term search on the
new plan measured 0.44 ms versus 20.8 ms for the old `LIKE`-OR scan. Preferences →
Reading gains “Keep messages available offline” (off by default): the UI drives
`prefetch_history` batches of 250 display messages across accounts, newest first, with
backoff; the display cache is left unbounded only while the preference is on, and the app
trims it at startup and after sync otherwise.

## [2026-12-05] release | Prepare v0.9.0
Minor release for indexed search (schema v14) and the opt-in full-history display cache.
The v14 migration backfills subject/from/to for existing mailboxes; measured ~2.0 s on
38,977 messages (1.3 s once most FTS rows already existed), and `Store::open` writes a
`db.sqlite3.bak-v13` backup first. Version surfaces and both lockfiles are at 0.9.0.

## [2026-12-05] release | Published v0.9.0
Tag `v0.9.0` published at 2026-12-05T11:54:30Z from run
[47515826860](https://github.com/tea-LZL/origami/actions/runs/47515826860); all jobs
green (`rust`, `ui`, `ui-e2e`, `package_arch`, `package_windows`, `publish`). Assets:
Arch package `origami-0.9.0-8-x86_64.pkg.tar.zst` 9.6 MB (10,100,984 B) and unsigned
NSIS installer `Origami_0.9.0_x64-setup.exe` 7.8 MB (8,191,722 B), each with sha256.

First launch migrates the local store to schema v14 (metadata backfill; measured ~2 s on
38,977 messages) and writes a fresh `db.sqlite3.bak-v13`. The stale accidental 12:10
backup was moved to `db.sqlite3.bak-v13.stale-20261205-1210` before release so the
migration cannot restore outdated data. Offline history caching is opt-in
(Preferences → Reading → “Keep messages available offline”), downloads display text but
not attachments, and is off by default. The release page carries both notes.

## [2026-12-05] feat | Message row context menu
Right-click (or Shift+F10 / Menu) on a message row opens quick actions: mark read/unread,
Archive, Junk, Trash. Bulk selection is respected when the row is selected; otherwise the
row is the target and an unrelated selection is cleared. The menu uses `role="menu"` with
focus/arrow/Escape handling and a viewport clamp. Hover/active rows now use `--fg` for
`.date`/`.subject`, fixing a 4.13:1 axe failure exposed by the menu's row hover. Covered by
component, ThreadList, Playwright, and axe tests.

## [2026-12-05] release | Prepare v0.9.1
Patch release for the message-row context menu and its AA contrast fix. No schema change:
the database stays at v14, so there is no migration or new backup on first launch. Version
surfaces and both lockfiles are at 0.9.1.

## [2026-12-05] release | Published v0.9.1
Tag `v0.9.1` published at 2026-12-05T15:24:22Z from run
[47534838657](https://github.com/tea-LZL/origami/actions/runs/47534838657); all jobs green
(`rust` including audit/deny, `ui`, `ui-e2e`, `package_arch`, `package_windows`, `publish`).
Assets: Arch package `origami-0.9.1-8-x86_64.pkg.tar.zst` 9.6 MB (10,095,893 B) and
unsigned NSIS installer `Origami_0.9.1_x64-setup.exe` 7.8 MB (8,191,982 B), each with
sha256.

No schema change: installed 0.9.1 kept v14 and the offline cache. The live cache is
38,910/38,980 messages (70 above the 8 MiB cap are skipped by design) and the local
database is ~2.3 GiB, so the offline-cache preference is the storage driver. The release
page notes the quick actions and the preserved cache.

## [2026-12-05] feat | Local rules and stable catalogue ordering
Schema v15 adds `rules` plus ordered arrival evaluation: rule-mode search conditions
(no body text), move/Junk/label/read/star actions through the offline outbox, a `stop`
flag, seven-day bulk window, and Preferences → Rules editor with a debounced preview.
Move rules delete the local source row and queue one `MoveMessages`; mark-read rules
suppress notifications through the final envelope. Tags now sort alphabetically instead
of by count; special folders keep a fixed role order and user folders use a
case-insensitive numeric collator. Verified by the core, store, and evaluator test suites, CLI/UI
type checks, 279 Vitest tests, the Vite build, and the new Playwright rules spec.

## [2026-12-05] fix | Harden rules against sync and tag noise
Rule filing can delete the newest source row, so folder checkpoints now advance from the
highest UID fetched in the pass (monotonic, reset only on UIDVALIDITY) instead of
`MAX(server_uid)` of surviving rows. Filing rules also persist a durable
`(rule_id, logical message key)` in `rule_applications`, so a destination copy inserted
after an outbox move is not re-filed; this closes the overlapping-move ping-pong loop.
Records prune after 180 days and are deleted with their rule. The tag catalog and rule
picker now hide server-managed keywords (`Junk`, `NonJunk`, `$Forwarded`, `$Phishing`,
`$MailFlagBit*`, `$MDNSent`) while keeping them matchable via `label:`; the live catalog
was otherwise entirely protocol noise. Added checkpoint, destination-reinsertion,
application-record, and protocol-keyword regression tests.

## [2026-12-05] release | Prepare v0.9.2
Rules release. Schema v15 adds `rules` and `rule_applications`; the first open of the
new build backs up the live v14 database as `db.sqlite3.bak-v14` before migrating.
Validated on a snapshot of the live 2.4 GiB database (38,975 messages, 38,975 FTS rows,
`quick_check` ok): first open 11.2 s including the backup, second 0.05 s. Version
surfaces are 0.9.2. The tag publishes the Arch package and unsigned Windows installer;
the Arch package is installed locally after publish.

## [2026-12-05] release | Published v0.9.2
Tag `v0.9.2` published at 2026-12-05T19:52:21Z from run
[47561188302](https://github.com/tea-LZL/origami/actions/runs/47561188302); every job
green (`rust`, `ui`, `ui-e2e`, `package_arch`, `package_windows`, `publish`). Assets:
Arch package `origami-0.9.2-8-x86_64.pkg.tar.zst` 9.7 MB (10,156,749 B) and unsigned
NSIS installer `Origami_0.9.2_x64-setup.exe` 7.9 MB (8,245,839 B), each with sha256.

Installed `origami 0.9.2-8`. First launch migrated the live database from v14 to v15
after writing `db.sqlite3.bak-v14` (2.4 GiB); message and FTS counts stayed at 38,975 and
`quick_check` is `ok`. Preferences shows 0.9.2 and the Rules tab; the tag catalog is now
empty because every keyword on this account was a server protocol marker.

## [2026-12-06] release | Prepare v0.9.3
UI release for rule authoring. A message's context menu now opens a prefilled rule
(sender name + `from:` condition), the Rules panel uses a compact New-rule button and
short copy, the seeded action defaults to a valid mark-read, and the broad-match warning
is one line. No schema change: v15 stays. Version surfaces are 0.9.3.

## [2026-12-06] release | Published v0.9.3
Tag `v0.9.3` published at 2026-12-06T12:41:41Z from run
[47649527430](https://github.com/tea-LZL/origami/actions/runs/47649527430); every job
green (`rust`, `ui`, `ui-e2e`, `package_arch`, `package_windows`, `publish`). Assets:
Arch package `origami-0.9.3-8-x86_64.pkg.tar.zst` 9.7 MB (10,157,212 B) and unsigned
NSIS installer `Origami_0.9.3_x64-setup.exe` 7.9 MB (8,243,145 B), each with sha256.

No schema change: the installed database stayed at v15 and no new backup was written.
Installed `origami 0.9.3-8`; Preferences reports 0.9.3 and the live Rules tab shows the
short copy, compact New-rule button, and seeded create-rule flow. `quick_check` remains
`ok`.

## [2026-12-07] feat | Right-click a folder to mark all of its mail read

Every sidebar folder with unread mail now opens a context menu with **Mark all as read**
(Other-role folders keep Subscribe/Rename/Delete; a read special-role folder opens no
menu). `mark_folder_read` resolves the logical folder's physical sources and sends one
mailbox-wide `STORE 1:* +FLAGS (\Seen)` per source, so server messages not yet cached
are read too. When the server call fails, `update_flags_batch_with_outbox` writes the
flag changes and every replay entry in one transaction and emits one outbox event. The
UI clears badges optimistically (honouring the unread-only filter), then refreshes
folder counts. No schema change. Verified with `svelte-check`, 279 Vitest tests, the
four Playwright sidebar specs, `cargo clippy -D warnings`, and new store and wire tests
for unseen-UID selection, the batched outbox, and the `1:*` STORE.

## [2026-12-08] fix | Context menus now open at the pointer

Folder and message context menus were positioned relative to the pane rather than the
window, landing one titlebar height (~40 px) below the pointer. `.pane-row` kept a filled
`surface-in` transform animation (`fill-mode: both`), and any transformed ancestor becomes
the containing block for `position: fixed` descendants. Replaced it with an opacity-only
`pane-in` fade so fixed menus anchor to the viewport. The sidebar Playwright spec now
asserts the menu's top-left is within 2 px of the right-click point.

## [2026-12-08] feat | Toggle the sidebar with Ctrl+B

Added a `toggle-sidebar` command to the shortcut catalog at `Ctrl`/`Cmd`+`B`, routed
through the same `toggleSidebar` store action as the titlebar button (persisting the
workspace preset). Ctrl chords stay blocked while a composer is open, so TipTap keeps
`Ctrl+B` for bold. Covered by the command-dispatch test and listed automatically in the
Keyboard shortcuts sheet.

## [2026-12-08] change | Flatten the reader and blend HTML mail into dark themes

Dropped the floating message sheet: header, body, and attachment footer now sit on the
app background with no card border, radius, or shadow. The header is compact — subject,
sender/address, a one-line `to:` summary with a details chevron, and the date at the right;
message actions are borderless icon buttons with hover fills. Plain-text bodies use the UI
font instead of monospace.

The email HTML keeps its own colors in every theme; an earlier same-day invert filter was
removed after it distorted brand colors (KFC red became purple). The sanitized email canvas
is transparent, so mail without its own body background blends into the app background. Verified by Vitest
(`messageHtml`, `MessageView`), `svelte-check`, the read-mail/context-menu/a11y Playwright
specs, and mock screenshots.

## [2026-12-08] fix | Scroll, hover, send undo, recipient suggestions, and forward cleanup

Removed `scroll-behavior: smooth` from `html`, made HTML-body wheel scrolls use
`behavior: "auto"`, and dropped the VirtualList row background transition so hover and
scrolling follow the pointer immediately. Recipient fields replace the native `<datalist>`
with a themed combobox/listbox (filtered correspondents, arrow/Enter selection, click),
matching the rest of the app. A held send now hides the composer immediately and shows a
countdown **Undo** pill beside Compose; undoing reopens the draft, and the countdown still
delivers on expiry. `lastNotice` toasts auto-dismiss after five seconds instead of waiting
for a click. Forwards strip presentational `<style>`/`<script>`/`<link>` nodes and hidden
preheader/preview elements before entering the composer, wrapping the original body in
`origami-forwarded-body` so newsletter scaffolding cannot become visible text.

## [2026-12-08] fix | Instant hover, immediate compose close, and a recency-ranked address book

Removed the last transition on message rows, the unified sidebar row, and tag rows, and
shortened the fast transition to 80 ms, so hover fills paint on the next frame. Send now
hides the composer on the click (not when SMTP returns); the tab stays hidden until the
send either succeeds or fails, and failures reopen the draft. The recipient address book
now ranks outgoing contacts first (`Correspondent.sent_count`, from Sent To fields), then
by newest message timestamp (`last_seen`), then frequency; sends merge their To/Cc/Bcc
recipients into the in-memory list immediately. The address-book scan runs in
`spawn_blocking` and is throttled to one refresh a minute. This fixes personal recipients such as
`tea@tealzl.com` being buried below 200 newsletter senders; the local database held the
sent copies, but the UI only loaded a frequency-capped list at startup.

Verified with the store correspondent recency test, the full 283-test Vitest suite,
`compose-send`/`read-mail` Playwright specs, and `cargo clippy`.

## [2026-12-08] fix | Email canvas blends with the app background

The sanitizer's end-of-body baseline forced `background-color:#fff !important`, which put
a white strip above dark-mode newsletters and overrode their dark body fills. The email
canvas now paints the active theme `--bg` (passed into the srcdoc), `body` and outer page
wrappers (`center`, outer tables, first div) are forced transparent, and dimension-less
blocked tracking pixels are dropped instead of painting white boxes. The outer selectors
outrank newsletter class rules such as `.email-bg{background-color:#292929 !important}`.
Verified by rendering the real GitHub Copilot newsletter in dark mode and sampling the
canvas pixels against `--bg`.

## [2026-12-10] feature | Empty Trash and rules run-now

Added an explicit **Empty Trash** action (command palette, guarded to the Trash
role) that expunges the mailbox server-side (`UID EXPUNGE 1:*` on UIDPLUS,
mailbox-wide `EXPUNGE` otherwise), drops the cached rows and display entries,
and queues an `EmptyMailbox` outbox op when the backend is unavailable. Rules
gained a **Run on existing mail** button backed by `run_rules_now`, which
evaluates every cached folder with `since: None` and stays idempotent for filing
rules through recorded rule applications. The same work also landed `\Answered`
and `$Forwarded` after send plus `$Junk`/`$NotJunk` on junk moves. Verified with
`cargo fmt`, `cargo clippy --workspace --all-targets -D warnings`, 112
origami-core tests, svelte-check, and the 293-test UI suite.

## [2026-12-10] feature | HTML reply quoting

Replies quoted `message.text` only, so HTML mail was flattened to an escaped
text block. `ui/src/lib/reply.ts` now reuses the forward sanitizer
(`buildHtmlBody`): the original HTML is quoted with scripts, styles, hidden
preheaders, and unresolved `cid:` images removed; inline images are fetched and
inlined as data URLs under the 5 MB cap; plain-text mail falls back to the
escaped text body. The reader shows a "Preparing reply…" state while parts
load. Verified with the new `reply.test.ts` unit tests, svelte-check, and the
299-test UI suite.

## [2026-12-10] feature | ManageSieve sync

Rules gained an opt-in **Sync to server** action backed by
`origami-core/src/sieve.rs`. The enabled rules are rendered into a ManageSieve
script named `origami` and uploaded/activated (pimalaya `io-managesieve`), with
connection defaults taken from the IMAP account (port 4190, STARTTLS) and an
optional `[accounts.<name>.sieve]` override block. The mapping is rule-atomic:
`from`/`to`/`subject`, bare terms, `is:` flags, `folder:INBOX`, move/junk,
label and flag actions, and `stop` map to `header :contains`, `hasflag`,
`fileinto` and `addflag`/`removeflag`; label/account/non-INBOX-folder/
attachment conditions are reported as skipped. Required extensions are checked
against the server's SIEVE capability list (and Junk's `$Junk`/`$NotJunk` now
sets the `imap4flags` requirement). If no rule maps, nothing is uploaded and the
existing script is left untouched (`uploaded: false`). Verified with eight
generator tests, `cargo clippy --workspace`, 121 core + 31 app tests,
svelte-check, and the 299-test UI suite.

## [2026-12-10] feature | Forward as attachment

Added a second forward mode that attaches the original raw message as
`message/rfc822` (`<subject>.eml`) instead of inlining it. `get_message_raw`
returns the base64 raw body from the local blob or calls `ensure_body` once;
the composer opens with an empty body and the same `$Forwarded` origin marker.
Exposed as Shift+F, a palette command, and a single-message context-menu item.
Also added the ManageSieve dependency row to the protocol-dependencies entity
(io-managesieve 0.6 / io-sasl 0.3 with pimalaya-stream 0.4 alongside 0.1).
Verified with the new composer/context-menu/command tests and the full UI suite.

## [2026-12-10] feature | Adopt server drafts into the composer

Drafts created on the server (another client or install) now resume in
Origami. `adopt_server_draft` parses the raw draft, maps To/Cc/Bcc, subject,
HTML or plain body, threading, and non-inline attachments into a composer
snapshot, and links the row to its remote UID; a new `draft_by_remote` lookup
makes re-adoption return the same local row/tab. The reader shows **Edit draft**
for Drafts/`\Draft` messages, backed by a palette command. Deleting a draft
message from the Drafts folder now clears its linked local composer row (an open
tab re-saves itself). Verified with a MIME adoption test, composer adoption
tests, the Edit-draft command/button tests, and the full suites.

## [2026-12-10] feature | Reconcile server-side draft deletion

Linked composer drafts now track the hash of the snapshot last uploaded
(`drafts.remote_hash`, schema v16). After every Drafts mailbox sync,
`reconcile_remote_drafts` drops rows whose server draft vanished when their
snapshot still matches that hash, and detaches locally edited rows from the
dead remote so the next composer sync uploads them as a new draft instead of
losing work. Adoption and `sync_composer_draft` record the hash; the explicit
app-side draft deletion path still removes the row immediately. Verified with a
store reconciliation test (clean orphan deleted, dirty orphan detached, present
UID untouched) plus the full Rust/UI suites.

## [2026-12-10] fix | Draft reconciliation race hardening

Reconciliation now runs inside the delta sync's vanished loop for one confirmed
UID at a time (`reconcile_vanished_draft`) instead of diffing the whole local
UID set, so a concurrently uploaded draft that is not fetched yet can never be
mistaken for a deleted one. `sync_composer_draft` sets the new remote mapping
before deleting the old UID, making a concurrent expunge sync see the row
pointing at the new copy. `remote_hash` is also present in the drafts CREATE
TABLE, and a v15-to-v16 migration test drops/re-adds the column to prove the
guarded ALTER reaches upgraded databases.

## [2026-12-10] fix | Detach drafts on UIDVALIDITY reset

A Drafts UIDVALIDITY change renumbers UIDs, and the delta vanished loop (the
only reconciliation path) is skipped on FullResync. A later composer sync could
therefore delete a stale UID that now names a different message. The FullResync
arm now calls `detach_remote_drafts` for the mailbox before clearing and
refetching: linked rows keep their local snapshots and lose
account/mailbox/UID/hash, so the next composer sync appends fresh copies. Store
test covers detaching only the targeted mailbox's links and keeping the local
rows.

## [2026-12-10] fix | Close the draft UIDVALIDITY window

Draft mappings now persist the mailbox UIDVALIDITY generation
(`drafts.remote_uid_validity`, schema v17). `sync_composer_draft` records the
generation returned by `SELECT` for the new Drafts copy, and both the upload's
old-copy deletion and `delete_composer_draft`'s discard delete verify the
recorded generation against the server before issuing any UID delete. A NULL or
stale generation skips the delete, so an autosave that runs before a Drafts
folder sync observes a UIDVALIDITY reset can no longer expunge an unrelated
message. The FullResync detach remains as the bulk safety net. Store round-trip,
detach, reconciliation and v15 migration tests updated; app guard unit test
added.

## [2026-12-10] fix | Review follow-up: draft safety, rendering, Sieve parity

Empty Trash now queues the captured snapshot as `DeleteMessages` instead of a
mailbox-wide `EmptyMailbox`, so an offline empty can never expunge mail trashed
later. Replies quote with remote images blocked and keep the skipped-part count
on the text fallback; adopted drafts inline `cid:` parts as data URLs and the
composer accepts base64 images. Email HTML derives its fallback text color from
the canvas luminance and no longer overrides authored wrapper backgrounds;
blocked-image removal is limited to provable 1x1 beacons. Sieve filing rules
emit `stop;`, scripts use CRLF, and only `STORE.SILENT` is used for mailbox-wide
flags. `run_rules_now` is inbox-first and reports distinct messages; the UID
EXPUNGE path now has a wire test.

## [2026-12-11] fix | Review follow-up: draft links, canvas contrast, compose parity

FullResync now keeps draft links whose stored UIDVALIDITY generation matches the
server and only detaches older/unknown generations, so drafts uploaded between a
reset and the folder sync are not duplicated. Schema v18 adds a partial unique
index on draft remote links; adoption returns the winning row if two entry points
race. Email HTML with an authored page background keeps an opaque sheet with a
dark fallback instead of inheriting the dark-theme canvas text; plain-only server
drafts are adopted as plain text, and cid parts are inlined regardless of
Content-Disposition (up to 5 MB). The held-send dock hides while composing and
announces the hold once, Empty Trash no longer refills pages during the undo
window and refreshes counts on failure, and failed mark-folder-read rolls back
search/unified views.

## [2026-12-13] change | Interface scale preference and tokens

Added `State.interfaceScale` (default 110, clamped 90–140, `applyInterfaceScale` →
root `--ui-scale`) alongside the existing font scale. `--control-*` and `--space-*`
in `ui/src/app.css` now multiply by `--ui-scale`; text stays on `--ui-font-scale`.
`ThreadList` row height composes both scales. Updated [[ui-state-and-rendering]]
(corrected row-height formula, new Interface scale section).

## [2026-12-11] release | Prepare v0.10.0

Feature and schema minor bump: schema v15 -> v18 (draft remote hash, draft
UIDVALIDITY generation, unique remote links). Migration tested on a consistent
copy of the live 2.4 GB profile: 39,079 messages and 39,079 FTS rows preserved,
`quick_check` ok, first open migrated in 12.4 s and wrote
`db.sqlite3.bak-v15`; second run 0.06 s. Version surfaces are 0.10.0.

## [2026-12-11] release | Published v0.10.0
Tag `v0.10.0` published at 2026-12-11T18:00:09Z from run
[48840198256](https://github.com/tea-LZL/origami/actions/runs/48840198256); every job
green (`rust`, `ui`, `ui-e2e`, `package_arch`, `package_windows`, `publish`). The first
tag attempt failed the new RustSec `serde_json` advisories; the lockfile was refreshed
(serde_json 1.0.157, serde 1.0.230, rustix 1.1.6, event-listener 5.4.2) and the tag
moved before publish. Assets: Arch package `origami-0.10.0-8-x86_64.pkg.tar.zst` 9.97 MB
(10,453,822 B) and unsigned NSIS installer `Origami_0.10.0_x64-setup.exe` 8.10 MB
(8,491,709 B), each with sha256.

Schema **v15 → v18** (draft remote hash, draft UIDVALIDITY generation, unique remote
links). Migration tested on a consistent copy of the live 2.4 GB profile: 39,079
messages and 39,079 FTS rows preserved, `quick_check` ok, first open migrated in 12.4 s
and wrote `db.sqlite3.bak-v15`; second run 0.06 s. The release body carries the feature
list, schema/backup note, and both asset sizes.
