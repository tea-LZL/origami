# Instant UI Pipeline Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make Origami's UI acknowledge a click immediately, keep the reader visually stable while a body loads, and stop unrelated work from competing with the interaction.

**Architecture:** All changes are in the Svelte 5 UI under `ui/`. Selection becomes idempotent; the reader header follows the selection while the previous body is retained for at most 400 ms; post-open chores move behind a paint boundary; large HTML sanitizes after the first paint; motion shortens to transform/opacity-only; the titlebar blur is removed; predictive prefetch is cancelled on pointerdown. No Rust changes.

**Tech Stack:** Svelte 5 runes, TypeScript, Vite, Vitest + Testing Library, Playwright, bun.

**Spec:** `docs/superpowers/specs/2026-12-20-instant-ui-pipeline-design.md`

## Global Constraints

- No commits: per AGENTS.md the working tree changes stay uncommitted unless the user asks.
- Manual checks are batched into one pass at the end (Task 12).
- The UI stays provider-neutral; no Rust/protocol logic enters the UI.
- Reduced motion must keep working through both `prefers-reduced-motion` and `data-motion`.
- WebKitGTK is the target renderer.
- Test commands run from `ui/`: `bun run check`, `bun run test`, `bun run test:e2e`, `bun run check:contrast`. `bun run test` is Vitest, not Bun's test runner.
- Do not touch unrelated dirty files.

## Review Focus

1. Rapid repeated selection (held j/k, double-click, fast row clicking): the last selection must win, with no stale body left dimmed, and Reply must always target the visible message.
2. A body fetch that fails: the old body must not stay dimmed forever; the error is shown and actions recover.
3. Huge HTML: never render unsanitized; a pending sanitize for a previous message must be discarded when the selection changes.
4. Slow IPC around the 400 ms retention boundary: exactly one old-body -> skeleton transition, no flicker.
5. Reduced motion at 150% interface scale: progress and press feedback remain visible with animations off, and the dimmed body stays legible in all five themes.

---

### Task 1: Idempotent message selection

**Files:**
- Modify: `ui/src/lib/stores.svelte.ts`
- Test: `ui/src/lib/stores.selection.test.ts` (create)

**Interfaces:**
- Consumes: existing `app`, `api.getCachedMessage`, `api.getMessage`.
- Produces:
  - `export type SelectOptions = { reload?: boolean }`
  - `export async function selectEnvelope(envelope: Envelope, options?: SelectOptions): Promise<void>`
  - `export function selectEnvelopeExclusive(envelope: Envelope, options?: SelectOptions): Promise<void>`

- [ ] **Step 1: Write the failing test** in `ui/src/lib/stores.selection.test.ts`. Reuse the `vi.mock("./api")` shape from `stores.markread.test.ts` (mock `getCachedMessage`, `getMessage`, `storeFlags`, `storeFlagsBatch`, `markFolderRead`, `listFolders`, `searchPage`, `searchCount`, `prefetchDisplay`, `onSyncEvent`). Helpers: `envelope(id)` with `flags: ["Seen"]`, `sources: [{ mailboxId: "folder-1", serverUid: 1 }]`; `message(id)` returning `{ envelope: envelope(id), html: "<p>body</p>", text: "body", attachments: [], parseWarnings: [], headers: {...} } as unknown as MessageDto`. In `beforeEach`, reset `cached`, `app.value.message = null`, `app.value.selectedEnvelope = null`, and `cached.mockResolvedValue(message("row-1"))`.

```ts
it("loads an already-selected envelope once", async () => {
  const row = envelope("row-1");
  await selectEnvelope(row);
  await selectEnvelope(row);
  expect(cached).toHaveBeenCalledTimes(1);
});

it("reloads when the caller asks for it", async () => {
  const row = envelope("row-1");
  await selectEnvelope(row);
  await selectEnvelope(row, { reload: true });
  expect(cached).toHaveBeenCalledTimes(2);
});

it("does not start a second load while the first is in flight", async () => {
  let resolve!: (value: MessageDto) => void;
  cached.mockReturnValue(new Promise((done) => { resolve = done; }));
  const row = envelope("row-1");
  const first = selectEnvelope(row);
  const second = selectEnvelope(row);
  expect(cached).toHaveBeenCalledTimes(1);
  resolve(message("row-1"));
  await Promise.all([first, second]);
});
```

