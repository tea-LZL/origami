<script lang="ts">
  import {
    app,
    clearMessageSelection,
    deleteSelectedPermanently,
    forwardAsAttachment,
    loadMoreEnvelopes,
    moveEnvelopeToRole,
    moveSelectedToFolder,
    moveSelectedToRole,
    selectAllMessages,
    selectEnvelope,
    openEnvelopeFullApp,
    selectEnvelopeExclusive,
    searchMessages,
    saveCurrentSearch,
    removeSavedSearch,
    setEnvelopeFlag,
    setSelectedFlag,
    setSelectedKeyword,
    setUnreadOnly,
    toggleEnvelopeSelection,
    recordFolderScroll,
    restoredFolderScroll,
    prefetcher,
  } from "./stores.svelte";
  import { commandChordLabel } from "./commands";
  import VirtualList from "./VirtualList.svelte";
  import type { Envelope } from "./types";
  import { threadKey } from "./threads";
  import { highlightSearchText } from "./searchHighlight";
  import Select from "./Select.svelte";
  import MessageSelectCheckbox from "./MessageSelectCheckbox.svelte";
  import OrigamiArtwork from "./OrigamiArtwork.svelte";
  import MessageContextMenu from "./MessageContextMenu.svelte";
  import { tagColor } from "./tags";
  import { formatListDate, formatMessageDate } from "./formatDate";

  const baseRowHeight = $derived(app.value.density === "compact" ? 56 : 64);
  const rowHeight = $derived(
    Math.round(baseRowHeight * (app.value.fontScale / 100) * (app.value.interfaceScale / 100)),
  );
  let listEl: HTMLElement | null = $state(null);
  let searchTimer: ReturnType<typeof setTimeout> | null = null;
  let labelsOpen = $state(false);
  let newLabel = $state("");
  let saveSearchOpen = $state(false);
  let savedSearchName = $state("");
  let expandedThreads: string[] = $state([]);
  let moveDestination = $state<string | null>(null);

  type MenuRole = "Junk" | "Archive" | "Trash";
  let messageMenu: {
    envelope: Envelope;
    x: number;
    y: number;
    trigger: HTMLElement | null;
  } | null = $state(null);
  function menuTargetsSelection(menu: typeof messageMenu): boolean {
    return menu !== null
      && app.value.selectedMessageIds.includes(menu.envelope.id)
      && app.value.selectedMessageIds.length > 1;
  }
  const menuBulk = $derived(menuTargetsSelection(messageMenu));

  function openMessageMenu(
    envelope: Envelope,
    x: number,
    y: number,
    trigger: HTMLElement | null,
  ) {
    messageMenu = { envelope, x, y, trigger };
  }

  function closeMessageMenu() {
    const trigger = messageMenu?.trigger;
    messageMenu = null;
    if (!trigger?.isConnected) return;
    // Do not steal focus if another row's menu replaced this one first.
    requestAnimationFrame(() => {
      if (messageMenu === null) trigger.focus();
    });
  }

  function onRowContextMenu(envelope: Envelope, event: MouseEvent) {
    // Acting on an unselected row must not look like a bulk action on the
    // current selection.
    if (
      app.value.selectedMessageIds.length > 0
      && !app.value.selectedMessageIds.includes(envelope.id)
    ) {
      clearMessageSelection();
    }
    openMessageMenu(
      envelope,
      event.clientX,
      event.clientY,
      event.currentTarget as HTMLElement,
    );
  }

  function forwardAttachmentFromMenu() {
    const envelope = messageMenu?.envelope;
    closeMessageMenu();
    if (envelope) void forwardAsAttachment(envelope);
  }

  function createRuleFromMenu() {
    const envelope = messageMenu?.envelope;
    if (!envelope) return;
    const sender = envelope.from[0];
    const address = sender?.addr?.trim() ?? "";
    const subject = envelope.subject.trim().split(/\s+/)[0] ?? "";
    const query = address ? `from:${address}` : subject ? `subject:${subject}` : "";
    if (!query) {
      closeMessageMenu();
      return;
    }
    const name = (sender?.name?.trim() || address || "New rule").slice(0, 80);
    app.value.ruleSeed = { name, query };
    app.value.preferencesOpen = true;
    closeMessageMenu();
  }

  function markMenuSeen(seen: boolean) {
    if (!messageMenu) return;
    if (menuBulk) void setSelectedFlag("Seen", seen);
    else void setEnvelopeFlag(messageMenu.envelope, "Seen", seen);
    closeMessageMenu();
  }

  function moveMenuTarget(role: MenuRole) {
    if (!messageMenu) return;
    if (menuBulk) void moveSelectedToRole(role);
    else void moveEnvelopeToRole(messageMenu.envelope, role);
    closeMessageMenu();
  }

  function openMenuFromKeyboard() {
    const envelope = app.value.selectedEnvelope;
    if (!envelope) return;
    const row = listEl?.querySelector<HTMLElement>(
      `[data-item-id="${CSS.escape(envelope.id)}"]`,
    );
    const rect = row?.getBoundingClientRect();
    openMessageMenu(
      envelope,
      (rect?.left ?? window.innerWidth / 2) + 24,
      (rect?.top ?? window.innerHeight / 2) + 24,
      row ?? null,
    );
  }

  const selectedFolder = $derived(
    app.value.folders.find((folder) => folder.id === app.value.selectedFolderId) ?? null,
  );
  const headerCount = $derived.by(() => {
    if (app.value.searchQuery.trim()) return app.value.searchTotal ?? app.value.envelopes.length;
    if (app.value.unreadOnly) {
      if (app.value.unifiedInbox) {
        return app.value.folders
          .filter((folder) => folder.role === "Inbox")
          .reduce((sum, folder) => sum + folder.unread, 0);
      }
      return selectedFolder?.unread ?? app.value.envelopes.length;
    }
    return selectedFolder?.total ?? app.value.envelopes.length;
  });
  const selectedIds = $derived.by(() => new Set(app.value.selectedMessageIds));
  const selectedKeywords = $derived.by(() => {
    return Array.from(new Set(
      app.value.envelopes
        .filter((envelope) => selectedIds.has(envelope.id))
        .flatMap((envelope) => envelope.keywords),
    )).sort();
  });
  const threadCounts = $derived.by(() => {
    const counts = new Map<string, number>();
    for (const envelope of app.value.envelopes) {
      const key = threadKey(envelope);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  });
  const visibleEnvelopes = $derived.by(() => {
    const seen = new Set<string>();
    const expanded = new Set(expandedThreads);
    return app.value.envelopes.filter((envelope) => {
      const key = threadKey(envelope);
      if (expanded.has(key)) return true;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  });

  function addLabel() {
    if (!newLabel.trim()) return;
    setSelectedKeyword(newLabel, true);
    newLabel = "";
  }

  function onKeydown(event: KeyboardEvent) {
    if (event.defaultPrevented || app.value.activeComposerId !== null) return;
    const target = event.target as Element | null;
    if (target?.closest("input, button, select, textarea, [contenteditable='true']")) return;
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      openMenuFromKeyboard();
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "a") {
      event.preventDefault();
      void selectAllMessages();
      return;
    }
    if (event.key === "Escape" && app.value.selectedMessageIds.length > 0) {
      event.preventDefault();
      clearMessageSelection();
      return;
    }
    if (event.key === " " && app.value.selectedEnvelope) {
      event.preventDefault();
      toggleEnvelopeSelection(app.value.selectedEnvelope, event.shiftKey);
      return;
    }
    if (event.key.toLowerCase() === "t" && app.value.selectedEnvelope) {
      const selected = app.value.selectedEnvelope;
      if ((threadCounts.get(threadKey(selected)) ?? 1) > 1) {
        event.preventDefault();
        toggleThread(selected);
        return;
      }
    }
    if (!["j", "k", "ArrowDown", "ArrowUp"].includes(event.key)) return;

    const envelopes = visibleEnvelopes;
    if (envelopes.length === 0) return;
    event.preventDefault();
    const current = envelopes.findIndex((item) => item.id === app.value.selectedEnvelope?.id);
    const nextIndex = event.key === "j" || event.key === "ArrowDown"
      ? Math.min(current + 1, envelopes.length - 1)
      : Math.max(current - 1, 0);
    const next = envelopes[nextIndex];
    if (event.shiftKey) {
      toggleEnvelopeSelection(next, true);
      selectEnvelope(next);
    } else {
      selectEnvelopeExclusive(next);
    }
    requestAnimationFrame(() => {
      listEl
        ?.querySelector<HTMLButtonElement>(`[data-item-id="${CSS.escape(next.id)}"]`)
        ?.focus();
    });
  }

  function messageListKeyboard(node: HTMLElement) {
    listEl = node;
    node.addEventListener("keydown", onKeydown);
    return {
      destroy() {
        node.removeEventListener("keydown", onKeydown);
        if (listEl === node) listEl = null;
      },
    };
  }

  function fromName(e: Envelope): string {
    return e.from[0]?.name ?? e.from[0]?.addr ?? "(unknown)";
  }

  function snippet(e: Envelope): string {
    return e.subject.length === 0 ? "(no subject)" : e.subject;
  }

  function titled(id: string, name: string): string {
    const chord = commandChordLabel(id);
    return chord ? `${name} (${chord})` : name;
  }

  function isUnread(e: Envelope): boolean {
    return !e.flags.includes("Seen");
  }

  function onRowSelect(envelope: Envelope, event: MouseEvent | KeyboardEvent) {
    const target = event.target as Element | null;
    if (target?.closest(".select-control")) {
      event.stopPropagation();
      toggleEnvelopeSelection(envelope, event.shiftKey);
      return;
    }
    if (target?.closest(".thread-count")) {
      event.stopPropagation();
      toggleThread(envelope);
      return;
    }
    if (event.shiftKey) {
      toggleEnvelopeSelection(envelope, true);
      selectEnvelope(envelope);
    } else if (event.metaKey || event.ctrlKey) {
      toggleEnvelopeSelection(envelope);
      selectEnvelope(envelope);
    } else {
      selectEnvelopeExclusive(envelope);
    }
  }

  function onRowOpen(envelope: Envelope, event: MouseEvent | KeyboardEvent) {
    const target = event.target as Element | null;
    if (target?.closest(".select-control, .thread-count")) return;
    // Full-app reader: drop both panes so the message owns the window.
    openEnvelopeFullApp(envelope);
  }

  function toggleThread(envelope: Envelope) {
    const key = threadKey(envelope);
    expandedThreads = expandedThreads.includes(key)
      ? expandedThreads.filter((item) => item !== key)
      : [...expandedThreads, key];
  }

  function onSearch(event: Event) {
    const query = (event.currentTarget as HTMLInputElement).value;
    app.value.searchQuery = query;
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => searchMessages(query), 180);
  }

  async function saveSearch() {
    if (!savedSearchName.trim()) return;
    await saveCurrentSearch(savedSearchName);
    savedSearchName = "";
    saveSearchOpen = false;
  }

</script>

<section class="threadlist" data-navigation="thread-pane" use:messageListKeyboard role="group" aria-label="Messages" onpointerdowncapture={() => prefetcher.cancelPredictive()}>
  <header class="list-header">
    <div>
      <span class="eyebrow">{app.value.searchQuery.startsWith("tag:") ? "Tag" : app.value.searchQuery.trim() ? "Search" : "Mailbox"}</span>
      <h1 class="header-title">{app.value.searchQuery.startsWith("tag:")
        ? app.value.searchQuery.slice(4)
        : app.value.searchQuery.trim()
        ? `“${app.value.searchQuery.trim()}”`
        : app.value.unifiedInbox ? "Unified Inbox" : selectedFolder?.name ?? "Messages"}</h1>
    </div>
    <div class="header-actions">
      <button
        type="button"
        class="layout-button"
        class:pressed={app.value.unreadOnly}
        aria-pressed={app.value.unreadOnly}
        title={app.value.unreadOnly ? "Show all messages" : "Show unread only"}
        onclick={() => void setUnreadOnly(!app.value.unreadOnly)}
      >
        Unread
      </button>
      <span
        class="message-count"
        title={`${headerCount} ${app.value.unreadOnly ? "unread" : "messages"}`}
      >{headerCount}</span>
    </div>
  </header>
  <div class="search-box">
    <svg class="search-icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <circle cx="7" cy="7" r="4.5" />
      <path d="m10.5 10.5 3.5 3.5" />
    </svg>
    <input
      type="search"
      value={app.value.searchQuery}
      oninput={onSearch}
      placeholder="Search all mail"
      aria-label="Search all mail"
    />
    {#if app.value.searchQuery.trim()}
      <button type="button" onclick={() => saveSearchOpen = !saveSearchOpen} aria-label="Save search">+</button>
    {/if}
  </div>
  {#if saveSearchOpen}
    <form class="save-search" onsubmit={(event) => { event.preventDefault(); saveSearch(); }}>
      <input bind:value={savedSearchName} placeholder="Search name" aria-label="Search name" />
      <button type="submit">Save</button>
    </form>
  {/if}
  {#if app.value.savedSearches.length > 0}
    <div class="saved-searches" aria-label="Saved searches">
      {#each app.value.savedSearches as saved (saved.id)}
        <span>
          <button type="button" onclick={() => searchMessages(saved.query)} title={saved.query}>{saved.name}</button>
          <button type="button" onclick={() => removeSavedSearch(saved.id)} aria-label={`Delete ${saved.name}`}>×</button>
        </span>
      {/each}
    </div>
  {/if}
  {#if app.value.selectedMessageIds.length > 0}
    <div class="bulk-bar" role="toolbar" aria-label="Selected messages">
      <strong>{app.value.selectedMessageIds.length} selected</strong>
      <button type="button" title={titled("mark-read", "Read")} onclick={() => setSelectedFlag("Seen", true)}>Read</button>
      <button type="button" title={titled("mark-unread", "Unread")} onclick={() => setSelectedFlag("Seen", false)}>Unread</button>
      <button type="button" title={titled("star", "Star")} onclick={() => setSelectedFlag("Flagged", true)}>Star</button>
      <button type="button" onclick={() => setSelectedFlag("Flagged", false)}>Unstar</button>
      <button type="button" title={titled("archive", "Archive")} onclick={() => moveSelectedToRole("Archive")}>Archive</button>
      <button type="button" title={titled("trash", "Trash")} onclick={() => moveSelectedToRole("Trash")}>Trash</button>
      <button type="button" title={titled("junk", "Junk")} onclick={() => moveSelectedToRole("Junk")}>Junk</button>
      <button type="button" aria-expanded={labelsOpen} onclick={() => labelsOpen = !labelsOpen}>Tags</button>
      {#if selectedFolder?.role === "Trash" && !app.value.searchQuery.trim()}
        <button type="button" class="danger" onclick={deleteSelectedPermanently}>Delete</button>
      {/if}
      {#if selectedFolder}
        <Select
          bind:value={moveDestination}
          ariaLabel="Move selected messages"
          placeholder="Move…"
          compact
          options={app.value.folders
            .filter((folder) => folder.accountId === selectedFolder.accountId && folder.id !== selectedFolder.id)
            .map((folder) => ({ value: folder.id, label: folder.name }))}
          onValueChange={(folderId) => {
            moveSelectedToFolder(folderId);
            moveDestination = null;
          }}
        />
      {/if}
       <button type="button" onclick={() => void selectAllMessages()} disabled={app.value.selectingAll}>
         {app.value.selectingAll ? "Selecting…" : "Select all"}
       </button>
      <button type="button" class="clear" onclick={clearMessageSelection} aria-label="Clear selection">×</button>
    </div>
    {#if labelsOpen}
      <div class="label-editor">
        <form onsubmit={(event) => { event.preventDefault(); addLabel(); }}>
          <input bind:value={newLabel} placeholder="New tag" aria-label="New tag" />
          <button type="submit">Add</button>
        </form>
        {#if selectedKeywords.length > 0}
          <div class="active-labels">
            {#each selectedKeywords as keyword}
              <button type="button" onclick={() => setSelectedKeyword(keyword, false)} title={`Remove ${keyword}`}>
                {keyword} ×
              </button>
            {/each}
          </div>
        {/if}
      </div>
    {/if}
  {/if}
  <div class="list-body" aria-busy={app.value.envelopesLoading}>
    {#if app.value.envelopesLoading && app.value.envelopes.length === 0}
      <div class="message-loading" role="status" aria-live="polite">
        <span class="sr-only">{app.value.searching ? "Searching messages" : "Loading messages"}</span>
        <div class="skeleton-list" aria-hidden="true">
          {#each Array(7) as _}
            <div class="skeleton-row">
              <span class="skeleton skeleton-check"></span>
              <span class="skeleton skeleton-sender"></span>
              <span class="skeleton skeleton-date"></span>
              <span class="skeleton skeleton-subject"></span>
            </div>
          {/each}
        </div>
      </div>
    {:else if app.value.envelopes.length === 0}
      <div class="empty">
        <OrigamiArtwork variant="empty" theme={app.value.theme} className="empty-art" />
        <span>{app.value.unreadOnly ? "No unread messages" : "No messages here"}</span>
      </div>
    {:else}
      <VirtualList
        items={visibleEnvelopes}
        itemHeight={rowHeight}
        selectedId={(e) => e.id}
        activeId={app.value.selectedEnvelope?.id ?? null}
        isSelected={(e) => selectedIds.has(e.id)}
        isUnread={isUnread}
        onSelect={onRowSelect}
        onOpen={onRowOpen}
        onContextMenu={onRowContextMenu}
        onHover={(e) => prefetcher.hover(e)}
        onVisibleRange={(range) => prefetcher.viewport(visibleEnvelopes, range)}
        onEndReached={loadMoreEnvelopes}
        restoreScroll={restoredFolderScroll()}
        restoreKey={app.value.selectedFolderId ?? ""}
        onScrollPosition={recordFolderScroll}
      >
        {#snippet render(item: Envelope)}
          {@const count = threadCounts.get(threadKey(item)) ?? 1}
          {@const sender = fromName(item)}
          {@const subject = snippet(item)}
          <div class="row-content" class:unread={isUnread(item)}>
            <MessageSelectCheckbox checked={selectedIds.has(item.id)} />
            {#if isUnread(item)}
              <span class="sr-only">Unread</span>
              <span class="unread-pip" title="Unread" aria-hidden="true"></span>
            {/if}
            <div class="top">
              <span class="from">
                {#each highlightSearchText(sender, app.value.searchQuery) as part}
                  <span class:search-match={part.match}>{part.text}</span>
                {/each}
              </span>
              <span class="date" title={formatMessageDate(item.date)}>{formatListDate(item.date)}</span>
            </div>
            <div
              class="subject"
              aria-label={count > 1 ? `${subject} · ${count} message conversation` : subject}
            >
              {#each highlightSearchText(subject, app.value.searchQuery) as part}
                <span class:search-match={part.match}>{part.text}</span>
              {/each}
              {#if count > 1}
                <span class="thread-count" aria-hidden="true"
                >{expandedThreads.includes(threadKey(item)) ? "−" : "+"}{count}</span>
              {/if}
              {#each item.keywords as tag}
                <span class="tag" style:background={tagColor(tag)}>{tag}</span>
              {/each}
              {#if item.hasAttachment}<span class="attach" title="has attachment">@</span>{/if}
            </div>
          </div>
        {/snippet}
      </VirtualList>
      {#if app.value.envelopesLoadingMore}
        <div class="loading-more">Loading more…</div>
      {/if}
    {/if}
  </div>
  {#if messageMenu}
    {#key messageMenu}
      <MessageContextMenu
        x={messageMenu.x}
        y={messageMenu.y}
        seen={messageMenu.envelope.flags.includes("Seen")}
        selectionCount={menuBulk ? app.value.selectedMessageIds.length : 1}
        onMarkSeen={markMenuSeen}
        onMove={moveMenuTarget}
        onForwardAttachment={forwardAttachmentFromMenu}
        onCreateRule={createRuleFromMenu}
        onClose={closeMessageMenu}
      />
    {/key}
  {/if}
</section>

<style>
  .threadlist {
    width: var(--thread-width, 360px);
    min-width: 280px;
    flex-shrink: 0;
    border-right: 1px solid var(--glass-border);
    background: var(--glass-bg);
    overflow: hidden;
    display: flex;
    flex-direction: column;
    min-height: 0;
  }
  .header-title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 46vw;
  }
  .list-header {
    min-height: 64px;
    padding: 10px 14px;
    border-bottom: 1px solid var(--border);
    display: flex;
    align-items: center;
    justify-content: space-between;
    background: linear-gradient(180deg, var(--bg-raised), color-mix(in oklab, var(--bg-raised) 92%, var(--bg-sunken)));
    box-shadow: inset 0 1px var(--paper-highlight);
  }
  .header-actions { display: flex; align-items: center; gap: 6px; }
  .layout-button {
    min-height: var(--control-md);
    padding: 4px 6px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    color: var(--fg-muted);
    font-size: var(--fs-10);
    font-weight: 700;
  }
  .layout-button:hover:not(:disabled) { border-color: var(--accent); color: var(--accent); }
  .layout-button:disabled { opacity: 0.45; cursor: not-allowed; }
  .layout-button.pressed {
    border-color: var(--accent);
    background: color-mix(in oklab, var(--accent) 16%, var(--bg-raised));
    color: var(--accent);
  }
  .eyebrow {
    display: block;
    color: var(--fg-subtle);
    font-size: var(--fs-9);
    font-weight: 700;
    letter-spacing: 0.12em;
    text-transform: uppercase;
  }
  .list-header h1 { margin: 1px 0 0; font: 400 19px/1.1 var(--font-display); letter-spacing: -0.015em; }
  .message-count {
    min-width: 28px;
    padding: 2px 7px;
    border-radius: 999px;
    background: var(--bg-sunken);
    color: var(--fg-muted);
    font-size: var(--fs-11);
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    text-align: center;
  }
  .search-box {
    margin: 8px 10px;
    padding: 0 9px;
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    display: flex;
    align-items: center;
    gap: 6px;
    background: color-mix(in oklab, var(--bg-raised) 94%, var(--bg-sunken));
    color: var(--fg-subtle);
  }
  .search-box:focus-within { border-color: var(--accent); box-shadow: inset 0 1px var(--paper-highlight), 0 0 0 2px color-mix(in oklab, var(--accent) 12%, transparent); }
  .search-icon {
    width: 14px;
    height: 14px;
    flex-shrink: 0;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.4;
    stroke-linecap: round;
  }
  .search-box input {
    min-width: 0;
    width: 100%;
    min-height: var(--control-lg);
    padding: 7px 0;
    border: 0;
    outline: 0;
    background: transparent;
    color: var(--fg);
    font: inherit;
    font-size: var(--fs-12);
  }
  @media (forced-colors: active) {
    .search-box:focus-within {
      outline: 2px solid Highlight;
      outline-offset: 2px;
      box-shadow: none;
    }
  }
  .search-box button { width: var(--control-md); height: var(--control-md); color: var(--accent); font-size: var(--fs-18); }
  .save-search { margin: 0 10px 7px; display: flex; gap: 5px; }
  .save-search input {
    min-width: 0; flex: 1; padding: 5px 7px; border: 1px solid var(--border);
    border-radius: 4px; background: var(--bg-raised); color: var(--fg); font: inherit;
  }
  .save-search button { min-height: var(--control-md); padding: 4px 8px; border-radius: 4px; background: var(--accent); color: var(--accent-fg); }
  .saved-searches { padding: 0 10px 7px; display: flex; gap: 5px; overflow-x: auto; }
  .saved-searches span {
    flex-shrink: 0; border: 1px solid var(--border); border-radius: 999px;
    display: flex; align-items: center; background: var(--bg-raised); font-size: var(--fs-10);
  }
  .saved-searches button { min-height: var(--control-md); padding: 3px 6px; color: var(--fg-muted); }
  .saved-searches button:last-child { padding-left: 1px; }
  .bulk-bar {
    min-height: 40px;
    padding: 6px 9px;
    border-bottom: 1px solid var(--border);
    display: flex;
    align-items: center;
    align-content: center;
    flex-wrap: wrap;
    gap: 4px;
    background: color-mix(in oklab, var(--accent) 6%, var(--bg-raised));
  }
  .bulk-bar strong { flex: 1 0 100%; font-size: var(--fs-11); white-space: nowrap; }
  .bulk-bar button {
    min-height: var(--control-md);
    padding: 4px 7px;
    border-radius: 4px;
    color: var(--fg-muted);
    font-size: var(--fs-10);
    font-weight: 650;
  }
  .bulk-bar button:hover { background: var(--bg-raised); color: var(--fg); }
  .bulk-bar .danger { color: var(--danger); }
  .bulk-bar .clear { font-size: var(--fs-16); line-height: 1; }
  .label-editor {
    padding: 7px 9px;
    border-bottom: 1px solid var(--border);
    display: grid;
    gap: 6px;
    background: var(--bg-raised);
  }
  .label-editor form { display: flex; gap: 5px; }
  .label-editor input {
    min-width: 0;
    flex: 1;
    padding: 5px 7px;
    border: 1px solid var(--border);
    border-radius: 4px;
    background: var(--bg-sunken);
    color: var(--fg);
    font: inherit;
    font-size: var(--fs-11);
  }
  .label-editor form button,
  .active-labels button {
    min-height: var(--control-md);
    padding: 4px 7px;
    border-radius: 4px;
    background: var(--bg-sunken);
    color: var(--fg-muted);
    font-size: var(--fs-10);
  }
  .active-labels { display: flex; flex-wrap: wrap; gap: 4px; }
  .list-body { position: relative; flex: 1 1 0; min-height: 0; display: flex; overflow: hidden; }
  .message-loading { width: 100%; overflow: hidden; }
  .skeleton-list { width: 100%; }
  .skeleton-row {
    height: calc(64px * var(--ui-font-scale) * var(--ui-scale));
    padding: var(--space-4) var(--space-5);
    border-bottom: 1px solid var(--border);
    display: grid;
    grid-template-columns: 18px minmax(0, 1fr) 52px;
    grid-template-rows: 14px 12px;
    gap: 7px 9px;
    align-content: center;
  }
  .skeleton-check { grid-row: 1 / 3; align-self: center; width: 16px; height: 16px; border-radius: 4px; }
  .skeleton-sender { width: min(72%, 180px); height: 10px; border-radius: 3px; }
  .skeleton-date { justify-self: end; width: 42px; height: 8px; border-radius: 3px; }
  .skeleton-subject { width: min(88%, 240px); height: 8px; border-radius: 3px; }
  :global(:root[data-density="compact"]) .skeleton-row { height: calc(56px * var(--ui-font-scale) * var(--ui-scale)); padding-block: var(--space-3); }
  .loading-more {
    position: absolute;
    left: 50%;
    bottom: 10px;
    transform: translateX(-50%);
    padding: 4px 9px;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: var(--bg-raised);
    color: var(--fg-muted);
    box-shadow: 0 2px 8px rgba(0,0,0,0.12);
    font-size: var(--fs-10);
  }
  .empty {
    flex: 1 1 0;
    min-width: 0;
    min-height: 0;
    width: 100%;
    padding: 24px;
    display: grid;
    place-content: center;
    justify-items: center;
    gap: 10px;
    color: var(--fg-muted);
    text-align: center;
    font-size: var(--fs-13);
  }
  :global(.empty-art) { width: 82px; margin-inline: auto; opacity: 0.72; }
  .row-content { position: relative; display: flex; flex-direction: column; gap: 2px; padding-left: calc(34px * var(--ui-scale)); }
  .top { display: flex; justify-content: space-between; gap: 8px; line-height: 1.25; }
  .from { font-size: var(--fs-13); color: var(--fg); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .search-match {
    padding: 0 2px;
    border-radius: 3px;
    background: color-mix(in oklab, var(--accent) 20%, transparent);
    color: var(--fg);
  }
  .date { font-size: var(--fs-11); color: var(--fg-muted); white-space: nowrap; }
  .subject { font-size: var(--fs-12); line-height: 1.35; color: var(--fg-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .unread .from, .unread .subject { font-weight: 700; color: var(--fg); }
  /* The accent-tinted hover/selection background lightens the row, so muted
     metadata needs the primary ink color to keep WCAG AA contrast. */
  :global(.row:hover) .date,
  :global(.row:hover) .subject,
  :global(.row.active) .date,
  :global(.row.active) .subject,
  :global(.row.checked) .date,
  :global(.row.checked) .subject { color: var(--fg); }
  /* The bulk-select affordance stays quiet until the row is touched. */
  :global(.row:hover) :global(.select-control),
  :global(.row.active) :global(.select-control),
  :global(.row.checked) :global(.select-control) { opacity: 1; }
  .unread-pip {
    position: absolute;
    left: calc(26px * var(--ui-scale));
    top: var(--space-4);
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--accent);
    box-shadow: 0 0 0 2px color-mix(in oklab, var(--bg-raised) 70%, transparent);
    pointer-events: none;
  }
  :global(:root[data-density="compact"]) .unread-pip { top: var(--space-3); }
  @media (forced-colors: active) {
    .unread-pip {
      background: Highlight;
      box-shadow: none;
      forced-color-adjust: none;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .unread-pip { box-shadow: none; }
  }
  .attach { margin-left: 4px; color: var(--accent); }
  .thread-count {
    display: inline-flex;
    align-items: center;
    min-height: var(--control-md);
    margin-block: calc(-1 * var(--space-3));
    margin-left: 5px;
    padding-inline: var(--space-2);
    border-radius: 999px;
    background: color-mix(in oklab, var(--accent) 12%, transparent);
    color: var(--fg);
    font-size: var(--fs-9);
    font-weight: 750;
  }
  .tag {
    display: inline-block;
    padding: 0 5px;
    border-radius: 3px;
    font-size: var(--fs-10);
    font-weight: 600;
    color: var(--tag-fg);
    margin-left: 4px;
    vertical-align: middle;
    line-height: 1.6;
  }
</style>
