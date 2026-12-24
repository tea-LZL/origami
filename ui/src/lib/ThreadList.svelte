<script lang="ts">
  import {
    app,
    clearIncomingPulse,
    clearMessageSelection,
    deleteSelectedPermanently,
    emptyTrash,
    forwardAsAttachment,
    getThreadCounts,
    loadMoreEnvelopes,
    markFolderAsRead,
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
    syncNow,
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
  let selectAllEl = $state<HTMLInputElement | null>(null);
  let overflowOpen = $state(false);
  let overflowEl = $state<HTMLElement | null>(null);
  let overflowButtonEl = $state<HTMLButtonElement | null>(null);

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
  const threadCounts = $derived(getThreadCounts());
  const listViewKey = $derived.by(() => {
    const folder = app.value.unifiedInbox
      ? "unified"
      : app.value.selectedFolderId ?? "";
    return `${folder}:${app.value.unreadOnly ? "unread" : "all"}:${app.value.searchQuery}`;
  });
  // Visible rows are recomputed only on structural list/view changes or thread
  // expand/collapse. Row-only patches (open/mark-read flags, attachment state)
  // keep the cached row indices and swap in the patched row objects, so no
  // full filter + threadKey scan runs on open.
  type VisibleMemo = {
    version: number;
    viewKey: string;
    length: number;
    firstId: string | null;
    lastId: string | null;
    expandedKey: string;
    indices: number[];
    rows: Envelope[];
  };
  let visibleMemo: VisibleMemo | null = null;
  const visibleEnvelopes = $derived.by(() => {
    const envelopes = app.value.envelopes;
    const version = app.value.envelopeListVersion ?? 0;
    const viewKey = listViewKey;
    const length = envelopes.length;
    const firstId = envelopes[0]?.id ?? null;
    const lastId = envelopes[length - 1]?.id ?? null;
    const expandedKey = expandedThreads.join("\u0000");
    let memo = visibleMemo;
    if (
      !memo
      || memo.version !== version
      || memo.viewKey !== viewKey
      || memo.length !== length
      || memo.firstId !== firstId
      || memo.lastId !== lastId
      || memo.expandedKey !== expandedKey
    ) {
      const seen = new Set<string>();
      const expanded = new Set(expandedThreads);
      const indices: number[] = [];
      for (let index = 0; index < length; index += 1) {
        const envelope = envelopes[index]!;
        const key = threadKey(envelope);
        if (expanded.has(key)) {
          indices.push(index);
          continue;
        }
        if (seen.has(key)) continue;
        seen.add(key);
        indices.push(index);
      }
      const rows = indices.map((index) => envelopes[index]!);
      memo = { version, viewKey, length, firstId, lastId, expandedKey, indices, rows };
      visibleMemo = memo;
    }
    const rows = memo.indices.map((index) => envelopes[index]!);
    if (
      rows.length === memo.rows.length
      && rows.every((row, index) => row === memo.rows[index])
    ) {
      return memo.rows;
    }
    memo.rows = rows;
    return rows;
  });
  // Search mode (a query is present), not the in-flight IPC flag. Keystrokes
  // within one search keep this true, so the restore key stays stable.
  const searching = $derived(app.value.searchQuery.trim() !== "");
  const listRestoreKey = $derived.by(() => {
    const folder = app.value.unifiedInbox
      ? "unified"
      : app.value.selectedFolderId ?? "";
    return `${folder}:${app.value.unreadOnly ? "unread" : "all"}:${searching ? "search" : "browse"}`;
  });

  function addLabel() {
    if (!newLabel.trim()) return;
    setSelectedKeyword(newLabel, true);
    newLabel = "";
  }

  const allLoadedSelected = $derived(
    app.value.envelopes.length > 0
      && app.value.envelopes.every((envelope) => selectedIds.has(envelope.id)),
  );
  const someSelected = $derived(app.value.selectedMessageIds.length > 0);

  $effect(() => {
    if (selectAllEl) selectAllEl.indeterminate = someSelected && !allLoadedSelected;
  });

  $effect(() => {
    if (!overflowOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (overflowEl?.contains(target) || overflowButtonEl?.contains(target)) return;
      overflowOpen = false;
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      overflowOpen = false;
      overflowButtonEl?.focus();
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  });

  function refreshList() {
    // A search is refreshed by re-running it; everything else re-syncs the
    // open view through the same action the sidebar uses.
    if (app.value.searchQuery.trim()) {
      void searchMessages(app.value.searchQuery);
      return;
    }
    void syncNow();
  }

  function markAllRead() {
    const folder = selectedFolder;
    if (folder) void markFolderAsRead(folder);
  }

  function runOverflowAction(action: () => void) {
    overflowOpen = false;
    action();
    // The menu unmounts with the action; put focus back on its trigger.
    overflowButtonEl?.focus();
  }

  /** The row the keyboard is on, falling back to the open message. */
  function focusedEnvelope(event: KeyboardEvent): Envelope | null {
    const row = (event.target as Element | null)?.closest<HTMLElement>("[data-item-id]");
    const id = row?.dataset.itemId;
    return (id ? app.value.envelopes.find((item) => item.id === id) : null)
      ?? app.value.selectedEnvelope;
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
    if (
      event.key.toLowerCase() === "s"
      && !event.metaKey
      && !event.ctrlKey
      && !event.altKey
      && !event.shiftKey
      && !event.repeat
    ) {
      const envelope = focusedEnvelope(event);
      if (envelope) {
        event.preventDefault();
        void setEnvelopeFlag(envelope, "Flagged", !envelope.flags.includes("Flagged"));
        return;
      }
    }
    if (
      ![
        "j",
        "k",
        "ArrowDown",
        "ArrowUp",
        "Home",
        "End",
        "PageUp",
        "PageDown",
      ].includes(event.key)
    ) return;

    const envelopes = visibleEnvelopes;
    if (envelopes.length === 0) return;
    event.preventDefault();
    const current = envelopes.findIndex((item) => item.id === app.value.selectedEnvelope?.id);
    const scroller = listEl?.querySelector<HTMLElement>(".virtual");
    const pageRows = scroller && scroller.clientHeight > 0
      ? Math.max(1, Math.floor(scroller.clientHeight / Math.max(1, rowHeight)))
      : 10;
    let nextIndex = current;
    if (event.key === "j" || event.key === "ArrowDown") nextIndex = current + 1;
    else if (event.key === "k" || event.key === "ArrowUp") nextIndex = current - 1;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = envelopes.length - 1;
    else if (event.key === "PageDown") nextIndex = Math.max(0, current) + pageRows;
    else if (event.key === "PageUp") nextIndex = Math.max(0, current) - pageRows;
    nextIndex = Math.max(0, Math.min(nextIndex, envelopes.length - 1));
    const next = envelopes[nextIndex];
    if (event.shiftKey) {
      toggleEnvelopeSelection(next, true);
      selectEnvelope(next);
    } else {
      selectEnvelopeExclusive(next);
    }
    requestAnimationFrame(() => {
      const row = listEl?.querySelector<HTMLElement>(
        `[data-item-id="${CSS.escape(next.id)}"]`,
      );
      row?.scrollIntoView?.({ block: "nearest" });
      row?.focus({ preventScroll: true });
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

  /** Below the narrow breakpoint the list and reader share one page, so
      activating a row opens the reader instead of selecting beside it. */
  function narrowWidth(): boolean {
    return typeof window !== "undefined"
      && typeof window.matchMedia === "function"
      && window.matchMedia("(max-width: 760px)").matches;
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
    if (target?.closest(".star-control")) {
      event.stopPropagation();
      void setEnvelopeFlag(envelope, "Flagged", !envelope.flags.includes("Flagged"));
      return;
    }
    if (event.shiftKey) {
      toggleEnvelopeSelection(envelope, true);
      selectEnvelope(envelope);
    } else if (event.metaKey || event.ctrlKey) {
      toggleEnvelopeSelection(envelope);
      selectEnvelope(envelope);
    } else if (narrowWidth()) {
      // The passive scroll listener keeps the absolute offset snapshot current;
      // opening the reader must not overwrite it with a local scrollTop.
      openEnvelopeFullApp(envelope);
    } else {
      selectEnvelopeExclusive(envelope);
    }
  }

  function onRowOpen(envelope: Envelope, event: MouseEvent | KeyboardEvent) {
    const target = event.target as Element | null;
    if (target?.closest(".select-control, .thread-count, .star-control")) return;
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
  <div class="list-toolbar" role="toolbar" aria-label="Message list actions">
    <input
      class="select-all"
      type="checkbox"
      aria-label="Select all messages"
      bind:this={selectAllEl}
      checked={allLoadedSelected}
      disabled={app.value.envelopes.length === 0 || app.value.selectingAll}
      onchange={(event) => {
        if (event.currentTarget.checked) void selectAllMessages();
        else clearMessageSelection();
      }}
    />
    <button
      type="button"
      class="toolbar-button"
      title="Refresh"
      aria-label="Refresh messages"
      disabled={app.value.envelopesLoading || app.value.syncing}
      onclick={() => void refreshList()}
    >
      <svg class="toolbar-icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
        <path d="M13 8a5 5 0 1 1-1.5-3.6" />
        <path d="M13 2.5V5h-2.5" />
      </svg>
    </button>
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
    <span class="toolbar-spacer"></span>
    <button
      type="button"
      class="toolbar-button"
      title="More list actions"
      aria-label="More list actions"
      aria-expanded={overflowOpen}
      bind:this={overflowButtonEl}
      onclick={() => overflowOpen = !overflowOpen}
    >
      <svg class="toolbar-icon dots" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
        <circle cx="3" cy="8" r="1.3" />
        <circle cx="8" cy="8" r="1.3" />
        <circle cx="13" cy="8" r="1.3" />
      </svg>
    </button>
    {#if overflowOpen}
      <div
        class="overflow-menu"
        role="group"
        aria-label="More list actions"
        bind:this={overflowEl}
        onfocusout={(event) => {
          const next = event.relatedTarget as Node | null;
          if (next && (overflowEl?.contains(next) || overflowButtonEl?.contains(next))) return;
          overflowOpen = false;
        }}
      >
        <button type="button" onclick={() => runOverflowAction(() => void selectAllMessages())}>
          Select all messages
        </button>
        {#if selectedFolder && !app.value.searchQuery.trim()}
          <button type="button" onclick={() => runOverflowAction(markAllRead)}>
            Mark all as read
          </button>
        {/if}
        {#if selectedFolder?.role === "Trash" && !app.value.searchQuery.trim()}
          <button type="button" onclick={() => runOverflowAction(emptyTrash)}>
            Empty Trash
          </button>
        {/if}
        <button type="button" onclick={() => runOverflowAction(() => void syncNow())}>
          Sync mail now
        </button>
      </div>
    {/if}
  </div>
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
        restoreScroll={searching ? 0 : restoredFolderScroll()}
        restoreKey={listRestoreKey}
        onScrollPosition={recordFolderScroll}
        isPulsing={(item) => app.value.incomingPulseIds.includes(item.id)}
        onPulseEnd={(item) => clearIncomingPulse(item.id)}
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
              <span
                class="star-control"
                class:flagged={item.flags.includes("Flagged")}
                title={titled("star", item.flags.includes("Flagged") ? "Unstar" : "Star")}
              >
                <span class="sr-only">{item.flags.includes("Flagged") ? "Starred" : "Not starred"}</span>
                <svg viewBox="0 0 20 20" aria-hidden="true" focusable="false">
                  <path d="M10 2.5l2.35 4.76 5.25.76-3.8 3.7.9 5.23L10 14.47l-4.7 2.48.9-5.23-3.8-3.7 5.25-.76z" />
                </svg>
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
  .list-toolbar {
    position: relative;
    min-height: 38px;
    padding: 3px 8px;
    border-bottom: 1px solid var(--border);
    display: flex;
    align-items: center;
    gap: 2px;
    background: var(--bg-raised);
  }
  .select-all {
    width: 16px;
    height: 16px;
    margin: 0 4px 0 2px;
    accent-color: var(--accent);
    cursor: pointer;
  }
  .select-all:disabled { opacity: 0.45; cursor: not-allowed; }
  .toolbar-spacer { flex: 1 1 auto; }
  .toolbar-button {
    min-width: var(--control-md);
    min-height: var(--control-md);
    padding: 4px;
    border-radius: var(--radius-sm);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--fg-muted);
  }
  .toolbar-button:hover:not(:disabled) { background: var(--bg-sunken); color: var(--fg); }
  .toolbar-button:disabled { opacity: 0.45; cursor: not-allowed; }
  .toolbar-icon {
    width: 15px;
    height: 15px;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.5;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  .toolbar-icon.dots { fill: currentColor; stroke: none; }
  .overflow-menu {
    position: absolute;
    top: calc(100% - 1px);
    right: 6px;
    z-index: 30;
    min-width: 180px;
    padding: 5px;
    display: grid;
    gap: 1px;
    background: var(--glass-strong);
    border: 1px solid var(--glass-border);
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-float);
    animation: surface-in var(--transition-fast) both;
  }
  .overflow-menu button {
    width: 100%;
    padding: 7px 10px;
    border-radius: var(--radius-sm);
    text-align: left;
    font-size: var(--fs-12);
    color: var(--fg);
  }
  .overflow-menu button:hover,
  .overflow-menu button:focus-visible {
    background: color-mix(in oklab, var(--accent) 12%, var(--bg-sunken));
  }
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
  /* One-shot arrival pulse. The overlay fades out instead of animating the
     row background, so the unread/active/checked background is never
     disturbed; the class is dropped on animationend (and by a store
     fallback timer for rows outside the virtual window). */
  :global(.row.pulse::after) {
    content: "";
    position: absolute;
    inset: 0;
    background: color-mix(in oklab, var(--accent) 22%, transparent);
    pointer-events: none;
    animation: incoming-pulse 600ms ease-out;
  }
  @keyframes incoming-pulse {
    from { opacity: 1; }
    to { opacity: 0; }
  }
  .top { display: flex; align-items: center; gap: 6px; line-height: 1.25; }
  .from { flex: 1 1 auto; min-width: 0; font-size: var(--fs-13); color: var(--fg); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .search-match {
    padding: 0 2px;
    border-radius: 3px;
    background: color-mix(in oklab, var(--accent) 20%, transparent);
    color: var(--fg);
  }
  .date { flex-shrink: 0; font-size: var(--fs-11); color: var(--fg-muted); white-space: nowrap; }
  .star-control {
    flex-shrink: 0;
    width: 16px;
    height: 16px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--fg-subtle);
    cursor: pointer;
    opacity: 0;
  }
  .star-control svg {
    width: 14px;
    height: 14px;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.5;
    stroke-linejoin: round;
  }
  .star-control:hover { color: var(--accent); }
  .star-control.flagged { opacity: 1; color: var(--accent); }
  .star-control.flagged svg { fill: currentColor; }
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
  /* The bulk-select and star affordances stay quiet until the row is touched,
     including keyboard focus so they are never hover-only. */
  :global(.row:hover) :global(.select-control),
  :global(.row:focus-visible) :global(.select-control),
  :global(.row:focus-within) :global(.select-control),
  :global(.row.active) :global(.select-control),
  :global(.row.checked) :global(.select-control) { opacity: 1; }
  :global(.row:hover) .star-control,
  :global(.row:focus-visible) .star-control,
  :global(.row:focus-within) .star-control,
  :global(.row.active) .star-control,
  :global(.row.checked) .star-control { opacity: 1; }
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
