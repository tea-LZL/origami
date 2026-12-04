<script lang="ts">
  import { app } from "./stores.svelte";
  import { catalog, formatChord, type CommandGroup } from "./commands";
  import { trapFocus } from "./trapFocus";

  const groups: { title: string; group: CommandGroup }[] = [
    { title: "Triage", group: "Triage" },
    { title: "Compose", group: "Compose" },
    { title: "Global", group: "Folders" },
    { title: "Help", group: "Help" },
  ];

  const navigation = [
    { action: "Move through the message list", keys: "j / k, ↓ / ↑" },
    { action: "Open a message in the full-app reader", keys: "Double-click, Enter" },
    { action: "Select or deselect the current message", keys: "Space" },
    { action: "Expand or collapse a conversation", keys: "t" },
    { action: "Focus the sidebar, list, or message", keys: "Alt+1 / 2 / 3" },
    { action: "Close a dialog, leave the composer, clear selection", keys: "Esc" },
  ];

  const shortcuts = $derived(catalog.filter((command) => command.keys.length > 0));
  let query = $state("");
  const needle = $derived(query.trim().toLocaleLowerCase());
  const filteredNavigation = $derived(
    navigation.filter((row) =>
      !needle
      || row.action.toLocaleLowerCase().includes(needle)
      || row.keys.toLocaleLowerCase().includes(needle),
    ),
  );
  const filteredShortcuts = $derived(
    shortcuts.filter((command) =>
      !needle
      || command.title.toLocaleLowerCase().includes(needle)
      || command.group.toLocaleLowerCase().includes(needle)
      || command.keys.some((chord) => formatChord(chord).toLocaleLowerCase().includes(needle)),
    ),
  );
  const sections = $derived(
    groups.flatMap(({ title, group }) => {
      const rows = filteredShortcuts.filter((command) => command.group === group);
      return rows.length > 0 ? [{ title, rows }] : [];
    }),
  );
  const empty = $derived(filteredNavigation.length === 0 && sections.length === 0);

  function close() {
    app.value.shortcutsOpen = false;
  }
</script>

{#if app.value.shortcutsOpen}
  <div
    class="overlay"
    role="presentation"
    use:trapFocus={{ onEscape: close }}
    onclick={(event) => {
      if (event.target === event.currentTarget) close();
    }}
  >
    <div class="sheet" role="dialog" aria-modal="true" aria-labelledby="shortcuts-title">
      <div class="sheet-header">
        <div>
          <span class="eyebrow">Origami</span>
          <h2 id="shortcuts-title">Keyboard shortcuts</h2>
        </div>
        <button type="button" onclick={close} aria-label="Close keyboard shortcuts">×</button>
      </div>

      <div class="filter">
        <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
          <circle cx="7" cy="7" r="4.5" />
          <path d="m10.5 10.5 3.5 3.5" />
        </svg>
        <input
          bind:value={query}
          placeholder="Filter shortcuts"
          aria-label="Filter shortcuts"
          data-autofocus
        />
        {#if query}
          <button type="button" onclick={() => (query = "")} aria-label="Clear shortcut filter">×</button>
        {/if}
      </div>

      <!-- svelte-ignore a11y_no_noninteractive_tabindex -- scrollable region must be keyboard focusable (axe) -->
      <div class="sheet-body" role="region" aria-label="Shortcut list" tabindex="0">
      {#if empty}
        <p class="empty">No shortcuts match “{query.trim()}”.</p>
      {:else}
      {#if filteredNavigation.length > 0}
        <section aria-labelledby="shortcuts-navigation">
          <h3 id="shortcuts-navigation">Navigation</h3>
          <dl>
            {#each filteredNavigation as row}
              <dt>{row.action}</dt>
              <dd><kbd>{row.keys}</kbd></dd>
            {/each}
          </dl>
        </section>
      {/if}

      {#each sections as section}
        {@const rows = section.rows}
        <section aria-labelledby={`shortcuts-${section.title}`}>
          <h3 id={`shortcuts-${section.title}`}>{section.title}</h3>
          <dl>
            {#each rows as command (command.id)}
              <dt>{command.title}</dt>
              <dd>
                {#each command.keys as chord, index (index)}
                  {#if index > 0}<span class="sep">or</span>{/if}
                  <kbd>{formatChord(chord)}</kbd>
                {/each}
              </dd>
            {/each}
          </dl>
        </section>
      {/each}
      {/if}
      </div>
    </div>
  </div>
{/if}

<style>
  .overlay {
    position: fixed;
    inset: 0;
    z-index: 60;
    display: grid;
    place-items: center;
    padding: 32px;
    background: var(--overlay);
  }
  .sheet {
    width: min(720px, 100%);
    max-height: min(82vh, 760px);
    overflow: hidden;
    padding: 22px 26px 26px;
    border: 1px solid var(--glass-border);
    border-radius: var(--radius-lg);
    display: flex;
    flex-direction: column;
    gap: 14px;
    background: var(--glass-strong);
    box-shadow: var(--shadow-float);
    color: var(--fg);
  }
  .filter {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 0 10px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--bg-sunken);
    flex-shrink: 0;
  }
  .filter:focus-within {
    border-color: var(--accent);
    box-shadow: 0 0 0 2px color-mix(in oklab, var(--accent) 12%, transparent);
  }
  .filter svg {
    width: 15px;
    height: 15px;
    flex-shrink: 0;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.4;
    stroke-linecap: round;
    color: var(--fg-subtle);
  }
  .filter input {
    flex: 1;
    min-height: 38px;
    border: 0;
    outline: 0;
    background: transparent;
    color: var(--fg);
    font: inherit;
    font-size: var(--fs-13);
  }
  .filter button {
    width: 20px;
    height: 20px;
    border-radius: 50%;
    color: var(--fg-subtle);
    font-size: var(--fs-14);
  }
  .filter button:hover { background: var(--border); color: var(--fg); }
  .sheet-body {
    min-height: 0;
    overflow-y: auto;
    padding-right: 2px;
    display: grid;
    gap: 18px;
    align-content: start;
  }
  .empty {
    margin: 0;
    padding: 28px 0;
    text-align: center;
    color: var(--fg-muted);
  }
  .sheet-header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
  }
  .eyebrow {
    color: var(--accent);
    font-size: var(--fs-9);
    font-weight: 800;
    letter-spacing: 0.14em;
    text-transform: uppercase;
  }
  h2 { margin: 1px 0 0; font: 400 27px/1 var(--font-display); letter-spacing: -0.02em; }
  h3 {
    margin: 0;
    color: var(--fg-subtle);
    font-size: var(--fs-10);
    font-weight: 800;
    letter-spacing: 0.1em;
    text-transform: uppercase;
  }
  .sheet-header button {
    width: 28px;
    height: 28px;
    border-radius: var(--radius-sm);
    font-size: var(--fs-20);
  }
  .sheet-header button:hover { background: var(--bg-sunken); }
  section { display: grid; gap: 8px; }
  dl { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 7px 18px; margin: 0; }
  dt { color: var(--fg-muted); }
  dd { margin: 0; display: flex; align-items: center; gap: 6px; justify-self: end; }
  kbd {
    padding: 2px 6px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--bg);
    box-shadow: inset 0 1px 0 var(--paper-highlight);
    color: var(--fg);
    font: 600 var(--fs-11)/1.4 var(--font-mono);
    white-space: nowrap;
  }
  .sep { color: var(--fg-subtle); font-size: var(--fs-10); }
</style>
