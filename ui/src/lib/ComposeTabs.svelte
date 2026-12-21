<script lang="ts">
  import {
    app,
    type ComposerSession,
    activateComposer,
    minimizeComposer,
    requestDiscardComposer,
  } from "./stores.svelte";

  const tabs = $derived(
    app.value.composerSessions.filter(
      (session) => app.value.heldSends[session.id] === undefined
        && app.value.sendingComposerId !== session.id,
    ),
  );

  function title(session: ComposerSession): string {
    const subject = session.draft.subject.trim();
    if (subject) return subject;
    const firstRecipient = session.draft.to
      .split(/[,\s]+/)
      .map((item) => item.trim())
      .find(Boolean);
    return firstRecipient ?? "New message";
  }

  function select(session: ComposerSession) {
    if (app.value.activeComposerId === session.id) {
      minimizeComposer();
    } else {
      activateComposer(session.id);
    }
  }

  function tabId(session: ComposerSession): string {
    return `compose-tab-${session.id}`;
  }

  let tabsEl = $state<HTMLElement | null>(null);
  let indicatorX = $state(0);
  let indicatorWidth = $state(0);
  let indicatorShown = $state(false);
  let indicatorReady = $state(false);
  // Non-reactive: the first placement must land without sliding in from the
  // left edge, so the transition is enabled one frame after it.
  let indicatorPlaced = false;

  function onTabKeydown(event: KeyboardEvent) {
    const keys = ["ArrowRight", "ArrowLeft", "Home", "End"];
    if (!keys.includes(event.key)) return;
    event.preventDefault();
    const list = (event.currentTarget as HTMLElement).closest(".compose-tabs");
    const tabs = Array.from(list?.querySelectorAll<HTMLButtonElement>(".tab-button") ?? []);
    if (tabs.length === 0) return;
    const index = tabs.indexOf(event.currentTarget as HTMLButtonElement);
    const next = event.key === "Home"
      ? 0
      : event.key === "End"
        ? tabs.length - 1
        : event.key === "ArrowRight"
          ? (index + 1) % tabs.length
          : (index - 1 + tabs.length) % tabs.length;
    tabs[next]?.focus();
  }

  // One indicator slides between tabs instead of restyling the active tab.
  // Only the transform is transitioned; the width follows the measured tab
  // immediately so no layout is animated. Measurement is keyed off the tab
  // set, so rapid switches always end on the active tab.
  $effect(() => {
    const activeId = app.value.activeComposerId;
    const visibleTabs = tabs;
    const host = tabsEl;
    if (!host || !activeId || visibleTabs.length === 0) {
      indicatorShown = false;
      return;
    }
    const findActive = () =>
      Array.from(host.querySelectorAll<HTMLElement>("[data-tab-id]")).find(
        (element) => element.dataset.tabId === activeId,
      );
    const measure = () => {
      const tab = findActive();
      if (!tab) {
        indicatorShown = false;
        return;
      }
      indicatorX = tab.offsetLeft;
      indicatorWidth = tab.offsetWidth;
      indicatorShown = true;
      if (!indicatorPlaced) {
        indicatorPlaced = true;
        requestAnimationFrame(() => (indicatorReady = true));
      }
    };
    measure();
    // Tab titles and the strip itself resize with the window, fonts and
    // draft subjects, so re-measure rather than trust one layout pass.
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    const activeTab = findActive();
    if (activeTab) observer.observe(activeTab);
    return () => observer.disconnect();
  });

  $effect(() => {
    const id = app.value.activeComposerId;
    if (!id) return;
    const frame = requestAnimationFrame(() => {
      document
        .getElementById(`compose-tab-${id}`)
        ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    });
    return () => cancelAnimationFrame(frame);
  });
</script>

