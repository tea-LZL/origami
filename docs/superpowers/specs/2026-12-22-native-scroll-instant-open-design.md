# Native scroll and instant open

## Intent

Scrolling the message list and opening a message feel slower in Origami (WebKitGTK) than in Proton/Tuta web apps (Blink), despite the native-app advantage. Research into both codebases shows the gap is architectural, not the engine: Proton renders a paginated page of rows in a plain overflow container with NO scroll listener and NO virtualization, and reads opened messages from an in-memory Redux cache. Tuta uses a fixed pool of 100 recycled rows updated by direct DOM writes (bypassing its framework), renders bodies into shadow DOM (no iframe document per open), defers sanitizing during transitions, and caches sanitized results per view-model. Origami by contrast runs JS on every scroll frame (rAF -> $state -> Svelte re-render of the window) and pays serialized IPC hops + SQLite parse + a fresh iframe document on every open.

## Goals

- Message list scrolling costs zero JS per frame: native overflow scroll, no scrollTop state, no derived recomputation while scrolling.
- Opening a message is one IPC hop against an in-memory cache that prefetch actually warms; no whole-list re-derivation on open or mark-read.
- Message body paints into a reused iframe document instead of creating a new iframe/srcdoc document per message.
- Keyboard navigation, hover actions, arrival pulse, TOC/toolbar, context menu, and 10k-row folders keep working.
- Electron remains a documented fallback with a measurement gate, not the first move.

## Non-goals

- Moving off Tauri in this workstream (decision gate defined below).
- Shadow-DOM body rendering (security trade-off deferred; reused-iframe is the first step).
- Server-side sanitizing with a new Rust crate (evaluated, deferred).
- Pagination UI chrome (page buttons) - infinite load-more via sentinel is retained.

## Approach

1. **Native-scroll list (Proton model):** render the currently loaded envelopes as plain rows in the native scroller with `content-visibility: auto` + `contain-intrinsic-size`, instead of VirtualList windowing. An IntersectionObserver sentinel near the end loads the next page; when the rendered set exceeds ~600 rows, drop the oldest page and adjust scrollTop once (on load, not per frame). Keyboard j/k/arrows move focus/selection and scrollIntoView instantly. No scroll listener, no scrollTop $state.
2. **One-hop open (Rust):** a single command resolves all physical sources server-side and returns the first hit from DisplayLru -> SQLite -> network, replacing the UI's sequential per-source invoke loop. The prefetch worker inserts parsed messages into DisplayLru (not only SQLite), so hover/viewport-prefetched opens are memory hits. Behaviors (fetch gates, blob handling) stay in Rust.
3. **No whole-list invalidation on open:** hasAttachment/mark-read use the existing targeted patchEnvelope everywhere; threadCounts become an incremental cache keyed by envelope id instead of a full derived scan when the array identity changes.
4. **Reused iframe document (Proton/Tuta-lite):** one persistent iframe element for the reader body; switching messages replaces body content in the existing document (listeners bound once), keeping the sandbox/CSP isolation. srcdoc is used only for first mount/fallback. ResizeObserver height measurement stays.

## Decision gate for Electron

If, after the above, the user still judges WebKitGTK scrolling/opening unacceptable on their machine, the fallback is an Electron shell reusing the Svelte UI behind an IPC adapter (ui/src/lib/api.ts is most of the coupling: 59 invokes + 1 listen, plus ~8 direct invokes and tray/opener/drag-drop/notifications plugins) with origami-core as a sidecar. Prerequisites before committing to it: measure Linux Electron memory/scroll on the user's machine and confirm the remaining gap is engine compositing, not app architecture. Estimated cost is weeks plus ~150-400MB idle memory vs Tauri's ~60MB class footprint and a ~270MB bundle vs ~7MB. Native GTK4 rewrite (months, losing TipTap/HTML rendering/e2e stack) is rejected unless Electron also fails.

## Constraints

- Svelte 5 runes, Rust core unchanged in protocol/sync semantics; UI provider-neutral.
- WebKitGTK 2.54 target (new Skia compositor, async scrolling, content-visibility supported since WebKit 2.46/Safari 18 line).
- Existing e2e/axe/unit suites green; manual WebKitGTK verification is the acceptance gate for feel.
- No commits unless asked.

