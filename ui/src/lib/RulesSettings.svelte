<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import {
    api,
    type AccountDto,
    type KeywordCount,
    type Rule,
    type RuleAction,
    type RulePreview,
    type SieveSyncReport,
  } from "./api";
  import Select from "./Select.svelte";
  import type { Mailbox } from "./types";
  import { app, refreshAfterRules } from "./stores.svelte";
  import { isValidImapKeyword } from "./keywords";

  type ActionKind = RuleAction["kind"];
  type RuleEdit = {
    id?: string;
    name: string;
    matchQuery: string;
    enabled: boolean;
    stop: boolean;
    actions: RuleAction[];
  };

  const ACTION_OPTIONS: { value: ActionKind; label: string }[] = [
    { value: "move", label: "Move to folder" },
    { value: "junk", label: "Move to Junk" },
    { value: "add_labels", label: "Add labels" },
    { value: "remove_labels", label: "Remove labels" },
    { value: "mark_read", label: "Mark as read" },
    { value: "mark_unread", label: "Mark as unread" },
    { value: "flag", label: "Star" },
    { value: "unflag", label: "Unstar" },
  ];
  const MAX_ACTIONS = 8;
  const MAX_RULES = 50;

  let rules = $state<Rule[]>([]);
  let folders = $state<Mailbox[]>([]);
  let accounts = $state<AccountDto[]>([]);
  let tags = $state<KeywordCount[]>([]);
  let loading = $state(true);
  let error = $state("");
  let draft = $state<RuleEdit | null>(null);
  let saving = $state(false);
  let preview = $state<RulePreview | null>(null);
  let previewing = $state(false);
  let previewError = $state("");
  let previewTimer: ReturnType<typeof setTimeout> | null = null;
  let previewSeq = 0;
  let running = $state(false);
  let runNotice = $state("");
  let sieveAccountId = $state("");
  let syncing = $state(false);
  let sieveNotice = $state("");
  let sieveSkipped = $state<SieveSyncReport["skipped"]>([]);

  const draftValid = $derived(
    !!draft &&
      !!draft.name.trim() &&
      !!draft.matchQuery.trim() &&
      draft.actions.length > 0 &&
      draft.actions.every(
        (action) =>
          (action.kind !== "move" || !!action.folder) &&
          (action.kind !== "add_labels" && action.kind !== "remove_labels"
            ? true
            : action.labels.length > 0 && action.labels.every(isValidImapKeyword)),
      ),
  );

  const folderOptions = $derived(
    folders.map((folder) => {
      const account = accounts.find((item) => item.dbId === folder.accountId);
      return {
        value: folder.id,
        label: `${account?.name ?? "Account"} · ${folder.name}`,
      };
    }),
  );

  const sieveAccountOptions = $derived(
    accounts.map((account) => ({
      value: account.id,
      label: `${account.name} · ${account.email}`,
    })),
  );

  onMount(load);
  onDestroy(() => {
    if (previewTimer) clearTimeout(previewTimer);
  });

  async function load() {
    loading = true;
    error = "";
    try {
      [rules, folders, accounts, tags] = await Promise.all([
        api.listRules(),
        api.listFolders(),
        api.listAccounts(),
        api.listKeywords(),
      ]);
      if (!sieveAccountId || !accounts.some((account) => account.id === sieveAccountId)) {
        sieveAccountId = accounts[0]?.id ?? "";
      }
    } catch (cause) {
      error = String(cause);
    } finally {
      loading = false;
      consumeRuleSeed();
    }
  }

  async function runNow() {
    if (running) return;
    running = true;
    runNotice = "";
    try {
      const applied = await api.runRulesNow();
      await refreshAfterRules();
      runNotice = applied > 0
        ? `Applied rules to ${applied} message${applied === 1 ? "" : "s"}.`
        : "No existing messages matched the rules.";
    } catch (cause) {
      runNotice = String(cause);
    } finally {
      running = false;
    }
  }

  async function syncToServer() {
    const accountId = sieveAccountId || accounts[0]?.id;
    if (!accountId) {
      sieveNotice = "Add an account before syncing to the server.";
      return;
    }
    syncing = true;
    sieveNotice = "";
    sieveSkipped = [];
    try {
      const report = await api.syncSieve(accountId);
      sieveNotice = report.uploaded
        ? `Synced ${report.rulesSynced} of ${report.rulesTotal} rules to “${report.scriptName}” (active).`
        : report.rulesTotal === 0
          ? "No enabled rules; the server script was left unchanged."
          : `No mappable rules (${report.skipped.length} skipped); the server script was left unchanged.`;
      if (report.warnings) sieveNotice += ` ${report.warnings}`;
      sieveSkipped = report.skipped;
    } catch (cause) {
      sieveNotice = String(cause);
    } finally {
      syncing = false;
    }
  }

  function consumeRuleSeed() {
    const seed = app.value.ruleSeed;
    if (!seed) return;
    app.value.ruleSeed = null;
    draft = {
      name: seed.name,
      matchQuery: seed.query,
      enabled: true,
      stop: false,
      actions: [{ kind: "mark_read" }],
    };
    schedulePreview();
    focusEditor();
  }

  function folderName(id: string): string {
    return folderOptions.find((option) => option.value === id)?.label ?? "missing folder";
  }

  function actionLabel(action: RuleAction): string {
    switch (action.kind) {
      case "move":
        return `Move to ${folderName(action.folder)}`;
      case "junk":
        return "Move to Junk";
      case "add_labels":
        return `Add ${action.labels.join(", ") || "labels"}`;
      case "remove_labels":
        return `Remove ${action.labels.join(", ") || "labels"}`;
      case "mark_read":
        return "Mark read";
      case "mark_unread":
        return "Mark unread";
      case "flag":
        return "Star";
      case "unflag":
        return "Unstar";
    }
  }

  function defaultAction(kind: ActionKind): RuleAction {
    switch (kind) {
      case "move":
        return { kind, folder: folders[0]?.id ?? "" };
      case "add_labels":
      case "remove_labels":
        return { kind, labels: [] };
      default:
        return { kind } as RuleAction;
    }
  }

  function createRule() {
    if (rules.length >= MAX_RULES) {
      error = `At most ${MAX_RULES} rules can be saved.`;
      return;
    }
    draft = {
      name: "",
      matchQuery: "",
      enabled: true,
      stop: false,
      actions: [{ kind: "mark_read" }],
    };
    preview = null;
    previewError = "";
    focusEditor();
  }

  function editRule(rule: Rule) {
    draft = {
      id: rule.id,
      name: rule.name,
      matchQuery: rule.matchQuery,
      enabled: rule.enabled,
      stop: rule.stop,
      actions: rule.actions.map((action) => ({ ...action })),
    };
    preview = null;
    previewError = "";
    schedulePreview();
    focusEditor();
  }

  function focusEditor() {
    requestAnimationFrame(() => {
      document.getElementById("rule-editor")?.scrollIntoView({ block: "nearest" });
    });
  }

  function closeEditor() {
    previewSeq += 1;
    draft = null;
    preview = null;
    previewing = false;
    previewError = "";
    if (previewTimer) clearTimeout(previewTimer);
    previewTimer = null;
  }

  function kindOptions(index: number) {
    const used = new Set(
      (draft?.actions ?? [])
        .map((action, position) => (position === index ? null : action.kind))
        .filter((kind): kind is ActionKind => kind != null),
    );
    return ACTION_OPTIONS.map((option) => ({
      ...option,
      disabled: used.has(option.value),
    }));
  }

  function setKind(index: number, kind: string) {
    if (!draft) return;
    const action = defaultAction(kind as ActionKind);
    draft = {
      ...draft,
      actions: draft.actions.map((item, position) => (position === index ? action : item)),
    };
  }

  function setFolder(index: number, folder: string) {
    if (!draft) return;
    draft = {
      ...draft,
      actions: draft.actions.map((action, position) =>
        position === index && action.kind === "move" ? { ...action, folder } : action,
      ),
    };
  }

  function labelsText(action: RuleAction): string {
    return action.kind === "add_labels" || action.kind === "remove_labels"
      ? action.labels.join(", ")
      : "";
  }

  function setLabels(index: number, raw: string) {
    if (!draft) return;
    const labels = Array.from(
      new Set(
        raw
          .split(",")
          .map((label) => label.trim())
          .filter(Boolean),
      ),
    );
    draft = {
      ...draft,
      actions: draft.actions.map((action, position) =>
        position === index &&
        (action.kind === "add_labels" || action.kind === "remove_labels")
          ? { ...action, labels }
          : action,
      ),
    };
  }

  function addAction() {
    if (!draft || draft.actions.length >= MAX_ACTIONS) return;
    const used = new Set(draft.actions.map((action) => action.kind));
    const next = ACTION_OPTIONS.find((option) => !used.has(option.value))?.value ?? "mark_read";
    draft = { ...draft, actions: [...draft.actions, defaultAction(next)] };
  }

  function removeAction(index: number) {
    if (!draft) return;
    draft = {
      ...draft,
      actions: draft.actions.filter((_, position) => position !== index),
    };
  }

  function schedulePreview() {
    if (previewTimer) clearTimeout(previewTimer);
    previewTimer = null;
    previewSeq += 1;
    preview = null;
    previewing = false;
    previewError = "";
    const query = draft?.matchQuery.trim() ?? "";
    if (!query) return;
    const seq = previewSeq;
    previewTimer = setTimeout(() => void runPreview(query, seq), 350);
  }

  async function runPreview(query: string, seq: number) {
    previewing = true;
    previewError = "";
    try {
      const result = await api.previewRule(query, 20);
      if (seq === previewSeq) preview = result;
    } catch (cause) {
      if (seq === previewSeq) {
        preview = null;
        previewError = String(cause);
      }
    } finally {
      if (seq === previewSeq) previewing = false;
    }
  }

  async function saveDraft() {
    if (!draft || saving) return;
    saving = true;
    error = "";
    try {
      await api.saveRule({
        id: draft.id,
        name: draft.name,
        matchQuery: draft.matchQuery,
        actions: draft.actions,
        enabled: draft.enabled,
        stop: draft.stop,
      });
      rules = await api.listRules();
      closeEditor();
    } catch (cause) {
      error = String(cause);
    } finally {
      saving = false;
    }
  }

  async function toggleRule(rule: Rule) {
    error = "";
    try {
      const saved = await api.saveRule({
        id: rule.id,
        name: rule.name,
        matchQuery: rule.matchQuery,
        actions: rule.actions,
        enabled: !rule.enabled,
        stop: rule.stop,
      });
      rules = rules.map((item) => (item.id === saved.id ? saved : item)).sort(byPosition);
    } catch (cause) {
      error = String(cause);
    }
  }

  async function deleteRule(rule: Rule) {
    if (!confirm(`Delete the rule “${rule.name}”?`)) return;
    error = "";
    try {
      await api.deleteRule(rule.id);
      rules = rules.filter((item) => item.id !== rule.id);
      if (draft?.id === rule.id) closeEditor();
    } catch (cause) {
      error = String(cause);
    }
  }

  async function moveRule(index: number, delta: number) {
    const target = index + delta;
    if (target < 0 || target >= rules.length) return;
    const next = rules.slice();
    [next[index], next[target]] = [next[target], next[index]];
    rules = next;
    try {
      await api.reorderRules(next.map((rule) => rule.id));
    } catch (cause) {
      error = String(cause);
      await load();
    }
  }

  function byPosition(a: Rule, b: Rule): number {
    return a.position - b.position;
  }

  function sender(row: RulePreview["rows"][number]): string {
    const first = row.from[0];
    return first ? first.name ?? first.addr : "Unknown sender";
  }
