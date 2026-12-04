<script lang="ts">
  import { paletteItems, type PaletteItem } from "./commands";
  import { highlightSearchText } from "./searchHighlight";
  import { app } from "./stores.svelte";
  import { trapFocus } from "./trapFocus";

  const GROUPS = ["Triage", "Compose", "Folders", "Help"] as const;
  const uid = $props.id();
  const listId = `command-palette-${uid}`;

  let query = $state("");
  let highlight = $state(0);

  const items = $derived(paletteItems(query));
  const grouped = $derived.by(() => {
    if (query.trim()) {
      return [{ group: null as string | null, rows: items.map((item, index) => ({ item, index })) }];
    }
    return GROUPS.flatMap((group) => {
      const rows = items
        .map((item, index) => ({ item, index }))
        .filter(({ item }) => item.group === group);
      return rows.length ? [{ group, rows }] : [];
    });
  });
  const activeItem = $derived(items[highlight] ?? null);
  const activeId = $derived(activeItem ? optionId(activeItem) : undefined);

  $effect(() => {
    if (app.value.commandPaletteOpen) query = "";
  });

  $effect(() => {
    const first = items.findIndex((item) => item.enabled);
    highlight = first >= 0 ? first : 0;
  });

  $effect(() => {
    if (!app.value.commandPaletteOpen) return;
    const id = activeId;
    if (!id) return;
    requestAnimationFrame(() => {
      document.getElementById(id)?.scrollIntoView?.({ block: "nearest" });
    });
  });

  function optionId(item: PaletteItem): string {
    return `${listId}-${item.id.replaceAll(/[^a-zA-Z0-9_-]/g, "-")}`;
  }

  function groupId(group: string): string {
    return `${listId}-group-${group.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-")}`;
  }

  function close() {
    app.value.commandPaletteOpen = false;
    query = "";
  }

  function onOverlay(event: MouseEvent) {
    if (event.target === event.currentTarget) close();
  }

  function enabledIndexes(): number[] {
    return items.flatMap((item, index) => item.enabled ? [index] : []);
  }

  function move(delta: number) {
    const indexes = enabledIndexes();
    if (indexes.length === 0) return;
    const current = indexes.indexOf(highlight);
    const from = current >= 0 ? current : (delta > 0 ? -1 : 0);
    const next = indexes[(from + delta + indexes.length) % indexes.length];
    if (next != null) highlight = next;
  }

  function focusAfterRun() {
    requestAnimationFrame(() => {
      const id = app.value.selectedEnvelope?.id;
      const target = id
        ? document.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(id)}"]`)
        : document.querySelector<HTMLElement>('[data-navigation="message-list"]');
      target?.focus();
    });
  }

  function runItem(item: PaletteItem) {
    if (!item.enabled) return;
    void item.run();
    close();
    focusAfterRun();
  }

  function onSearchKey(event: KeyboardEvent) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      move(1);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      move(-1);
      return;
    }
    if (
      query === ""
      && !event.shiftKey
      && !event.ctrlKey
      && !event.metaKey
      && (event.key === "j" || event.key === "k")
    ) {
      event.preventDefault();
      move(event.key === "j" ? 1 : -1);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (activeItem?.enabled) runItem(activeItem);
    }
  }
</script>

