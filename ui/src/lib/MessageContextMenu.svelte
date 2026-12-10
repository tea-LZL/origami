<script lang="ts">
  import { onMount } from "svelte";

  export type MoveRole = "Junk" | "Archive" | "Trash";

  interface Props {
    x: number;
    y: number;
    seen: boolean;
    selectionCount: number;
    onMarkSeen: (seen: boolean) => void;
    onMove: (role: MoveRole) => void;
    onForwardAttachment: () => void;
    onCreateRule: () => void;
    onClose: () => void;
  }

  let {
    x,
    y,
    seen,
    selectionCount,
    onMarkSeen,
    onMove,
    onForwardAttachment,
    onCreateRule,
    onClose,
  }: Props = $props();

  let menuEl: HTMLDivElement | null = $state(null);
  // Positioned in onMount so the entry animation can be measured and clamped.
  let left = $state(0);
  let top = $state(0);

  function items(): HTMLButtonElement[] {
    return menuEl
      ? [...menuEl.querySelectorAll<HTMLButtonElement>("[role='menuitem']")]
      : [];
  }

  onMount(() => {
    if (!menuEl) return;
    // offsetWidth/height ignore the entry transform, unlike getBoundingClientRect.
    left = Math.max(8, Math.min(x, window.innerWidth - menuEl.offsetWidth - 8));
    top = Math.max(8, Math.min(y, window.innerHeight - menuEl.offsetHeight - 8));
    menuEl.style.left = `${left}px`;
    menuEl.style.top = `${top}px`;
    items()[0]?.focus();

    const onPointerDown = (event: PointerEvent) => {
      if (menuEl && !menuEl.contains(event.target as Node)) onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" || event.key === "Tab") {
        event.preventDefault();
        onClose();
        return;
      }
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const list = items();
      if (list.length === 0) return;
      const current = list.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === "Home"
        ? 0
        : event.key === "End"
        ? list.length - 1
        : event.key === "ArrowDown"
        ? (current + 1) % list.length
        : (current - 1 + list.length) % list.length;
      list[next]?.focus();
    };
    const onScroll = () => onClose();
    const onResize = () => onClose();

    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
    };
  });
</script>

<div
  class="context-menu"
  role="menu"
  aria-label={selectionCount > 1 ? `${selectionCount} message actions` : "Message actions"}
  bind:this={menuEl}
  style:left="{left}px"
  style:top="{top}px"
>
  <button type="button" role="menuitem" onclick={() => onMarkSeen(!seen)}>
    {seen ? "Mark as unread" : "Mark as read"}
  </button>
  <div class="separator" role="separator"></div>
  <button type="button" role="menuitem" onclick={() => onMove("Archive")}>Archive</button>
  <button type="button" role="menuitem" onclick={() => onMove("Junk")}>Junk</button>
  <button type="button" role="menuitem" class="danger" onclick={() => onMove("Trash")}>Trash</button>
  <div class="separator" role="separator"></div>
  <button type="button" role="menuitem" onclick={onCreateRule}>Create rule from sender…</button>
  {#if selectionCount === 1}
    <button type="button" role="menuitem" onclick={onForwardAttachment}>Forward as attachment…</button>
  {/if}
</div>

<style>
  .context-menu {
    position: fixed;
    z-index: 90;
    min-width: 190px;
    padding: 5px;
    display: grid;
    gap: 1px;
    background: var(--glass-strong);
    border: 1px solid var(--glass-border);
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-float);
    animation: surface-in var(--transition-fast) both;
  }
  button {
    width: 100%;
    padding: 7px 10px;
    border-radius: var(--radius-sm);
    text-align: left;
    font-size: var(--fs-12);
    color: var(--fg);
  }
  button:hover,
  button:focus-visible {
    background: color-mix(in oklab, var(--accent) 12%, var(--bg-sunken));
  }
  button.danger {
    color: var(--danger);
  }
  button.danger:hover,
  button.danger:focus-visible {
    background: color-mix(in oklab, var(--danger) 12%, transparent);
  }
  .separator {
    height: 1px;
    margin: 4px 6px;
    background: var(--border);
  }
</style>
