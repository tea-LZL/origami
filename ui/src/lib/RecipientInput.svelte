<script lang="ts">
  import type { Correspondent } from "./api";
  import {
    parseRecipientList,
    recipientLabel,
    type ParsedRecipient,
  } from "./recipients";

  interface Props {
    value: string;
    label: string;
    correspondents?: Correspondent[];
    onChange?: (value: string) => void;
    focusOnMount?: boolean;
  }

  let { value, label, correspondents = [], onChange, focusOnMount = false }: Props = $props();

  let typed = $state("");
  let open = $state(false);
  let active = $state(-1);

  const recipients = $derived(parseRecipientList(value));
  const listId = $derived(`recipients-${label.toLowerCase()}`);
  const suggestions = $derived.by(() => {
    if (!open) return [];
    const query = typed.trim().toLowerCase();
    return correspondents
      .filter((contact) => !recipients.some(
        (recipient) => recipient.addr.toLowerCase() === contact.addr.toLowerCase(),
      ))
      .filter((contact) => !query
        || contact.addr.toLowerCase().includes(query)
        || (contact.name ?? "").toLowerCase().includes(query))
      .sort((a, b) =>
        (b.sentCount ?? 0) - (a.sentCount ?? 0)
        || (b.lastSeen ?? 0) - (a.lastSeen ?? 0)
        || b.messageCount - a.messageCount
        || a.addr.localeCompare(b.addr)
      )
      .slice(0, 8);
  });

  function commitList(candidates: ParsedRecipient[]): void {
    const next = [...recipients];
    for (const candidate of candidates) {
      if (!candidate.raw) continue;
      if (next.some((item) => item.addr.toLowerCase() === candidate.addr.toLowerCase())) continue;
      next.push(candidate);
    }
    if (next.length !== recipients.length) {
      onChange?.(next.map((item) => item.raw).join(", "));
    }
  }

  function commit(): void {
    const candidate = typed.trim();
    typed = "";
    open = false;
    active = -1;
    if (!candidate) return;
    commitList(parseRecipientList(candidate));
  }

  function pick(contact: Correspondent): void {
    typed = "";
    open = false;
    active = -1;
    if (recipients.some((item) => item.addr.toLowerCase() === contact.addr.toLowerCase())) return;
    onChange?.([...recipients.map((item) => item.raw), contact.addr].join(", "));
  }

  function remove(recipient: ParsedRecipient): void {
    onChange?.(recipients.filter((item) => item.raw !== recipient.raw).map((item) => item.raw).join(", "));
  }

  function removeLast(): void {
    if (recipients.length === 0) return;
    onChange?.(recipients.slice(0, -1).map((item) => item.raw).join(", "));
  }

  function onKeydown(event: KeyboardEvent): void {
    if (event.key === "ArrowDown" && suggestions.length > 0) {
      event.preventDefault();
      active = (active + 1) % suggestions.length;
    } else if (event.key === "ArrowUp" && suggestions.length > 0) {
      event.preventDefault();
      active = active <= 0 ? suggestions.length - 1 : active - 1;
    } else if (event.key === "Escape") {
      if (open && suggestions.length > 0) {
        // Claim Escape so the composer does not also minimize.
        event.preventDefault();
        event.stopPropagation();
        open = false;
        active = -1;
      }
    } else if (event.key === "Enter") {
      event.preventDefault();
      const picked = suggestions[active];
      if (open && picked) pick(picked);
      else commit();
    } else if (event.key === ",") {
      event.preventDefault();
      commit();
    } else if (event.key === "Backspace" && typed === "") {
      event.preventDefault();
      removeLast();
    }
  }

  function optionId(index: number): string {
    return `${listId}-option-${index}`;
  }

  function autofocusAction(node: HTMLInputElement) {
    if (!focusOnMount) return;
    const frame = requestAnimationFrame(() => node.focus());
    return { destroy() { cancelAnimationFrame(frame); } };
  }
</script>