{#snippet optionRow(item: PaletteItem, index: number)}
  <div
    id={optionId(item)}
    class="option"
    class:active={index === highlight}
    class:disabled={!item.enabled}
    role="option"
    tabindex="-1"
    aria-label={item.chord ? `${item.title} ${item.chord}` : item.title}
    aria-selected={index === highlight}
    aria-disabled={!item.enabled ? "true" : undefined}
    onclick={() => runItem(item)}
    onkeydown={(event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        runItem(item);
      }
    }}
  >
    <span class="title">
      {#each highlightSearchText(item.title, query) as part}
        <span class:match={part.match}>{part.text}</span>
      {/each}
    </span>
    {#if item.chord}<kbd>{item.chord}</kbd>{/if}
  </div>
{/snippet}

{#if app.value.commandPaletteOpen}
  <div
    class="overlay"
    role="presentation"
    use:trapFocus={{ onEscape: close }}
    onclick={onOverlay}
  >
    <div
      class="palette"
      role="dialog"
      aria-modal="true"
      aria-label="Command palette"
    >
      <div class="search">
        <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
          <circle cx="7" cy="7" r="4.5" />
          <path d="m10.5 10.5 3.5 3.5" />
        </svg>
        <input
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={activeId}
          aria-autocomplete="list"
          aria-label="Command"
          placeholder="Type a command or folder"
          bind:value={query}
          onkeydown={onSearchKey}
        />
      </div>
      <div class="results">
        <div id={listId} class="list" role="listbox" aria-label="Commands">
          {#each grouped as section}
            {#if section.group}
              <div class="group-block" role="group" aria-labelledby={groupId(section.group)}>
                <p class="group" id={groupId(section.group)}>{section.group}</p>
                {#each section.rows as { item, index } (item.id)}
                  {@render optionRow(item, index)}
                {/each}
              </div>
            {:else}
              {#each section.rows as { item, index } (item.id)}
                {@render optionRow(item, index)}
              {/each}
            {/if}
          {/each}
        </div>
        {#if items.length === 0 && query.trim()}
          <p class="empty">No matching commands</p>
        {/if}
      </div>
      <p class="hint">↑↓ navigate · Enter run · Esc close</p>
    </div>
  </div>
{/if}

<style>
  .overlay {
    position: fixed;
    inset: 0;
    z-index: 80;
    display: grid;
    align-items: start;
    justify-items: center;
    padding-top: 12vh;
    background: var(--overlay);
  }
  .palette {
    width: min(520px, calc(100vw - 32px));
    max-height: min(480px, 70vh);
    margin: 0;
    padding: 12px;
    overflow: hidden;
    border: 1px solid var(--glass-border);
    border-radius: var(--radius-lg);
    display: grid;
    grid-template-rows: auto minmax(0, 1fr) auto;
    gap: 10px;
    background: var(--glass-strong);
    box-shadow: var(--shadow-float);
    color: var(--fg);
  }
  .search {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 0 12px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--bg-sunken);
  }
  .search:focus-within {
    border-color: var(--accent);
    box-shadow: 0 0 0 2px color-mix(in oklab, var(--accent) 12%, transparent);
  }
  .search svg {
    width: 15px;
    height: 15px;
    flex-shrink: 0;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.4;
    stroke-linecap: round;
    color: var(--fg-subtle);
  }
  .search input {
    width: 100%;
    min-height: 40px;
    padding: 9px 0;
    border: 0;
    outline: 0;
    background: transparent;
    color: var(--fg);
    font: inherit;
    font-size: var(--fs-14);
  }
  .results { min-height: 0; display: flex; flex-direction: column; }
  .list {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    display: grid;
    align-content: start;
    gap: 2px;
  }
  .group-block { display: grid; gap: 2px; }
  .group {
    margin: 8px 4px 4px;
    color: var(--fg-subtle);
    font-size: 10px;
    font-weight: 800;
    letter-spacing: 0.1em;
    text-transform: uppercase;
  }
  .group:first-child { margin-top: 0; }
  .option {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 8px 10px;
    border-radius: var(--radius-sm);
    cursor: pointer;
  }
  .option.active {
    background: color-mix(in oklab, var(--accent) 10%, var(--bg-raised));
    box-shadow: inset 2px 0 0 var(--accent);
  }
  .option.disabled {
    cursor: default;
    opacity: 0.55;
  }
  .option .title {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .option .match {
    color: var(--accent);
    font-weight: 750;
  }
  kbd {
    padding: 1px 6px;
    border-radius: 4px;
    background: var(--bg-sunken);
    color: var(--fg-muted);
    font: 650 11px/1.4 var(--font-mono, ui-monospace, monospace);
  }
  .empty,
  .hint {
    margin: 0;
    color: var(--fg-muted);
    font-size: 11px;
  }
  .hint { padding: 0 4px; }
  .empty { padding: 12px 10px; }
</style>