## Verification

### Combined-tree gates (uncommitted work on `0de1320`)

All counts below were measured on the combined tree (`scroll-open-radical`, Tasks 1-4 plus existing worktree changes), not from per-workstream snapshots.

- `cargo fmt --check`: exit 0 (clean).
- `cargo test --workspace`: 335 passed, 0 failed, 3 ignored. Breakdown: `origami-app` unit 40; `origami-core` unit 165; `store` 69; `sync_harness` 11; `hostile_mime` 9; `sync_plan` 9; `imap_harness` 7; `flags_batch_wire` 6; `crash_consistency` 5; `display_batch_wire` 3; `perf_budget` 2 passed + 2 ignored; `prefetch_runtime` 2; `search_fuzz` 2; `send_e2e` 2; `sync_status` 2; `purge_account` 1; `open_latency` 0 passed + 1 ignored (budget test); doc-tests 0.
- `cargo clippy --workspace --all-targets -- -D warnings`: exit 0; only pre-existing workspace manifest warning `unused field rust-version in workspace.package`.
- `ui/` `bun run check`: `svelte-check found 0 errors and 0 warnings`.
- `ui/` `bun run test`: 42 files passed, 379 tests passed.
- `ui/` `bun run build`: 238 modules transformed, exit 0.
- `ui/` `bun run test:e2e`: 77 passed (Chromium, manual preview on `127.0.0.1:4173`, server killed and port confirmed free).
- `ui/` `bun run check:contrast`: `contrast gate ok (5 themes)`.

### Measurement record (`?perf` marks and Chromium automation)

No numeric timings are asserted here; the stages are the current code paths and existing `?perf` marks, with automation evidence for ordering and invocation counts.

- **Before vs now, click-to-paint stages:**
  1. **Selection/header first.** `selectEnvelope` (`ui/src/lib/stores.svelte.ts:1204`) dedupes repeated opens, marks `origami:select:start` (:1218), patches the selection and marks `origami:select:patched` (:1227-1228), and keeps the previous body during `MESSAGE_STALE_GRACE_MS = 400` (:291, :1231-1237) so the header paints without waiting for the body.
  2. **One hop instead of sequential per-source invokes.** UI calls `getMessageAny(orderedSources)` once (`ui/src/lib/api.ts:245-246`, `stores.svelte.ts:1239-1242`). Rust `get_message_any` (`crates/origami-app/src/commands.rs:706`) resolves all physical sources server-side: any DisplayLru hit across sources first (`find_lru_source` :474), then SQLite across sources while warming the LRU (`find_sqlite_source` :489), then network per source through shared fetch gates (`first_resolved` :532, `load_parsed_message` :615). Previously the UI looped `get_cached_message` per source and then `get_message` per source, paying one or more IPC round trips per source.
  3. **Prefetch actually warms the LRU.** `cache_prefetched_display` (`crates/origami-app/src/state.rs:526`) stores SQLite display data for every physical source and inserts each source into `DisplayLru` (:536-542); the worker resolves all logical physical sources via `Store::logical_sources_for_message` (`crates/origami-core/src/store.rs:2100`, worker `state.rs:633-641`). Previously prefetch wrote SQLite only, so the next open still parsed from SQLite instead of hitting memory.
  4. **Message patch and targeted list update.** On resolution the UI patches `message` and calls `patchEnvelope` for only the opened row (`stores.svelte.ts:1269-1272`, marks `origami:message:patched` and measure `origami:select->message` :1273-1274). Thread counts are incremental (`getThreadCounts` :560) and the visible-list memo reuses indices (`ui/src/lib/ThreadList.svelte:208`), so open/mark-read no longer rescans the whole list.
  5. **Sanitize.** Small bodies sanitize synchronously (`ui/src/lib/MessageView.svelte:262-269`, marks `origami:sanitize:start`/`origami:sanitize:end` inside); bodies over `SANITIZE_DEFER_BYTES = 200 * 1024` (`ui/src/lib/messageHtml.ts:57`) are deferred to a timer (:281-309, marks :294-296) so selection paints first.
  6. **Reused iframe body swap instead of iframe recreation.** The `$effect` at `MessageView.svelte:331-377` validates live CSP then calls `swapFrameBody` (:484-510): parses in a detached `<template>` inside the frame document and commits atomically with `body.replaceChildren` (:496-498), resets scroll and schedules measurement. Full `srcdoc` shell is written only on first mount or fallback (`initEmailFrame` :518-528, `reloadFrameSrcdoc` :470-481, keyed `remountFrame` :458-468); listeners bind once per document via `boundFrameDocuments` WeakSet (`bindEmailFrame` :545-581, mark `origami:frame:loaded` :546). Previously `{#key message.envelope.id}` recreated the iframe and a fresh `srcdoc` document on every open.
  7. **Automation evidence.** `ui/e2e/instant-open.spec.ts:21` shows the header visible within 200 ms while an uncached body is delayed 300 ms, old body retained at 200 ms, and no folder-list refresh while pending; `:53` shows double-click performs exactly one `get_message_any`. `ui/e2e/read-mail.spec.ts:408` shows iframe element and document identity survive switching and scroll resets; `:477` shows hostile HTML remains inert after a swap.