- [ ] **Step 2: Run the tests to verify they fail.** From `ui/`: `bun run test -- stores.selection`. Expected: the first and third tests fail because `getCachedMessage` is called twice.
- [ ] **Step 3: Implement.** In `stores.svelte.ts`:
  - Add `export type SelectOptions = { reload?: boolean };` near the store types.
  - Add module-local `let loadingEnvelopeId: string | null = null;`.
  - At the very top of `selectEnvelope`, before `const request = ++messageRequest;`, return early when `!options?.reload && app.value.selectedEnvelope?.id === envelope.id && (app.value.message?.envelope.id === envelope.id || loadingEnvelopeId === envelope.id)`.
  - After the request id is assigned, set `loadingEnvelopeId = envelope.id;`. Add a `finally` block that clears it only when `request === messageRequest` (the existing try/catch at the end of the function gains the finally).
  - `selectEnvelopeExclusive(envelope, options?)` forwards `options` to `selectEnvelope`.
- [ ] **Step 4: Run the tests to verify they pass.** `bun run test -- stores.selection`. Expected: PASS.
- [ ] **Step 5: Audit callers and run the checker.** `grep -rn "selectEnvelope(" ui/src` shows ThreadList (j/k at ~247, shift/ctrl click at ~300/303, exclusive at ~305), MessageView conversation nav (~621), and stores (~588 full-app open, ~860 startup restore, ~1598/1607 keyboard advance). Confirm none relies on accidental reloads; none needs `{ reload: true }` today. Then `bun run check`. Expected: 0 errors, 0 warnings.

### Task 2: Header follows the selection, stale-body action guard

**Files:**
- Modify: `ui/src/lib/MessageView.svelte`
- Test: `ui/src/lib/MessageView.test.ts`

**Interfaces:**
- Produces:
  - `function headerEnvelope(): Envelope | null` returning `app.value.selectedEnvelope ?? app.value.message?.envelope ?? null`.
  - `const bodyMatchesSelection = $derived(...)` true when `message` is null, `selectedEnvelope` is null, or their ids are equal.

- [ ] **Step 1: Write the failing test** inside the existing MessageView describe (the file mocks `./stores.svelte` with the `mocks.app.value` object; `message` is the existing fixture whose envelope is `message-1`).

```ts
it("keeps the header on the selected envelope and disables reply while its body loads", () => {
  mocks.app.value.selectedEnvelope = { ...(message.envelope as object), id: "new-1", subject: "New subject" };
  mocks.app.value.message = { ...message, html: "", text: "old body" };
  mocks.app.value.messageLoading = true;
  render(MessageView);
  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("New subject");
  expect(screen.getByRole("button", { name: "Reply" })).toBeDisabled();
  expect(screen.getByText("old body")).toBeInTheDocument();
});
```

- [ ] **Step 2: Run it to verify it fails.** From `ui/`: `bun run test -- MessageView`. Expected: the heading shows the old subject and Reply is enabled.
- [ ] **Step 3: Implement** in `MessageView.svelte`:
  - Change `headerEnvelope()` to `return app.value.selectedEnvelope ?? app.value.message?.envelope ?? null;`.
  - Add `const bodyMatchesSelection = $derived(!app.value.message || !app.value.selectedEnvelope || app.value.message.envelope.id === app.value.selectedEnvelope.id);`.
  - Add `disabled={!bodyMatchesSelection}` to the Reply (`aria-label="Reply"`), Reply all, Forward, and attachment View/Open buttons.
  - Change the body key from `{#key env.id}` to `{#key message.envelope.id}` so a selection change does not re-mount the displayed body.
  - Add `class:stale={!bodyMatchesSelection}` on the `.body` element and `.body.stale { opacity: 0.55; }` to the style block.
  - In the header meta row, keep the existing "Fetching..." status and add a thin progress line when `app.value.messageLoading`: `<span class="progress-line" aria-hidden="true"></span>`, styled as a 2px accent bar with a short indeterminate animation that is disabled under reduced motion.
