<script lang="ts">
  import { api, type OutboxSummary } from "./api";
  import { app, pollAccountErrors } from "./stores.svelte";
  import OrigamiArtwork from "./OrigamiArtwork.svelte";
  import { trapFocus } from "./trapFocus";

  let entries = $state<OutboxSummary[]>([]);
  let loading = $state(false);
  let retrying = $state(false);
  let confirmDiscard = $state<number | null>(null);
  let error = $state("");
  let generation = 0;
  let accountName = $derived(
    app.value.accounts.find((account) => account.id === app.value.outboxAccountId)?.name ?? "Account",
  );
  // Terminal rows are only replayed by their per-row Retry; "Retry now" would
  // otherwise run a sync that can only skip them.
  const hasPending = $derived(entries.some((entry) => entry.failedAt === null));

  $effect(() => {
    const accountId = app.value.outboxAccountId;
    if (!accountId) return;
    entries = [];
    void load(accountId);
  });

  async function load(accountId: string) {
    const request = ++generation;
    loading = true;
    error = "";
    try {
      const result = await api.listOutbox(accountId);
      if (request === generation && app.value.outboxAccountId === accountId) entries = result;
    } catch (cause) {
      if (request === generation) error = String(cause);
    } finally {
      if (request === generation) loading = false;
    }
  }

  async function retry() {
    const accountId = app.value.outboxAccountId;
    if (!accountId) return;
    retrying = true;
    error = "";
    try {
      await api.retryOutbox(accountId);
      await load(accountId);
      await pollAccountErrors();
    } catch (cause) {
      const message = String(cause);
      await load(accountId);
      error = message;
    } finally {
      retrying = false;
    }
  }

  async function reopen(id: number) {
    const accountId = app.value.outboxAccountId;
    if (!accountId) return;
    error = "";
    try {
      await api.reopenOutboxEntry(id);
      await load(accountId);
      await pollAccountErrors();
    } catch (cause) {
      error = String(cause);
    }
  }

  async function discard(id: number) {
    // Deleting a failed operation is irreversible; require a second click.
    if (confirmDiscard !== id) {
      confirmDiscard = id;
      return;
    }
    const accountId = app.value.outboxAccountId;
    if (!accountId) return;
    error = "";
    try {
      await api.discardOutboxEntry(id);
      confirmDiscard = null;
      await load(accountId);
      await pollAccountErrors();
    } catch (cause) {
      error = String(cause);
    }
  }

  function close() {
    generation += 1;
    app.value.outboxAccountId = null;
  }

  function queuedAt(timestamp: number): string {
    return new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }).format(new Date(timestamp * 1000));
  }
</script>

