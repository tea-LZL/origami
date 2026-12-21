<script lang="ts">
  import {
    app,
    selectFolder,
    selectUnifiedInbox,
    selectKeyword,
    syncNow,
    removeAccount,
    reconnectAccount,
    markFolderAsRead,
  } from "./stores.svelte";
  import { api } from "./api";
  import type { Mailbox } from "./types";
  import AccountSettings from "./AccountSettings.svelte";
  import ActionIcon from "./ActionIcon.svelte";
  import { sidebarKeyboard } from "./navigation";
  import { flattenFolderTree, folderRoleHue, sidebarTree, type FolderRow } from "./folderNav";
  import { tagColor } from "./tags";
  import { trapFocus } from "./trapFocus";
  import { tick } from "svelte";

  interface Props {
    onadd?: () => void;
  }

  let { onadd }: Props = $props();

  let contextMenu: { x: number; y: number; accountId: string } | null = $state(null);
  let showRemoveConfirm = $state<string | null>(null);
  let showSettings = $state<string | null>(null);
  let expandedError = $state<string | null>(null);
  let folderMenu: { x: number; y: number; folder: Mailbox } | null = $state(null);
  let folderDialog: { mode: "create" | "rename"; accountId: string; folderId?: string } | null = $state(null);
  let folderName = $state("");
  let folderDelete = $state<Mailbox | null>(null);
  let folderBusy = $state(false);
  let expandedByAccount = $state<Record<string, string[]>>(loadExpandedFolders());
  // Paths expanded at least once this session. Their children stay mounted
  // (clipped by `grid-template-rows: 0fr`) so collapsing animates and child
  // state and focus survive the toggle.
  let mountedExpanded = $state<Record<string, string[]>>({});
  // First expansions wait a frame so the freshly mounted children paint in
  // their collapsed state before the row track animates open.
  const pendingExpands = new Set<string>();

  type FolderRowNode = { row: FolderRow; open: boolean; children: FolderRowNode[] };

  function loadExpandedFolders(): Record<string, string[]> {
    try {
      const saved = JSON.parse(localStorage.getItem("origami-sidebar-expanded") ?? "{}") as Record<string, string[]>;
      return saved && typeof saved === "object" ? saved : {};
    } catch {
      return {};
    }
  }

  $effect(() => {
    localStorage.setItem("origami-sidebar-expanded", JSON.stringify(expandedByAccount));
  });

  const unifiedUnread = $derived(
    app.value.folders
      .filter((folder) => folder.role === "Inbox")
      .reduce((sum, folder) => sum + folder.unread, 0),
  );

  function rowsFor(accountDbId: string): FolderRowNode[] {
    const tree = sidebarTree(app.value.folders.filter((folder) => folder.accountId === accountDbId));
    const expanded = new Set(expandedByAccount[accountDbId] ?? []);
    const mounted = new Set([...expanded, ...(mountedExpanded[accountDbId] ?? [])]);
    // Rows under the current expansion carry the rolled-up counts; rows kept
    // mounted only for the collapse animation reuse the mounted flatten.
    const visible = new Map(flattenFolderTree(tree, expanded).map((row) => [row.path, row]));
    const rows = flattenFolderTree(tree, mounted).map((row) => visible.get(row.path) ?? row);
    const roots: FolderRowNode[] = [];
    const stack: FolderRowNode[] = [];
    for (const row of rows) {
      while (stack.length > row.depth) stack.pop();
      const node: FolderRowNode = { row, open: expanded.has(row.path), children: [] };
      const parent = stack[stack.length - 1];
      if (row.depth > 0 && parent) parent.children.push(node);
      else roots.push(node);
      stack.push(node);
    }
    return roots;
  }

  function rememberMounted(accountDbId: string, path: string) {
    const mounted = new Set(mountedExpanded[accountDbId] ?? []);
    if (mounted.has(path)) return;
    mounted.add(path);
    mountedExpanded = { ...mountedExpanded, [accountDbId]: [...mounted] };
  }

  function nextFrame(): Promise<void> {
    return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  }

  async function togglePath(accountDbId: string, path: string) {
    const key = `${accountDbId}\u0000${path}`;
    const current = new Set(expandedByAccount[accountDbId] ?? []);
    if (current.has(path)) {
      pendingExpands.delete(key);
      current.delete(path);
      expandedByAccount = { ...expandedByAccount, [accountDbId]: [...current] };
      // Remember the path so its children stay mounted while it collapses.
      rememberMounted(accountDbId, path);
      return;
    }
    if (pendingExpands.has(key)) {
      // A second click during the wait cancels the queued first expansion.
      pendingExpands.delete(key);
      return;
    }
    if (!(mountedExpanded[accountDbId] ?? []).includes(path)) {
      // Mount the children collapsed, let them paint, then open the track so
      // the very first expansion transitions from 0fr too.
      rememberMounted(accountDbId, path);
      pendingExpands.add(key);
      await tick();
      await nextFrame();
      if (!pendingExpands.delete(key)) return;
    }
    const latest = new Set(expandedByAccount[accountDbId] ?? []);
    latest.add(path);
    expandedByAccount = { ...expandedByAccount, [accountDbId]: [...latest] };
  }

  function toggleExpanded(accountDbId: string, path: string, event: MouseEvent) {
    event.preventDefault();
    event.stopPropagation();
    togglePath(accountDbId, path);
  }

  function onFolderRow(row: FolderRow, accountDbId: string) {
    if (row.folder) {
      selectFolder(row.folder.id);
      return;
    }
    togglePath(accountDbId, row.path);
  }

  function onContextMenu(e: MouseEvent, accountId: string) {
    e.preventDefault();
    contextMenu = { x: e.clientX, y: e.clientY, accountId };
  }

  function closeContext() {
    contextMenu = null;
    folderMenu = null;
  }

  function folderIcon(role: string) {
    switch (role) {
      case "Inbox": return "inbox" as const;
      case "Sent": return "sent" as const;
      case "Drafts": return "drafts" as const;
      case "Archive": return "archive" as const;
      case "Junk": return "junk" as const;
      case "Trash": return "trash" as const;
      default: return "folder" as const;
    }
  }

  function roleLabel(role: string): string {
    const map: Record<string, string> = {
      Inbox: "Inbox", Sent: "Sent", Drafts: "Drafts", Trash: "Trash",
      Archive: "Archive", Junk: "Junk",
    };
    return map[role] ?? role;
  }

  function onSyncAccount(accountId: string) {
    closeContext();
    syncNow(accountId);
  }

  function onEditAccount(accountId: string) {
    closeContext();
    showSettings = accountId;
  }

  function onRemoveAccount(accountId: string) {
    closeContext();
    showRemoveConfirm = accountId;
  }

  async function confirmRemove() {
    if (!showRemoveConfirm) return;
    await removeAccount(showRemoveConfirm);
    showRemoveConfirm = null;
  }

  function onGlobalClick() {
    closeContext();
  }

  function openCreateFolder(accountId: string) {
    closeContext();
    folderName = "";
    folderDialog = { mode: "create", accountId };
  }

  function openFolderMenu(event: MouseEvent, folder: Mailbox) {
    if (folder.unread === 0 && folder.role !== "Other") return;
    event.preventDefault();
    event.stopPropagation();
    folderMenu = { x: event.clientX, y: event.clientY, folder };
  }

  async function submitFolder() {
    if (!folderDialog || !folderName.trim()) return;
    folderBusy = true;
    try {
      if (folderDialog.mode === "create") {
        await api.createFolder(folderDialog.accountId, folderName);
      } else {
        await api.renameFolder(folderDialog.folderId!, folderName);
      }
      app.value.folders = await api.listFolders();
      folderDialog = null;
    } catch (error) {
      app.value.lastError = String(error);
    } finally {
      folderBusy = false;
    }
  }

  async function toggleFolderSubscription(folder: Mailbox) {
    try {
      await api.setFolderSubscribed(folder.id, !folder.subscribed);
      app.value.folders = app.value.folders.map((item) =>
        item.id === folder.id ? { ...item, subscribed: !folder.subscribed } : item
      );
    } catch (error) {
      app.value.lastError = String(error);
    }
  }

  async function confirmFolderDelete() {
    if (!folderDelete) return;
    folderBusy = true;
    try {
      await api.deleteFolder(folderDelete.id);
      app.value.folders = await api.listFolders();
      if (app.value.selectedFolderId === folderDelete.id) {
        app.value.selectedFolderId = null;
        app.value.envelopes = [];
        app.value.message = null;
      }
      folderDelete = null;
    } catch (error) {
      app.value.lastError = String(error);
    } finally {
      folderBusy = false;
    }
  }

  function statusTitle(message: string): string {
    const text = message.toLowerCase();
    if (/authentication failed|could not authenticate|invalid credentials|oauth|token expired|login failed|invalid login/.test(text)) return "Sign-in required";
    if (/connect|network|timeout|dns|unreachable/.test(text)) return "Account offline";
    return "Sync needs attention";
  }

  function statusMessage(message: string): string {
    const text = message.toLowerCase();
    if (/authentication failed|could not authenticate|invalid credentials|oauth|token expired|login failed|invalid login/.test(text)) {
      return "Origami could not authenticate. Reconnect this account to resume mail sync.";
    }
    if (/connect|network|timeout|dns|unreachable/.test(text)) {
      return "Origami cannot reach the mail server. Check your connection or retry.";
    }
    return "Some mail could not be synchronized. Your downloaded messages remain available.";
  }