- [ ] **Step 4: Run the tests to verify they pass.** `bun run test -- MessageView`, then `bun run check`. Expected: PASS, 0 errors.

### Task 3: Retention grace before the skeleton, failure recovery

**Files:**
- Modify: `ui/src/lib/stores.svelte.ts`
- Test: `ui/src/lib/stores.selection.test.ts`

**Interfaces:**
- Produces: module-local `const MESSAGE_STALE_GRACE_MS = 400;` and `let staleMessageTimer: ReturnType<typeof setTimeout> | null = null;`. No public API change.

- [ ] **Step 1: Write the failing tests** in `stores.selection.test.ts`:

```ts
it("keeps the previous body briefly before showing the skeleton", async () => {
  vi.useFakeTimers();
  cached.mockResolvedValueOnce(message("row-1"));
  await selectEnvelope(envelope("row-1"));
  cached.mockReturnValue(new Promise(() => {}));
  void selectEnvelope(envelope("row-2"));
  expect(app.value.message?.envelope.id).toBe("row-1");
  await vi.advanceTimersByTimeAsync(399);
  expect(app.value.message?.envelope.id).toBe("row-1");
  await vi.advanceTimersByTimeAsync(1);
  expect(app.value.message).toBeNull();
  vi.useRealTimers();
});

it("clears the previous body when the fetch fails", async () => {
  cached.mockResolvedValueOnce(message("row-1"));
  await selectEnvelope(envelope("row-1"));
  cached.mockResolvedValue(null);
  vi.mocked(api.getMessage).mockRejectedValue(new Error("imap down"));
  await selectEnvelope(envelope("row-2"));
  expect(app.value.message).toBeNull();
  expect(app.value.lastError).toContain("imap down");
});
```

- [ ] **Step 2: Run to verify they fail.** `bun run test -- stores.selection`. Expected: `message` is cleared immediately in the first test.
- [ ] **Step 3: Implement.** In the cache-miss branch where `patch({ message: null })` currently runs (`stores.svelte.ts` around line 1046): if the displayed message belongs to a different envelope, clear any existing timer and set `staleMessageTimer = setTimeout(() => { staleMessageTimer = null; if (request === messageRequest) patch({ message: null }); }, MESSAGE_STALE_GRACE_MS)`. Clear the timer when the new message is patched in, and in the catch block clear it and `patch({ message: null })` when the displayed id differs from the requested envelope.
- [ ] **Step 4: Run to verify they pass.** `bun run test -- stores.selection`, then `bun run check`.
- [ ] **Step 5: Re-run the full UI unit suite.** `bun run test`. Expected: all pass; existing markread tests that assumed immediate clearing may need their assertions updated to advance timers, which is acceptable if the behavior they assert is otherwise unchanged.

### Task 4: Post-paint chores and targeted envelope patches

**Files:**
- Modify: `ui/src/lib/stores.svelte.ts`
- Test: `ui/src/lib/stores.markread.test.ts`

**Interfaces:**
- Produces (module-local): `function afterPaint(task: () => void): void` (a `setTimeout(task, 0)`), `function patchEnvelope(id: string, changes: Partial<Envelope>): boolean`.
- Consumes: existing `refreshFoldersSoon()` (`stores.svelte.ts:627`).

- [ ] **Step 1: Write the failing tests** in `stores.markread.test.ts`:

```ts
it("marks read after the open, not inside the click handler", async () => {
  vi.useFakeTimers();
  cached.mockResolvedValue(withoutSeen("row-1"));
  const pending = selectEnvelope(envelope("row-1"));
  await Promise.resolve();
  expect(storeFlags).not.toHaveBeenCalled();
  await vi.runAllTimersAsync();
  await pending;
  expect(storeFlags).toHaveBeenCalled();
  vi.useRealTimers();
});

it("coalesces folder refreshes after opening messages", async () => {
  vi.useFakeTimers();
  cached.mockResolvedValue(withoutSeen("row-1"));
  await selectEnvelope(envelope("row-1"));
  await selectEnvelope(envelope("row-2"));
  await vi.advanceTimersByTimeAsync(100);
  expect(vi.mocked(api.listFolders)).toHaveBeenCalledTimes(1);
  vi.useRealTimers();
});
```

