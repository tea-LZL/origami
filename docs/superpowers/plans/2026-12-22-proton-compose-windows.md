# Proton Compose Windows Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace compose pane + tab strip with per-draft docked windows (Proton model): tiled open windows, individual minimized title bars flush to the bottom edge, fullscreen expand, no strip, no scrollbar.

**Architecture:** Per-session window state (minimized/expanded/focused) in the store; App renders one window per composer session in a bottom-docked row; ComposePane gains window chrome header; ComposeTabs deleted. TipTap editors stay mounted per session.

**Tech Stack:** Svelte 5 runes, TypeScript, CSS tokens, Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-22-proton-compose-windows-design.md`

## Global Constraints

- No commits; manual WebKitGTK pass is acceptance gate.
- Draft/send/undo-send/discard semantics unchanged; UI provider-neutral.
- Reduced motion disables all window transitions.
- From ui/: `bun run check`, `bun run test`, `bun run build`, `bun run test:e2e`, `bun run check:contrast` (preview manually on 4173, npm absent).

## Review Focus

1. Two+ drafts open: both editors preserved, clicking one focuses it, typing goes to the focused one only.
2. Minimize active window with others open: focus moves sensibly, Escape still closes/minimizes correctly, nothing loses draft text.
3. Many drafts (5+): no horizontal overflow/scrollbar, oldest auto-minimise, every header reachable by click and keyboard.
4. Expand with other windows open: fullscreen window hides others; restore returns to exact prior tile.
5. Held-send (undo window) while its composer window is minimized/expanded: Undo pill never occluded, composers of sending sessions handled as today.

---

### Task 1: Per-session window state in store

**Files:**
- Modify: `ui/src/lib/stores.svelte.ts`, `ui/src/lib/api.ts` if session type is mirrored there
- Test: `ui/src/lib/stores.compose*.test.ts` (existing compose/session tests)

**Interfaces:**
- Produces: per-session `minimized: boolean` (and `expanded` if not global state today — migrate compose maximize to per-session), `activateComposer(id)` un-minimizes + focuses, minimize only affects target/active session, close/discard unchanged. Existing exports (`openComposer`, `minimizeComposer`, `activateComposer`, `requestDiscardComposer`, `sendComposer`) keep working for current callers; adjust callers if signatures change.

- [ ] **Step 1:** Failing tests: minimizing session A leaves B open and active-able; minimizing active moves focus to next open session or none; expanded is per-session.
- [ ] **Step 2:** Implement state + transitions (newly opened composer is visible + focused, others unchanged).
- [ ] **Step 3:** Run focused store tests + check.

### Task 2: Window rendering (replace pane + strip)

**Files:**
- Modify: `ui/src/App.svelte` (windows dock layout), `ui/src/lib/ComposePane.svelte` (window chrome header)
- Delete: `ui/src/lib/ComposeTabs.svelte` (+ its tests/stub mocks referencing it)
- Test: `ui/e2e/compose-send.spec.ts`

**Interfaces:**
- Consumes: Task 1 session window state, existing ComposePane props (maximized/ontogglemaximize, open/onclosed motion behavior per window).
- Produces: fixed bottom dock (flush bottom, right-aligned, gap 8–12px, overflow hidden): one window div per session — header always, body when not minimized and not hidden behind an expanded window; inactive open windows dimmed (~0.55 opacity; clicking focuses first); expanded window fixed inset under the titlebar covering the dock.

- [ ] **Step 1:** Failing e2e: open two drafts -> two window headers visible side by side at bottom; minimize one -> its header bar remains docked flush bottom with title + icons, other window open; expand one -> fills content area; close via header X asks discard confirmation as today.
- [ ] **Step 2:** Implement dock + per-session windows; header shows grip dots (decorative), title (`subject || first recipient || "New message"`), minimize, expand/restore, close buttons with aria-labels; clicking header/body activates.
- [ ] **Step 3:** Auto-minimise oldest open windows when total dock width would exceed viewport (keep focused/newest open), no scrollbar anywhere in dock.
- [ ] **Step 4:** Delete `ComposeTabs` and update/replace its unit + e2e coverage (tab indicator tests removed or converted to window focus tests).
- [ ] **Step 5:** Run `compose-send` e2e + check + unit.

### Task 3: Behavior parity and verification

**Files:**
- Modify: `ui/src/App.svelte` (Escape/N/FAB/dock offsets with windows), `ui/e2e/compose-send.spec.ts`, `ui/e2e/motion.spec.ts`
- Record: `docs/superpowers/specs/2026-12-22-proton-compose-windows-design.md`

- [ ] **Step 1:** Parity: Escape minimizes active window; `N` opens new; held-send Undo pill never occluded by dock (offset above dock by measured dock height, now per dock height); minimized windows' headers remain keyboard-tab reachable in order.
- [ ] **Step 2:** Motion: window open/minimize/expand transitions transform/opacity ~140ms; reduced-motion assertions in `motion.spec` for new transitions.
- [ ] **Step 3:** Screenshots (2560 cyberpunk): one open, two open (one dimmed), one minimized + one open, many minimized, expanded fullscreen. Save to `/tmp/opencode/proton-windows/`.
- [ ] **Step 4:** Full gates: `bun run check`, `bun run test`, `bun run build`, `bun run test:e2e`, `bun run check:contrast`; record counts + manual checklist in spec.