- **Scroll path.** `ui/src/lib/VirtualList.svelte` renders loaded rows in a native overflow scroller (`content-visibility: auto` + `contain-intrinsic-size`, :534-544) instead of a VirtualList window transform; there is no reactive `scrollTop` $state and no per-frame Svelte re-render/window recomputation. The only scroll listener is passive (:304-321) and records the restore offset / schedules an rAF-throttled prefetch range only when the range actually changes (:193-227, :330-342); load-more uses IntersectionObserver sentinels (:413-452), and wheel deltas drive `scrollTop` directly (:466-488). Chromium automation (`ui/e2e/keyboard.spec.ts:27-62`) reports 200 rendered rows, `sameNode: true`, `scrollTop: 4000`, and `mutations: 0` across a programmatic scroll; `:108-133` verifies the 600-row window follows active-row `End`/`Home` across 800 rows.

### Electron decision gate outcome criteria

- Chromium/Playwright green results do **not** trigger Electron; the gate is opened only by the user's manual WebKitGTK pass on their own machine.
- First measure on the user's real WebKitGTK Tauri build: wheel/drag/keyboard scroll feel plus `?perf` click-to-paint stages for cached (prefetched/LRU hit) and uncached (network) opens. Confirm whether remaining delay/jank is app architecture (IPC, cache, iframe, list rendering) or engine compositing.
- If the gap is architectural, fix it in Tauri and re-run the batched checklist; do not move to Electron. Proceed to an Electron shell only if the user still judges WebKitGTK scrolling/opening unacceptable after these fixes and measurement confirms the remaining gap is engine compositing that the architecture cannot remove.
- If the gate opens, measure Linux Electron memory/scroll on the user's machine before committing; use the cost/footprint figures in the Decision gate section, and consider GTK4 only if Electron also fails.

### Final batched manual WebKitGTK checklist

Run once per change set in the real Tauri build on the user's machine:

- [ ] Wheel/drag/keyboard scroll feel: smooth native scrolling, no wheel lag, j/k/arrows/Home/End/PgUp/PgDn work across page boundaries with visible focus.
- [ ] Cached and uncached open latency: prefetched row opens from memory; server-only body opens in one hop with instant header, streaming body, and stale actions disabled until matching.
- [ ] Hostile mail stays inert in the reused iframe after many A→B switches: scripts/forms/links/inputs dead, remote content blocked by CSP, no duplicate listener behavior.
- [ ] 10k-row folder: loaded pages scroll smoothly, dropping the oldest page does not visibly jump scroll position, Home/End work.
- [ ] Folder restore, unread-only, and search preserve/restore the expected scroll and selection.
- [ ] All five themes render correctly.
- [ ] Reduced motion (pulse, narrow reader, compose transitions) behaves as configured.
- [ ] 150% scale layout, scrollbar gutter, and reader remain usable.
- [ ] OTP banner is reachable by keyboard and copies exactly the shown code in WebKitGTK.
