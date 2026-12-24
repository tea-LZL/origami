<!-- Native-scroll message list. Loaded rows render in a plain overflow scroller:
     scrolling costs no JavaScript per frame, and content-visibility lets the
     engine skip layout/paint for offscreen rows. At most 600 rows are mounted
     in a sliding window that follows the active row, restores around the saved
     scroll position, and shifts via sentinels at either edge of the window. -->

<script lang="ts" generics="T">
  import { untrack, type Snippet } from "svelte";

  interface Props {
    items: T[];
    itemHeight: number;
    render: Snippet<[T, number]>;
    onSelect?: (item: T, event: MouseEvent | KeyboardEvent) => void;
    onOpen?: (item: T, event: MouseEvent | KeyboardEvent) => void;
    onContextMenu?: (item: T, event: MouseEvent) => void;
    onHover?: (item: T) => void;
    onVisibleRange?: (range: { start: number; end: number }) => void;
    selectedId?: (item: T) => string | null;
    activeId?: string | null;
    isSelected?: (item: T) => boolean;
    isUnread?: (item: T) => boolean;
    onEndReached?: () => void;
    restoreScroll?: number;
    restoreKey?: string;
    onScrollPosition?: (scrollTop: number) => void;
    /** Row should play its one-shot arrival pulse. */
    isPulsing?: (item: T) => boolean;
    /** The arrival pulse finished on this row. */
    onPulseEnd?: (item: T) => void;
  }

  let {
    items,
    itemHeight,
    render,
    onSelect,
    onOpen,
    onContextMenu,
    onHover,
    onVisibleRange,
    selectedId,
    activeId = null,
    isSelected,
    isUnread,
    onEndReached,
    restoreScroll = 0,
    restoreKey = "",
    onScrollPosition,
    isPulsing,
    onPulseEnd,
  }: Props = $props();

  const MAX_RENDERED_ROWS = 600;
  const WINDOW_SHIFT_ROWS = 300;
  const ACTIVE_EDGE_MARGIN = 100;
  const RESTORE_EDGE_MARGIN = 100;
  const END_FALLBACK_MARGIN_PX = 400;

  let scroller: HTMLDivElement | null = $state(null);
  let topSentinel: HTMLDivElement | null = $state(null);
  let bottomSentinel: HTMLDivElement | null = $state(null);
  let windowStart = $state(0);

  let lastScrollAt = 0;
  let hasScrolled = false;
  let baselineKey: string | undefined = undefined;
  let previousLength = 0;
  let previousFirstItem: T | undefined = undefined;
  let previousLastItem: T | undefined = undefined;

  let pendingAdjust = 0;
  let pendingAdjustFrame: number | null = null;
  let pendingAdjustScheduled = false;
  let pendingRestoreFrame: number | null = null;
  let pendingRestoreScheduled = false;
  let restoreApplied = false;
  let restoreKeyApplied: string | undefined = undefined;
  let restoreNodeApplied: HTMLDivElement | null = null;
  let followedActiveIndex: number | undefined = undefined;
  let rangeFrame: number | null = null;
  let rangeScheduled = false;
  let lastRangeStart = -1;
  let lastRangeEnd = -1;

  const maxStart = $derived(Math.max(0, items.length - MAX_RENDERED_ROWS));
  const sliceStart = $derived(Math.max(0, Math.min(windowStart, maxStart)));
  const renderedItems = $derived(
    items.slice(sliceStart, sliceStart + MAX_RENDERED_ROWS),
  );
  const activeIndex = $derived.by(() => {
    if (activeId == null || !selectedId) return -1;
    const id = activeId;
    for (let index = 0; index < items.length; index += 1) {
      if (selectedId(items[index]) === id) return index;
    }
    return -1;
  });
  const activeRowRendered = $derived(
    activeIndex >= sliceStart && activeIndex < sliceStart + renderedItems.length,
  );

  function clamp(value: number, min: number, max: number): number {
    return Math.max(min, Math.min(value, max));
  }

  function clampStart(value: number, length: number): number {
    return clamp(value, 0, Math.max(0, length - MAX_RENDERED_ROWS));
  }

  function initialWindowStart(
    list: T[],
    top: number,
    height: number,
    currentActiveId: string | null,
  ): number {
    const max = Math.max(0, list.length - MAX_RENDERED_ROWS);
    if (max === 0) return 0;
    const row = Math.max(0, Math.floor(top / Math.max(1, height)));
    let active = -1;
    if (currentActiveId != null && selectedId) {
      active = list.findIndex((item) => selectedId(item) === currentActiveId);
    }
    let start = clamp(row - RESTORE_EDGE_MARGIN, 0, max);
    if (active >= 0) {
      if (Math.abs(active - row) >= MAX_RENDERED_ROWS) {
        // Both cannot fit in one window; keep the selected row visible.
        start = clamp(
          active - Math.floor(MAX_RENDERED_ROWS / 2),
          0,
          max,
        );
      } else {
        const low = Math.min(row, active);
        const high = Math.max(row, active);
        const lower = Math.max(0, high - MAX_RENDERED_ROWS + 1);
        const upper = Math.min(low, max);
        if (lower <= upper) {
          start = clamp(active - ACTIVE_EDGE_MARGIN, lower, upper);
        } else {
          start = clamp(
            active - Math.floor(MAX_RENDERED_ROWS / 2),
            0,
            max,
          );
        }
      }
    }
    // Guarantee the restored row is inside the mounted window.
    if (row < start) start = row;
    if (row >= start + MAX_RENDERED_ROWS) start = row - MAX_RENDERED_ROWS + 1;
    return clamp(start, 0, max);
  }

  function cancelPendingAdjust() {
    if (pendingAdjustScheduled && pendingAdjustFrame !== null) {
      cancelAnimationFrame(pendingAdjustFrame);
    }
    pendingAdjustScheduled = false;
    pendingAdjustFrame = null;
    pendingAdjust = 0;
  }

  function scheduleScrollAdjust(deltaPx: number) {
    if (deltaPx === 0 || !scroller) return;
    pendingAdjust += deltaPx;
    if (pendingAdjustScheduled) return;
    pendingAdjustScheduled = true;
    pendingAdjustFrame = requestAnimationFrame(() => {
      pendingAdjustScheduled = false;
      pendingAdjustFrame = null;
      const delta = pendingAdjust;
      pendingAdjust = 0;
      if (!scroller) return;
      scroller.scrollTop = Math.max(0, scroller.scrollTop + delta);
    });
  }

  function cancelRangeFrame() {
    if (rangeScheduled && rangeFrame !== null) cancelAnimationFrame(rangeFrame);
    rangeScheduled = false;
    rangeFrame = null;
  }

  function cancelRestoreFrame() {
    if (pendingRestoreScheduled && pendingRestoreFrame !== null) {
      cancelAnimationFrame(pendingRestoreFrame);
    }
    pendingRestoreScheduled = false;
    pendingRestoreFrame = null;
  }

  function emitVisibleRange(force: boolean) {
    const node = scroller;
    if (!node) return;
    const start = sliceStart;
    const count = renderedItems.length;
    if (count === 0) {
      if (force) {
        lastRangeStart = 0;
        lastRangeEnd = 0;
        onVisibleRange?.({ start: 0, end: 0 });
      }
      return;
    }
    const height = Math.max(1, itemHeight);
    const first = Math.max(0, Math.floor(node.scrollTop / height));
    const visibleCount = Math.max(1, Math.ceil(node.clientHeight / height));
    const range = {
      start: start + Math.max(0, first - 2),
      end: Math.min(count, first + visibleCount + 2) + start,
    };
    if (!force && range.start === lastRangeStart && range.end === lastRangeEnd) return;
    lastRangeStart = range.start;
    lastRangeEnd = range.end;
    onVisibleRange?.(range);
  }

  function scheduleRange() {
    if (rangeScheduled) return;
    rangeScheduled = true;
    rangeFrame = requestAnimationFrame(() => {
      rangeScheduled = false;
      rangeFrame = null;
      emitVisibleRange(false);
    });
  }

  function shiftWindowUp() {
    const start = sliceStart;
    if (start <= 0) return;
    const nextStart = Math.max(0, start - WINDOW_SHIFT_ROWS);
    const shifted = start - nextStart;
    if (shifted <= 0) return;
    windowStart = nextStart;
    scheduleScrollAdjust(shifted * Math.max(1, itemHeight));
  }

  function handleEndReached() {
    const listLength = items.length;
    const start = sliceStart;
    if (start + MAX_RENDERED_ROWS < listLength) {
      const max = Math.max(0, listLength - MAX_RENDERED_ROWS);
      const nextStart = Math.min(max, start + WINDOW_SHIFT_ROWS);
      const shifted = nextStart - start;
      if (shifted <= 0) return;
      windowStart = nextStart;
      scheduleScrollAdjust(-shifted * Math.max(1, itemHeight));
      return;
    }
    onEndReached?.();
  }

  function checkEndFallback(node: HTMLDivElement) {
    const remaining = node.scrollHeight - (node.scrollTop + node.clientHeight);
    if (remaining < END_FALLBACK_MARGIN_PX) handleEndReached();
  }

  // Restore the saved position once when the list (restoreKey) changes. The
  // mounted window is chosen around the saved row and the active row first.
  $effect(() => {
    const key = restoreKey;
    const node = scroller;
    // Only mount and actual restoreKey/scroller changes re-apply restoration;
    // unrelated parent re-renders must not reset the mounted window.
    if (restoreApplied && key === restoreKeyApplied && node === restoreNodeApplied) return;
    restoreApplied = true;
    restoreKeyApplied = key;
    restoreNodeApplied = node;
    untrack(() => {
      cancelPendingAdjust();
      cancelRestoreFrame();
      cancelRangeFrame();
      const list = items;
      const top = restoreScroll ?? 0;
      const height = Math.max(1, itemHeight);
      const nextStart = initialWindowStart(list, top, height, activeId);
      windowStart = nextStart;
      // The restore window already accounts for the active row, so the
      // follow effect must not immediately recenter away from it.
      followedActiveIndex = activeIndex;
      hasScrolled = false;
      baselineKey = key;
      previousLength = list.length;
      previousFirstItem = list[0];
      previousLastItem = list[list.length - 1];
      lastRangeStart = -1;
      lastRangeEnd = -1;
      if (!node) return;
      pendingRestoreScheduled = true;
      pendingRestoreFrame = requestAnimationFrame(() => {
        pendingRestoreScheduled = false;
        pendingRestoreFrame = null;
        if (!node.isConnected) return;
        // The active-follow window may have moved since this rAF was queued;
        // apply the saved absolute offset against the current slice start.
        const currentStart = untrack(() => sliceStart);
        const currentHeight = Math.max(1, untrack(() => itemHeight));
        node.scrollTop = Math.max(0, top - currentStart * currentHeight);
      });
    });
  });

  // Passive scroll listener records absolute position for folder restore and
  // stamps the hover guard. It never updates per-scroll reactive state.
  $effect(() => {
    if (!scroller) return;
    const node = scroller;
    const onScroll = () => {
      hasScrolled = true;
      lastScrollAt = performance.now();
      const height = Math.max(1, itemHeight);
      onScrollPosition?.(sliceStart * height + node.scrollTop);
      if (typeof IntersectionObserver !== "function") {
        checkEndFallback(node);
      }
      scheduleRange();
    };
    node.addEventListener("scroll", onScroll, { passive: true });
    return () => node.removeEventListener("scroll", onScroll);
  });

  // Without IntersectionObserver, run the distance fallback once on mount too.
  $effect(() => {
    const node = scroller;
    if (!node || typeof IntersectionObserver === "function") return;
    untrack(() => checkEndFallback(node));
  });

  // Viewport prefetch fires on mount/restore/slice changes, and scroll events
  // only recompute once per animation frame when the range actually changes.
  $effect(() => {
    const key = restoreKey;
    const start = sliceStart;
    const count = renderedItems.length;
    const node = scroller;
    void key;
    void start;
    void count;
    if (!node || count === 0) return;
    untrack(() => emitVisibleRange(true));
  });

  // Keep the mounted window following the active row. Crossing the edge margin
  // recenters the window on the selection. Deliberately does not depend on
  // restoreKey: initialWindowStart already accounts for the active row, and a
  // folder restore must not be overridden by a second recenter pass.
  $effect(() => {
    const length = items.length;
    const active = activeIndex;
    untrack(() => {
      if (length <= MAX_RENDERED_ROWS) {
        if (windowStart !== 0) windowStart = 0;
        followedActiveIndex = active;
        return;
      }
      const max = Math.max(0, length - MAX_RENDERED_ROWS);
      if (windowStart > max) windowStart = max;
      if (followedActiveIndex === undefined) {
        followedActiveIndex = active;
        return;
      }
      if (active === followedActiveIndex) return;
      followedActiveIndex = active;
      if (active < 0) return;
      const start = sliceStart;
      const safeLow = start + ACTIVE_EDGE_MARGIN;
      const safeHigh = start + MAX_RENDERED_ROWS - ACTIVE_EDGE_MARGIN;
      if (active >= safeLow && active < safeHigh) return;
      const next = clamp(
        active - Math.floor(MAX_RENDERED_ROWS / 2),
        0,
        max,
      );
      if (next !== start) windowStart = next;
    });
  });

  // Tail-only append handling: when the list grows past the cap at its tail
  // after the user has scrolled, advance the window and compensate scrollTop
  // once. Mid-list inserts (thread expansion) never match the tail predicate.
  $effect(() => {
    const key = restoreKey;
    const list = items;
    const length = list.length;
    if (baselineKey !== key) {
      baselineKey = key;
      previousLength = length;
      previousFirstItem = list[0];
      previousLastItem = list[length - 1];
      return;
    }
    const appended =
      length > previousLength
      && previousLength > 0
      && list[0] === previousFirstItem
      && list[previousLength - 1] === previousLastItem;
    const oldLength = previousLength;
    previousLength = length;
    previousFirstItem = list[0];
    previousLastItem = list[length - 1];
    if (!appended) return;
    const oldStart = untrack(() => sliceStart);
    const wasAtTail = oldStart + MAX_RENDERED_ROWS >= oldLength;
    if (!wasAtTail || !hasScrolled) return;
    const nextStart = Math.max(0, length - MAX_RENDERED_ROWS);
    if (nextStart <= oldStart) return;
    const dropped = nextStart - oldStart;
    windowStart = nextStart;
    scheduleScrollAdjust(-dropped * Math.max(1, itemHeight));
  });

  // Top sentinel shifts the window up when the user scrolls to its top edge.
  $effect(() => {
    const root = scroller;
    const target = topSentinel;
    if (!root || !target || typeof IntersectionObserver !== "function") return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            shiftWindowUp();
            break;
          }
        }
      },
      { root, rootMargin: "400px" },
    );
    observer.observe(target);
    return () => observer.disconnect();
  });

  // Bottom sentinel either shifts down within already-loaded rows or asks for
  // the next page once the mounted window reaches the end of the list.
  $effect(() => {
    const root = scroller;
    const target = bottomSentinel;
    if (!root || !target || typeof IntersectionObserver !== "function") return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            handleEndReached();
            break;
          }
        }
      },
      { root, rootMargin: "400px" },
    );
    observer.observe(target);
    return () => observer.disconnect();
  });

  function trackScroller(node: HTMLDivElement) {
    scroller = node;
    return {
      destroy() {
        cancelPendingAdjust();
        cancelRangeFrame();
        cancelRestoreFrame();
        if (scroller === node) scroller = null;
      },
    };
  }

  // WebKitGTK/GTK smooth-scrolls wheel deltas on its own schedule. Drive
  // scrollTop directly instead so the list tracks the wheel immediately.
  function wheelScroll(node: HTMLDivElement) {
    const onWheel = (event: WheelEvent) => {
      // Ctrl+wheel is pinch-zoom; leave it to the browser.
      if (event.ctrlKey) return;
      let delta = event.deltaY;
      // Horizontal overflow is hidden; treat horizontal wheel as vertical only
      // when there is no vertical component and Shift isn't held.
      if (delta === 0 && !event.shiftKey) delta = event.deltaX;
      if (delta === 0) return;
      event.preventDefault();
      if (event.deltaMode === 1) delta *= 33;
      else if (event.deltaMode === 2) delta *= node.clientHeight;
      node.scrollTop += delta;
    };
    node.addEventListener("wheel", onWheel, { passive: false });
    return {
      destroy() {
        node.removeEventListener("wheel", onWheel);
      },
    };
  }

  function key(item: T): string | number {
    if (selectedId) {
      const s = selectedId(item);
      if (s != null) return s;
    }
    try {
      return JSON.stringify(item);
    } catch {
      return Math.random();
    }
  }

  function hoverGuard(item: T) {
    // WebKit re-reports hover as content scrolls under a stationary pointer;
    // prefetching then turns a wheel gesture into a burst of IPC work.
    if (performance.now() - lastScrollAt < 200) return;
    onHover?.(item);
  }

  function onRowKeydown(event: KeyboardEvent, item: T) {
    if (event.key !== "Enter") return;
    event.preventDefault();
    if (onOpen) onOpen(item, event);
    else onSelect?.(item, event);
  }
