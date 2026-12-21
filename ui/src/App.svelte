<script lang="ts">
  import { onMount, type Component } from "svelte";
  import { invoke } from "@tauri-apps/api/core";
  import {
    app,
    applyFontScale,
    applyInterfaceScale,
    applyThemePreference,
    bootstrap,
    commitPaneWidth,
    minimizeComposer,
    openComposer,
    undoSend,
    updatePaneWidth,
    undoLastMessageAction,
  } from "./lib/stores.svelte";
  import { focusNavigationTarget, type NavigationShortcut } from "./lib/navigation";
  import Titlebar from "./lib/Titlebar.svelte";
  import OrigamiArtwork from "./lib/OrigamiArtwork.svelte";
  import Sidebar from "./lib/Sidebar.svelte";
  import ThreadList from "./lib/ThreadList.svelte";
  import MessageView from "./lib/MessageView.svelte";
  import ComposeTabs from "./lib/ComposeTabs.svelte";
  import AddAccount from "./lib/AddAccount.svelte";
  import Preferences from "./lib/Preferences.svelte";
  import Outbox from "./lib/Outbox.svelte";
  import CommandPalette from "./lib/CommandPalette.svelte";
  import ShortcutsDialog from "./lib/ShortcutsDialog.svelte";
  import PaneSplitter from "./lib/PaneSplitter.svelte";
  import { dispatchCommand } from "./lib/commands";

  interface AppInfo {
    name: string;
    coreVersion: string;
    shellVersion: string;
  }

  let info: AppInfo | null = $state(null);
  let addAccount: { show: () => void } | null = $state(null);
  let ComposePaneComponent: Component | null = $state(null);
  // True while the compose pane is on screen, including the ~120 ms exit
  // transition after activeComposer clears. Set from an effect, so on the
  // render that clears activeComposer it is still true from the previous
  // state and the pane is never unmounted mid-transition.
  let composeMounted = $state(false);
  const activeComposer = $derived(
    app.value.composerSessions.find((session) => session.id === app.value.activeComposerId)
      ?? null,
  );
  const composerVisible = $derived(activeComposer !== null || composeMounted);
  let now = $state(Date.now());
  const heldSends = $derived(
    Object.entries(app.value.heldSends).map(([id, deadline]) => ({
      id,
      remaining: Math.max(0, Math.ceil((deadline - now) / 1000)),
    })),
  );

  $effect(() => {
    if (Object.keys(app.value.heldSends).length === 0) return;
    now = Date.now();
    const timer = setInterval(() => (now = Date.now()), 250);
    return () => clearInterval(timer);
  });

  $effect(() => {
    const notice = app.value.lastNotice;
    if (!notice) return;
    const timer = setTimeout(() => {
      if (app.value.lastNotice === notice) app.value.lastNotice = null;
    }, 5000);
    return () => clearTimeout(timer);
  });

  $effect(() => {
    if (app.value.composerSessions.length > 0 && !ComposePaneComponent) {
      import("./lib/ComposePane.svelte").then((module) => {
        ComposePaneComponent = module.default;
      });
    }
  });

  // Hold the compose pane mounted for its exit transition, then let it go.
  // The timeout is the fallback for when no transitionend arrives.
  $effect(() => {
    if (activeComposer) {
      composeMounted = true;
      return;
    }
    const timer = setTimeout(() => (composeMounted = false), 120);
    return () => clearTimeout(timer);
  });

  $effect(() => {
    const root = document.documentElement;
    applyThemePreference(app.value.theme);
    root.dataset.density = app.value.density;
    root.dataset.motion = app.value.motion;
    applyFontScale(app.value.fontScale);
    applyInterfaceScale(app.value.interfaceScale);
  });

  onMount(async () => {
    try {
      info = await invoke<AppInfo>("app_info");
    } catch (error) {
      info = { name: "Origami", coreVersion: "unknown", shellVersion: "unknown" };
      app.value.lastError = `Could not read application diagnostics: ${String(error)}`;
    }
    await bootstrap();
  });

  function onKeydown(e: KeyboardEvent) {
    if (e.key === "Escape") {
      if (app.value.commandPaletteOpen) {
        e.preventDefault();
        app.value.commandPaletteOpen = false;
        return;
      }
      if (app.value.shortcutsOpen) {
        e.preventDefault();
        app.value.shortcutsOpen = false;
        return;
      }
      if (app.value.preferencesOpen) {
        e.preventDefault();
        app.value.preferencesOpen = false;
        return;
      }
      if (app.value.outboxAccountId) {
        e.preventDefault();
        app.value.outboxAccountId = null;
        return;
      }
      if (app.value.activeComposerId !== null) {
        e.preventDefault();
        minimizeComposer();
      }
      return;
    }
    if (dispatchCommand(e)) return;
    const target = e.target as HTMLElement | null;
    const protectedTarget = target?.closest(
      "input, textarea, select, [contenteditable='true'], [role='dialog'], [role='menu'], [popover], [aria-haspopup='listbox']",
    );
    if (
      e.altKey
      && !e.metaKey
      && !e.ctrlKey
      && !e.shiftKey
      && ["1", "2", "3"].includes(e.key)
    ) {
      if (protectedTarget || app.value.activeComposerId !== null || app.value.preferencesOpen || app.value.outboxAccountId) return;
      e.preventDefault();
      focusNavigationTarget(e.key as NavigationShortcut, app.value.selectedEnvelope?.id ?? null);
      return;
    }
  }
