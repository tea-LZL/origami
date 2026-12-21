# Instant UI pipeline: interaction latency and jank

## Intent

The app "feels rough": clicks, animation and response feel clunky even though the app is not slow. The roughness is in the interaction pipeline, not the backend or the theme. This design makes the UI acknowledge input on the next frame, keeps the reader visually stable while data loads, and moves unrelated work off the click path.

Recorded user preference (`Notes/Preferences/Origami UI direction.md` in the AI Memory Vault): "fast natural motion, restrained accents, no glow/blur". This design applies that preference to interaction and motion.

## Goals

1. A click on a message row produces visible feedback in the same frame and starts exactly one load.
2. The reader never tears down displayed content to show a skeleton when a body is on its way; the header is always instant.
3. Opening a message triggers no unrelated IPC (mark-as-read, folder refresh, thread members) before the body has painted.
4. Motion is short, transform/opacity-only, and honors both OS reduced motion and the in-app motion preference.
5. The expensive backdrop blur is removed from the titlebar.
6. Every behavior change has a regression test in the existing Vitest/Playwright suites; manual checks are batched into one pass.

## Non-goals

- Gmail/Outlook visual redesign, single-page navigation, half-screen compose (next workstream).
- Proton-style FLIP/shared-element motion beyond the reader swap (next workstream).
- OTP extraction (later workstream).
- Rust core/store/protocol changes. The UI stays provider-neutral.

## Anti-goals

- Adding animation everywhere. Motion is added only where it communicates continuity.
- Showing stale or unsanitized mail without an obvious loading state.
- Regressing keyboard navigation, focus management, aria-live announcements, or axe results.
- Migrating frameworks.

## Constraints

- Svelte 5 runes, TypeScript, Vite; custom CSS tokens, no Tailwind.
- WebKitGTK is the target renderer; Chromium-only behavior is not evidence.
- Per AGENTS.md: preserve unrelated dirty changes; no commits unless the user asks.
- Gates: `bun run check`, Vitest, Playwright, contrast check. Rust gates are unaffected.

## Approaches

- **A. Surgical latency fixes**: idempotent selection, no skeleton flash, chores deferred, shorter animations. Cheapest, but leaves sanitize cost, forced layout, blur compositing and prefetch contention in place.
- **B. Instant-UI pipeline (chosen)**: A plus instant header, stable previous body, post-paint chores, cached/deferred sanitize, ResizeObserver measurement, transform-only motion, blur removal, prefetch pacing and targeted patches.
- **C. Full Gmail/Proton interaction model**: B plus reader continuity and compose redesign. Deferred because it overlaps the next two workstreams.

B is chosen because it fixes the mechanisms behind the perceived roughness while staying inside one verifiable slice.

## Design

### 1. Click model: one click, one load

`selectEnvelope` (`ui/src/lib/stores.svelte.ts:1013`) runs a full load on every click, even when the envelope is already selected or loading. A double-click therefore runs it twice before `ondblclick` opens the reader (`ui/src/lib/VirtualList.svelte:164-165`, `ui/src/lib/ThreadList.svelte:286-314`).

- Add an early return when `app.value.selectedEnvelope?.id === envelope.id` and (`app.value.message?.envelope.id === envelope.id` or a request for it is in flight), unless called with an explicit `{ reload: true }`.
- Keep double-click for the full-app reader; it must not re-select.
- Add instant `:active` press feedback (background/opacity, no transition) on list rows and icon buttons so a click registers visually before any async work resolves.

### 2. Stable reader: instant header, no tearing

The header already renders from the envelope (`ui/src/lib/MessageView.svelte:572-629`). The body is torn down on a cache miss (`patch({ message: null })`, `stores.svelte.ts:1046`) and re-mounted through `{#key env.id}` (`MessageView.svelte:671`).

- Do not clear the previous message when switching. Keep it rendered, dimmed (opacity ~0.55), with the existing header "Fetching…" status plus a thin indeterminate progress line.
- When the new body is ready, swap with a 120 ms opacity crossfade; no scale.
- Show the skeleton only when there is no previous message (first open after startup).
- Keep the aria-live status; a screen reader should hear the loading state once, not on every swap.

### 3. Chores off the click path

With `markReadDelay = 0`, `selectEnvelope` awaits `markSeen()` (`stores.svelte.ts:1086-1123`), which patches the whole envelope array, fires `storeFlags` per source, and awaits `refreshAfterMessageAction()` -> `listFolders` IPC (`stores.svelte.ts:1635`).

- Schedule mark-as-read after paint: `requestAnimationFrame` then `setTimeout(0)` (or `requestIdleCallback` with a timeout). Keep the request-id guard.
- Drop the folder refresh from the open path: update the folder unread count locally, or debounce `listFolders` by ~2 s and coalesce across opens.
- Run `loadThreadMembers` after the body paints.
- Replace whole-array `envelopes.map(...)` patches with a helper that updates only the changed envelope and only replaces the array when the row actually changed.

### 4. Body first paint

`safeHtml` runs DOMPurify synchronously during render (`MessageView.svelte:192-205`). Results are cached (`ui/src/lib/messageHtml.ts:50-53`, 12 entries / 16 MB), so repeats are cheap; the first open of a large newsletter still blocks.

- Yield before sanitizing when the raw HTML exceeds a threshold (start at 200 KB): paint the reader with "Rendering…", then sanitize in a `setTimeout(0)` task. Never render raw HTML.
- `measureEmailFrame` (`MessageView.svelte:246-255`) forces layout by reading `scrollHeight` in the iframe load handler. Replace it with a `ResizeObserver` on the iframe body (the document is available in `bindEmailFrame`), coalesced through rAF, writing height only when it changes by more than 1 px.
- Do not re-mount the body when the envelope id is unchanged.