(`withoutSeen` is a local helper returning the message with an empty `flags` array; adapt the existing helpers in the file.)

- [ ] **Step 2: Run to verify they fail.** `bun run test -- stores.markread`. Expected: `storeFlags` is called synchronously in the first test; `listFolders` may be called more than once in the second.
- [ ] **Step 3: Implement** in `stores.svelte.ts`:
  - Add `afterPaint`: `function afterPaint(task: () => void) { setTimeout(task, 0); }`.
  - Add `patchEnvelope`: find the index in `app.value.envelopes`; if every key in `changes` is already equal, return false; otherwise replace only that element with `{ ...current, ...changes }` in a copied array and `patch({ envelopes })`; return true.
  - In the mark-as-read block: for `delay === 0`, call `afterPaint(() => { void markSeen(); })` instead of `await markSeen()`; keep the `delay > 0` timer path.
  - Inside `markSeen`, replace the whole-array `envelopes.map(...)` with `patchEnvelope(envelope.id, { flags: next })` and keep the selected/message sync patches.
  - Replace `await refreshAfterMessageAction();` inside `markSeen` with `refreshFoldersSoon();` (do not change other callers of `refreshAfterMessageAction`).
  - Move `void loadThreadMembers(envelope);` from the open path into `afterPaint`.
- [ ] **Step 4: Run to verify they pass.** `bun run test -- stores.markread`, then `bun run test`.
- [ ] **Step 5: Run the checker.** `bun run check`. Expected: 0 errors.

### Task 5: Deferred sanitize for large HTML

**Files:**
- Modify: `ui/src/lib/messageHtml.ts`, `ui/src/lib/MessageView.svelte`
- Test: `ui/src/lib/MessageView.test.ts`

**Interfaces:**
- Produces: `export const SANITIZE_DEFER_BYTES = 200 * 1024;` in `messageHtml.ts`.
- In `MessageView.svelte`: `let deferredHtml = $state<{ messageId: string; value: SanitizedMessageHtml } | null>(null);`, `let sanitizingMessageId = $state<string | null>(null);`, and `const displayedHtml = $derived(immediateHtml ?? (deferredHtml?.messageId === app.value.message?.envelope.id ? deferredHtml.value : null));`

- [ ] **Step 1: Write the failing tests** in `MessageView.test.ts`:

```ts
it("defers sanitizing a large message until after the first paint", async () => {
  const big = `<p>${"x".repeat(210 * 1024)}</p>`;
  mocks.app.value.selectedEnvelope = message.envelope;
  mocks.app.value.message = { ...message, html: big };
  render(MessageView);
  expect(screen.getByText("Rendering…")).toBeInTheDocument();
  await vi.runAllTimersAsync();
  expect(screen.queryByText("Rendering…")).not.toBeInTheDocument();
});

it("discards a pending sanitize when the message changes", async () => {
  const big = `<p>${"x".repeat(210 * 1024)}</p>`;
  mocks.app.value.selectedEnvelope = message.envelope;
  mocks.app.value.message = { ...message, html: big };
  render(MessageView);
  const bigTwo = `<p>${"y".repeat(210 * 1024)}</p>`;
  mocks.app.value.message = { ...message, html: bigTwo, envelope: { ...message.envelope, id: "other-1" } };
  await vi.runAllTimersAsync();
  expect(document.querySelector("iframe")?.getAttribute("srcdoc") ?? "").not.toContain("x".repeat(64));
  expect(document.querySelector("iframe")?.getAttribute("srcdoc") ?? "").toContain("y".repeat(64));
});
```

