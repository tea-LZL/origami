<script lang="ts">
  import { onMount } from "svelte";
  import { api, type NotificationSettings } from "./api";
  import {
    loadRemoteContentAllowlist,
    revokeRemoteOrigin,
    revokeRemoteSender,
    type RemoteContentAllowlist,
  } from "./remoteContent";
  import { app, setLayout, setPreferences } from "./stores.svelte";
  import Select from "./Select.svelte";
  import RulesSettings from "./RulesSettings.svelte";
  import { trapFocus } from "./trapFocus";

  let loaded = $state(false);
  let loading = $state(false);
  let appVersion = $state<string | null>(null);

  onMount(() => {
    api.appInfo()
      .then((info) => {
        appVersion = info.shellVersion;
      })
      .catch(() => {});
  });
  let saving = $state(false);
  let saved = $state(false);
  let error = $state("");
  let quietHoursEnabled = $state(false);
  let notifications = $state<NotificationSettings>({
    preview: "full",
    folderScope: "inbox",
    quietHours: null,
    groupedPerAccount: false,
  });
  let remoteAllowlist = $state<RemoteContentAllowlist>(loadRemoteContentAllowlist());

  const tabs = [
    { id: "appearance", label: "Appearance" },
    { id: "reading", label: "Reading" },
    { id: "sending", label: "Sending" },
    { id: "remote", label: "Remote content" },
    { id: "notifications", label: "Notifications" },
    { id: "rules", label: "Rules" },
  ] as const;
  type TabId = (typeof tabs)[number]["id"];
  let activeTab = $state<TabId>("appearance");
  let narrow = $state(false);

  $effect(() => {
    if (typeof window === "undefined") return;
    const query = window.matchMedia("(max-width: 640px)");
    const update = () => (narrow = query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  });

  function onTabKeydown(event: KeyboardEvent, index: number) {
    const keys = ["ArrowDown", "ArrowRight", "ArrowUp", "ArrowLeft", "Home", "End"];
    if (!keys.includes(event.key)) return;
    event.preventDefault();
    const next = event.key === "Home"
      ? 0
      : event.key === "End"
        ? tabs.length - 1
        : event.key === "ArrowDown" || event.key === "ArrowRight"
          ? (index + 1) % tabs.length
          : (index - 1 + tabs.length) % tabs.length;
    activeTab = tabs[next].id;
    requestAnimationFrame(() => {
      document.getElementById(`pref-tab-${tabs[next].id}`)?.focus();
    });
  }

  $effect(() => {
    if (app.value.preferencesOpen && !loaded) {
      loaded = true;
      if (app.value.ruleSeed) activeTab = "rules";
      void loadNotifications();
    } else if (!app.value.preferencesOpen) {
      loaded = false;
    }
  });

  async function loadNotifications() {
    loading = true;
    error = "";
    saved = false;
    remoteAllowlist = loadRemoteContentAllowlist();
    try {
      notifications = {
        ...await api.getNotificationSettings(),
        folderScope: "inbox",
      };
      quietHoursEnabled = notifications.quietHours !== null;
    } catch (cause) {
      error = String(cause);
    } finally {
      loading = false;
    }
  }

  async function saveNotifications() {
    saving = true;
    saved = false;
    error = "";
    try {
      await api.updateNotificationSettings({
        ...notifications,
        folderScope: "inbox",
        quietHours: quietHoursEnabled
          ? (notifications.quietHours ?? { start: "22:00", end: "07:00" })
          : null,
      });
      saved = true;
    } catch (cause) {
      error = String(cause);
    } finally {
      saving = false;
    }
  }

  function toggleQuietHours(enabled: boolean) {
    quietHoursEnabled = enabled;
    if (enabled && !notifications.quietHours) {
      notifications.quietHours = { start: "22:00", end: "07:00" };
    }
    saved = false;
  }

  function removeAllowedOrigin(origin: string) {
    remoteAllowlist = revokeRemoteOrigin(remoteAllowlist, origin);
  }

  function removeAllowedSender(sender: string) {
    remoteAllowlist = revokeRemoteSender(remoteAllowlist, sender);
  }
</script>

{#if app.value.preferencesOpen}
  <div class="overlay" role="presentation" use:trapFocus={{ onEscape: () => (app.value.preferencesOpen = false) }}>
    <dialog
      open
      class="preferences"
      aria-labelledby="preferences-title"
    >
      <div class="pref-header">
        <div>
          <span>Origami</span>
          <h2 id="preferences-title">Preferences</h2>
        </div>
        <button type="button" onclick={() => app.value.preferencesOpen = false} aria-label="Close preferences">×</button>
      </div>

      <div class="pref-body">
      <div
        class="pref-nav"
        role="tablist"
        aria-label="Preference sections"
        aria-orientation={narrow ? "horizontal" : "vertical"}
      >
        {#each tabs as tab, index (tab.id)}
          <button
            type="button"
            role="tab"
            id={`pref-tab-${tab.id}`}
            aria-selected={activeTab === tab.id}
            aria-controls={`pref-panel-${tab.id}`}
            tabindex={activeTab === tab.id ? 0 : -1}
            onclick={() => (activeTab = tab.id)}
            onkeydown={(event) => onTabKeydown(event, index)}
          >{tab.label}</button>
        {/each}
      </div>
      <div class="pref-panels">
      <div
        class="pref-panel"
        id="pref-panel-appearance"
        role="tabpanel"
        aria-labelledby="pref-tab-appearance"
        tabindex="0"
        hidden={activeTab !== "appearance"}
      >
      <section aria-labelledby="appearance-title">
        <h3 id="appearance-title">Appearance</h3>
        <label>
          Theme
          <Select
            value={app.value.theme}
            ariaLabel="Theme"
            options={[
              { value: "system", label: "Follow system" },
              { value: "light", label: "Paper light" },
              { value: "dark", label: "Midnight blue" },
              { value: "ember", label: "Ember warm dark" },
              { value: "cyberpunk", label: "Cyberpunk neon" },
              { value: "synthwave", label: "Synthwave sunset" },
            ]}
            onValueChange={(theme) =>
              setPreferences({
                theme: theme as "system" | "light" | "dark" | "ember" | "cyberpunk" | "synthwave",
              })}
          />
        </label>

        <label>
          Message density
          <Select
            value={app.value.density}
            ariaLabel="Message density"
            options={[
              { value: "comfortable", label: "Comfortable" },
              { value: "compact", label: "Compact" },
            ]}
            onValueChange={(density) => setPreferences({ density: density as "comfortable" | "compact" })}
          />
        </label>

        <label>
          Motion
          <Select
            value={app.value.motion}
            ariaLabel="Motion"
            options={[
              { value: "system", label: "Follow system" },
              { value: "full", label: "Full motion" },
              { value: "reduced", label: "Reduced motion" },
            ]}
            onValueChange={(motion) => setPreferences({ motion: motion as "system" | "full" | "reduced" })}
          />
        </label>

        <label>
          Font scale
          <Select
            value={String(app.value.fontScale)}
            ariaLabel="Font scale"
            options={[
              { value: "85", label: "85%" },
              { value: "100", label: "100%" },
              { value: "110", label: "110%" },
              { value: "125", label: "125%" },
              { value: "150", label: "150%" },
            ]}
            onValueChange={(scale) => setPreferences({ fontScale: Number(scale) })}
          />
        </label>

        <label>
          Interface scale
          <Select
            value={String(app.value.interfaceScale)}
            ariaLabel="Interface scale"
            options={[...new Set([90, 100, 110, 120, 130, 140, app.value.interfaceScale])]
              .sort((a, b) => a - b)
              .map((v) => ({ value: String(v), label: `${v}%` }))}
            onValueChange={(scale) => setPreferences({ interfaceScale: Number(scale) })}
          />
        </label>

        <label>
          Workspace layout
          <Select
            value={app.value.layout}
            ariaLabel="Workspace layout"
            options={[
              { value: "three-pane", label: "Three-pane" },
              { value: "two-pane", label: "Two-pane" },
              { value: "reading", label: "Reading focus" },
            ]}
            onValueChange={(layout) => setLayout(layout as "three-pane" | "two-pane" | "reading")}
          />
        </label>

        <label>
          Message zoom
          <Select
            value={String(app.value.messageZoom)}
            ariaLabel="Message zoom"
            options={[
              { value: "75", label: "75%" },
              { value: "90", label: "90%" },
              { value: "100", label: "100%" },
              { value: "110", label: "110%" },
              { value: "125", label: "125%" },
              { value: "150", label: "150%" },
              { value: "200", label: "200%" },
            ]}
            onValueChange={(zoom) => setPreferences({ messageZoom: Number(zoom) })}
          />
        </label>
      </section>
      </div>

      <div
        class="pref-panel"
        id="pref-panel-reading"
        role="tabpanel"
        aria-labelledby="pref-tab-reading"
        tabindex="0"
        hidden={activeTab !== "reading"}
      >
      <section aria-labelledby="reading-title">
        <h3 id="reading-title">Reading</h3>
        <label>
          Mark as read
          <Select
            value={String(app.value.markReadDelay)}
            ariaLabel="Mark as read"
            options={[
              { value: "0", label: "Immediately" },
              { value: "3", label: "After 3 seconds" },
              { value: "10", label: "After 10 seconds" },
              { value: "-1", label: "Never" },
            ]}
            onValueChange={(delay) => setPreferences({ markReadDelay: Number(delay) })}
          />
        </label>
        <label>
          Keep messages available offline
          <input
            type="checkbox"
            checked={app.value.offlineCache}
            onchange={(event) => setPreferences({
              offlineCache: (event.currentTarget as HTMLInputElement).checked,
            })}
          />
        </label>
        <p>Downloads message text, not attachments, in the background so older mail opens instantly.</p>
      </section>
      </div>

      <div
        class="pref-panel"
        id="pref-panel-sending"
        role="tabpanel"
        aria-labelledby="pref-tab-sending"
        tabindex="0"
        hidden={activeTab !== "sending"}
      >
      <section aria-labelledby="sending-title">
        <h3 id="sending-title">Sending</h3>
        <label>
          Undo send
          <Select
            value={String(app.value.sendDelay)}
            ariaLabel="Undo send"
            options={[
              { value: "0", label: "Off" },
              { value: "5", label: "5 seconds" },
              { value: "10", label: "10 seconds" },
              { value: "20", label: "20 seconds" },
              { value: "30", label: "30 seconds" },
            ]}
            onValueChange={(seconds) => setPreferences({ sendDelay: Number(seconds) })}
          />
        </label>
      </section>
      </div>

      <div
        class="pref-panel"
        id="pref-panel-remote"
        role="tabpanel"
        aria-labelledby="pref-tab-remote"
        tabindex="0"
        hidden={activeTab !== "remote"}
      >
      <section aria-labelledby="remote-content-title">
        <h3 id="remote-content-title">Remote content</h3>
        <p class="help">Remote images are blocked by default. Saved permissions apply to future messages.</p>
        {#if remoteAllowlist.origins.length === 0 && remoteAllowlist.senders.length === 0}
          <p class="muted">No saved remote-content permissions.</p>
        {:else}
          {#if remoteAllowlist.origins.length > 0}
            <div class="allowlist-group">
              <strong>Allowed sources</strong>
              {#each remoteAllowlist.origins as origin}
                <div class="allowlist-row">
                  <span>{origin}</span>
                  <button type="button" onclick={() => removeAllowedOrigin(origin)}>Remove</button>
                </div>
              {/each}
            </div>
          {/if}
          {#if remoteAllowlist.senders.length > 0}
            <div class="allowlist-group">
              <strong>Allowed senders</strong>
              {#each remoteAllowlist.senders as sender}
                <div class="allowlist-row">
                  <span>{sender}</span>
                  <button type="button" onclick={() => removeAllowedSender(sender)}>Remove</button>
                </div>
              {/each}
            </div>
          {/if}
        {/if}
      </section>
      </div>

      <div
        class="pref-panel"
        id="pref-panel-notifications"
        role="tabpanel"
        aria-labelledby="pref-tab-notifications"
        tabindex="0"
        hidden={activeTab !== "notifications"}
      >
      <section aria-labelledby="notifications-title">
        <h3 id="notifications-title">Notifications</h3>
        {#if loading}
          <p>Loading notification settings…</p>
        {:else}
          <label>
            Preview
            <Select
              bind:value={notifications.preview}
              ariaLabel="Notification preview"
              options={[
                { value: "full", label: "Sender and subject" },
                { value: "sender_only", label: "Sender only" },
                { value: "hidden", label: "Hide message details" },
              ]}
              onValueChange={() => saved = false}
            />
          </label>

          <label>
            Group per account
            <input
              type="checkbox"
              bind:checked={notifications.groupedPerAccount}
              onchange={() => saved = false}
            />
          </label>

          <p class="help notification-policy">Desktop notifications are sent only for unread mail arriving in Inbox.</p>

          <label>
            Quiet hours
            <input
              type="checkbox"
              checked={quietHoursEnabled}
              onchange={(event) => toggleQuietHours(event.currentTarget.checked)}
            />
          </label>

          {#if quietHoursEnabled && notifications.quietHours}
            <div class="time-row">
              <label>
                From
                <input type="time" bind:value={notifications.quietHours.start} onchange={() => saved = false} />
              </label>
              <label>
                Until
                <input type="time" bind:value={notifications.quietHours.end} onchange={() => saved = false} />
              </label>
            </div>
          {/if}

          <div class="actions">
            {#if saved}<span role="status">Saved</span>{/if}
            <button type="button" class="primary" disabled={saving} onclick={saveNotifications}>
              {saving ? "Saving…" : "Save notifications"}
            </button>
          </div>
        {/if}
        {#if error}<p class="error" role="alert">{error}</p>{/if}
      </section>
      </div>

      <div
        class="pref-panel"
        id="pref-panel-rules"
        role="tabpanel"
        aria-labelledby="pref-tab-rules"
        tabindex="0"
        hidden={activeTab !== "rules"}
      >
        <RulesSettings />
      </div>
      </div>
      </div>

      {#if appVersion}
        <footer class="version">Origami {appVersion}</footer>
      {/if}
    </dialog>
  </div>
{/if}

<style>
  .overlay {
    position: fixed;
    inset: 0;
    z-index: 80;
    display: grid;
    place-items: center;
    background: var(--overlay);
  }
  .preferences {
    position: static;
    width: min(760px, calc(100vw - 32px));
    height: min(640px, calc(100vh - 32px));
    max-height: calc(100vh - 32px);
    overflow: hidden;
    margin: 0;
    padding: 20px;
    border: 1px solid var(--glass-border);
    border-radius: var(--radius-lg);
    display: flex;
    flex-direction: column;
    gap: 14px;
    background: var(--glass-strong);
    box-shadow: var(--shadow-float);
    animation: surface-in var(--transition-med) both;
    color: var(--fg);
  }
  .pref-header {
    flex-shrink: 0;
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
  }
  .pref-body {
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template-columns: 176px minmax(0, 1fr);
    gap: 18px;
  }
  .pref-nav {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: 2px;
    padding-right: 10px;
    border-right: 1px solid var(--paper-crease);
  }
  .pref-nav button {
    padding: 8px 10px;
    border-radius: var(--radius-sm);
    color: var(--fg-muted);
    font-size: var(--fs-12);
    font-weight: 650;
    text-align: left;
  }
  .pref-nav button:hover { background: var(--bg-sunken); color: var(--fg); }
  .pref-nav button[aria-selected="true"] {
    background: color-mix(in oklab, var(--accent) 10%, var(--bg-raised));
    color: var(--accent);
    box-shadow: inset 2px 0 0 var(--accent);
  }
  .pref-panels { min-width: 0; min-height: 0; }
  .pref-panel {
    height: 100%;
    overflow-y: auto;
    padding-right: 2px;
    scrollbar-gutter: stable;
  }
  .pref-header span {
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
  .pref-header button { width: 28px; height: 28px; border-radius: var(--radius-sm); font-size: var(--fs-20); }
  .pref-header button:hover { background: var(--bg-sunken); }
  section { display: grid; gap: 12px; padding-top: 4px; }
  label { display: grid; grid-template-columns: 1fr 180px; align-items: center; gap: 16px; font-weight: 650; }
  .help,
  .muted { margin: -4px 0 0; color: var(--fg-muted); font-size: var(--fs-11); line-height: 1.45; }
  .allowlist-group { display: grid; gap: 5px; }
  .allowlist-group strong { color: var(--fg-muted); font-size: var(--fs-11); }
  .allowlist-row {
    min-width: 0;
    padding: 6px 8px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    display: flex;
    align-items: center;
    gap: 8px;
    background: color-mix(in oklab, var(--bg-sunken) 78%, var(--bg-raised));
    font-size: var(--fs-11);
  }
  .allowlist-row span { min-width: 0; flex: 1; overflow-wrap: anywhere; color: var(--fg); }
  .allowlist-row button { flex-shrink: 0; color: var(--danger); font-size: var(--fs-10); }
  input[type="time"] {
    width: 100%;
    padding: 7px 9px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--bg-sunken);
    color: var(--fg);
    font: inherit;
  }
  input[type="checkbox"] { justify-self: end; width: 18px; height: 18px; accent-color: var(--accent); }
  .time-row { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
  .time-row label { grid-template-columns: auto 1fr; gap: 8px; font-size: var(--fs-11); }
  .actions { display: flex; min-height: 32px; align-items: center; justify-content: flex-end; gap: 12px; }
  .actions span { color: var(--success); font-size: var(--fs-11); font-weight: 700; }
  .primary { min-height: 36px; padding: 7px 11px; border-radius: var(--radius-sm); background: var(--accent); color: var(--accent-fg); font-weight: 750; }
  .primary:disabled { opacity: 0.55; }
  p { margin: 2px 0 0; color: var(--fg-subtle); font-size: var(--fs-11); }
  .error { color: var(--danger); }
  .version {
    flex-shrink: 0;
    margin: 0 -20px -20px;
    padding: 10px 20px 12px;
    border-top: 1px solid var(--glass-border);
    background: var(--bg-raised);
    color: var(--fg-subtle);
    font-size: var(--fs-10);
    text-align: center;
    letter-spacing: 0.02em;
  }
  @media (max-width: 640px) {
    .pref-body { display: flex; flex-direction: column; gap: 10px; }
    .pref-nav {
      flex-direction: row;
      align-items: center;
      flex-shrink: 0;
      overflow-x: auto;
      padding: 0 0 6px;
      border-right: 0;
      border-bottom: 1px solid var(--paper-crease);
    }
    .pref-nav button { flex-shrink: 0; white-space: nowrap; padding: 6px 10px; }
    .pref-panels { flex: 1; min-height: 0; }
  }
  @media (max-width: 520px) {
    label { grid-template-columns: 1fr; gap: 6px; }
    input[type="checkbox"] { justify-self: start; }
    .time-row { grid-template-columns: 1fr; }
    .time-row label { grid-template-columns: auto 1fr; }
  }
</style>