### 5. Motion language

Tokens: `ui/src/app.css:95-96`; surfaces: `ui/src/app.css:519-522`; reader: `ui/src/App.svelte:260-270`.

- Keep `--transition-fast: 80ms` for press/hover; change `--transition-med` from 220 ms to 150 ms.
- Reader entry: opacity + `translateY(3px)`, no `scale` (scale on text blurs in WebKit).
- Overlay entry: 140-150 ms opacity + `translateY(4px)`.
- Message swap: 120 ms crossfade only.
- Preserve the reduced-motion media query and `data-motion` overrides (`ui/src/app.css:529-558`); add a test that durations resolve to 0 under reduced motion.

### 6. Compositing cleanup

The titlebar uses `backdrop-filter: blur(22px) saturate(160%)` (`ui/src/lib/Titlebar.svelte:129-130`). On WebKitGTK this forces expensive offscreen work whenever anything beneath repaints.

- Remove `backdrop-filter`; use an opaque titlebar background derived from the theme.
- Audit remaining animated surfaces for box-shadow/filter animation; animate only opacity/transform.

### 7. Prefetch pacing

Hover prefetch (`ui/src/lib/prefetch.ts:26-98`, `ThreadList.svelte:481`) can fire IPC at click time.

- Cancel pending predictive prefetch on `pointerdown` (capture listener on the list).
- Raise the hover debounce from 150 ms to 250 ms.
- Keep viewport prefetch at 200 ms.

### 8. Targeted state patches

`app` is one large `$state` object (`stores.svelte.ts:267`) and actions replace whole arrays, re-running derived work in the list and reader.

- Use targeted patches for `envelopes`, `folders`, `selectedEnvelope`, and `message`; never patch a field that did not change.
- Batch related changes into one `patch` call.

### 9. Instrumentation and verification

- Add a dev-only timing helper (`ui/src/lib/perf.ts`) marking: row pointerdown -> selection patch -> cached IPC -> message patch -> sanitize -> iframe load -> frame measured. Enable it with `?perf` or `import.meta.env.DEV`; zero cost otherwise.
- New Vitest coverage:
  - `selectEnvelope` twice for the same id performs one cached lookup (spy on `api`).
  - Double-click in ThreadList performs one select and one open.
  - Switching selection keeps the previous body until the new one resolves; skeleton only when none.
  - Mark-as-read does not run before the scheduled tick (fake timers).
  - Reduced motion resolves the motion tokens to 0 ms.
- Playwright: existing suites must pass. Add a stubbed-bridge check that a click paints the header within one frame and that no `list_folders` invoke happens within 500 ms of opening.
- Batched manual checklist, one pass at the end on the user's machine: open cached and uncached messages, rapid j/k, double-click, folder switch, compose open/minimize, scroll long folders, all five themes, reduced motion, 125%/150% interface scale.

## Rollout

Implement as ordered slices (click model -> chores -> reader stability -> motion/compositing -> prefetch/state), keeping the suites green after each. No commits unless the user asks.

## Left to the builder

- Exact deferral threshold for sanitize, and whether to use a `requestIdleCallback` fallback.
- Whether the progress affordance is a bar or a subtle pulsing dot (respect reduced motion).
- Whether press feedback is global or per component.

## Refinements after builder check

- Header precedence was the real click-feedback bug: `headerEnvelope()` preferred `message.envelope` over `selectedEnvelope`, so a cached open kept the old reader until the new body arrived. The header now follows the selection; the body may lag behind, dimmed, with actions disabled while it does.
- While a new body loads, the previous body is retained for at most 400 ms (timer armed at request start, not after the cache await), then the skeleton shows. A failed fetch clears it immediately and surfaces the error.
- The body swap is an 80 ms fade-in (`--transition-fast`), not a crossfade: WebKitGTK does not reliably support View Transitions and keeping two body trees is not worth it.
- Selection idempotence (`SelectOptions = { reload?: boolean }`) required a caller audit; no current caller needs `reload`, but refresh paths keep the option.
- `measureEmailFrame` already had ResizeObservers; the change is rAF coalescing and destroy-time cancellation.
- Sanitized HTML was already cached (12 entries / 16 MB); the change defers only the first sanitize above 200 KB. The discard rule is `acceptedDeferred`, unit-tested because the component test mocks the store as a plain object.
- The titlebar blur was removed per the recorded preference; `--glass-blur` is now unused.

## Deferred minors (for the final review)

- MessageView stale test does not assert `.body.stale` or the remote-content disabled state.
- `staleMessageTimer` is not cleared in `selectFolder`, `selectUnifiedInbox`, or `clearMessageView`.
- The retention success-path clear is untested; the `getMessage` mock is not reset in the selection test's `beforeEach`.
- `afterPaint` is a macrotask deferral, not a guaranteed paint; `patchEnvelope`'s equality optimization is effectively dead for its call site; `markSeen`'s non-`storeFlags` body is outside its try.
- The defer test asserts only that "Rendering…" disappears; the helper's wiring is untested; there is no error path in the deferred timer.
- The rAF test stub returns 0, leaving a sticky frame id in tests.
- The motion duration probe does not pin easing or consumer wiring.
- `--glass-blur` is a dead token.
- Task 9: the report does not attribute the earlier test-isolation hunk; a surviving viewport prefetch inherits the hover deadline (at most 50 ms).