- [ ] **Step 2: Run to verify they fail.** `bun run test -- MessageView`. Expected: "Rendering…" is never shown.
- [ ] **Step 3: Implement.**
  - Keep the synchronous `$derived` sanitize for `html.length <= SANITIZE_DEFER_BYTES` (so small messages paint exactly as today).
  - Add an `$effect` for the large path: set `sanitizingMessageId = id`, clear any prior deferred value, schedule `setTimeout(0)` to call `sanitizeMessageHtml(html, policy, id)`, and discard the result if `app.value.message?.envelope.id !== id`; return a cleanup that clears the timer.
  - Render "Rendering…" (a `role="status"` line) while `sanitizingMessageId` is set and no displayed HTML exists.
  - Point `showsFrame`, the blocked-resource bar, and the iframe at the displayed value, falling back to the existing empty value.
- [ ] **Step 4: Run to verify they pass.** `bun run test -- MessageView`, then `bun run check`.

### Task 6: Coalesce email frame measurement

**Files:**
- Modify: `ui/src/lib/MessageView.svelte`

**Interfaces:**
- Produces: `function scheduleEmailMeasure(): void` that coalesces through `requestAnimationFrame`.

- [ ] **Step 1: Implement** (no new unit test: jsdom has no layout; covered by the Task 12 manual pass). Replace the three direct `measureEmailFrame()` triggers (iframe `onload` and the two ResizeObserver callbacks at `MessageView.svelte:272-282`) with `scheduleEmailMeasure()`. The helper cancels any pending frame, schedules one `measureEmailFrame()`, and is cancelled in the existing destroy effect. Keep the `frameHeight` write guard (`> 1px` difference).
- [ ] **Step 2: Verify no ResizeObserver loop occurs in the manual pass.** Add to the Task 12 checklist: open three long newsletters and watch for "ResizeObserver loop completed with undelivered notifications" in the console.
- [ ] **Step 3: Run the checker.** `bun run check`. Expected: 0 errors.

### Task 7: Motion tokens, press feedback, reduced-motion gate

**Files:**
- Modify: `ui/src/app.css`, `ui/src/App.svelte`, `ui/src/lib/VirtualList.svelte`
- Test: `ui/e2e/motion.spec.ts` (create)

**Interfaces:**
- Consumes: the existing `data-motion` attribute and `prefers-reduced-motion` overrides (`app.css:529-558`).

- [ ] **Step 1: Write the failing e2e test.** Follow the boot pattern of an existing spec (install the Tauri stub with `installTauri`, then `page.goto("/")`). Before navigation, seed reduced motion: `await page.addInitScript(() => localStorage.setItem("origami-preferences", JSON.stringify({ motion: "reduced" })));`

```ts
test("reduced motion zeroes the motion tokens", async ({ page }) => {
  await installTauri(page, {});
  await page.addInitScript(() => localStorage.setItem("origami-preferences", JSON.stringify({ motion: "reduced" })));
  await page.goto("/");
  const med = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--transition-med").trim());
  expect(med).toBe("0ms");
});
```

- [ ] **Step 2: Run to verify it fails or passes for the wrong reason.** `bun run test:e2e -- motion`. Expected: currently `--transition-med` is `220ms` if the preference has not applied; if it already applies reduced motion, keep the test as a regression gate.
- [ ] **Step 3: Implement.**
  - `app.css`: `--transition-med: 150ms cubic-bezier(0.2, 0.8, 0.2, 1);`.
  - `app.css` `surface-in`: `from { opacity: 0; transform: translateY(4px); }` (drop `scale`).
  - `App.svelte` `reader-in`: `from { opacity: 0; transform: translateY(3px); }` (drop `scale`).
  - Press feedback: add `button:active:not(:disabled) { opacity: 0.85; }` and in `VirtualList.svelte` `.row:active { background: color-mix(in oklab, var(--accent) 12%, var(--bg-raised)); }` with no transition.
- [ ] **Step 4: Verify.** `bun run test:e2e -- motion`, `bun run check:contrast`, `bun run check`. Expected: PASS.

### Task 8: Remove the titlebar backdrop blur

**Files:**
- Modify: `ui/src/lib/Titlebar.svelte`

- [ ] **Step 1: Record the current state.** `grep -rn "backdrop-filter" ui/src` shows only `Titlebar.svelte:129-130`.
- [ ] **Step 2: Implement.** Delete both `-webkit-backdrop-filter` and `backdrop-filter` lines and set `background: var(--bg);` on `.titlebar`. Leave the border and inset highlight.
- [ ] **Step 3: Verify.** `grep -rn "backdrop-filter" ui/src` returns no matches. `bun run check` passes. Visual check (all five themes) goes into the Task 12 manual pass.