</script>

<section aria-labelledby="rules-title">
  <div class="rules-head">
    <div>
      <h3 id="rules-title">Rules</h3>
      <p class="help">Filter new mail on arrival.</p>
    </div>
    <div class="rules-actions">
      <button
        type="button"
        class="ghost"
        disabled={loading || running}
        onclick={runNow}
      >{running ? "Running…" : "Run on existing mail"}</button>
      <button
        type="button"
        class="primary"
        disabled={loading || rules.length >= MAX_RULES}
        onclick={createRule}
      >New rule</button>
    </div>
  </div>

  {#if runNotice}<p class="help" role="status">{runNotice}</p>{/if}

  <div class="sieve-actions">
    {#if accounts.length > 1}
      <Select
        value={sieveAccountId}
        options={sieveAccountOptions}
        ariaLabel="Account for Sieve sync"
        onValueChange={(value) => sieveAccountId = value}
      />
    {/if}
    <button
      type="button"
      class="ghost"
      disabled={loading || syncing || accounts.length === 0}
      onclick={syncToServer}
    >{syncing ? "Syncing…" : "Sync to server"}</button>
    <p class="help">Uploads the enabled rules as the “origami” Sieve script and activates it.</p>
  </div>
  {#if sieveNotice}<p class="help" role="status">{sieveNotice}</p>{/if}
  {#if sieveSkipped.length > 0}
    <ul class="sieve-skipped">
      {#each sieveSkipped as item}<li><strong>{item.rule}</strong>: {item.reason}</li>{/each}
    </ul>
  {/if}

  {#if loading}
    <p>Loading rules…</p>
  {:else if rules.length === 0}
    <p class="empty">No rules yet.</p>
  {:else}
    <ol class="rule-list">
      {#each rules as rule, index (rule.id)}
        <li class="rule-card" class:off={!rule.enabled}>
          <div class="rule-top">
            <input
              type="checkbox"
              checked={rule.enabled}
              aria-label={`Enable ${rule.name}`}
              onchange={() => toggleRule(rule)}
            />
            <div class="rule-identity">
              <strong>{rule.name}</strong>
              <code>{rule.matchQuery}</code>
            </div>
            {#if rule.stop}<span class="badge">stop</span>{/if}
            <div class="rule-controls">
              <button
                type="button"
                aria-label={`Move ${rule.name} up`}
                disabled={index === 0}
                onclick={() => moveRule(index, -1)}
              >↑</button>
              <button
                type="button"
                aria-label={`Move ${rule.name} down`}
                disabled={index === rules.length - 1}
                onclick={() => moveRule(index, 1)}
              >↓</button>
              <button type="button" onclick={() => editRule(rule)}>Edit</button>
              <button type="button" class="danger" onclick={() => deleteRule(rule)}>Delete</button>
            </div>
          </div>
          <p class="rule-summary">{rule.actions.map(actionLabel).join(" · ")}</p>
        </li>
      {/each}
    </ol>
  {/if}

  {#if draft}
    <div class="editor" id="rule-editor" role="group" aria-label="Rule editor">
      <div class="editor-head">
        <h4>{draft.id ? "Edit rule" : "New rule"}</h4>
        <button type="button" class="ghost" onclick={closeEditor}>Close</button>
      </div>

      <div class="field-grid">
        <label>
          <span>Name</span>
          <input
            type="text"
            value={draft.name}
            maxlength="80"
            placeholder="File newsletters"
            oninput={(event) => draft && (draft = { ...draft, name: event.currentTarget.value })}
          />
        </label>
        <label class="wide">
          <span>Condition</span>
          <input
            type="text"
            value={draft.matchQuery}
            placeholder="from:newsletter@example.com"
            oninput={(event) => {
              if (!draft) return;
              draft = { ...draft, matchQuery: event.currentTarget.value };
              schedulePreview();
            }}
          />
        </label>
      </div>

      <div class="switches">
        <label>
          <input
            type="checkbox"
            checked={draft.enabled}
            onchange={(event) => draft && (draft = { ...draft, enabled: event.currentTarget.checked })}
          />
          Enabled
        </label>
        <label>
          <input
            type="checkbox"
            checked={draft.stop}
            onchange={(event) => draft && (draft = { ...draft, stop: event.currentTarget.checked })}
          />
          Stop processing later rules
        </label>
      </div>

      <div class="actions-head">
        <span class="eyebrow">Actions</span>
        <button
          type="button"
          disabled={draft.actions.length >= MAX_ACTIONS}
          onclick={addAction}
        >Add action</button>
      </div>

      <div class="action-list">
        {#each draft.actions as action, index (index)}
          <div class="action-row">
            <div class="action-field action-kind">
              <Select
                value={action.kind}
                options={kindOptions(index)}
                ariaLabel={`Action ${index + 1} kind`}
                onValueChange={(kind) => setKind(index, kind)}
              />
            </div>
            {#if action.kind === "move"}
              <div class="action-field action-wide">
                <Select
                  value={action.folder}
                  options={folderOptions}
                  ariaLabel={`Action ${index + 1} destination folder`}
                  placeholder="Choose a folder…"
                  onValueChange={(folder) => setFolder(index, folder)}
                />
              </div>
            {:else if action.kind === "add_labels" || action.kind === "remove_labels"}
              <div class="action-field action-wide">
                <input
                  type="text"
                  list="rule-label-options"
                  value={labelsText(action)}
                  placeholder="tax, receipts"
                  aria-label={`Action ${index + 1} labels`}
                  oninput={(event) => setLabels(index, event.currentTarget.value)}
                />
              </div>
            {/if}
            <button
              type="button"
              class="danger"
              aria-label={`Remove action ${index + 1}`}
              disabled={draft.actions.length <= 1}
              onclick={() => removeAction(index)}
            >Remove</button>
          </div>
        {/each}
      </div>

      <datalist id="rule-label-options">
        {#each tags as tag (tag.name)}
          <option value={tag.name}></option>
        {/each}
      </datalist>

      <div
        class="preview"
        class:boxed={previewing || !!previewError || preview !== null}
        aria-live="polite"
      >
        {#if previewing}
          <p class="help">Counting matching messages…</p>
        {:else if previewError}
          <p class="error" role="alert">{previewError}</p>
        {:else if preview}
          {#if preview.total > 500}
            <p class="warning">
              {preview.total} matches — broad condition; new mail is filed silently.
            </p>
          {:else}
            <p>
              {preview.total} existing message{preview.total === 1 ? "" : "s"} match.
              Rules act on new mail only.
            </p>
          {/if}
          {#if preview.rows.length > 0}
            <ul class="preview-list">
              {#each preview.rows.slice(0, 5) as row (row.id)}
                <li>
                  <span>{sender(row)}</span>
                  <strong>{row.subject || "(no subject)"}</strong>
                </li>
              {/each}
            </ul>
          {/if}
        {:else}
          <p class="help">Type a condition to preview matches.</p>
        {/if}
      </div>

      {#if error}<p class="error" role="alert">{error}</p>{/if}

      <div class="editor-actions">
        <button type="button" onclick={closeEditor}>Cancel</button>
        <button
          type="button"
          class="primary"
          disabled={saving || !draftValid}
          onclick={saveDraft}
        >{saving ? "Saving…" : "Save rule"}</button>
      </div>
    </div>
  {/if}

  {#if error && !draft}<p class="error" role="alert">{error}</p>{/if}
</section>

<style>
  section { display: grid; gap: 12px; min-width: 0; }
  .rules-head { display: flex; align-items: center; justify-content: space-between; gap: 16px; }
  .rules-head > div { min-width: 0; }
  .rules-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
  .sieve-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .sieve-actions .help { margin: 0; }
  .sieve-skipped {
    margin: 0;
    padding-left: 18px;
    color: var(--fg-muted);
    font-size: var(--fs-11);
    display: grid;
    gap: 2px;
  }
  .rules-head .primary {
    flex-shrink: 0;
    white-space: nowrap;
    min-height: 34px;
    padding: 7px 14px;
    border: 1px solid color-mix(in oklab, var(--accent) 42%, var(--border));
    border-radius: var(--radius-sm);
    background: color-mix(in oklab, var(--accent) 14%, var(--bg-sunken));
    color: var(--accent);
    font-size: var(--fs-11);
    font-weight: 750;
  }
  .rules-head .primary:hover:not(:disabled) {
    background: color-mix(in oklab, var(--accent) 22%, var(--bg-sunken));
  }
  h3 { margin: 0; font-size: var(--fs-13); }
  h4 { margin: 0; font-size: var(--fs-12); }
  .help { margin: 3px 0 0; color: var(--fg-subtle); font-size: var(--fs-11); line-height: 1.45; }
  .empty {
    margin: 0;
    padding: 14px;
    border: 1px dashed var(--border);
    border-radius: var(--radius-sm);
    color: var(--fg-subtle);
    font-size: var(--fs-11);
    line-height: 1.5;
  }
  code {
    padding: 1px 4px;
    border-radius: 4px;
    background: var(--bg-sunken);
    color: var(--fg-muted);
    font-size: 0.95em;
  }
  .rule-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 7px; }
  .rule-card {
    display: grid;
    gap: 5px;
    padding: 9px 11px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: color-mix(in oklab, var(--bg-raised) 84%, var(--bg-sunken));
  }
  .rule-card.off { opacity: 0.62; }
  .rule-top { display: flex; align-items: center; gap: 9px; min-width: 0; }
  .rule-identity { display: grid; gap: 1px; min-width: 0; flex: 1; }
  .rule-identity strong { font-size: var(--fs-12); overflow-wrap: anywhere; }
  .rule-identity code { width: fit-content; max-width: 100%; overflow-wrap: anywhere; }
  .badge {
    flex-shrink: 0;
    padding: 1px 6px;
    border-radius: 999px;
    background: color-mix(in oklab, var(--accent) 18%, transparent);
    color: var(--accent);
    font-size: var(--fs-9);
    font-weight: 800;
    letter-spacing: 0.08em;
    text-transform: uppercase;
  }
  .rule-controls { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }
  .rule-controls button, .action-row button, .editor button, .actions-head button {
    min-height: 28px;
    padding: 4px 8px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--bg-sunken);
    color: var(--fg-muted);
    font-size: var(--fs-10);
  }
  .rule-controls button:disabled, .editor button:disabled, .actions-head button:disabled { opacity: 0.4; }
  .rule-controls button.danger, .action-row button.danger { color: var(--danger); }
  .rule-summary { margin: 0; color: var(--fg-muted); font-size: var(--fs-11); }
  .editor {
    display: grid;
    gap: 10px;
    padding: 12px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--bg-sunken);
  }
  .editor-head { display: flex; align-items: center; justify-content: space-between; }
  .ghost { border: 0; background: transparent; color: var(--fg-subtle); }
  .field-grid { display: grid; grid-template-columns: 1fr; gap: 8px; }
  .field-grid label { display: grid; gap: 4px; color: var(--fg-subtle); font-size: var(--fs-10); }
  .field-grid label.wide { grid-column: 1 / -1; }
  input[type="text"] {
    width: 100%;
    min-height: 32px;
    padding: 6px 9px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--bg-raised);
    color: var(--fg);
    font: inherit;
    font-size: var(--fs-11);
  }
  .switches { display: flex; flex-wrap: wrap; gap: 16px; }
  .switches label { display: flex; align-items: center; gap: 6px; color: var(--fg-muted); font-size: var(--fs-11); }
  input[type="checkbox"] { width: 16px; height: 16px; accent-color: var(--accent); }
  .actions-head { display: flex; align-items: center; justify-content: space-between; }
  .eyebrow { color: var(--fg-subtle); font-size: var(--fs-9); font-weight: 800; letter-spacing: 0.1em; text-transform: uppercase; }
  .action-list { display: grid; gap: 6px; }
  .action-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; min-width: 0; }
  .action-field { display: flex; min-width: 0; }
  .action-field :global(.select-trigger) { width: 100%; }
  .action-kind { flex: 0 1 190px; min-width: 150px; }
  .action-wide { flex: 1 1 220px; min-width: 160px; }
  .action-row > button { flex-shrink: 0; }
  .action-row input { flex: 1; min-width: 0; }
  .preview { display: grid; gap: 5px; }
  .preview.boxed {
    padding: 8px 10px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: color-mix(in oklab, var(--bg-raised) 70%, var(--bg-sunken));
  }
  .preview p { margin: 0; font-size: var(--fs-11); }
  .preview .help { color: var(--fg-subtle); }
  .warning { color: var(--warning); }
  p.warning { color: var(--warning); }
  .preview-list { list-style: none; margin: 2px 0 0; padding: 0; display: grid; gap: 3px; }
  .preview-list li { display: flex; gap: 8px; min-width: 0; font-size: var(--fs-10); }
  .preview-list li span { flex-shrink: 0; max-width: 45%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--fg-subtle); }
  .preview-list li strong { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
  .editor-actions { display: flex; justify-content: flex-end; gap: 8px; }
  .primary { background: var(--accent); color: var(--accent-fg); border-color: transparent; font-weight: 750; }
  .error { margin: 0; color: var(--danger); font-size: var(--fs-11); }
  @media (min-width: 720px) {
    .field-grid { grid-template-columns: 1fr 2fr; }
  }
</style>
