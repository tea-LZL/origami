<script lang="ts">
  import { onMount, type Component } from "svelte";
  import { invoke } from "@tauri-apps/api/core";
  import {
    app,
    activateComposer,
    applyFontScale,
    applyInterfaceScale,
    applyThemePreference,
    bootstrap,
    commitPaneWidth,
    composerVisibleWindows,
    minimizeComposer,
    openComposer,
    setComposerExpanded,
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
  const activeComposer = $derived(
    app.value.composerSessions.find((session) => session.id === app.value.activeComposerId)
      ?? null,
  );
  // Proton-style compose windows: one docked window per visible session,
  // capped at the 3 most recent (older sessions stay in the store/Drafts).
  const visibleWindows = $derived(composerVisibleWindows());
  const expandedWindow = $derived(
    visibleWindows.find(
      (session) => session.expanded && !session.minimized
        && session.id === app.value.activeComposerId,
    ) ?? null,
  );
  let windowsEl = $state<HTMLDivElement | null>(null);
  let dockHeight = $state(0);
  let viewportSize = $state({
    w: typeof window !== "undefined" ? window.innerWidth : 1280,
    h: typeof window !== "undefined" ? window.innerHeight : 800,
  });
  // Auto-minimise oldest open windows when the dock would overflow the
  // viewport: the dock never scrolls, it sheds windows instead. Focused
  // and expanded windows are exempt. Overflow is measured from the first
  // window's left edge (start-side overflow is invisible to scrollWidth
  // in a right-anchored flex row), and re-checked on viewport resize.
  $effect(() => {
    void viewportSize;
    const openWindows = visibleWindows.filter((s) => !s.minimized && !s.expanded);
    if (openWindows.length <= 1 || !windowsEl) return;
    const host = windowsEl;
    const check = () => {
      const first = host.querySelector<HTMLElement>(".compose-window:not(.minimized)");
      if (!first) return;
      const hostLeft = host.getBoundingClientRect().left;
      if (first.getBoundingClientRect().left < hostLeft - 1) {
        const oldest = openWindows.find((s) => s.id !== app.value.activeComposerId);
        if (oldest) minimizeComposer(oldest.id);
      }
    };
    const frame = requestAnimationFrame(check);
    const onResize = () => { viewportSize = { w: window.innerWidth, h: window.innerHeight }; };
    window.addEventListener("resize", onResize);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", onResize);
    };
  });
  // Measure the dock so the held-send Undo pill and FAB can sit above it
  // at any window height, above the windows stack (z-index in CSS).
  $effect(() => {
    const host = windowsEl;
    if (!host) { dockHeight = 0; return; }
    const observer = new ResizeObserver(() => { dockHeight = host.offsetHeight; });
    observer.observe(host);
    dockHeight = host.offsetHeight;
    return () => observer.disconnect();
  });
  let now = $state(Date.now());
  const heldSends = $derived(
    Object.entries(app.value.heldSends).map(([id, deadline]) => ({
      id,
      remaining: Math.max(0, Math.ceil((deadline - now) / 1000)),
    })),
  );
  const showComposeDock = $derived(
    heldSends.length > 0 || visibleWindows.every((s) => s.minimized),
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

  // Window motion (spatial consistency, occasional tier), hybrid by
  // direction because WebKitGTK paints them differently (proven by
  // harness frame captures):
  // - Grow (expand/un-minimize): geometry switches instantly via
  //   --w-custom/--h-custom and a WAAPI translate FLIP on the
  //   --transition-panel token (240ms) travels the window to its
  //   corner. Paints cleanly at full quality.
  // - Shrink (restore/minimize): the old box is pinned inline and
  //   travels on transform only (contract/slide), switching geometry
  //   at the end pose. Travelling while shrinking breaks WebKitGTK
  //   paint, and size animation itself runs ~22fps full-screen.
  // No ease-in. Reduced motion zeroes
  // the token in app.css, so a 0ms duration skips the animation
  // entirely (instant geometry).
  function flipExpandWindow(id: string, expanded: boolean) {
    setComposerExpanded(id, expanded);
  }

  function windowElFor(id: string): HTMLElement | null {
    return windowsEl?.querySelector<HTMLElement>(`[data-session-id="${CSS.escape(id)}"]`) ?? null;
  }

  function transitionPanelToken(): { duration: number; easing: string } {
    const raw = getComputedStyle(document.documentElement).getPropertyValue("--transition-panel");
    const ms = /([\d.]+)ms/.exec(raw)?.[1];
    const sec = /([\d.]+)s(?![a-z])/.exec(raw)?.[1];
    const duration = ms ? parseFloat(ms) : sec ? parseFloat(sec) * 1000 : 240;
    const easing = /cubic-bezier\([^)]+\)/.exec(raw)?.[0] ?? "ease-out";
    return { duration, easing };
  }

  const windowMotionKey = $derived(
    new Map(visibleWindows.map((s) => [s.id, `${s.expanded ? 1 : 0}:${s.minimized ? 1 : 0}`])),
  );
  let previousMotionKey = new Map<string, string>();
  // $state so the post-flush effect below re-runs when pre captures rects.
  let rectsBeforeMotion = $state(new Map<string, DOMRect>());

  // Capture outgoing rects before Svelte flushes the new geometry.
  $effect.pre(() => {
    rectsBeforeMotion = new Map();
    for (const session of visibleWindows) {
      const key = `${session.expanded ? 1 : 0}:${session.minimized ? 1 : 0}`;
      const previous = previousMotionKey.get(session.id);
      if (previous !== undefined && previous !== key) {
        const el = windowElFor(session.id);
        if (el) rectsBeforeMotion.set(session.id, el.getBoundingClientRect());
      }
    }
    previousMotionKey = windowMotionKey;
  });

  $effect(() => {
    if (rectsBeforeMotion.size === 0) return;
    const { duration, easing } = transitionPanelToken();
    for (const [id, before] of rectsBeforeMotion) {
      const el = windowElFor(id);
      if (!el || duration <= 0) continue;
      const after = el.getBoundingClientRect();
      const dx = before.left - after.left;
      const dy = before.top - after.top;
      if (dx === 0 && dy === 0) continue;
      // Shrink (restore/minimize): travelling while the box shrinks
      // breaks WebKitGTK paint, and animating the box size itself runs
      // at ~22fps full-screen (both harness-proven). Instead pin the
      // OLD box with inline size/position, travel on transform only,
      // and lift the pin at the end pose - final geometry is identical
      // there, so the switch is seamless and no frame resizes.
      // Grow (expand/unminimize): full FLIP travel paints clean at 60fps.
      const delayedStore = el as HTMLElement & { __delayedCleanup?: () => void };
      delayedStore.__delayedCleanup?.();
      delayedStore.__delayedCleanup = undefined;
      const shrinking = after.width < before.width || after.height < before.height;
      if (shrinking) {
        const session = app.value.composerSessions.find((s) => s.id === id);
        el.style.width = `${before.width}px`;
        el.style.height = `${before.height}px`;
        let cleanup: () => void;
        let animation: Animation;
        if (session?.minimized) {
          // Minimize: the old docked box slides down into the dock
          // (header lands exactly on the bar), body shown for the trip.
          const wrap = el.querySelector<HTMLElement>(".pane-body-wrap");
          wrap?.classList.remove("collapsed");
          animation = el.animate(
            [
              { transform: "none" },
              { transform: `translateY(${after.top - before.top}px)` },
            ],
            { duration, easing },
          );
          cleanup = () => {
            el.style.width = "";
            el.style.height = "";
            wrap?.classList.add("collapsed");
          };
        } else {
          // Restore: the old expanded box contracts into the dock.
          el.style.position = "fixed";
          el.style.left = `${before.left}px`;
          el.style.top = `${before.top}px`;
          el.style.right = "auto";
          el.style.bottom = "auto";
          el.style.margin = "0";
          const prevOrigin = el.style.transformOrigin;
          el.style.transformOrigin = "top left";
          const sx = after.width / before.width;
          const sy = after.height / before.height;
          animation = el.animate(
            [
              { transform: "none" },
              {
                transform:
                  `translate(${after.left - before.left}px, ${after.top - before.top}px) ` +
                  `scale(${sx}, ${sy})`,
              },
            ],
            { duration, easing },
          );
          cleanup = () => {
            el.style.width = "";
            el.style.height = "";
            el.style.position = "";
            el.style.left = "";
            el.style.top = "";
            el.style.right = "";
            el.style.bottom = "";
            el.style.margin = "";
            el.style.transformOrigin = prevOrigin;
          };
        }
        delayedStore.__delayedCleanup = cleanup;
        animation.onfinish = animation.oncancel = () => {
          if (delayedStore.__delayedCleanup === cleanup) {
            cleanup();
            delayedStore.__delayedCleanup = undefined;
          }
        };
      } else {
        el.classList.add("motion-flat");
        const animation = el.animate(
          [
            { opacity: 0.7, transform: `translate(${dx}px, ${dy}px)` },
            { opacity: 1, transform: "none" },
          ],
          { duration, easing },
        );
        animation.onfinish = animation.oncancel = () => {
          el.classList.remove("motion-flat");
        };
      }
    }
    rectsBeforeMotion = new Map();
  });

  // Proton-style sizing: JS computes each window's pixel size into
  // --w-custom/--h-custom (640x640 docked, header height minimized,
  // viewport-filling expanded) as resolved px values. Geometry
  // switches instantly between states; motion is the transform FLIP
  // above, never a layout (width/height) transition.
  function titlebarHeightPx(): number {
    const v = parseFloat(
      getComputedStyle(document.documentElement).getPropertyValue("--titlebar-height"),
    );
    return Number.isFinite(v) && v > 0 ? v : 44;
  }

  function headerHeightPx(): number {
    const v = parseFloat(
      getComputedStyle(document.documentElement).getPropertyValue("--control-md"),
    );
    return (Number.isFinite(v) && v > 0 ? v : 35) + 18;
  }

  function windowStyle(session: (typeof visibleWindows)[number]): string {
    const { w: vw, h: vh } = viewportSize;
    const titlebar = titlebarHeightPx();
    if (expandedWindow?.id === session.id) {
      return `--w-custom:${vw - 48}px;--h-custom:${vh - titlebar}px`;
    }
    if (session.minimized) {
      return `--w-custom:640px;--h-custom:${headerHeightPx()}px`;
    }
    const h = Math.min(640, Math.max(200, vh - titlebar - 24));
    return `--w-custom:640px;--h-custom:${h}px`;
  }

  function preloadComposePane() {
    if (ComposePaneComponent) return;
    import("./lib/ComposePane.svelte").then((module) => {
      ComposePaneComponent = module.default;
      // Pre-warm TipTap editors at idle so opening a window adopts a
      // ready editor instead of constructing one on click.
      (module as unknown as { warmComposeEditors?: () => void }).warmComposeEditors?.();
    }).catch(() => {});
  }

  $effect(() => {
    if (app.value.composerSessions.length > 0 && !ComposePaneComponent) {
      preloadComposePane();
    }
  });

  // Preload the compose chunk at idle after bootstrap so the first
  // Compose click does not pay the download/parse cost.
  $effect(() => {
    if (!app.value.ready || ComposePaneComponent) return;
    let idleId: number | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = preloadComposePane;
    if (typeof requestIdleCallback === "function") {
      idleId = requestIdleCallback(load, { timeout: 2000 });
    } else {
      timer = setTimeout(load, 800);
    }
    return () => {
      if (idleId !== undefined) cancelIdleCallback(idleId);
      if (timer !== undefined) clearTimeout(timer);
    };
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
      } else {
        // Windows can be open-but-unfocused (e.g. after navigation cleared
        // the active composer); Escape minimizes the most recent one.
        const openWindow = [...visibleWindows].reverse().find((s) => !s.minimized);
        if (openWindow) {
          e.preventDefault();
          minimizeComposer(openWindow.id);
        }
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

<div class="shell" style="--windows-dock-height: {dockHeight}px">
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
      <!-- Proton-style compose windows: one docked window per draft along
           the bottom edge. Minimized drafts are header bars only; an
           expanded draft fills the content area. Windows never displace
           the reader underneath. -->
      {#if ComposePaneComponent && visibleWindows.length > 0}
        <div class="compose-windows" bind:this={windowsEl}>
          {#each visibleWindows as session (session.id)}
            <div
              class="compose-window"
              class:minimized={session.minimized}
              class:expanded={expandedWindow?.id === session.id}
              class:inactive={session.id !== app.value.activeComposerId}
              class:focused={session.id === app.value.activeComposerId}
              data-session-id={session.id}
              style={windowStyle(session)}
              onpointerdowncapture={(event) => {
                // Header buttons act on their own session directly; activating
                // first would un-minimize a minimized window before its
                // Restore/Minimize click lands (re-minimizing it instantly).
                if ((event.target as HTMLElement).closest("button")) return;
                if (session.id !== app.value.activeComposerId) activateComposer(session.id);
              }}
            >
              <ComposePaneComponent
                sessionId={session.id}
                focused={session.id === app.value.activeComposerId}
                minimized={session.minimized}
                windowMode={true}
                open={true}
                maximized={session.expanded}
                ontogglemaximize={() => {
                  activateComposer(session.id);
                  void flipExpandWindow(session.id, !session.expanded);
                }}
              />
            </div>
          {/each}
        </div>
      {/if}
    {/if}
  </main>

  {#if info && app.value.ready && app.value.accounts.length > 0
    && showComposeDock}
    <div class="compose-dock" class:with-sessions={visibleWindows.length > 0}>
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
        onpointerenter={preloadComposePane}
        onfocus={preloadComposePane}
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
  /* Proton-style compose windows: a dock flush with the bottom edge.
     Each draft is its own window (header always; body when open), tiled
     right-to-left. The dock never scrolls: overflow auto-minimises the
     oldest windows (see effect in the script). Pointer events pass
     through the empty dock area so the reader stays usable. */
  .compose-windows {
    position: fixed;
    right: 24px;
    bottom: 0;
    z-index: 20;
    display: flex;
    align-items: flex-end;
    justify-content: flex-end;
    gap: 12px;
    max-width: calc(100vw - 48px);
    max-height: calc(100dvh - var(--titlebar-height) - 24px);
    overflow: hidden;
    pointer-events: none;
  }
  /* Proton's exact model: JS sets --w-custom/--h-custom in px; CSS
     transitions inline/block-size between resolved px values.
     Minimized height comes from the inline var (header height). */
  .compose-window {
    pointer-events: auto;
    flex: 0 0 auto;
    inline-size: var(--w-custom, 640px);
    block-size: var(--h-custom, min(640px, calc(100dvh - var(--titlebar-height) - 24px)));
    max-inline-size: 100%;
    /* Geometry switches instantly; the WAAPI FLIP above owns motion.
       Only the inactive-dim opacity transitions in CSS. */
    transition: opacity var(--transition-fast);
    display: flex;
    flex-direction: column;
    overflow: hidden;
    background:
      radial-gradient(circle at 12% 0, color-mix(in oklab, var(--accent) 7%, transparent), transparent 32%),
      var(--bg-raised);
    border: 1px solid var(--border);
    border-bottom: none;
    border-radius: var(--radius-md) var(--radius-md) 0 0;
    box-shadow: var(--shadow-panel);
  }
  /* backwards (not both) so the fill does not override .inactive opacity. */
  .compose-window { animation: surface-in var(--transition-med) backwards; }
  .compose-window.inactive { opacity: 0.55; }
  /* While a window travels (grow FLIP), drop the expensive paint
     integral to the panel shadow blur and gradient background; both
     return the frame the animation completes. */
  :global(.compose-window.motion-flat) {
    box-shadow: none;
    background-image: none;
  }
  /* Minimized bars shrink to fit the dock instead of clipping: title
     ellipsizes, min-width keeps them clickable. */
  .compose-window.minimized { flex: 0 1 auto; min-width: 200px; }
  .compose-window.expanded {
    position: fixed;
    top: var(--titlebar-height);
    right: 24px;
    bottom: 0;
    z-index: 21;
  }
  .compose-windows:has(.compose-window.expanded) .compose-window:not(.expanded) {
    visibility: hidden;
  }
  @media (max-width: 760px) {
    .compose-windows {
      left: 0;
      right: 0;
      max-width: none;
    }
    .compose-window { display: none; width: 100%; }
    .compose-window.minimized { display: flex; flex: 1 1 0; min-width: 0; width: auto; }
    .compose-window.minimized :global(.cc-toggle),
    .compose-window.minimized :global(.maximize) { display: none; }
    /* Unfocused open windows degrade to header bars at narrow widths. */
    .compose-window:not(.focused):not(.minimized) {
      display: flex;
      flex: 1 1 0;
      min-width: 0;
      width: auto;
    }
    .compose-window:not(.focused) :global(.pane-body-wrap) { display: none; }
    .compose-window:not(.focused) :global(.cc-toggle),
    .compose-window:not(.focused) :global(.maximize) { display: none; }
    .compose-window.focused:not(.minimized) {
      display: flex;
      position: fixed;
      top: var(--titlebar-height);
      left: 0;
      right: 0;
      bottom: 0;
      inline-size: 100%;
      block-size: auto;
      width: auto;
      max-height: none;
      border-radius: 0;
      border-left: none;
      border-right: none;
    }
    /* Sheet stops above the bar row only when other windows exist. */
    .compose-windows:has(.compose-window:not(.focused)) .compose-window.focused:not(.minimized):not(.expanded) {
      bottom: calc(var(--control-lg) + 18px);
    }
    .compose-window.expanded {
      top: var(--titlebar-height);
      left: 0;
      right: 0;
      bottom: 0;
      width: 100vw;
      height: calc(100dvh - var(--titlebar-height));
      border-radius: 0;
    }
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
    /* Above the windows dock (z 20) and offset by its measured height, so
       the held-send Undo pill and FAB are never occluded by an open
       compose window. --windows-dock-height is set from App.svelte. */
    position: fixed;
    right: 24px;
    bottom: calc(var(--windows-dock-height, 0px) + 24px);
    z-index: 30;
    display: flex;
    align-items: flex-end;
    gap: 10px;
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
    .compose-dock {
      right: 16px;
      bottom: calc(var(--windows-dock-height, 0px) + 16px);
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