### Task 9: Prefetch pacing

**Files:**
- Modify: `ui/src/lib/prefetch.ts`, `ui/src/lib/ThreadList.svelte`
- Test: `ui/src/lib/prefetch.test.ts`

**Interfaces:**
- Produces: `cancelPredictive(): void` on `Prefetcher`.

- [ ] **Step 1: Write the failing tests** in `prefetch.test.ts` (fake timers, same mocked `api.prefetchDisplay`):

```ts
it("cancels a pending hover prefetch", () => {
  vi.useFakeTimers();
  const prefetcher = createPrefetcher();
  prefetcher.hover(target);
  vi.advanceTimersByTime(100);
  prefetcher.cancelPredictive();
  vi.advanceTimersByTime(500);
  expect(mocked).not.toHaveBeenCalled();
  vi.useRealTimers();
});

it("keeps viewport prefetch after cancelling predictive", () => {
  vi.useFakeTimers();
  const prefetcher = createPrefetcher();
  prefetcher.viewport([target], { start: 0, end: 1 });
  prefetcher.hover(target);
  prefetcher.cancelPredictive();
  vi.advanceTimersByTime(500);
  expect(mocked).toHaveBeenCalledTimes(1);
  vi.useRealTimers();
});
```

- [ ] **Step 2: Run to verify they fail.** `bun run test -- prefetch`. Expected: `cancelPredictive` is not a function.
- [ ] **Step 3: Implement.**
  - `debounceMs` default 150 -> 250.
  - `cancelPredictive()` deletes pending entries whose priority is `"predictive"` and clears the timer when nothing remains.
  - `ThreadList.svelte`: add `onpointerdowncapture={() => prefetcher.cancelPredictive()}` to the `<section class="threadlist">` element.
- [ ] **Step 4: Run to verify they pass.** `bun run test -- prefetch`, then `bun run check`.

### Task 10: Dev-only interaction timing marks

**Files:**
- Create: `ui/src/lib/perf.ts`
- Modify: `ui/src/lib/stores.svelte.ts`, `ui/src/lib/MessageView.svelte`
- Test: `ui/src/lib/perf.test.ts` (create)

**Interfaces:**
- Produces: `export function perfEnabled(): boolean;`, `export function perfMark(name: string): void;`, `export function perfMeasure(name: string, startMark: string): void;`. Enabled only when `new URLSearchParams(globalThis.location?.search ?? "").has("perf")`.

- [ ] **Step 1: Write the failing test** in `perf.test.ts`:

```ts
it("does nothing without ?perf", () => {
  const mark = vi.spyOn(performance, "mark");
  perfMark("origami:test");
  expect(mark).not.toHaveBeenCalled();
});

it("marks when ?perf is present", () => {
  history.replaceState(null, "", "?perf");
  const mark = vi.spyOn(performance, "mark");
  perfMark("origami:test");
  expect(mark).toHaveBeenCalledWith("origami:test");
  history.replaceState(null, "", "/");
});
```

- [ ] **Step 2: Run to verify it fails.** `bun run test -- perf`. Expected: module not found.
- [ ] **Step 3: Implement** `perf.ts` with the three functions (no-op when disabled), and add marks: `origami:select:start` at the top of `selectEnvelope` (after the early return), `origami:select:patched` right after the selection patch, `origami:message:patched` after the message patch, `origami:sanitize:start`/`origami:sanitize:end` around the sanitize call in `MessageView`, and `origami:frame:loaded` in the iframe `onload`. Call `perfMeasure("origami:select->message", "origami:select:start")` after the message patch.
- [ ] **Step 4: Run to verify it passes.** `bun run test -- perf`, then `bun run check`.

### Task 11: Playwright instant-open and single-load spec

**Files:**
- Create: `ui/e2e/instant-open.spec.ts`
- Modify: `ui/e2e/tauri.ts` (add opt-in command delays)

**Interfaces:**
- Produces: `Scenario.delays?: Record<string, number>`; the stub awaits that many milliseconds before answering the named command.

