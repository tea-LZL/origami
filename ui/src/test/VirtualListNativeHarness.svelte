<script lang="ts">
  import VirtualList from "../lib/VirtualList.svelte";

  let {
    items,
    itemHeight = 40,
    restoreScroll = 0,
    restoreKey = "",
    onEndReached,
    onScrollPosition,
    onVisibleRange,
    onHover,
    activeId = null,
  }: {
    items: string[];
    itemHeight?: number;
    restoreScroll?: number;
    restoreKey?: string;
    onEndReached?: () => void;
    onScrollPosition?: (scrollTop: number) => void;
    onVisibleRange?: (range: { start: number; end: number }) => void;
    onHover?: (item: string) => void;
    activeId?: string | null;
  } = $props();
</script>

<VirtualList
  {items}
  {itemHeight}
  {restoreScroll}
  {restoreKey}
  {onEndReached}
  {onScrollPosition}
  {onVisibleRange}
  {onHover}
  {activeId}
  selectedId={(item) => item}
>
  {#snippet render(item: string)}
    <span>{item}</span>
  {/snippet}
</VirtualList>