<div class="recipients">
  <span class="recipients-label">{label}</span>
  <span class="chips" role="group" aria-label={`${label} recipients`}>
    {#each recipients as recipient (recipient.raw)}
      {@const chipLabel = recipientLabel(recipient)}
      <span class="chip" class:invalid={!recipient.valid}>
        <span
          class="chip-text"
          aria-invalid={recipient.valid ? undefined : "true"}
          title={recipient.valid ? recipient.addr : "Not a valid email address"}
        >{chipLabel}</span>
        <button
          type="button"
          class="chip-remove"
          aria-label={`Remove ${chipLabel}`}
          onclick={() => remove(recipient)}
        >×</button>
      </span>
    {/each}
    <input
      use:autofocusAction
      type="text"
      role="combobox"
      aria-label={label}
      aria-autocomplete="list"
      aria-expanded={open && suggestions.length > 0}
      aria-controls={listId}
      aria-activedescendant={active >= 0 && suggestions[active] ? optionId(active) : undefined}
      bind:value={typed}
      oninput={() => {
        open = true;
        active = -1;
      }}
      onfocus={() => {
        open = true;
        active = -1;
      }}
      onblur={() => {
        if (typed.trim()) commit();
        else open = false;
      }}
      onkeydown={onKeydown}
      placeholder={recipients.length === 0 ? `Add ${label.toLowerCase()} recipient` : ""}
    />
    {#if open && suggestions.length > 0}
      <div class="suggestions" role="listbox" id={listId} aria-label={`${label} suggestions`}>
        {#each suggestions as contact, index (contact.addr)}
          <button
            type="button"
            role="option"
            tabindex="-1"
            id={optionId(index)}
            aria-selected={index === active}
            class:active={index === active}
            onmousedown={(event) => event.preventDefault()}
            onclick={() => pick(contact)}
          >
            <span class="suggestion-name">{contact.name ?? contact.addr}</span>
            {#if contact.name}
              <span class="suggestion-addr">{contact.addr}</span>
            {/if}
          </button>
        {/each}
      </div>
    {/if}
  </span>
</div>

<style>
  .recipients {
    display: grid;
    grid-template-columns: 58px minmax(0, 1fr);
    align-items: center;
    gap: 12px;
    border-bottom: 1px solid color-mix(in oklab, var(--border) 72%, transparent);
    font-size: var(--fs-11);
    color: var(--fg-muted);
  }
  .recipients-label {
    color: var(--fg-subtle);
    font-size: var(--fs-9);
    font-weight: 700;
    letter-spacing: 0.14em;
    text-transform: uppercase;
  }
  .chips {
    position: relative;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    min-height: 38px;
    padding: 5px 0;
  }
  .chips:focus-within { box-shadow: inset 0 -2px var(--accent); }
  .chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 7px;
    border-radius: 999px;
    background: color-mix(in oklab, var(--accent) 14%, var(--bg-raised));
    color: var(--fg);
    font-size: var(--fs-11);
  }
  .chip-text { max-width: 240px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .chip-remove {
    width: var(--control-md);
    height: var(--control-md);
    margin: calc(-1 * var(--space-3));
    display: grid;
    place-items: center;
    padding: 0;
    border: none;
    border-radius: 50%;
    background: transparent;
    color: var(--fg-muted);
    font-size: var(--fs-12);
    line-height: 1;
    cursor: pointer;
  }
  .chip.invalid {
    background: color-mix(in oklab, var(--danger) 16%, var(--bg-raised));
    border: 1px solid color-mix(in oklab, var(--danger) 55%, var(--border));
  }
  .chip-remove:hover { background: var(--bg-sunken); color: var(--fg); }
  .chips input {
    flex: 1;
    min-width: 140px;
    min-height: var(--control-md);
    padding: 4px 0;
    border: none;
    background: transparent;
    color: var(--fg);
    font-size: var(--fs-12);
    outline: none;
  }
  .suggestions {
    position: absolute;
    top: calc(100% - 2px);
    left: 0;
    right: 0;
    z-index: 50;
    display: grid;
    gap: 1px;
    max-height: 260px;
    overflow-y: auto;
    padding: 4px;
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    background: var(--bg-raised);
    box-shadow: var(--shadow-float);
  }
  .suggestions button {
    display: grid;
    gap: 1px;
    width: 100%;
    padding: 7px 9px;
    border-radius: var(--radius-sm);
    text-align: left;
    color: var(--fg);
  }
  .suggestions button:hover,
  .suggestions button.active {
    background: color-mix(in oklab, var(--accent) 10%, var(--bg-sunken));
  }
  .suggestion-name { font-size: var(--fs-12); font-weight: 600; }
  .suggestion-addr { font-size: var(--fs-10); color: var(--fg-muted); }
</style>