</script>

<svelte:window onclick={onGlobalClick} />

{#snippet folderRow(node: FolderRowNode, accountDbId: string)}
  {@const row = node.row}
  <div class="folder-node" role="none">
    <div
      class="folder"
      class:selected={row.folder != null && app.value.selectedFolderId === row.folder.id}
      class:virtual={row.folder == null}
      class:unsubscribed={row.folder?.subscribed === false}
      role="treeitem"
      aria-selected={row.folder != null && app.value.selectedFolderId === row.folder.id}
      aria-expanded={row.expandable ? node.open : undefined}
      style:padding-left="{8 + row.depth * 14}px"
    >
      {#if row.expandable}
        <button
          type="button"
          class="twist"
          class:open={node.open}
          aria-label={node.open ? `Collapse ${row.label}` : `Expand ${row.label}`}
          onclick={(event) => toggleExpanded(accountDbId, row.path, event)}
        ></button>
      {:else}
        <span class="twist-spacer"></span>
      {/if}
      <button
        type="button"
        class="folder-select"
        aria-current={row.folder != null && app.value.selectedFolderId === row.folder.id ? "page" : undefined}
        onclick={() => onFolderRow(row, accountDbId)}
        oncontextmenu={(event) => row.folder && openFolderMenu(event, row.folder)}
      >
        <span class="folder-name">
          {#if row.folder}
            <span
              class="folder-glyph role-hue-{folderRoleHue(row.folder.role)}"
              aria-hidden="true"
            ><ActionIcon name={folderIcon(row.folder.role)} /></span>
          {/if}
          {row.folder && roleLabel(row.folder.role) !== "Other" ? roleLabel(row.folder.role) : row.label}
        </span>
        <span class="counts">
          {#if row.unread > 0}
            <span class="unread">{row.unread}</span>
          {/if}
          <span class="total">{row.total}</span>
        </span>
      </button>
    </div>
    {#if row.expandable}
      <div
        class="folder-children"
        class:open={node.open}
        aria-hidden={node.open ? undefined : "true"}
        inert={node.open ? undefined : true}
      >
        <div class="folder-children-inner" role="group">
          {#each node.children as child (child.row.id)}
            {@render folderRow(child, accountDbId)}
          {/each}
        </div>
      </div>
    {/if}
  </div>
{/snippet}

<aside class="sidebar" data-navigation="sidebar" use:sidebarKeyboard>
  <div class="account-scroll">
    <button
      type="button"
      class="unified"
      class:selected={app.value.unifiedInbox}
      onclick={selectUnifiedInbox}
    >
      <span class="unified-label"><ActionIcon name="inbox" /><span>Unified Inbox</span></span>
      <span class="unified-count" class:unread={unifiedUnread > 0}>{unifiedUnread}</span>
    </button>
    {#each app.value.accounts as account (account.id)}
      {@const accountError = app.value.accountErrors[account.id]}
      {@const accountStatus = app.value.accountStatuses[account.id]}
      <div class="account-group">
        <div
          role="group"
          class="account-header"
          oncontextmenu={(e) => onContextMenu(e, account.id)}
        >
          <span class="name">{account.name}</span>
          {#if accountError}
            <button
              type="button"
              class="status-pill"
              aria-expanded={expandedError === account.id}
              onclick={(event) => {
                event.stopPropagation();
                expandedError = expandedError === account.id ? null : account.id;
              }}
            >Attention</button>
          {:else if accountStatus?.state === "syncing"}
            <span class="runtime-status syncing" title="Syncing" aria-label="Syncing"><i></i></span>
          {/if}
          <button
            type="button"
            class="gear"
            onclick={(e) => { e.stopPropagation(); onContextMenu(e, account.id); }}
            aria-label="Account menu"
          >•••</button>
        </div>
        {#if accountError && expandedError === account.id}
          <section class="status-card" aria-label="Account status">
            <strong>{statusTitle(accountError)}</strong>
            <p>{statusMessage(accountError)}</p>
            <div class="status-actions">
              <button type="button" onclick={() => reconnectAccount(account.id)} disabled={app.value.syncing}>
                {app.value.syncing ? "Retrying…" : "Retry"}
              </button>
              <button type="button" onclick={() => onEditAccount(account.id)}>Settings</button>
            </div>
            <details>
              <summary>Technical details</summary>
              <pre>{accountError}</pre>
            </details>
          </section>
        {/if}
        {#if accountStatus && accountStatus.pendingOperations + (accountStatus.failedOperations ?? 0) > 0}
          <button type="button" class="outbox-status" onclick={() => app.value.outboxAccountId = account.id}>
            <span>Outbox</span>
            <strong>{accountStatus.pendingOperations + (accountStatus.failedOperations ?? 0)}</strong>
            <small>pending {accountStatus.pendingOperations + (accountStatus.failedOperations ?? 0) === 1 ? "operation" : "operations"}</small>
          </button>
        {/if}
        <div role="tree" aria-label={`${account.name} folders`}>
          {#each rowsFor(account.dbId) as node (node.row.id)}
            {@render folderRow(node, account.dbId)}
          {/each}
        </div>
      </div>
    {/each}

    {#if app.value.accounts.length === 0}
      <div class="empty">No accounts configured.</div>
    {/if}

    {#if app.value.keywords.length > 0}
      <div class="tag-catalog">
        <span class="eyebrow">Tags</span>
        {#each app.value.keywords as tag (tag.name)}
          <button
            type="button"
            class="tag-row"
            class:selected={app.value.searchQuery === `tag:${tag.name}`}
            style:--tag-swatch={tagColor(tag.name)}
            onclick={() => selectKeyword(tag.name)}
          >
            <span class="tag-name">{tag.name}</span>
            <span class="tag-count">{tag.count}</span>
          </button>
        {/each}
      </div>
    {/if}
  </div>
  <button type="button" class="add-account" onclick={() => onadd?.()}>+ Add account</button>
</aside>

<!-- Context menu -->
{#if contextMenu}
  {@const id = contextMenu.accountId}
  <div
    class="context-menu"
    style:left="{contextMenu.x}px"
    style:top="{contextMenu.y}px"
    role="menu"
  >
    <button type="button" role="menuitem" onclick={() => onSyncAccount(id)}>Sync now</button>
    <button type="button" role="menuitem" onclick={() => openCreateFolder(id)}>Create folder…</button>
    <button type="button" role="menuitem" onclick={() => onEditAccount(id)}>Settings…</button>
    <button type="button" role="menuitem" class="danger" onclick={() => onRemoveAccount(id)}>Remove account</button>
  </div>
{/if}

{#if folderMenu}
  <div class="context-menu" style:left="{folderMenu.x}px" style:top="{folderMenu.y}px" role="menu">
    {#if folderMenu.folder.unread > 0}
      <button type="button" role="menuitem" onclick={() => {
        const folder = folderMenu!.folder;
        folderMenu = null;
        void markFolderAsRead(folder);
      }}>Mark all as read</button>
    {/if}
    {#if folderMenu.folder.role === "Other"}
      <button type="button" role="menuitem" onclick={() => {
        const folder = folderMenu!.folder;
        folderMenu = null;
        void toggleFolderSubscription(folder);
      }}>
        {folderMenu!.folder.subscribed ? "Unsubscribe" : "Subscribe"}
      </button>
      <button type="button" role="menuitem" onclick={() => {
        folderName = folderMenu!.folder.name;
        folderDialog = { mode: "rename", accountId: "", folderId: folderMenu!.folder.id };
        folderMenu = null;
      }}>Rename…</button>
      <button type="button" role="menuitem" class="danger" onclick={() => {
        folderDelete = folderMenu!.folder;
        folderMenu = null;
      }}>Delete folder</button>
    {/if}
  </div>
{/if}

{#if folderDialog}
  <div class="overlay" role="dialog" aria-modal="true" aria-labelledby="folder-dialog-title" use:trapFocus>
    <form class="dialog" onsubmit={(event) => { event.preventDefault(); submitFolder(); }}>
      <h3 id="folder-dialog-title">{folderDialog.mode === "create" ? "Create folder" : "Rename folder"}</h3>
      <label>Folder name <input bind:value={folderName} /></label>
      <div class="actions">
        <button type="button" onclick={() => folderDialog = null}>Cancel</button>
        <button type="submit" disabled={folderBusy}>{folderBusy ? "Saving…" : "Save"}</button>
      </div>
    </form>
  </div>
{/if}

{#if folderDelete}
  <div class="overlay" role="dialog" aria-modal="true" aria-labelledby="delete-folder-title" use:trapFocus>
    <div class="dialog">
      <h3 id="delete-folder-title">Delete {folderDelete.name}?</h3>
      <p>The server folder and all messages inside it will be permanently deleted.</p>
      <div class="actions">
        <button type="button" onclick={() => folderDelete = null}>Cancel</button>
        <button type="button" class="danger-btn" onclick={confirmFolderDelete} disabled={folderBusy}>Delete</button>
      </div>
    </div>
  </div>
{/if}

<!-- Remove confirmation -->
{#if showRemoveConfirm}
  <div class="overlay" role="dialog" aria-modal="true" aria-labelledby="remove-account-title" use:trapFocus>
    <div class="dialog">
      <h3 id="remove-account-title">Remove account?</h3>
      <p>This will stop sync and delete the saved credentials. The local database is not cleared.</p>
      <div class="actions">
        <button type="button" onclick={() => showRemoveConfirm = null}>Cancel</button>
        <button type="button" class="danger-btn" onclick={confirmRemove}>Remove</button>
      </div>
    </div>
  </div>
{/if}

<AccountSettings
  open={showSettings !== null}
  accountId={showSettings ?? ""}
  onclose={() => showSettings = null}
/>

<style>
  .sidebar {
    width: var(--sidebar-width, 260px);
    min-width: 200px;
    flex-shrink: 0;
    /* Tinted glass, no backdrop blur: this pane can be tall and scrolling,
       and WebKitGTK charges for blurring it every frame. */
    background: var(--glass-bg);
    border-right: 1px solid var(--glass-border);
    box-shadow: inset -1px 0 var(--paper-highlight);
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }

  .account-scroll { flex: 1; min-height: 0; overflow-y: auto; scrollbar-gutter: stable; }
  .unified {
    position: relative;
    width: calc(100% - 16px);
    margin: 8px;
    padding: 8px 10px;
    border-radius: var(--radius-sm);
    display: flex;
    justify-content: space-between;
    color: var(--fg-muted);
    font-size: var(--fs-12);
    font-weight: 750;
    min-height: 36px;
    transition: none;
  }
  .unified:hover { background: color-mix(in oklab, var(--bg-sunken) 86%, var(--accent)); color: var(--fg); }
  .unified.selected {
    background: color-mix(in oklab, var(--accent) 10%, var(--bg-raised));
    color: var(--accent);
  }
  .unified-label { display: inline-flex; align-items: center; gap: 8px; }
  .unified-label :global(svg) { width: 15px; height: 15px; color: var(--accent); }
  .unified-count { font-variant-numeric: tabular-nums; }

  .account-group { border-bottom: 1px solid color-mix(in oklab, var(--paper-rule) 68%, transparent); }

  .account-header {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 10px 12px 6px;
    font-size: var(--fs-13);
    font-weight: 700;
    color: var(--fg);
    user-select: none;
  }

  .status-pill {
    padding: 2px 7px;
    border-radius: 999px;
    background: color-mix(in oklab, var(--danger) 14%, transparent);
    color: var(--danger);
    font-size: var(--fs-9);
    font-weight: 700;
    text-transform: uppercase;
  }
  .runtime-status {
    display: inline-flex; align-items: center; gap: 4px;
    color: var(--fg-subtle); font-size: var(--fs-9); font-weight: 700; text-transform: uppercase;
  }
  .runtime-status i { width: 6px; height: 6px; border-radius: 50%; background: var(--accent); }
  .runtime-status.syncing i { background: var(--accent); animation: status-pulse 1.2s ease-in-out infinite; }
  .outbox-status {
    width: calc(100% - 20px); display: flex; align-items: center; gap: 6px; margin: 0 10px 5px; padding: 5px 8px;
    min-height: var(--control-md);
    border-radius: var(--radius-sm); background: color-mix(in oklab, var(--accent) 8%, transparent);
    color: var(--fg-muted); font-size: var(--fs-10);
  }
  .outbox-status span { color: var(--accent); font-weight: 750; }
  .outbox-status strong { color: var(--fg); }
  .outbox-status small { margin-left: auto; color: var(--fg-subtle); }
  .outbox-status:hover { background: color-mix(in oklab, var(--accent) 14%, transparent); }
  @keyframes status-pulse { 50% { opacity: 0.35; transform: scale(0.8); } }

  .status-card {
    margin: 2px 10px 8px;
    padding: 10px;
    border: 1px solid color-mix(in oklab, var(--danger) 36%, var(--border));
    border-radius: var(--radius-md);
    background: color-mix(in oklab, var(--danger) 7%, var(--bg-raised));
    font-size: var(--fs-11);
  }
  .status-card strong { color: var(--fg); font-size: var(--fs-12); }
  .status-card p { margin: 4px 0 9px; color: var(--fg-muted); line-height: 1.4; }
  .status-actions { display: flex; gap: 6px; }
  .status-actions button {
    min-height: var(--control-md);
    padding: 4px 8px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--bg-raised);
    font-weight: 600;
  }
  .status-actions button:first-child { background: var(--accent); color: var(--accent-fg); }
  .status-actions button:disabled { opacity: 0.55; cursor: wait; }
  .status-card details { margin-top: 8px; color: var(--fg-muted); }
  .status-card summary { cursor: pointer; }
  .status-card pre {
    margin: 6px 0 0;
    padding: 7px;
    overflow: auto;
    border-radius: 4px;
    background: var(--bg-sunken);
    font: 10px/1.4 var(--font-mono);
    user-select: text;
    white-space: pre-wrap;
  }

  .gear {
    margin-left: auto;
    width: var(--control-md);
    height: var(--control-md);
    display: grid;
    place-items: center;
    border-radius: var(--radius-sm);
    font-size: var(--fs-11);
    opacity: 0;
  }
  .account-header:hover .gear { opacity: 0.7; }
  .gear:focus-visible { opacity: 1; }
  .gear:hover { opacity: 1 !important; background: var(--bg-sunken); }

  [role="tree"] { padding: 2px 8px 8px; }
  .folder {
    position: relative;
    width: 100%;
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 4px;
    padding: 0 8px;
    border-radius: var(--radius-sm);
    color: var(--fg);
    font-size: var(--fs-12);
    min-height: var(--control-lg);
    transition: none;
  }
  .folder.virtual { color: var(--fg-muted); }
  /* Children stay mounted and the row track animates 0fr <-> 1fr; app.css is
     the single reduced-motion switch and clamps the duration to 0.01 ms. */
  .folder-children {
    display: grid;
    grid-template-rows: 0fr;
    transition: grid-template-rows 140ms ease;
  }
  .folder-children.open { grid-template-rows: 1fr; }
  .folder-children-inner { min-height: 0; overflow: hidden; }
  .twist, .twist-spacer {
    width: var(--control-md);
    flex: 0 0 var(--control-md);
    color: var(--fg-subtle);
  }
  .twist {
    padding: 0;
    border: 0;
    background: transparent;
    min-width: var(--control-md);
    min-height: var(--control-md);
    display: grid;
    place-items: center;
    color: var(--fg-subtle);
  }
  .twist::before {
    content: "";
    width: 6px;
    height: 6px;
    border-right: 1.5px solid currentColor;
    border-bottom: 1.5px solid currentColor;
    transform: rotate(-45deg);
    transition: transform var(--transition-fast);
  }
  .twist.open::before { transform: rotate(45deg); }
  .folder:hover { background: color-mix(in oklab, var(--bg-sunken) 88%, var(--accent)); }
  .folder-select {
    flex: 1;
    align-self: stretch;
    min-width: 0;
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 6px;
    padding: 0;
    border: 0;
    background: transparent;
    color: inherit;
    font: inherit;
    min-height: var(--control-lg);
  }
  .folder.selected {
    background: color-mix(in oklab, var(--accent) 10%, var(--bg-raised));
    color: var(--accent);
  }
  .unified.selected::before,
  .folder.selected::before {
    content: "";
    position: absolute;
    top: 7px;
    bottom: 7px;
    left: 5px;
    width: 3px;
    border-radius: 999px;
    background: var(--accent);
    pointer-events: none;
  }
  .unified:focus-visible,
  .folder-select:focus-visible,
  .twist:focus-visible {
    outline-offset: -2px;
  }
  .folder.unsubscribed .folder-name { opacity: 0.55; }
  .folder-name { text-align: left; flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; display: inline-flex; align-items: center; gap: 8px; }
  .folder-glyph {
    width: 14px;
    height: 14px;
    flex: 0 0 14px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--fg-subtle);
  }
  .folder-glyph :global(svg) { width: 14px; height: 14px; }
  .role-hue-inbox { color: var(--accent); }
  .role-hue-drafts { color: var(--warning); }
  .role-hue-sent { color: var(--tag-teal); }
  .role-hue-junk { color: var(--tag-rose); }
  .role-hue-trash { color: var(--fg-subtle); }
  .role-hue-archive { color: var(--tag-violet); }
  .counts { display: flex; gap: 6px; align-items: center; font-variant-numeric: tabular-nums; }
  .unread {
    background: var(--accent);
    color: var(--accent-fg);
    border-radius: 10px;
    padding: 1px 6px;
    font-size: var(--fs-10);
    font-weight: 600;
    min-width: 16px;
    text-align: center;
  }
  .total { color: var(--fg-subtle); font-size: var(--fs-10); }

  .empty {
    padding: 24px;
    color: var(--fg-muted);
    text-align: center;
    font-size: var(--fs-12);
  }

  .tag-catalog {
    padding: 10px 8px 8px;
    border-top: 1px solid color-mix(in oklab, var(--paper-rule) 68%, transparent);
  }
  .tag-catalog .eyebrow {
    display: block;
    padding: 0 8px 6px;
    color: var(--fg-subtle);
    font-size: var(--fs-10);
    font-weight: 700;
    letter-spacing: 0.04em;
    text-transform: uppercase;
  }
  .tag-row {
    width: 100%;
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    padding: 5px 8px;
    border-radius: var(--radius-sm);
    color: var(--fg);
    font-size: var(--fs-12);
    min-height: 32px;
  }
  .tag-row::before {
    content: "";
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--tag-swatch);
    flex: 0 0 8px;
  }
  .tag-row { transition: none; }
  .tag-row:hover { background: color-mix(in oklab, var(--bg-sunken) 88%, var(--accent)); }
  .tag-row.selected {
    background: color-mix(in oklab, var(--accent) 10%, var(--bg-raised));
    color: var(--accent);
  }
  .tag-name { flex: 1; text-align: left; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
  .tag-count { color: var(--fg-subtle); font-size: var(--fs-10); font-weight: 600; font-variant-numeric: tabular-nums; }

  .add-account {
    margin: 8px;
    padding: 7px 10px;
    border: 1px dashed var(--border);
    border-radius: var(--radius-sm);
    color: var(--fg-muted);
    font-size: var(--fs-12);
    font-weight: 600;
    min-height: 36px;
  }
  .add-account:hover { border-color: var(--accent); color: var(--accent); background: var(--bg-sunken); }

  /* Context menu */
  .context-menu {
    position: fixed;
    z-index: 60;
    background: var(--bg-raised);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    box-shadow: var(--shadow-float);
    padding: 4px;
    min-width: 180px;
    display: flex;
    flex-direction: column;
    animation: surface-in var(--transition-fast) both;
  }
  .context-menu button {
    padding: 6px 14px;
    font-size: var(--fs-12);
    text-align: left;
    border-radius: 4px;
    color: var(--fg);
    min-height: var(--control-lg);
  }
  .context-menu button:hover { background: var(--bg-sunken); }
  .context-menu .danger { color: var(--danger); }
  .context-menu .danger:hover { background: color-mix(in oklab, var(--danger) 12%, transparent); }

  /* Confirm dialog */
  .overlay {
    position: fixed; inset: 0;
    background: var(--overlay);
    display: grid; place-items: center; z-index: 70;
  }
  .dialog {
    background: var(--bg-raised);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    padding: 24px;
    max-width: 380px;
    box-shadow: var(--shadow-float);
    animation: surface-in var(--transition-med) both;
  }
  .dialog h3 { margin: 0 0 8px; }
  .dialog p { color: var(--fg-muted); font-size: var(--fs-13); margin: 0 0 16px; }
  .dialog label { display: grid; gap: 5px; color: var(--fg-muted); font-size: var(--fs-12); }
  .dialog input {
    padding: 7px 9px; border: 1px solid var(--border); border-radius: var(--radius-sm);
    background: var(--bg-sunken); color: var(--fg); font: inherit;
    min-height: 36px;
  }
  .actions { display: flex; justify-content: flex-end; gap: 8px; }
  .actions button {
    min-height: var(--control-md);
    padding: 6px 16px;
    border-radius: var(--radius-sm);
    font-size: var(--fs-13);
  }
  .actions button:first-child { color: var(--fg-muted); }
  .actions button:first-child:hover { background: var(--bg-sunken); }
  .danger-btn { background: var(--danger); color: var(--danger-fg); font-weight: 600; }
  .danger-btn:hover { opacity: 0.8; }
</style>
