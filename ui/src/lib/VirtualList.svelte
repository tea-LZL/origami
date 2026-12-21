<!-- Simple windowed list with a fixed row height. Renders only the
     visible window of items plus a small overscan, keeping 10k-message
     folders at a steady 60fps. -->

<script lang="ts" generics="T">
  import type { Snippet } from "svelte";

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

  let scroller: HTMLDivElement | null = $state(null);
  let scrollTop = $state(0);
  let viewportHeight = $state(0);
  let scrollFrame: number | null = null;
  let lastScrollAt = 0;

  const overscan = 6;

  $effect(() => {
    const _key = restoreKey;
    const top = restoreScroll;
    void _key;
    if (!scroller) return;
    scroller.scrollTop = top;
    scrollTop = top;
  });

  const total = $derived(items.length);
  const startIndex = $derived(
    Math.max(0, Math.floor(scrollTop / itemHeight) - overscan),
  );
  const endIndex = $derived(
    Math.min(
      total,
      Math.ceil((scrollTop + viewportHeight) / itemHeight) + overscan,
    ),
  );
  const visible = $derived(items.slice(startIndex, endIndex));
  const offsetY = $derived(startIndex * itemHeight);
  const totalHeight = $derived(total * itemHeight);

  $effect(() => {
    onVisibleRange?.({ start: startIndex, end: endIndex });
  });

  function onScroll() {
    if (!scroller) return;
    if (scrollFrame !== null) return;
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = null;
      if (!scroller) return;
      lastScrollAt = performance.now();
      scrollTop = scroller.scrollTop;
      onScrollPosition?.(scrollTop);
      if (scrollTop + scroller.clientHeight >= scroller.scrollHeight - itemHeight * 4) {
        onEndReached?.();
      }
    });
  }

  function measureViewport(node: HTMLDivElement) {
    scroller = node;
    const update = () => viewportHeight = node.clientHeight;
    const observer = new ResizeObserver(update);
    observer.observe(node);
    update();
    if (restoreScroll > 0) node.scrollTop = restoreScroll;
    return {
      destroy() {
        observer.disconnect();
        if (scrollFrame !== null) cancelAnimationFrame(scrollFrame);
        scrollFrame = null;
        if (scroller === node) scroller = null;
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
  use:measureViewport
  onscroll={onScroll}
  role="listbox"
  aria-label="Messages"
  aria-keyshortcuts="J K Enter Space T S Shift+F10"
  aria-multiselectable="true"
  tabindex={activeId == null ? 0 : -1}
>
  <div class="spacer" style:height="{totalHeight}px">
    <div class="window" style:transform="translateY({offsetY}px)">
      {#each visible as item, i (key(item))}
        <div
          class="row"
          class:pulse={isPulsing?.(item) ?? false}
          class:active={activeId != null && selectedId?.(item) === activeId}
          class:checked={isSelected?.(item) ?? false}
          class:unread={isUnread?.(item) ?? false}
          data-item-id={selectedId?.(item) ?? undefined}
          style:height="{itemHeight}px"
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
          {@render render(item, startIndex + i)}
        </div>
      {/each}
    </div>
  </div>
</div>

<style>
  .virtual {
    flex: 1 1 0;
    width: 100%;
    height: auto;
    min-height: 0;
    overflow-y: auto;
    overflow-x: hidden;
    background: transparent;
  }
  .spacer {
    position: relative;
    width: 100%;
  }
  .window {
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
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
  }
  .row:hover {
    background: color-mix(in oklab, var(--bg-sunken) 84%, var(--accent));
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
    background: color-mix(in oklab, var(--bg-sunken) 84%, var(--accent));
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
  @media (forced-colors: active) {
    .row.unread {
      background: transparent;
    }
  }
</style>