</script>

<svelte:window onkeydown={onKeydown} />

<div class="shell">
  <Titlebar />

  <main class="content" aria-label="Origami mail workspace" aria-keyshortcuts="Alt+1 Alt+2 Alt+3">
    {#if !info || !app.value.ready}
      <div class="loading" role="status" aria-live="polite">
        <OrigamiArtwork variant="launch" theme={app.value.theme} className="launch-art" loading="eager" />
        <p>Loading Origami…</p>
      </div>
    {:else if app.value.accounts.length === 0}
      <div class="empty">
        <OrigamiArtwork variant="hero" theme={app.value.theme} className="hero-art" />
        <h2>No accounts configured</h2>
        <p>Add an email account to get started.</p>
        <button class="add-btn" onclick={() => addAccount?.show()}>Add account</button>
      </div>
    {:else}
      <div
        class="pane-row"
        class:two-pane={app.value.sidebarCollapsed}
        class:reading={app.value.listCollapsed}
        style={`--sidebar-width: ${app.value.sidebarWidth}px; --thread-width: ${app.value.threadListWidth}px;`}
      >
        {#if !app.value.sidebarCollapsed}
          <Sidebar onadd={() => addAccount?.show()} />
          <PaneSplitter
            value={app.value.sidebarWidth}
            min={200}
            max={420}
            label="Sidebar width"
            onResize={(width) => updatePaneWidth("sidebar", width)}
            onResizeEnd={commitPaneWidth}
          />
        {/if}
        {#if !app.value.listCollapsed}
          <ThreadList />
          <PaneSplitter
            value={app.value.threadListWidth}
            min={280}
            max={520}
            label="Message list width"
            onResize={(width) => updatePaneWidth("threadList", width)}
            onResizeEnd={commitPaneWidth}
          />
        {/if}
        <div class="read-column">
          <div class="read-surface">
            <MessageView />
          </div>
        </div>
      </div>
      <!-- The composer floats above the workspace: it never displaces the
           reader, and at narrow widths it becomes a sheet over the content. -->
      {#if app.value.composerSessions.length > 0 || composerVisible}
        <div class="compose-layer" class:open={composerVisible}>
          {#if ComposePaneComponent && composerVisible}
            <ComposePaneComponent
              open={activeComposer !== null}
              onclosed={() => (composeMounted = false)}
            />
          {/if}
          <ComposeTabs />
        </div>
      {/if}
    {/if}
  </main>

  {#if info && app.value.ready && app.value.accounts.length > 0
    && activeComposer === null}
    <div class="compose-dock" class:with-sessions={app.value.composerSessions.length > 0}>
      {#if heldSends.length > 0}
        <div class="send-holds">
          {#each heldSends as send (send.id)}
            <div class="send-hold">
              <span aria-hidden="true">Sending in {send.remaining}s</span>
              <span class="sr-only" role="status">Message held before sending. Use Undo to cancel.</span>
              <button type="button" onclick={() => undoSend(send.id)}>Undo</button>
            </div>
          {/each}
        </div>
      {/if}
      <button
        class="fab"
        type="button"
        onclick={() => openComposer()}
        aria-label="Compose new message"
        aria-keyshortcuts="N"
        title="Compose new message (N)"
      >Compose</button>
    </div>
  {/if}
  <AddAccount bind:this={addAccount} />
  <Preferences />
  <Outbox />
  <CommandPalette />
  <ShortcutsDialog />

  {#if app.value.lastError}
    <button class="toast" type="button" aria-live="assertive" onclick={() => (app.value.lastError = null)}>
      {app.value.lastError}
    </button>
  {/if}
  {#if app.value.undoAction}
    <div class="undo-toast" role="status">
      <span>{app.value.undoAction.message}</span>
      <button type="button" onclick={undoLastMessageAction}>Undo</button>
    </div>
  {/if}
  {#if app.value.lastNotice}
    <button class="notice-toast" type="button" onclick={() => app.value.lastNotice = null}>
      {app.value.lastNotice}
    </button>
  {/if}
</div>

<style>
   .shell { height: 100%; display: flex; flex-direction: column; background: transparent; }
  .content { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
  /* Opacity only: a filled transform animation would keep `.pane-row` as the
     containing block for `position: fixed` context menus, offsetting them by
     the titlebar height. */
  .pane-row { flex: 1; display: flex; min-height: 0; animation: pane-in var(--transition-med) both; }
  .read-column { flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column; }
  .pane-row.reading :global(.message) { animation: reader-in var(--transition-med) both; }
  @keyframes pane-in {
    from { opacity: 0; }
    to { opacity: 1; }
  }
  @keyframes reader-in {
    from { opacity: 0; transform: translateY(3px); }
    to { opacity: 1; transform: translateY(0); }
  }
  .read-surface { flex: 1; min-height: 0; display: flex; }
  /* Composer overlay: a floating panel in wide layouts, a sheet at narrow
     widths. Pointer events pass through the empty parts of the layer, so the
     reader underneath stays fully usable while composing. */
  .compose-layer {
    position: fixed;
    right: 24px;
    bottom: 24px;
    z-index: 20;
    display: flex;
    flex-direction: column;
    justify-content: flex-end;
    align-items: stretch;
    width: min(560px, 46vw);
    max-height: calc(100vh - var(--titlebar-height) - 48px);
    pointer-events: none;
  }
  .compose-layer > :global(*) { pointer-events: auto; }
  /* Minimized: the surface collapses to the tab bar. */
  .compose-layer:not(.open) {
    width: auto;
    min-width: 220px;
    max-width: min(560px, 46vw);
  }
  .compose-layer:not(.open) :global(.compose-tabs) {
    border-top: none;
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-panel);
  }
   .loading, .empty {
    flex: 1; display: flex; flex-direction: column;
    align-items: center; justify-content: center; gap: 12px;
     color: var(--fg-muted); text-align: center; padding: 24px;
   }
   .loading { letter-spacing: 0.02em; }
   .empty { position: relative; }
   :global(.launch-art) { width: 88px; border-radius: 18px; box-shadow: var(--shadow-float); }
   :global(.hero-art) { width: min(220px, 52vw); margin-bottom: 6px; }
   .empty h2 { margin: 4px 0 0; color: var(--fg); font: 400 clamp(26px, 4vw, 36px)/1.06 var(--font-display); letter-spacing: -0.025em; }
   .empty p { max-width: 420px; margin: 0; line-height: 1.6; }
  .compose-dock {
    /* Height of the minimized tab strip: tab row + 4px top padding + border. */
    --compose-tabs-height: calc(var(--control-lg) + 5px);
    position: fixed;
    right: 24px;
    bottom: 24px;
    z-index: 10;
    display: flex;
    align-items: flex-end;
    gap: 10px;
  }
  /* With drafts minimized (or a send held), the tab bar owns the corner:
     lift the compose button and the Undo pill above it instead of hiding
     the primary action or letting the tab bar occlude Undo. */
  .compose-dock.with-sessions {
    bottom: calc(24px + var(--compose-tabs-height) + 8px);
  }
  .send-holds { display: flex; flex-direction: column; align-items: flex-end; gap: 6px; }
  .send-hold {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 5px 6px 5px 12px;
    border: 1px solid var(--glass-border);
    border-radius: 999px;
    background: var(--glass-strong);
    box-shadow: var(--shadow-sheet);
    color: var(--fg-muted);
    font-size: var(--fs-11);
    animation: surface-in var(--transition-fast) both;
  }
  .send-hold button {
    min-height: var(--control-md);
    padding: 3px 10px;
    border-radius: 999px;
    background: color-mix(in oklab, var(--accent) 14%, transparent);
    color: var(--accent);
    font-weight: 700;
  }
  .send-hold button:hover { background: color-mix(in oklab, var(--accent) 22%, transparent); }
  .fab {
    min-width: calc(56px * var(--ui-scale));
    height: calc(44px * var(--ui-scale));
    padding: 0 16px;
     border-radius: var(--radius-sm);
    background: var(--accent);
    color: var(--accent-fg);
    font-size: var(--fs-13);
    font-weight: 750;
     box-shadow: var(--shadow-sheet);
    z-index: 10;
    animation: surface-in var(--transition-med) both;
  }
  .fab:hover { background: var(--accent-hover); transform: translateY(-2px); }
  .fab:active { transform: translateY(1px); }
  .add-btn {
    margin-top: 12px;
    background: var(--accent);
    color: var(--accent-fg);
    padding: 10px 24px;
    border-radius: var(--radius-sm);
    font-weight: 600;
    font-size: var(--fs-14);
    min-height: 36px;
  }
   .add-btn:hover { background: var(--accent-hover); }
  .toast {
    position: fixed; left: 50%; bottom: 24px;
    translate: -50% 0;
    background: var(--danger);
    color: var(--danger-fg);
    padding: 8px 16px;
    border-radius: var(--radius-sm);
    font-size: var(--fs-13);
    cursor: pointer;
    z-index: 100;
  }
  .undo-toast {
    position: fixed;
    left: 50%;
    bottom: 24px;
    z-index: 101;
    translate: -50% 0;
    padding: 9px 10px 9px 14px;
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    display: flex;
    align-items: center;
    gap: 18px;
    background: var(--fg);
    color: var(--bg-raised);
    box-shadow: var(--shadow-panel);
    font-size: var(--fs-12);
  }
  .undo-toast button {
    min-height: var(--control-md);
    padding: 4px 8px;
    border-radius: 4px;
    background: var(--accent);
    color: var(--accent-fg);
    font-weight: 750;
  }
  .notice-toast {
    position: fixed;
    right: 24px;
    bottom: 92px;
    z-index: 100;
    max-width: 360px;
    padding: 9px 13px;
    border: 1px solid color-mix(in oklab, var(--accent) 35%, var(--border));
    border-radius: var(--radius-md);
    background: var(--bg-raised);
    color: var(--fg);
    box-shadow: var(--shadow-panel);
    font-size: var(--fs-12);
    text-align: left;
  }

  @media (max-width: 760px) {
    .pane-row {
      position: relative;
    }
    .pane-row :global(.splitter) {
      display: none;
    }
    .pane-row :global(.sidebar) {
      display: none;
    }
    .pane-row :global(.threadlist) {
      width: 100%;
      min-width: 0;
      border-right: 0;
    }
    .pane-row :global(.message) {
      width: 100%;
      padding: 18px 16px;
    }
    /* Single-page flow: the list owns the width until reading mode replaces
       it with the reader. A mere selection never hides the list, so Back can
       leave the row selected. */
    .pane-row:not(.reading) :global(.message) {
      display: none;
    }
    /* Reader continuity: slide in from the right, back out on close. The
       global reduced-motion switch disables both. */
    .pane-row.reading :global(.message) {
      animation: narrow-reader-in 140ms cubic-bezier(0.2, 0.8, 0.2, 1) backwards;
    }
    .pane-row.reading :global(.message.closing) {
      animation: narrow-reader-out 140ms cubic-bezier(0.2, 0.8, 0.2, 1) forwards;
    }
    @keyframes narrow-reader-in {
      from { opacity: 0; transform: translateX(8px); }
      to { opacity: 1; transform: translateX(0); }
    }
    @keyframes narrow-reader-out {
      from { opacity: 1; transform: translateX(0); }
      to { opacity: 0; transform: translateX(8px); }
    }
    /* Narrow: the composer becomes a full sheet over the content area. */
    .compose-layer,
    .compose-layer:not(.open) {
      right: 0;
      bottom: 0;
      width: auto;
      min-width: 0;
      max-width: none;
      max-height: none;
    }
    .compose-layer.open {
      inset: var(--titlebar-height) 0 0 0;
    }
    .compose-layer:not(.open) :global(.compose-tabs) {
      border-radius: var(--radius-md) var(--radius-md) 0 0;
    }
    .compose-dock {
      right: 16px;
      bottom: 16px;
    }
    .compose-dock.with-sessions {
      bottom: calc(16px + var(--compose-tabs-height) + 8px);
    }
    .fab {
      right: 16px;
      bottom: 16px;
    }
    .toast {
      right: 16px;
      left: 16px;
      bottom: 16px;
      translate: none;
      text-align: left;
    }
    .undo-toast {
      right: 16px;
      left: 16px;
      bottom: 16px;
      translate: none;
      justify-content: space-between;
    }
    .notice-toast {
      right: 16px;
      bottom: 84px;
      max-width: calc(100vw - 32px);
    }
  }
</style>