{#if tabs.length > 0}
  <div class="compose-tabs" role="group" aria-label="Open messages" bind:this={tabsEl}>
    <span
      class="tab-indicator"
      class:shown={indicatorShown}
      class:ready={indicatorReady}
      aria-hidden="true"
      style:width="{indicatorWidth}px"
      style:transform="translateX({indicatorX}px)"
    ></span>
    {#each tabs as session (session.id)}
      {@const active = session.id === app.value.activeComposerId}
      <div class="tab" class:active data-tab-id={session.id}>
        <button
          type="button"
          id={tabId(session)}
          class="tab-button"
          aria-current={active ? "true" : undefined}
          tabindex={active ? 0 : -1}
          title={title(session)}
          onclick={() => select(session)}
          onkeydown={onTabKeydown}
        >
          {title(session)}
        </button>
        {#if session.saveState === "saving"}
          <span class="dot saving" role="status" aria-label="Saving draft"></span>
        {:else if session.syncState === "error"}
          <span class="dot error" role="status" aria-label="Sync failed"></span>
        {/if}
        <button
          type="button"
          class="tab-close"
          aria-label={`Discard draft: ${title(session)}`}
          onclick={() => requestDiscardComposer(session.id)}
        >×</button>
      </div>
    {/each}
  </div>
{/if}

<style>
  .compose-tabs {
    position: relative;
    flex-shrink: 0;
    display: flex;
    align-items: stretch;
    gap: 2px;
    padding: 4px 8px 0;
    border-top: 1px solid var(--border);
    background: color-mix(in oklab, var(--bg-sunken) 70%, var(--bg-raised));
    overflow-x: auto;
  }
  /* Sized and moved from the active tab by script; only transform animates. */
  .tab-indicator {
    position: absolute;
    top: 4px;
    bottom: 0;
    left: 0;
    border: 1px solid var(--border);
    border-bottom: none;
    border-radius: var(--radius-sm) var(--radius-sm) 0 0;
    background: var(--bg-raised);
    box-shadow: inset 0 2px 0 var(--accent);
    pointer-events: none;
    opacity: 0;
  }
  .tab-indicator.shown { opacity: 1; }
  .tab-indicator.ready { transition: transform 120ms ease; }
  /* Gmail-style headers: the active composer expands, inactive ones stay
     compact until hovered or focused. */
  .tab {
    position: relative;
    z-index: 1;
    flex-shrink: 0;
    display: flex;
    align-items: center;
    max-width: 170px;
    border-radius: var(--radius-sm) var(--radius-sm) 0 0;
    color: var(--fg-muted);
  }
  .tab:hover:not(.active) { background: color-mix(in oklab, var(--accent) 7%, var(--bg-raised)); }
  .tab.active { color: var(--fg); max-width: 240px; }
  .tab-button {
    max-width: 140px;
    min-height: var(--control-lg);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    padding: 5px 4px 5px 10px;
    font-size: var(--fs-11);
    font-weight: 600;
  }
  .tab.active .tab-button { max-width: 200px; }
  .tab-close {
    width: var(--control-md);
    height: var(--control-md);
    margin-right: 4px;
    border-radius: 50%;
    font-size: var(--fs-12);
    color: var(--fg-subtle);
    opacity: 0;
  }
  .tab:hover .tab-close,
  .tab:focus-within .tab-close,
  .tab.active .tab-close { opacity: 1; }
  .tab-close:hover { background: var(--bg-sunken); color: var(--fg); }
  .dot {
    width: 7px;
    height: 7px;
    margin-inline: 3px;
    border-radius: 50%;
    flex-shrink: 0;
  }
  .dot.saving {
    background: var(--accent);
    animation: dot-pulse 1.2s ease-in-out infinite;
  }
  .dot.error { background: var(--warning); }
  @keyframes dot-pulse {
    0%, 100% { opacity: 0.35; }
    50% { opacity: 1; }
  }
  @media (prefers-reduced-motion: reduce) {
    .dot.saving { animation: none; }
  }
</style>