{#if app.value.outboxAccountId}
  <div class="overlay" role="presentation" use:trapFocus={{ onEscape: close }}>
    <dialog open aria-modal="true" aria-labelledby="outbox-title">
      <header>
        <div>
          <span>{accountName}</span>
          <h2 id="outbox-title">Outbox</h2>
        </div>
        <button type="button" class="close" onclick={close} aria-label="Close Outbox">×</button>
      </header>

      <p class="intro">Operations waiting for the mail server. Message contents and attachments are never shown here.</p>

      <div class="list" aria-live="polite">
        {#if loading && entries.length === 0}
          <p class="empty">Loading queued operations…</p>
        {:else if entries.length === 0}
          <div class="empty">
            <OrigamiArtwork variant="caught-up" theme={app.value.theme} className="outbox-art" />
            <strong>All caught up</strong>
            <span>No operations are waiting to sync.</span>
          </div>
        {:else}
          {#each entries as entry (entry.id)}
            <article class:failed={entry.failedAt !== null}>
              <div class="operation">
                <strong>{entry.kind}</strong>
                {#if entry.failedAt !== null}
                  <span class="chip failed-chip">Failed</span>
                {/if}
                <time datetime={new Date(entry.createdAt * 1000).toISOString()}>{queuedAt(entry.createdAt)}</time>
              </div>
              <p>{entry.detail}</p>
              {#if entry.lastError}
                <details>
                  <summary>Failed {entry.attempts} {entry.attempts === 1 ? "time" : "times"}</summary>
                  <pre>{entry.lastError}</pre>
                </details>
              {:else}
                <span class="chip pending-chip">Pending</span>
              {/if}
              {#if entry.failedAt !== null}
                <div class="entry-actions">
                  <button
                    type="button"
                    class="entry-action"
                    onclick={() => reopen(entry.id)}
                  >Retry</button>
                  <button
                    type="button"
                    class="entry-action discard"
                    onclick={() => discard(entry.id)}
                  >{confirmDiscard === entry.id ? "Confirm discard" : "Discard"}</button>
                </div>
              {/if}
            </article>
          {/each}
        {/if}
      </div>

      {#if error}<p class="error" role="alert">{error}</p>{/if}
      <footer>
        <button type="button" onclick={close}>Close</button>
        <button
          type="button"
          class="primary"
          disabled={retrying || !hasPending}
          title={hasPending ? "Replay queued operations now" : "No queued operations to replay"}
          onclick={retry}
        >
          {retrying ? "Retrying…" : "Retry now"}
        </button>
      </footer>
    </dialog>
  </div>
{/if}

<style>
  .overlay {
    position: fixed; inset: 0; z-index: 85; display: grid; place-items: center;
    padding: 16px; background: var(--overlay);
  }
  dialog {
    position: static; width: min(560px, 100%); max-height: min(720px, calc(100vh - 32px));
    margin: 0; padding: 20px; overflow: hidden; border: 1px solid var(--glass-border);
    border-radius: var(--radius-lg); display: grid; grid-template-rows: auto auto minmax(80px, 1fr) auto auto;
    gap: 12px; background: var(--glass-strong); box-shadow: var(--shadow-float); color: var(--fg);
    animation: surface-in var(--transition-med) both;
  }
  header { display: flex; align-items: flex-start; justify-content: space-between; }
  header span { color: var(--accent); font-size: var(--fs-9); font-weight: 800; letter-spacing: 0.12em; text-transform: uppercase; }
  h2 { margin: 1px 0 0; font: 400 27px/1 var(--font-display); letter-spacing: -0.02em; }
  .close { width: 28px; height: 28px; border-radius: var(--radius-sm); font-size: var(--fs-20); }
  .close:hover { background: var(--bg-sunken); }
  .intro { margin: 0; color: var(--fg-subtle); font-size: var(--fs-11); line-height: 1.45; }
  .list { overflow-y: auto; display: grid; align-content: start; gap: 8px; padding-right: 3px; }
  article { padding: 11px; border: 1px solid var(--border); border-radius: var(--radius-md); background: color-mix(in oklab, var(--bg-sunken) 78%, var(--bg-raised)); box-shadow: inset 0 1px var(--paper-highlight); }
  article.failed { border-color: color-mix(in oklab, var(--danger) 34%, var(--border)); }
  .chip { padding: 1px 8px; border-radius: 999px; font-size: var(--fs-9); font-weight: 800; letter-spacing: 0.12em; text-transform: uppercase; }
  .failed-chip { color: var(--danger-fg); background: var(--danger); }
  .pending-chip { color: var(--info-fg); background: var(--info); }
  .entry-actions { display: flex; gap: 6px; }
  .entry-action { justify-self: start; padding: 3px 12px; border: 1px solid var(--border); border-radius: var(--radius-sm); font-size: var(--fs-11); cursor: pointer; }
  .entry-action:hover { background: var(--bg-sunken); }
  .entry-action.discard { color: var(--danger); border-color: color-mix(in oklab, var(--danger) 40%, var(--border)); }
  .entry-action.discard:hover { background: color-mix(in oklab, var(--danger) 12%, transparent); }
  .operation { display: flex; justify-content: space-between; gap: 12px; }
  .operation strong { font-size: var(--fs-12); }
  time { color: var(--fg-subtle); font-size: var(--fs-9); }
  article p { margin: 4px 0 7px; color: var(--fg-muted); font-size: var(--fs-11); }
  details { color: var(--danger); font-size: var(--fs-10); }
  summary { cursor: pointer; font-weight: 700; }
  pre { margin: 6px 0 0; padding: 7px; overflow: auto; border-radius: var(--radius-sm); background: var(--bg-raised); color: var(--fg-muted); font: 10px/1.4 var(--font-mono); white-space: pre-wrap; user-select: text; }
  .empty { min-height: 100px; display: grid; place-content: center; gap: 4px; text-align: center; color: var(--fg-subtle); font-size: var(--fs-11); }
  :global(.outbox-art) { width: 88px; margin: 0 auto 4px; }
  .empty strong { color: var(--fg); font-size: var(--fs-13); }
  .error { margin: 0; color: var(--danger); font-size: var(--fs-11); }
  footer { display: flex; justify-content: flex-end; gap: 8px; }
  footer button { padding: 7px 12px; min-height: 36px; border-radius: var(--radius-sm); color: var(--fg-muted); }
  footer .primary { background: var(--accent); color: var(--accent-fg); font-weight: 700; }
  footer button:disabled { opacity: 0.55; }
</style>