- [ ] **Step 1: Extend the stub.** In `installTauri`, inside `invoke`, after recording the call: `const delay = seed.delays?.[cmd]; if (delay) await new Promise((resolve) => setTimeout(resolve, delay));`
- [ ] **Step 2: Write the failing tests.** Use two rows A and B; A's body is in `messages`, B's is not, and set `delays: { get_message: 300 }`. Give row A `flags: ["Seen"]` so opening it schedules no mark-read or folder refresh that could race the `list_folders` assertion.

```ts
test("header follows the click while the old body stays until the new one arrives", async ({ page }) => {
  await installTauri(page, { envelopes: [rowA, rowB], messages: { [keyOf(rowA)]: bodyA }, delays: { get_message: 300 } });
  await page.goto("/");
  await page.getByRole("option", { name: /A subject/ }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(/A subject/);
  await page.getByRole("option", { name: /B subject/ }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(/B subject/, { timeout: 200 });
  await expect(page.getByText(/A body text/)).toBeVisible();
  const foldersDuringLoad = await page.evaluate(() =>
    (window.__TAURI_CALLS__ ?? []).filter((call) => call.cmd === "list_folders").length);
  expect(foldersDuringLoad).toBe(0);
  await expect(page.getByText(/B body text/)).toBeVisible();
});

test("double click loads the message once", async ({ page }) => {
  await installTauri(page, { envelopes: [rowB], messages: { [keyOf(rowB)]: bodyB } });
  await page.goto("/");
  await page.getByRole("option", { name: /B subject/ }).dblclick();
  const loads = await page.evaluate(() =>
    (window.__TAURI_CALLS__ ?? []).filter((call) => call.cmd === "get_cached_message").length);
  expect(loads).toBe(1);
});
```

Adapt the row/body fixtures to the existing `fixtures.ts` helpers, and use text bodies so the assertions read real content. Assert `foldersDuringLoad` only while the delayed body is pending; after the body arrives, the deferred mark-read may refresh folders.

- [ ] **Step 3: Run to verify they fail.** First `bun run test:e2e:install` if Chromium is absent, then `bun run test:e2e -- instant-open`. Expected: the header test fails on the immediate header assertion (current code keeps the old header), and the double-click test reports 2 loads.
- [ ] **Step 4: Run after Tasks 1-5 are in.** `bun run test:e2e -- instant-open`. Expected: PASS.

### Task 12: Record update, full gates, batched manual pass

**Files:**
- Modify: `docs/superpowers/specs/2026-12-20-instant-ui-pipeline-design.md`

- [ ] **Step 1: Append a "Refinements after builder check" section** to the spec recording: header precedence was the real click-feedback bug; the swap is a fade-in, not a crossfade; selection idempotence required a caller audit; the Playwright header assertion uses a delayed stub; `measureEmailFrame` already had ResizeObservers (the change is rAF coalescing); sanitized HTML was already cached (the change is deferring the first large sanitize).
- [ ] **Step 2: Run the full gates from `ui/`:** `bun run check`, `bun run test`, `bun run build`, `bun run test:e2e`, `bun run check:contrast`. Record the counts in the spec's final line. Rust gates are unchanged (no Rust files changed) and `origami-app` cannot build here without webkit2gtk.
- [ ] **Step 3: Hand the user this batched manual checklist** (one pass, on their machine):
  1. Open cached and uncached messages; header changes on click, no skeleton flash for fast opens.
  2. Hold j/k across 20 messages; the last one wins; no stale body stays dimmed.
  3. Double-click a row; the reader opens with one load.
  4. Switch folders quickly; no lag spike.
  5. Open/minimize compose; no jank.
  6. Scroll a 10k-message folder.
  7. All five themes: dimmed body legible, titlebar without blur looks right.
  8. Reduced motion on: no animations, progress still visible.
  9. Interface scale 125% and 150%: hit targets and progress line still visible.
  10. Open three long newsletters; watch the console for "ResizeObserver loop completed with undelivered notifications".

- [ ] **Step 4: Confirm no commits were made:** `git status --short` lists only the intended files.
