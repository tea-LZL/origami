# Gmail/Outlook Layout and Feel Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Bring Origami's structure and interaction closer to Gmail/Outlook while keeping its identity, with smooth short motion.

**Architecture:** All work is in the Svelte UI. Layout changes live in `App.svelte` and the pane components; the composer becomes a floating/sheet surface; narrow-width reading becomes a single-page flow with a back affordance. Motion stays CSS-only so `app.css` keeps the single reduced-motion switch.

**Tech Stack:** Svelte 5 runes, TypeScript, CSS custom properties, Vitest + Testing Library, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-21-layout-feel-design.md`

## Global Constraints

- No commits; manual checks are batched after all workstreams.
- The UI stays provider-neutral; no Rust changes.
- Reduced motion works through `prefers-reduced-motion` and `data-motion`.
- WebKitGTK is the target renderer; animate transform/opacity only.
- From `ui/`: `bun run check`, `bun run test`, `bun run test:e2e`, `bun run check:contrast`.
- Keep the 10k-message virtual list steady.

## Review Focus

1. Half-screen width: opening a message and going back restores the exact list scroll and selection, with nothing lost.
2. Compose minimize during sending or with unsaved text: nothing is lost, and reopening restores the same tab.
3. Rapid list navigation while the reader loads: the last selection wins and no stale body is shown.
4. Reduced motion: every new transition is disabled, not shortened.
5. Long folder at 10k rows: row hover and selection stay instant with the new row markup.

---

### Task 1: Floating composer (wide) and compose sheet (narrow)

**Files:**
- Modify: `ui/src/App.svelte`, `ui/src/lib/ComposeTabs.svelte`, `ui/src/lib/ComposePane.svelte`
- Test: `ui/e2e/compose-send.spec.ts`

**Interfaces:**
- No store API change: the composer keeps using `composerSessions`, `activeComposerId`, `openComposer`, `minimizeComposer`.
- The composer surface is positioned by CSS: floating bottom-right with a max width in wide layouts, full-height sheet below the narrow breakpoint.

- [ ] **Step 1:** Move the composer out of `.read-column` into an overlay layer that does not displace the reader. Wide: bottom-right panel, `width: min(560px, 46vw)`, rounded top corners, shadow. Narrow (`max-width: 760px`): fixed sheet covering the content area.
- [ ] **Step 2:** Tabs: the active composer expands; inactive ones show as compact headers (Gmail behavior); minimize collapses the whole surface to the tab bar.
- [ ] **Step 3:** Keep the entrance/exit motion from the motion workstream (transform/opacity, reduced-motion safe).
- [ ] **Step 4:** Run `bun run test:e2e -- compose-send` and `bun run check`.

### Task 2: Single-page reader at narrow widths

**Files:**
- Modify: `ui/src/App.svelte`, `ui/src/lib/MessageView.svelte`, `ui/src/lib/ThreadList.svelte`
- Test: `ui/e2e/read-mail.spec.ts`, `ui/e2e/keyboard.spec.ts`

**Interfaces:**
- `app.value.listCollapsed` keeps meaning "list hidden"; no new store field unless the current layout fields cannot express the narrow flow.

- [ ] **Step 1:** At narrow widths, selecting a message shows the reader full width and hides the list; add a visible back button in the reader header and make Escape do the same when no dialog/composer is open.
- [ ] **Step 2:** Restore the list's scroll position and selected row on back (the folder-view snapshot already records scroll).
- [ ] **Step 3:** Animate the reader in/out with transform only (translateX(8px) + opacity, 140 ms), disabled under reduced motion.
- [ ] **Step 4:** Run the two e2e specs and `bun run check`.

### Task 3: List toolbar and row hierarchy

**Files:**
- Modify: `ui/src/lib/ThreadList.svelte`, `ui/src/lib/VirtualList.svelte`
- Test: `ui/e2e/read-mail.spec.ts`, `ui/e2e/a11y.spec.ts`

**Interfaces:**
- Reuse existing store actions (`toggleEnvelopeSelection`, `selectAllMessages`, `setUnreadOnly`, `loadEnvelopes` or the current refresh action).

- [ ] **Step 1:** Add a toolbar above the list: select-all checkbox, refresh, unread-only toggle, overflow (existing bulk actions stay in their bar).
- [ ] **Step 2:** Row hierarchy: sender (bold when unread), subject, snippet, right-aligned date; hover reveals the checkbox and star; keep the existing context menu and `:active` feedback.
- [ ] **Step 3:** Keep row height and virtualization behavior; verify with the existing 10k-row budget if runnable.
- [ ] **Step 4:** Run `bun run test:e2e -- read-mail a11y` and `bun run check`.

### Task 4: Reader header and action bar

**Files:**
- Modify: `ui/src/lib/MessageView.svelte`
- Test: `ui/e2e/read-mail.spec.ts`, `ui/e2e/a11y.spec.ts`

- [ ] **Step 1:** One header bar: sender avatar/initial, sender name and address, recipients toggle, date, and reply/forward/archive/trash/star actions with the existing handlers and disabled guards.
- [ ] **Step 2:** Keep the details panel and the conversation nav; do not regress the stale-body guards.
- [ ] **Step 3:** Run the two e2e specs and `bun run check`.

### Task 5: Motion continuity and verification

**Files:**
- Modify: `ui/src/App.svelte`, `ui/src/lib/ComposePane.svelte`, `ui/e2e/motion.spec.ts`
- Record: `docs/superpowers/specs/2026-12-21-layout-feel-design.md`

- [ ] **Step 1:** Add the list <-> reader and composer open/minimize continuity transitions (transform/opacity only), with reduced-motion assertions for each new transition in `motion.spec.ts`.
- [ ] **Step 2:** Run `bun run check`, `bun run test`, `bun run test:e2e`, `bun run check:contrast`; record the counts in the spec.
- [ ] **Step 3:** Extend the batched manual checklist: half-screen reader back, floating composer over the reader, compose sheet at narrow width, tab switching, all five themes, reduced motion, 150% scale.