</script>

<div
  class="virtual"
  data-navigation="message-list"
  use:trackScroller
  use:wheelScroll
  role="listbox"
  aria-label="Messages"
  aria-keyshortcuts="J K ArrowDown ArrowUp Enter Space T S Shift+F10 Home End PageUp PageDown"
  aria-multiselectable="true"
  tabindex={activeRowRendered ? -1 : 0}
>
  <div
    class="load-sentinel load-sentinel-top"
    data-list-top
    bind:this={topSentinel}
    aria-hidden="true"
  ></div>
  {#each renderedItems as item, i (key(item))}
    <div
      class="row"
      class:pulse={isPulsing?.(item) ?? false}
      class:active={activeId != null && selectedId?.(item) === activeId}
      class:checked={isSelected?.(item) ?? false}
      class:unread={isUnread?.(item) ?? false}
      data-item-id={selectedId?.(item) ?? undefined}
      style:height="{itemHeight}px"
      style:content-visibility="auto"
      style:contain-intrinsic-size="auto {itemHeight}px"
      role="option"
      aria-selected={isSelected?.(item) ?? false}
      tabindex={activeId != null && selectedId?.(item) === activeId ? 0 : -1}
      onclick={(event) => onSelect?.(item, event)}
      ondblclick={(event) => onOpen?.(item, event)}
      oncontextmenu={(event) => {
        event.preventDefault();
        onContextMenu?.(item, event);
      }}
      onmouseenter={() => hoverGuard(item)}
      onkeydown={(event) => onRowKeydown(event, item)}
      onanimationend={(event) => {
        // The pulse animates a ::after overlay; its events target the row.
        if (event.target !== event.currentTarget) return;
        if (isPulsing?.(item)) onPulseEnd?.(item);
      }}
    >
      {@render render(item, sliceStart + i)}
    </div>
  {/each}
  <div
    class="load-sentinel"
    data-list-sentinel
    bind:this={bottomSentinel}
    aria-hidden="true"
  ></div>
</div>

<style>
  .virtual {
    flex: 1 1 0;
    width: 100%;
    height: auto;
    min-height: 0;
    overflow-y: auto;
    overflow-x: hidden;
    scrollbar-gutter: stable;
    /* Overlay scrollbars (WebKitGTK/GTK) float over content and reserve no
       gutter; reserve a padding zone so rows stop before the scrollbar. */
    padding-right: 10px;
    overscroll-behavior: contain;
    background: transparent;
  }
  .row {
    position: relative;
    display: block;
    width: 100%;
    text-align: left;
    background: transparent;
    border: none;
    border-bottom: 1px solid color-mix(in oklab, var(--border) 82%, var(--paper-highlight));
    padding: var(--space-4) var(--space-5);
    color: var(--fg);
    cursor: pointer;
    transition: none;
    content-visibility: auto;
  }
  .row:hover {
    background: var(--row-hover-bg);
  }
  .row.active {
    background: color-mix(in oklab, var(--accent) 10%, var(--bg-raised));
    color: var(--fg);
  }
  .row.active::before {
    content: "";
    position: absolute;
    top: 9px;
    bottom: 9px;
    left: 5px;
    width: 3px;
    border-radius: 999px;
    background: var(--accent);
    pointer-events: none;
  }
  .row:focus-visible {
    z-index: 1;
    outline-offset: -2px;
  }
  .row.checked:not(.active) {
    background: color-mix(in oklab, var(--accent) 8%, transparent);
  }
  .row.unread {
    background: color-mix(in oklab, var(--accent) 7%, var(--bg-raised));
  }
  .row.unread:hover {
    background: var(--row-hover-bg);
  }
  .row.unread.active {
    background: color-mix(in oklab, var(--accent) 10%, var(--bg-raised));
  }
  /* Press feedback stays on the background: no transform, so rows never shift. */
  .row:active,
  .row.unread:active,
  .row.checked:active {
    background: color-mix(in oklab, var(--accent) 12%, var(--bg-raised));
  }
  .load-sentinel {
    width: 100%;
    height: 1px;
    pointer-events: none;
  }
  @media (forced-colors: active) {
    .row.unread {
      background: transparent;
    }
  }
</style>
