# Proton Settings & Accounts Integration Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the ad-hoc Origami settings drawer and sidebar account `<select>` with Proton Mail's settings structure (quick-settings drawer, no "All settings" / "Get the Proton Mail apps" buttons) and a real multi-account manager with sync status, add/edit/remove, and a custom identity image for the "All accounts" view.

**Architecture:** Three seams already exist and are reused: (1) the adapter's fetch interceptor (`origami/adapter.ts`) answers Proton settings APIs — it gains a localStorage-backed preferences store so Proton's own settings components persist and re-render; (2) drawer panels in `origami/panels/` are rebuilt in Proton's quick-settings layout (`DefaultQuickSettings.tsx` pattern: section cards, rows, toggles); (3) the Rust core already implements account/folder/rule operations — tasks split the missing `*_impl` functions and add sidecar dispatch entries, following the established pattern in `commands.rs`.

**Tech Stack:** TypeScript/React (vendored Proton WebClients tree), Electron shell, Rust (`origami-app` commands + JSON-lines sidecar), localStorage prefs.

**Spec:** `docs/superpowers/specs/2026-12-22-proton-interface-lift-design.md` (Proton lift; this plan is its settings/accounts follow-up)

## Global Constraints

- No "All settings" button and no "Get the Proton Mail apps" button anywhere; the drawer **is** the settings surface (Proton's full-page settings route is deliberately not lifted).
- No Proton subscription, upsell, referral, VPN, Pass, Wallet, Drive, Calendar-server, or AI (Writing assistant) UI.
- Frontend preferences live in `localStorage` under `origami-pref-*` keys; account/folder/rule data lives only in the Rust core via sidecar commands. No new Rust dependencies.
- Every frontend change is mirrored into both trees (`/tmp/opencode/proton-webclients` build tree and `proton-webclients/` in-repo) and ends with a frontend rebuild + Electron e2e probe run.
- Scratch lift commits go to `/tmp/opencode/proton-webclients` branch `origami-lift` only; the Origami repo working tree stays uncommitted unless the user asks.
- The e2e driver never sends mail, never removes a real account, and cleans up any draft/folder it creates.

## Review Focus

1. **Stale redux-persist settings:** Proton persists parts of its store; a returning profile may show old density/layout despite adapter prefs. Expected: adapter-provided values win on load; test with a pre-seeded profile.
2. **Removing the filtered or last account:** removing the currently selected account must reset the filter to "All accounts"; removing the final account must be refused with an explanation, not an empty app.
3. **Add-account with bad credentials/hosts:** the core error must surface verbatim in the wizard and no half-created account may appear in the list afterwards.
4. **Oversized/corrupt identity image:** downscale to ≤128px, cap input size, and survive `localStorage` quota errors without breaking the app (fall back to initials).
5. **Theme sync flipping with composer open:** the editor iframe copies theme vars at init only; a mid-compose day/night flip must not corrupt the draft body or autosave.

---

## File Structure

- Modify: `applications/mail/src/app/origami/adapter.ts` — prefs store, settings GET/PUT routes, folder CRUD routes, theme day/night/sync resolution.
- Modify: `applications/mail/src/app/origami/panels/OrigamiSettingsPanel.tsx` — rebuilt as Proton quick-settings sections (Layout, Density, Composer, Theme, Shortcuts, Notifications, About).
- Create: `applications/mail/src/app/origami/panels/OrigamiAccountManagerPanel.tsx` — account list, statuses, add/edit/remove, identity image.
- Modify: `applications/mail/src/app/components/sidebar/MailSidebarList.tsx` — Proton-style account dropdown replaces the `<select>`.
- Modify: `crates/origami-app/src/commands.rs` — `*_impl` splits for `add_account`, `remove_account`, `update_account`, `get_account_settings`, `sync_now`, `retry_outbox`, folder CRUD, `list_rules`.
- Modify: `crates/origami-app/src/bin/origami-sidecar.rs` — dispatch entries for the above.
- Modify: `shell/e2e-driver.cjs` — probes per task.
- Modify (Phase 4): `applications/mail/src/app/origami/panels/OrigamiSecurityPanel.tsx` — absorbs Folders/Filters sections if drawer space requires it.

Phases are independently shippable: Phase 1 (Tasks 1–4) settings drawer on prefs plumbing; Phase 2 (Tasks 5–6) account dropdown + identity image on existing commands; Phase 3 (Tasks 7–9) Rust splits + manager actions + add wizard; Phase 4 (Tasks 10–11) folders/filters wiring; Phase 5 (Task 12) optional shell extras.

---

### Task 1: Adapter preferences plumbing

**Files:**
- Modify: `applications/mail/src/app/origami/adapter.ts` (settings routes ~line 1051, user-settings route)
- Test: `shell/e2e-driver.cjs` (prefs round-trip probe)

**Interfaces:**
- Consumes: existing fake `MailSettings`/`UserSettings` payloads (defaults must be preserved verbatim for unset keys, incl. `DraftMIMEType: 'text/html'`).
- Produces: `getOrigamiPref<T>(key, fallback)`, `setOrigamiPref(key, value)` backed by `localStorage` key `origami-pref-<key>`; GET `mail/v4/settings/mail` merges stored `mailSettings` over defaults; PUT on the same path merges the request body into stored prefs and returns `{}`; GET user settings merges stored `userSettings` (incl. `UiDensity`, `Theme`).

- [ ] **Step 1: Write the failing probe** — driver: `fetch('/api/mail/v4/settings/mail', {method:'PUT', body: JSON.stringify({Shortcuts:0})})`, then GET and record `MailSettings.Shortcuts`; restore `Shortcuts:1` afterwards. Expected before: `1` (PUT unhandled).
- [ ] **Step 2: Implement prefs store + GET merge + PUT handlers** for `mail/v4/settings/mail` and the user-settings route. Unknown PUT fields are stored whole (Proton sends partial updates).
- [ ] **Step 3: Run e2e** — probe shows `0` after PUT, defaults intact for other keys.
- [ ] **Step 4: Commit** (scratch repo): `Origami lift: localStorage-backed settings prefs in adapter (mail/user settings GET merge + PUT persist)`.

### Task 2: Quick-settings drawer restructure

**Files:**
- Modify: `applications/mail/src/app/origami/panels/OrigamiSettingsPanel.tsx`
- Reference: `packages/components/components/drawer/views/quickSettings/DefaultQuickSettings.tsx`, `QuickSettingsSectionRow.tsx`

**Interfaces:**
- Consumes: Task 1 prefs via direct `fetch` PUTs (same seam Proton components use) or `origamiInvoke` for Origami-only settings (notifications, unchanged).
- Produces: drawer sections in Proton order — Layout, Density, Composer, Theme (Task 3), Keyboard shortcuts, Notifications (existing form, restyled into a section card), About. Deliberately absent: All settings button, Get-apps button, Writing assistant, Beta Access, Email categories, storage banner.

- [ ] **Step 1: Write the failing probe** — assert settings drawer text contains `Layout`, `Density`, `Composer`, `Keyboard shortcuts`; assert it does **not** contain `All settings` or `Get the Proton Mail apps`.
- [ ] **Step 2: Rebuild panel** with Proton section/row classes (`button`, `field-*` patterns already used in this file); Layout = select `Column`/`List` writing `ViewLayout`, Density = select writing user-settings density field (exact key confirmed against Proton's settings API shape during implementation), Composer = select writing `ComposerMode`, Shortcuts = toggle writing `Shortcuts`.
- [ ] **Step 3: Run e2e** — probe passes; notifications save still round-trips (`get/update_notification_settings`).
- [ ] **Step 4: Commit**: `Origami lift: settings drawer rebuilt as Proton quick-settings sections (no All settings / apps buttons)`.

### Task 3: Theme Day/Night + Sync with system

**Files:**
- Modify: `origami/adapter.ts` (`applyOrigamiTheme`, theme resolution), `OrigamiSettingsPanel.tsx`
- Reference: `packages/components/containers/themes/ThemesSection.tsx`

**Interfaces:**
- Consumes: `ORIGAMI_THEMES`, `PROTON_THEMES` (existing), `localStorage` keys `origami-theme` (legacy single value), `origami-theme-day`, `origami-theme-night`, `origami-theme-sync` (`'1'`/`'0'`).
- Produces: `resolveOrigamiTheme(): string` — if sync on: day theme when `matchMedia('(prefers-color-scheme: light)')` matches else night theme; if sync off: night/day per current `origami-theme` selection semantics preserved for backwards compat (existing single-select value migrates into the matching day/night slot on first run). Theme section UI: Sync toggle, Day theme select (Paper, Proton Snow/Classic/Duotone/Legacy/Contrast Light), Night theme select (Midnight, Ember, Cyberpunk, Synthwave, Proton Carbon/Monokai/Contrast Dark). Changing Day/Night writes its slot and re-applies via `applyOrigamiTheme(resolveOrigamiTheme())`; a `matchMedia` change listener re-applies while sync is on.

- [ ] **Step 1: Write the failing probe** — set night slot to `proton-carbon`, sync off → computed `--background-norm` is `#16141c`; set sync on → computed bg equals the day or night slot per the test machine's `matchMedia` result (probe records `matchMedia('(prefers-color-scheme: dark)').matches` alongside); with the composer open and text typed, flip sync off→on and assert the editor iframe still contains the typed text (draft body uncorrupted).
- [ ] **Step 2: Implement resolution + section UI.**
- [ ] **Step 3: Run e2e** — probe passes; previous single-select behaviour (Midnight probe) still passes with sync off.
- [ ] **Step 4: Commit**: `Origami lift: Proton-style Day/Night theme selects with Sync with system`.

### Task 4: Layout/Density/Composer/Shortcuts actually take effect

**Files:**
- Modify: `origami/adapter.ts` (side effects on prefs write)
- Test: `shell/e2e-driver.cjs` (effect probes)

**Interfaces:**
- Consumes: Task 1 prefs, Task 2 controls.
- Produces: verified effects — Density compact toggles the Proton wrapper's density class (probe: row height of first list item decreases, or wrapper class contains `ui-prominent`); Layout `List` changes mailbox layout class (probe: settings-text-independent DOM class recorded before/after); Shortcuts off disables Proton hotkey handling (probe: dispatching the Proton compose hotkey does not open a composer); Composer mode surfaced to Proton composer defaults (probe records settings value round-trip only — visual parity is manual).

- [ ] **Step 1: Write failing probes** for density class + layout class + shortcuts-off.
- [ ] **Step 2: Wire side effects.** Density/layout are normally applied by Proton's ThemeProvider from settings models — if the adapter's GET values alone don't move the DOM (redux-persist caching), apply the wrapper class directly in the prefs-write path and on adapter install from stored prefs.
- [ ] **Step 3: Run e2e** — all three probes pass.
- [ ] **Step 4: Commit**: `Origami lift: Layout/Density/Shortcuts prefs take effect (density + layout classes, hotkey gate)`.

### Task 5: Proton-style account dropdown

**Files:**
- Modify: `applications/mail/src/app/components/sidebar/MailSidebarList.tsx` (replace `<select>` from the account-filter change)
- Test: `shell/e2e-driver.cjs` (dropdown probe replacing the select probe)

**Interfaces:**
- Consumes: `setOrigamiAccountFilter`, `reset`, counts thunks (existing handler logic unchanged), `list_accounts`, `account_statuses` (existing sidecar commands).
- Produces: dropdown trigger (avatar/initials or Task 6 image, label = selected account email or `All accounts`, chevron); menu listing `All accounts` + each account (name, email, sync-status dot: ok/syncing/error colors from `account_statuses`), footer entries `Add account…` and `Manage accounts…` opening the Task 7 panel. Selecting an entry calls the existing filter handler verbatim.

- [ ] **Step 1: Write the failing probe** — click trigger (`aria-label="Account"` on the button), assert menu contains each account email and `Add account`; click second account, assert list refetches (existing account-filtered screenshot flow).
- [ ] **Step 2: Implement dropdown** with Proton menu classes; close on outside click/Escape.
- [ ] **Step 3: Run e2e** — probe passes; `All accounts` restores unfiltered list.
- [ ] **Step 4: Commit**: `Origami lift: Proton-style account dropdown replaces sidebar select (status dots, add/manage entries)`.

### Task 6: Custom identity image (All accounts + per-account)

**Files:**
- Modify: `MailSidebarList.tsx` (trigger avatar), `OrigamiAccountManagerPanel.tsx` (upload affordance; depends on Task 7 file existing — if sequenced before Task 7, place upload in the dropdown menu footer)
- Test: `shell/e2e-driver.cjs` (image probe)

**Interfaces:**
- Consumes: `<input type="file" accept="image/*">` in-page; canvas downscale to 128×128 JPEG.
- Produces: `saveIdentityImage(scope: string, dataUrl: string)` / `getIdentityImage(scope)` in adapter, `localStorage` key `origami-identity-image-<dbId|'all'>`; trigger shows image when set (scope = selected filter, `all` when unfiltered), initials fallback otherwise; `Remove image` action clears the key. Input >2 MB or non-image rejected with inline error text.

- [ ] **Step 1: Write the failing probe** — set a 1×1 PNG `File` via `DataTransfer` on the hidden input, assert trigger `<img>` appears and `localStorage` key exists; remove it, assert initials return.
- [ ] **Step 2: Implement** downscale + storage + trigger rendering.
- [ ] **Step 3: Run e2e** — probe passes.
- [ ] **Step 4: Commit**: `Origami lift: custom identity image for All accounts / per-account (upload, downscale, initials fallback)`.

### Task 7: Account manager panel (list + status)

**Files:**
- Create: `applications/mail/src/app/origami/panels/OrigamiAccountManagerPanel.tsx`
- Modify: `PrivateLayout.tsx` wiring (gear/menu entry point — reuse settings drawer app with a section switch, or its own drawer app following the contacts/calendar pattern), `DrawerApp.tsx` if a new app id is added.

**Interfaces:**
- Consumes: `list_accounts`, `account_statuses` (existing), `origamiInvoke`.
- Produces: per-account card: initial/image, name, email, status line (`Online` / `Syncing…` / `Error: <msg>` + `Pending: n · Failed: m` from existing status shape), identity-image upload/remove (Task 6), and placeholder action buttons filled by Task 9.

- [ ] **Step 1: Write the failing probe** — open manager, assert one card per account with email and a status word.
- [ ] **Step 2: Implement panel** and wiring.
- [ ] **Step 3: Run e2e** — probe passes.
- [ ] **Step 4: Commit**: `Origami lift: account manager panel (accounts + sync status)`.

### Task 8: Rust `*_impl` splits + sidecar dispatch for account/folder/rule commands

**Files:**
- Modify: `crates/origami-app/src/commands.rs`, `crates/origami-app/src/bin/origami-sidecar.rs`
- Test: `cargo test -p origami-app`

**Interfaces:**
- Produces: `add_account_impl`, `remove_account_impl`, `update_account_impl`, `get_account_settings_impl`, `sync_now_impl`, `retry_outbox_impl`, `create_folder_impl`, `rename_folder_impl`, `delete_folder_impl`, `set_folder_subscribed_impl`, `list_rules_impl` — each `(&AppState, ...) -> CmdResult<...>` with the existing `#[tauri::command]` becoming a thin wrapper (established pattern, e.g. `list_accounts_impl`). Sidecar dispatch arms `"add_account"`, `"remove_account"`, `"update_account"`, `"get_account_settings"`, `"sync_now"`, `"retry_outbox"`, `"create_folder"`, `"rename_folder"`, `"delete_folder"`, `"set_folder_subscribed"`, `"list_rules"` with the same JSON arg names Tauri uses (camelCase).

- [ ] **Step 1: Write the failing check** — sidecar smoke: pipe `{"id":1,"cmd":"get_account_settings","args":{"account_id":"<real id>"}}`, expect `ok:true` (currently `unknown command`).
- [ ] **Step 2: Split impls + add dispatch arms.** No behaviour change in Tauri wrappers.
- [ ] **Step 3: Run** `cargo test -p origami-app` and the sidecar smoke. Expected: existing tests pass; smoke returns settings.
- [ ] **Step 4: Commit** (Origami repo only if user requests commits; otherwise leave in working tree and note it): `origami-app: split account/folder/rule command impls for sidecar`.

### Task 9: Manager actions — Sync now, Retry, Edit, Remove, Add wizard

**Files:**
- Modify: `OrigamiAccountManagerPanel.tsx`
- Test: `shell/e2e-driver.cjs` (safe probes), sidecar smoke script

**Interfaces:**
- Consumes: Task 8 commands; `provider_hints` (existing), `oauth_sign_in`/`oauth_client_id` (existing core; OAuth button shown only when hints indicate OAuth, wiring judged during implementation).
- Produces: per-account actions Sync now / Retry outbox (disabled unless failed ops > 0); Edit form (display name, IMAP host/port, SMTP host/port, username; password field blank = unchanged, semantics per `update_account`); Remove with confirm modal (refuses when it is the last account; clears adapter filter if it was selected); Add wizard: email → `provider_hints` prefill → name/username/password (+OAuth when offered) → `add_account`; core errors rendered verbatim under the form.

- [ ] **Step 1: Write failing probes** — (a) manager shows Sync now enabled per account; (b) Add wizard with bogus host/port completes with an error message and account count unchanged (real `list_accounts` count before/after).
- [ ] **Step 2: Implement actions + wizard.**
- [ ] **Step 3: Run e2e + `cargo test -p origami-app`** — probes pass; no e2e account added/removed.
- [ ] **Step 4: Commit**: `Origami lift: account manager actions (sync/retry/edit/remove) + add-account wizard`.

### Task 10: Folders management (settings section + sidebar CRUD)

**Files:**
- Modify: `OrigamiSettingsPanel.tsx` (Folders section) or `OrigamiSecurityPanel.tsx`, `origami/adapter.ts` (label/folder write routes)
- Test: `shell/e2e-driver.cjs` (folder CRUD probe)

**Interfaces:**
- Consumes: Task 8 folder commands.
- Produces: adapter routes for Proton folder mutations (`POST mail/v4/labels` with `Type:3`, rename/delete equivalents) mapped to `create_folder`/`rename_folder`/`delete_folder` so the sidebar `+`/edit affordances work; settings Folders section listing folders with rename, delete (confirm), subscribe toggle (`set_folder_subscribed`); counts/list refresh via the existing watcher. Labels section stays hidden (Origami has keywords, not labels).

- [ ] **Step 1: Write the failing probe** — via page `fetch` create folder `E2E Folder`, assert it appears in sidebar text and in `list_folders`; rename to `E2E Folder 2`; delete; assert gone.
- [ ] **Step 2: Implement routes + section.**
- [ ] **Step 3: Run e2e** — probe passes and cleans up after itself even on failure paths.
- [ ] **Step 4: Commit**: `Origami lift: folder CRUD wired (adapter label routes + settings Folders section)`.

### Task 11: Filters (rules) read-only list + Run now

**Files:**
- Modify: `OrigamiSettingsPanel.tsx` or `OrigamiSecurityPanel.tsx`, `origami/adapter.ts` if Proton filter routes are reused instead of direct invokes
- Test: `shell/e2e-driver.cjs`

**Interfaces:**
- Consumes: `list_rules_impl` (Task 8), `run_rules_now` (needs impl split + dispatch if not added in Task 8 — fold into Task 8 if trivial).
- Produces: Filters section listing rules (name + enabled state as stored), `Run now` button with result text. Full rule builder is explicitly deferred (needs conditions/actions editor parity with the Svelte UI).

- [ ] **Step 1: Write the failing probe** — section renders without error and shows rule count matching `list_rules` length.
- [ ] **Step 2: Implement section.**
- [ ] **Step 3: Run e2e** — probe passes.
- [ ] **Step 4: Commit**: `Origami lift: Filters section (rules list + run now) in settings`.

### Task 12 (optional, Phase 5): Shell extras

**Files:** `shell/main.cjs`, `shell/preload.cjs`, `OrigamiSettingsPanel.tsx` footer rows.

- Default mail app row: `xdg-mime default origami-shell.desktop x-scheme-handler/mailto` via packaged desktop file (builder `linux` desktop entry); row hidden in unpackaged dev runs.
- Clear web data: IPC `clearStorageData` for the `origami://` session storage.
- Download logs: expose sidecar/app log path and trigger a save dialog.
- Each row ships only with a working IPC counterpart; otherwise the row stays absent.

---

## Proton settings coverage matrix (full-page sections → disposition)

| Proton section (route) | Disposition |
|---|---|
| Desktop / get-the-apps | Hide (per user direction) |
| General → Layout, Density, Composer, Shortcuts | Integrate (Tasks 2, 4) |
| General → Email categories | Hide (no core categorization; revisit with categories feature) |
| General → Messages (page size, remote images, image proxy, confirm links) | Integrate remote-images + page-size via Task 1 prefs where Proton reader honours them; proxy/confirm deferred |
| General → Composing (signatures, auto-save contacts) | Investigate core signature support first; signature per account lands in account Edit (Task 9) if core field exists, else localStorage signature appended by adapter at draft-save time |
| Privacy (trackers) | Hide tracker controls; remote-image blocking covered above |
| Identity & addresses (display name, signatures, pmme/alias addresses) | Display name → account Edit; Proton-address sections hide |
| Folders | Integrate (Task 10); Labels hide |
| Filters | List + Run now (Task 11); builder deferred |
| Auto-reply / forwarding | Hide unless core vacation/forward support is confirmed during Task 11 scoping |
| Domain names, Encryption keys, IMAP/SMTP tokens, Backup | Hide (Proton/Bridge-specific); server settings live in account Edit |
| Account settings (notifications) | Integrate (existing core settings, Task 2 restyle) |
| Account settings (password, 2FA, sessions, recovery, dashboard, plans) | Hide (provider-managed / Proton billing) |
| Organization / members / apps | Hide entirely |

## Execution order & verification

Phases land in order 1 → 2 → 3 → 4 (5 optional). Each task ends with: frontend rebuild (`shell/build-frontend.sh`), `proton-dist` restage, Electron e2e run with the new probe green and all previous probes still green, test-draft/folder cleanup, scratch commit. Rust tasks additionally run `cargo test -p origami-app`. Final acceptance per phase is the user's smoke test on workspace 9.
