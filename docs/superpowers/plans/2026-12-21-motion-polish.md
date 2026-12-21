# Motion Polish Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add restrained CSS motion to Origami's state-changing surfaces while preserving reduced-motion behavior.

**Architecture:** CSS-only transitions keyed off classes/attributes; no Svelte transition directives. `app.css` keeps the single reduced-motion switch.

**Tech Stack:** Svelte 5 runes, TypeScript, CSS custom properties, Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-21-motion-polish-design.md`

## Global Constraints

- No commits; manual checks are batched after all workstreams.
- The UI stays provider-neutral; no Rust changes.
- Reduced motion works through both `prefers-reduced-motion` and `data-motion`.
- WebKitGTK is the target renderer.
- From `ui/`: `bun run check`, `bun run test`, `bun run test:e2e`, `bun run check:contrast`.

## Review Focus

1. Reduced motion: every new animation is fully disabled, not merely shortened.
2. Minimize then reopen compose: draft text and tab state survive the animation.
3. Folder expand then collapse quickly: no stuck height or clipped rows.
4. Rapid tab switching: the indicator lands on the active tab, no pile-up.
5. Incoming mail while the list is scrolled: the pulse targets the inserted row, not a recycled one.

---

### Task 1: Compose pane open and minimize motion

**Files:**
- Modify: `ui/src/App.svelte`, `ui/src/lib/ComposePane.svelte`
- Test: `ui/e2e/compose-send.spec.ts` (existing behavior must stay green)

**Interfaces:**
- Keep `ComposePane` mounted while it animates out: `App.svelte` keeps rendering it when `activeComposer` is null but a `closing` flag is set, and clears the flag on `animationend`/timeout. No public store API change.

- [ ] **Step 1:** Add an `open` class bound to whether a composer is active, and CSS `transition: opacity 140ms, transform 140ms` with `transform: translateY(6px)` when closed. The minimized state must keep the component mounted for the 120 ms exit, then unmount.
- [ ] **Step 2:** Verify the draft survives minimize -> reopen by running `bun run test:e2e -- compose-send`.
- [ ] **Step 3:** Under reduced motion, assert the computed transition duration is 0 ms (extend `ui/e2e/motion.spec.ts`).

### Task 2: Sidebar folder expand/collapse motion

**Files:**
- Modify: `ui/src/lib/Sidebar.svelte`
- Test: `ui/e2e/sidebar.spec.ts` (existing behavior must stay green)

- [ ] **Step 1:** Wrap folder children in a container using the `display: grid; grid-template-rows: 0fr/1fr` technique with `overflow: hidden` and a 140 ms transition; keep the children mounted.
- [ ] **Step 2:** Verify expand/collapse still passes `bun run test:e2e -- sidebar`.
- [ ] **Step 3:** Confirm reduced motion zeroes the transition (CSS override already applies).

### Task 3: Compose tab indicator and incoming-mail pulse

**Files:**
- Modify: `ui/src/lib/ComposeTabs.svelte`, `ui/src/lib/ThreadList.svelte`
- Test: `ui/e2e/compose-send.spec.ts`, `ui/e2e/read-mail.spec.ts`

- [ ] **Step 1:** Slide a tab indicator using `transform: translateX` (120 ms) instead of restyling each tab.
- [ ] **Step 2:** When an envelope is inserted by `flushIncoming`, add a one-shot `pulse` class (600 ms accent background) to that row, removed on `animationend`.
- [ ] **Step 3:** Verify with the existing e2e specs and `bun run check`.

### Task 4: Motion verification and record

- [ ] **Step 1:** Extend `ui/e2e/motion.spec.ts` with an assertion that the new compose/folder transitions resolve to 0 ms under reduced motion.
- [ ] **Step 2:** Run `bun run check`, `bun run test`, `bun run test:e2e`, `bun run check:contrast` from `ui/`; record the counts in the spec.
- [ ] **Step 3:** Add the batched manual checks to the running list (compose minimize/reopen, folder expand/collapse, tab slide, new-mail pulse, all five themes, reduced motion).
