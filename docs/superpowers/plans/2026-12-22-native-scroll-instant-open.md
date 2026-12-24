# Native Scroll and Instant Open Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove per-frame JS from list scrolling and serialized IPC + iframe recreation from message opening, matching Proton/Tuta architecture inside Tauri/WebKitGTK.

**Architecture:** Paginated native-scroll list (no VirtualList state), one-hop Rust open with LRU warmed by prefetch, targeted patches with incremental thread counts, and a persistent reused iframe document for mail bodies. Electron is a gated fallback only.

**Tech Stack:** Rust (origami-core/app), Tauri 2, Svelte 5 runes, TypeScript, Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-22-native-scroll-instant-open-design.md`

## Global Constraints

- No commits; manual WebKitGTK pass is the acceptance gate.
- No protocol/sync semantics changes; UI provider-neutral.
- Reduced motion and contrast gates keep working.
- From ui/: bun run check/test/test:e2e/check:contrast. Rust: cargo test (origami-app may not link without webkit2gtk in some envs - type-check + core tests minimum).

## Review Focus

1. 10k-row folder: native rendering of loaded pages stays smooth; dropping oldest page never jumps scroll position visibly.
2. Keyboard-only triage (j/k/arrows/Home/End/PgUp/PgDn) across page boundaries with focus visibility.
3. Open a message whose body exists only on server: one hop, header instant, body streams, no stale actions.
4. Hover/star/checkbox/pulse/thread-expand still work identically on native rows.
5. Hostile HTML body in reused iframe: sandbox/CSP isolation identical to today, no listener duplication after many switches.

---

### Task 1: Native-scroll paginated list

**Files:**
- Modify: `ui/src/lib/ThreadList.svelte`, `ui/src/lib/VirtualList.svelte` (retire or repurpose), `ui/src/lib/stores.svelte.ts` (scroll snapshot helpers)
- Test: `ui/e2e/read-mail.spec.ts`, `ui/e2e/keyboard.spec.ts`, existing ThreadList/VirtualList unit tests

**Interfaces:**
- Consumes: existing `envelopes`, `loadMoreEnvelopes`, keyboard handlers, folder-view scroll snapshot/restore.
- Produces: plain row rendering with content-visibility:auto; sentinel IntersectionObserver load-more; page-drop scroll adjustment on load only.

- [ ] **Step 1:** Failing e2e: scroll the list programmatically through a 200-row fixture with zero scroll-event JS state updates (assert no scrollTop state churn - e.g. rows render without VirtualList and j/k + PgDn move selection across the loaded set).
- [ ] **Step 2:** Replace VirtualList windowing in ThreadList with native rendering of loaded envelopes (content-visibility + contain-intrinsic-size per row), sentinel load-more, cap rendered rows (~600) dropping oldest page with one-time scrollTop adjustment.
- [ ] **Step 3:** Keyboard: j/k/arrows/Home/End/PgUp/PgDn move focus/selection with scrollIntoView nearest; restore scroll on folder switch/back from reader via existing snapshot (scrollTop set once on restore, not per frame).
- [ ] **Step 4:** Run e2e keyboard/read-mail + unit suites and check.

### Task 2: One-hop open and LRU-warming prefetch (Rust)

**Files:**
- Modify: `crates/origami-app/src/commands.rs`, `crates/origami-app/src/state.rs` (prefetch worker), `crates/origami-core/src/prefetch_queue.rs` if needed
- Modify: `ui/src/lib/api.ts`, `ui/src/lib/stores.svelte.ts` (selectEnvelope)
- Test: Rust unit tests in origami-app/core; `ui/src/lib/stores.selection.test.ts`

**Interfaces:**
- Produces: `get_message_any(sources: Vec<(mailbox_id, server_uid)>) -> Option<MessageDto>` semantics (name flexible) resolving LRU -> SQLite -> network in Rust; prefetch worker inserts into DisplayLru.

- [ ] **Step 1:** Failing tests: prefetched message then opened hits LRU (Rust test around prefetch worker/display cache); UI select calls the single-hop API once (mock assertion replaces per-source loop expectations).
- [ ] **Step 2:** Implement server-side source resolution reusing existing fetch gates/blob paths; make prefetch_display_key insert parsed message into DisplayLru.
- [ ] **Step 3:** UI selectEnvelope uses one invoke; keep request-id/stale guards and retention behavior identical.
- [ ] **Step 4:** Run cargo tests + clippy, bun check/test.

### Task 3: Targeted patches and incremental thread counts

**Files:**
- Modify: `ui/src/lib/stores.svelte.ts` (hasAttachment patch, markSeen already targeted), `ui/src/lib/ThreadList.svelte` (threadCounts)
- Test: `ui/src/lib/stores.selection.test.ts`, `ui/src/lib/ThreadList.test.ts`

**Interfaces:**
- Consumes: patchEnvelope from Task 4 of instant-UI workstream.
- Produces: threadCounts maintained incrementally (cache by envelope id, invalidated per folder), no full scan on open/mark-read.

- [ ] **Step 1:** Failing test: opening a message does not replace envelopes array identity for unchanged rows and threadCounts stay correct after flag changes.
- [ ] **Step 2:** hasAttachment via patchEnvelope; threadCounts incremental cache.
- [ ] **Step 3:** Run unit suites + check.

### Task 4: Reused iframe document body swap

**Files:**
- Modify: `ui/src/lib/MessageView.svelte`
- Test: `ui/e2e/read-mail.spec.ts`, `ui/e2e/a11y.spec.ts`

**Interfaces:**
- Consumes: sanitize cache (messageHtml.ts), existing bindEmailFrame listeners/ResizeObserver measurement.
- Produces: persistent iframe element; per-message body swap without recreating the iframe element or rebinding listeners; srcdoc only on first mount.

- [ ] **Step 1:** Failing e2e: open message A then B; assert same iframe element instance persists and B's content paints; hostile fixture (script/link) still inert.
- [ ] **Step 2:** Implement body replacement inside the existing iframe document (replace body HTML, re-run measure), bind listeners once per document, reset per-message state explicitly. Fall back to srcdoc remount if document access fails.
- [ ] **Step 3:** Run read-mail/a11y e2e + MessageView unit + check.

### Task 5: Measurement, gates, Electron decision record

**Files:**
- Record: `docs/superpowers/specs/2026-12-22-native-scroll-instant-open-design.md`

- [ ] **Step 1:** Report ?perf click-to-paint timings (cached/uncached) and scroll jank observations from Chromium automation; record counts.
- [ ] **Step 2:** Full gates: bun check/test/test:e2e/check:contrast, cargo test/clippy/fmt.
- [ ] **Step 3:** Record the Electron decision gate outcome criteria and the batched manual WebKitGTK checklist (wheel/drag/keyboard scroll feel, cached/uncached open latency, 10k folder, themes, reduced motion).
