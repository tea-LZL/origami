<script lang="ts">
  import { tick, untrack } from "svelte";
  import { openUrl } from "@tauri-apps/plugin-opener";
  import {
    app,
    adoptServerDraft,
    clearMessageView,
    closeFullAppReader,
    forwardMessage,
    minimizeComposer,
    deleteEnvelopePermanently,
    moveEnvelopeToRole,
    openReplyComposer,
    selectEnvelopeExclusive,
    setEnvelopeFlag,
    setPreferences,
  } from "./stores.svelte";
  import { commandChordLabel, dispatchCommand } from "./commands";
  import { api } from "./api";
  import { attachmentAction, imageDataUrl, previewText } from "./attachmentOpen";
  import { acceptedDeferred, allowedLinkHref, SANITIZE_DEFER_BYTES, sanitizeMessageHtml, type SanitizedMessageHtml } from "./messageHtml";
  import {
    allowRemoteOrigins,
    allowRemoteSender,
    loadRemoteContentAllowlist,
    normalizeRemoteSender,
    REMOTE_CONTENT_POLICY_EVENT,
  } from "./remoteContent";
  import { mergeThreadMembers, threadMembers } from "./threads";
  import { perfMark } from "./perf";
  import { handleMessageBodyKeydown, messageBodyKeyboard, scrollMessageBody } from "./navigation";
  import OrigamiArtwork from "./OrigamiArtwork.svelte";
  import ActionIcon from "./ActionIcon.svelte";
  import { formatMessageDate } from "./formatDate";

  let contentMode = $state<"html" | "text">("html");
  let detailsOpen = $state(false);
  let lastMessageId = $state<string | null>(null);
  let remoteContentAllowed = $state(false);
  let allowedRemoteOrigins = $state<string[]>([]);
  let senderRemoteContentAllowed = $state(false);
  let forwarding = $state(false);
  let replying = $state(false);
  let adoptingDraft = $state(false);
  let emailFrame: HTMLIFrameElement | null = null;
  let bodyEl: HTMLDivElement | null = $state(null);
  let frameHeight = $state<number | null>(null);
  let measuredMessageId: string | null = null;
  let emailObserver: ResizeObserver | null = null;
  let bodyObserver: ResizeObserver | null = null;
  let measureFrame: number | null = null;
  let preview = $state<{
    index: number;
    name: string;
    kind: "image" | "text";
    url: string | null;
    text: string | null;
  } | null>(null);
  let busyIndex = $state<number | null>(null);
  let busyMode = $state<"view" | "open" | null>(null);
  let canvasColor = $state("#ffffff");

  $effect(() => {
    if (typeof document === "undefined") return;
    const update = () => {
      canvasColor = getComputedStyle(document.documentElement)
        .getPropertyValue("--bg")
        .trim() || "#ffffff";
    };
    update();
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    return () => observer.disconnect();
  });

  function focusNode(node: HTMLElement) {
    node.focus();
  }

  $effect(() => {
    if (typeof window === "undefined") return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (preview) {
        event.preventDefault();
        preview = null;
        return;
      }
      if (app.value.activeComposerId !== null || !app.value.selectedEnvelope) return;
      event.preventDefault();
      backToMessages();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  let sectionEl = $state<HTMLElement | null>(null);
  let wasFullApp = false;
  $effect(() => {
    const fullApp = app.value.listCollapsed && app.value.selectedEnvelope !== null;
    if (fullApp && !wasFullApp) {
      void tick().then(() => {
        const body = sectionEl?.querySelector<HTMLElement>('[data-navigation="message-body"]');
        (body ?? sectionEl)?.focus();
      });
    }
    wasFullApp = fullApp;
  });

  function applyFrameZoom() {
    const doc = emailFrame?.contentDocument;
    if (doc) doc.documentElement.style.fontSize = `${app.value.messageZoom}%`;
  }

  function onBodyKeydown(event: KeyboardEvent) {
    if (!(event.ctrlKey || event.metaKey)) return;
    if (event.key === "=" || event.key === "+") {
      event.preventDefault();
      setPreferences({ messageZoom: Math.min(300, app.value.messageZoom + 10) });
    } else if (event.key === "-") {
      event.preventDefault();
      setPreferences({ messageZoom: Math.max(50, app.value.messageZoom - 10) });
    } else if (event.key === "0") {
      event.preventDefault();
      setPreferences({ messageZoom: 100 });
    }
  }

  function onPaneWheel(event: WheelEvent) {
    if (!bodyEl) return;
    const target = event.target as Element | null;
    if (target?.closest(".attachment-view")) return;
    if (showsFrame) {
      scrollMessageBody(bodyEl, event.deltaY);
      return;
    }
    if (target?.closest(".body")) return;
    bodyEl.scrollTop += event.deltaY;
  }

  $effect(() => {
    void app.value.messageZoom;
    applyFrameZoom();
  });

  $effect(() => {
    // A new message must not inherit the previous sheet height.
    const id = app.value.message?.envelope.id ?? null;
    if (id !== measuredMessageId) frameHeight = null;
  });

  $effect(() => () => {
    if (measureFrame !== null) cancelAnimationFrame(measureFrame);
    measureFrame = null;
    emailObserver?.disconnect();
    bodyObserver?.disconnect();
  });

  $effect(() => {
    if (typeof window === "undefined") return;
    window.addEventListener("keydown", onBodyKeydown);
    return () => window.removeEventListener("keydown", onBodyKeydown);
  });

  function senderAddress(): string {
    return normalizeRemoteSender(app.value.message?.envelope.from[0]?.addr ?? "") ?? "";
  }

  function refreshRemoteAllowlist() {
    const allowlist = loadRemoteContentAllowlist();
    allowedRemoteOrigins = allowlist.origins;
    const sender = senderAddress();
    senderRemoteContentAllowed = Boolean(sender && allowlist.senders.includes(sender));
  }

  $effect(() => {
    const messageId = app.value.message?.envelope.id ?? null;
    if (messageId === lastMessageId) return;
    lastMessageId = messageId;
    contentMode = "html";
    detailsOpen = false;
    remoteContentAllowed = false;
    preview = null;
    refreshRemoteAllowlist();
  });

  $effect(() => {
    if (typeof window === "undefined") return;
    window.addEventListener(REMOTE_CONTENT_POLICY_EVENT, refreshRemoteAllowlist);
    return () => window.removeEventListener(REMOTE_CONTENT_POLICY_EVENT, refreshRemoteAllowlist);
  });

  function htmlPolicy() {
    return {
      allowRemoteImages: remoteContentAllowed || senderRemoteContentAllowed,
      allowedOrigins: new Set(allowedRemoteOrigins),
      canvasColor,
    };
  }

  function emptySanitizedHtml(): SanitizedMessageHtml {
    return {
      html: "",
      srcdoc: "",
      blockedResources: 0,
      blockedHosts: [],
      blockedOrigins: [],
    };
  }

  // Small bodies sanitize synchronously so they paint in one go; large ones
  // are deferred to a timer so the selection click paints first.
  const immediateHtml = $derived.by((): SanitizedMessageHtml | null => {
    const html = app.value.message?.html;
    if (!html || html.length > SANITIZE_DEFER_BYTES) return null;
    perfMark("origami:sanitize:start");
    const value = sanitizeMessageHtml(html, htmlPolicy(), app.value.message?.envelope.id);
    perfMark("origami:sanitize:end");
    return value;
  });

  let deferredHtml = $state<{ messageId: string; value: SanitizedMessageHtml } | null>(null);
  let sanitizingMessageId = $state<string | null>(null);

  const displayedHtml = $derived(
    immediateHtml
      ?? acceptedDeferred(deferredHtml, app.value.message?.envelope.id ?? null)?.value
      ?? null,
  );
  const safeHtml = $derived(displayedHtml ?? emptySanitizedHtml());

  $effect(() => {
    const html = app.value.message?.html;
    const id = app.value.message?.envelope.id;
    if (!html || !id || html.length <= SANITIZE_DEFER_BYTES) {
      sanitizingMessageId = null;
      return;
    }
    const policy = htmlPolicy();
    sanitizingMessageId = id;
    // Never show a deferred body from the previous message.
    if (untrack(() => deferredHtml)?.messageId !== id) deferredHtml = null;
    const timer = setTimeout(() => {
      try {
        perfMark("origami:sanitize:start");
        const value = sanitizeMessageHtml(html, policy, id);
        perfMark("origami:sanitize:end");
        const accepted = acceptedDeferred(
          { messageId: id, value },
          app.value.message?.envelope.id ?? null,
        );
        if (!accepted) return;
        deferredHtml = accepted;
      } finally {
        // A failed sanitize must not leave the reader on "Rendering…" forever.
        sanitizingMessageId = null;
      }
    }, 0);
    return () => clearTimeout(timer);
  });

  const safeText = $derived(app.value.message?.text ?? "");
  const showsFrame = $derived(Boolean(safeHtml.html) && (contentMode === "html" || !safeText));
  const conversation = $derived(
    mergeThreadMembers(
      threadMembers(app.value.envelopes, app.value.selectedEnvelope),
      app.value.threadCrossFolder,
    ),
  );

  // While a newly selected message loads, the previous body stays on screen.
  // Actions that would act on that stale body wait until the ids line up.
  const bodyMatchesSelection = $derived(
    !app.value.message
    || !app.value.selectedEnvelope
    || app.value.message.envelope.id === app.value.selectedEnvelope.id,
  );
  // A stale body is readable but must not be acted on; with no body loaded
  // there is nothing to reply to, forward, or attach either.
  const actionsAvailable = $derived(app.value.message !== null && bodyMatchesSelection);

  function openExternalLink(event: MouseEvent) {
    const target = event.target;
    if (!target || typeof (target as Element).closest !== "function") return;
    const anchor = (target as Element).closest("a");
    if (!anchor) return;

    const href = anchor.getAttribute("href");
    if (!href) return;

    const normalized = allowedLinkHref(href);
    if (!normalized) {
      event.preventDefault();
      app.value.lastError = `Could not open link: Unsupported link type: ${href}`;
      return;
    }

    // The frame's sandbox enables scripting so this listener runs; the email
    // document's own CSP (`script-src 'none'`) still blocks mail scripts.
    event.preventDefault();
    try {
      openUrl(normalized).catch((error) => {
        app.value.lastError = `Could not open link: ${String(error)}`;
      });
    } catch (error) {
      app.value.lastError = `Could not open link: ${String(error)}`;
    }
  }

  /** Size the white email sheet to its content when the message is short;
      long messages keep the full pane height and scroll inside the frame. */
  function measureEmailFrame() {
    const document = emailFrame?.contentDocument;
    if (!document || !bodyEl) return;
    // documentElement.scrollHeight is clamped to the iframe viewport, so use
    // the body's own content height to detect short messages.
    const content = document.body?.scrollHeight ?? 0;
    if (content <= 0) return;
    if (frameHeight === null || Math.abs(frameHeight - content) > 1) frameHeight = content;
    measuredMessageId = app.value.message?.envelope.id ?? null;
  }

  /** Coalesce iframe load and resize signals into one measurement per frame. */
  function scheduleEmailMeasure() {
    if (measureFrame !== null) cancelAnimationFrame(measureFrame);
    measureFrame = requestAnimationFrame(() => {
      measureFrame = null;
      measureEmailFrame();
    });
  }

  function bindEmailFrame(event: Event) {
    perfMark("origami:frame:loaded");
    const frame = event.currentTarget;
    if (!(frame instanceof HTMLIFrameElement)) return;
    const document = frame.contentDocument;
    if (!document) return;
    emailFrame = frame;
    document.documentElement.style.fontSize = `${app.value.messageZoom}%`;

    document.addEventListener("click", openExternalLink);
    document.addEventListener("keydown", (keyEvent) => {
      if (dispatchCommand(keyEvent)) return;
      onBodyKeydown(keyEvent);
      if (bodyEl) handleMessageBodyKeydown(keyEvent, bodyEl);
    });

    scheduleEmailMeasure();
    emailObserver?.disconnect();
    if (typeof ResizeObserver !== "undefined" && document.documentElement) {
      emailObserver = new ResizeObserver(() => scheduleEmailMeasure());
      emailObserver.observe(document.documentElement);
    }
    bodyObserver?.disconnect();
    if (typeof ResizeObserver !== "undefined" && bodyEl) {
      bodyObserver = new ResizeObserver(() => scheduleEmailMeasure());
      bodyObserver.observe(bodyEl);
    }
  }

  function titled(id: string, name: string): string {
    const chord = commandChordLabel(id);
    return chord ? `${name} (${chord})` : name;
  }

  const inTrashFolder = $derived(
    app.value.folders.find((folder) => folder.id === app.value.selectedFolderId)?.role === "Trash"
    && app.value.searchQuery.trim() === "",
  );

  const inJunkFolder = $derived(
    app.value.folders.find((folder) => folder.id === app.value.selectedFolderId)?.role === "Junk"
    && app.value.searchQuery.trim() === "",
  );

  const isDraftMessage = $derived(
    ((app.value.message?.envelope ?? app.value.selectedEnvelope)?.flags.includes("Draft") ?? false)
    || (app.value.searchQuery.trim() === ""
      && app.value.folders.find((folder) => folder.id === app.value.selectedFolderId)?.role === "Drafts"),
  );

  function headerEnvelope() {
    return app.value.selectedEnvelope ?? app.value.message?.envelope ?? null;
  }

  function fromText(): string {
    return headerEnvelope()?.from
      .map((a) => a.name ?? a.addr)
      .join(", ") ?? "";
  }

  function fromAddressText(): string {
    return headerEnvelope()?.from
      .map((a) => a.addr)
      .join(", ") ?? "";
  }

  function addressText(addresses: { name: string | null; addr: string }[]): string {
    return addresses.map((address) => address.name
      ? `${address.name} <${address.addr}>`
      : address.addr).join(", ");
  }

  function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  function backToMessages() {
    const leavingFullApp = app.value.listCollapsed;
    if (app.value.activeComposerId !== null) minimizeComposer();
    clearMessageView();
    closeFullAppReader();
    if (leavingFullApp) {
      // The focused body unmounts with the reader; hand focus to the list so
      // j/k and Enter keep working without a click.
      void tick().then(() => {
        document.querySelector<HTMLElement>('[data-navigation="message-list"]')?.focus();
      });
    }
  }

  async function startForward() {
    if (forwarding) return;
    forwarding = true;
    try {
      await forwardMessage();
    } finally {
      forwarding = false;
    }
  }

  async function startReply(mode: "reply" | "replyAll") {
    if (replying) return;
    replying = true;
    try {
      await openReplyComposer(mode);
    } finally {
      replying = false;
    }
  }

  async function editDraft() {
    if (adoptingDraft) return;
    adoptingDraft = true;
    try {
      await adoptServerDraft();
    } finally {
      adoptingDraft = false;
    }
  }

  function loadRemoteContentOnce() {
    remoteContentAllowed = true;
  }

  function alwaysAllowBlockedSources() {
    const next = allowRemoteOrigins(loadRemoteContentAllowlist(), safeHtml.blockedOrigins);
    allowedRemoteOrigins = next.origins;
  }

  function alwaysAllowSender() {
    const sender = senderAddress();
    if (!sender) return;
    const next = allowRemoteSender(loadRemoteContentAllowlist(), sender);
    senderRemoteContentAllowed = next.senders.includes(sender);
  }

  function attachmentLabel(attachment: { index: number; name: string | null }): string {
    return attachment.name ?? `attachment-${attachment.index}`;
  }

  function closePreview() {
    preview = null;
  }

  async function viewAttachment(index: number) {
    const msg = app.value.message;
    const attachment = msg?.attachments.find((item) => item.index === index);
    if (!msg || !attachment) return;
    const name = attachmentLabel(attachment);
    if (msg.envelope.serverUid == null) {
      app.value.lastError = `Could not view attachment: this message has no server copy`;
      return;
    }
    const messageId = msg.envelope.id;
    const folderId = msg.envelope.mailboxId;
    const serverUid = msg.envelope.serverUid;
    busyIndex = index;
    busyMode = "view";
    try {
      const b64 = await api.getAttachment(folderId, serverUid, index);
      if (app.value.message?.envelope.id !== messageId) return;
      const kind = attachmentAction(attachment.mime, attachment.size);
      if (kind === "image") {
        preview = { index, name, kind, url: imageDataUrl(attachment.mime, b64), text: null };
      } else if (kind === "text") {
        preview = { index, name, kind, url: null, text: previewText(b64) };
      }
    } catch (error) {
      app.value.lastError = `Could not view attachment: ${String(error)}`;
    } finally {
      if (busyIndex === index && busyMode === "view") {
        busyIndex = null;
        busyMode = null;
      }
    }
  }

  async function openAttachment(index: number) {
    const msg = app.value.message;
    const attachment = msg?.attachments.find((item) => item.index === index);
    if (!msg || !attachment) return;
    if (msg.envelope.serverUid == null) {
      app.value.lastError = `Could not open attachment: this message has no server copy`;
      return;
    }
    const messageId = msg.envelope.id;
    busyIndex = index;
    busyMode = "open";
    try {
      await api.openAttachment(msg.envelope.mailboxId, msg.envelope.serverUid, index);
      if (app.value.message?.envelope.id !== messageId) return;
    } catch (error) {
      app.value.lastError = `Could not open attachment: ${String(error)}`;
    } finally {
      if (busyIndex === index && busyMode === "open") {
        busyIndex = null;
        busyMode = null;
      }
    }
  }
</script>

<section class="message" bind:this={sectionEl} tabindex="-1" onwheel={onPaneWheel}>
  {#if !app.value.message && !app.value.selectedEnvelope}
    <div class="empty">
      <OrigamiArtwork variant="empty" theme={app.value.theme} className="message-empty-art" />
      <span>Select a message</span>
    </div>
  {:else}
    {@const env = headerEnvelope()!}
    {@const message = app.value.message}
    {@const headers = message?.headers ?? null}
    <header>
      <div class="header-top">
        {#if app.value.layout !== "three-pane" || app.value.selectedEnvelope}
          <button type="button" class="back-to-messages" onclick={backToMessages}>Back to messages</button>
        {/if}
        <div class="message-actions" role="toolbar" aria-label="Message actions">
          {#if message && message.html && message.text}
            <div class="content-mode" role="group" aria-label="Message format">
              <button
                type="button"
                class:active={contentMode === "html"}
                aria-pressed={contentMode === "html"}
                onclick={() => contentMode = "html"}
              >HTML</button>
              <button
                type="button"
                class:active={contentMode === "text"}
                aria-pressed={contentMode === "text"}
                onclick={() => contentMode = "text"}
              >Text</button>
            </div>
          {/if}
          <span class="sep" aria-hidden="true"></span>
          {#if isDraftMessage}
            <button
              type="button"
              class="icon"
              aria-label="Edit draft"
              title={titled("edit-draft", "Edit draft")}
              disabled={adoptingDraft}
              onclick={() => void editDraft()}
            >
              <ActionIcon name="drafts" />
            </button>
            <span class="sep" aria-hidden="true"></span>
          {/if}
          <button
            type="button"
            class="icon"
            aria-label="Reply"
            title={replying ? "Preparing reply…" : titled("reply", "Reply")}
            disabled={replying || !actionsAvailable}
            onclick={() => void startReply("reply")}
          >
            <ActionIcon name="reply" />
          </button>
          <button
            type="button"
            class="icon"
            aria-label="Reply all"
            title={replying ? "Preparing reply…" : titled("reply-all", "Reply all")}
            disabled={replying || !actionsAvailable}
            onclick={() => void startReply("replyAll")}
          >
            <ActionIcon name="reply-all" />
          </button>
          <button
            type="button"
            class="icon"
            aria-label="Forward"
            title={forwarding ? "Preparing forward…" : titled("forward", "Forward")}
            disabled={forwarding || !actionsAvailable}
            onclick={() => void startForward()}
          >
            <ActionIcon name="forward" />
          </button>
          <span class="sep" aria-hidden="true"></span>
          <button type="button" class="icon" aria-label="Archive" title={titled("archive", "Archive")} onclick={() => moveEnvelopeToRole(env, "Archive")}>
            <ActionIcon name="archive" />
          </button>
          <button
            type="button"
            class="icon"
            aria-label={inTrashFolder ? "Delete permanently" : "Trash"}
            title={titled(inTrashFolder ? "delete-permanent" : "trash", inTrashFolder ? "Delete permanently" : "Trash")}
            onclick={() => inTrashFolder ? deleteEnvelopePermanently(env) : moveEnvelopeToRole(env, "Trash")}
          >
            <ActionIcon name="trash" />
          </button>
          <button
            type="button"
            class="icon"
            aria-label={inJunkFolder ? "Not junk" : "Junk"}
            title={titled(inJunkFolder ? "not-junk" : "junk", inJunkFolder ? "Not junk" : "Junk")}
            onclick={() => moveEnvelopeToRole(env, inJunkFolder ? "Inbox" : "Junk")}
          >
            <ActionIcon name="junk" />
          </button>
          <span class="sep" aria-hidden="true"></span>
          <button
            type="button"
            class="icon"
            class:active={env.flags.includes("Flagged")}
            aria-label="Star"
            title={titled("star", "Star")}
            aria-pressed={env.flags.includes("Flagged")}
            onclick={() => setEnvelopeFlag(env, "Flagged", !env.flags.includes("Flagged"))}
          >
            <ActionIcon name="star" filled={env.flags.includes("Flagged")} />
          </button>
        </div>
      </div>
      <div class="subject-row">
        <h1>{env.subject || "(no subject)"}</h1>
      </div>
      <div class="meta">
        <span class="from">{fromText()}</span>
        {#if fromAddressText()}<span class="address" title="From address">{fromAddressText()}</span>{/if}
        <span class="date">{formatMessageDate(env.date)}</span>
        {#if app.value.messageLoading}
          <span role="status" aria-live="polite">Fetching…</span>
          <span class="progress-line" aria-hidden="true"></span>
        {:else}
          <span>Stored locally</span>
        {/if}
      </div>
      <div class="recipients">
        {#if env.to.length > 0}
          <span class="to-label">to:</span>
          <span class="to-value" title={addressText(env.to)}>{addressText(env.to)}</span>
        {/if}
        <button
          type="button"
          class="details-toggle"
          class:active={detailsOpen}
          aria-expanded={detailsOpen}
          aria-pressed={detailsOpen}
          aria-label="Details"
          title="Message details"
          onclick={() => detailsOpen = !detailsOpen}
        ><span aria-hidden="true">▾</span></button>
      </div>
      {#if headers && detailsOpen}
        <dl class="details">
          <div><dt>From</dt><dd>{fromText()}</dd></div>
          {#if headers.sender.length > 0}<div><dt>Sender</dt><dd>{addressText(headers.sender)}</dd></div>{/if}
          <div><dt>To</dt><dd>{addressText(env.to)}</dd></div>
          {#if headers.cc.length > 0}<div><dt>Cc</dt><dd>{addressText(headers.cc)}</dd></div>{/if}
          {#if headers.replyTo.length > 0}<div><dt>Reply-To</dt><dd>{addressText(headers.replyTo)}</dd></div>{/if}
          {#if headers.messageId}<div><dt>Message-ID</dt><dd>{headers.messageId}</dd></div>{/if}
          {#if headers.authenticationResults}<div><dt>Authentication</dt><dd>{headers.authenticationResults}</dd></div>{/if}
          {#if headers.listUnsubscribe.length > 0}<div><dt>Unsubscribe</dt><dd>{headers.listUnsubscribe.join(" ")}</dd></div>{/if}
        </dl>
      {/if}
      {#if conversation.length > 1}
        <nav class="conversation" aria-label="Conversation messages">
          <span>{conversation.length} messages</span>
          {#each conversation as member (member.id)}
            <button
              type="button"
              class:current={member.id === env.id}
              aria-current={member.id === env.id ? "true" : undefined}
              onclick={() => selectEnvelopeExclusive(member)}
              title={member.subject}
            >
              {member.from[0]?.name ?? member.from[0]?.addr ?? "Unknown"}
            </button>
          {/each}
        </nav>
      {/if}
    </header>

    {#if message}
      {#if safeHtml.blockedResources > 0}
        <div class="remote-bar" role="status">
          <strong>Remote content blocked</strong>
          <span>{safeHtml.blockedResources} image{safeHtml.blockedResources === 1 ? "" : "s"} from {safeHtml.blockedHosts.join(", ") || "unknown sources"}</span>
          <div class="remote-actions">
            <button type="button" disabled={!actionsAvailable} onclick={loadRemoteContentOnce}>Load images once</button>
            {#if safeHtml.blockedOrigins.length > 0}
              <button type="button" class="risk" disabled={!actionsAvailable} onclick={alwaysAllowBlockedSources}>Always allow these sources</button>
            {/if}
            {#if senderAddress()}
              <button type="button" disabled={!actionsAvailable} onclick={alwaysAllowSender}>Always allow this sender</button>
            {/if}
          </div>
        </div>
      {/if}
      {#if message.parseWarnings.length > 0}
        <div class="parse-warning" role="status">Some MIME parts could not be decoded completely.</div>
      {/if}

      {#if preview && bodyMatchesSelection}
        <div
          class="attachment-view"
          role="region"
          aria-label={`Preview of ${preview.name}`}
          tabindex="-1"
          use:focusNode
        >
          <div class="attachment-view-bar">
            <strong>{preview.name}</strong>
            <button type="button" onclick={closePreview}>Close preview</button>
          </div>
          {#if preview.kind === "image" && preview.url}
            <img src={preview.url} alt={preview.name} />
          {:else if preview.text}
            <pre>{preview.text}</pre>
          {/if}
        </div>
      {/if}

      {#key message.envelope.id}
      <div
        class="body"
        class:scrollable={!showsFrame}
        class:sheet-fit={showsFrame && frameHeight !== null}
        class:stale={!bodyMatchesSelection}
        data-navigation="message-body"
        tabindex="-1"
        aria-label="Message body"
        style:font-size="{app.value.messageZoom ?? 100}%"
        bind:this={bodyEl}
        use:messageBodyKeyboard
      >
        {#if showsFrame}
          <div
            class="frame-wrap"
            class:measured={frameHeight !== null}
            style:height={frameHeight !== null ? `${frameHeight}px` : undefined}
          >
            <iframe
              class="email-frame"
              title="Email HTML body"
              sandbox="allow-same-origin allow-scripts"
              referrerpolicy="no-referrer"
              srcdoc={safeHtml.srcdoc}
              onload={bindEmailFrame}
            ></iframe>
          </div>
        {:else if sanitizingMessageId !== null && (contentMode === "html" || !safeText)}
          <p class="empty" role="status" aria-live="polite">Rendering…</p>
        {:else if safeText}
          <pre class="text">{safeText}</pre>
        {:else}
          <p class="empty">This message has no displayable body.</p>
        {/if}
      </div>
      {/key}

      {#if message.attachments.length > 0}
        <footer>
          <h2>Attachments</h2>
          <ul>
            {#each message.attachments as att (att.index)}
              {@const name = attachmentLabel(att)}
              {@const action = attachmentAction(att.mime, att.size)}
              <li>
                <div class="file">
                  <div class="file-name">
                    <strong>{name}</strong>
                    <small>{att.mime} · {formatBytes(att.size)}{att.inline ? " · inline" : ""}</small>
                  </div>
                  <div class="file-actions">
                    {#if action === "image" || action === "text"}
                      <button
                        type="button"
                        aria-label={`View ${name}`}
                        disabled={busyIndex !== null || !actionsAvailable}
                        onclick={() => viewAttachment(att.index)}
                      >{busyIndex === att.index && busyMode === "view" ? "Viewing…" : "View"}</button>
                    {/if}
                    <button
                      type="button"
                      aria-label={`Open ${name}`}
                      disabled={busyIndex !== null || !actionsAvailable}
                      onclick={() => openAttachment(att.index)}
                    >{busyIndex === att.index && busyMode === "open" ? "Opening…" : "Open"}</button>
                  </div>
                </div>
              </li>
            {/each}
          </ul>
        </footer>
      {/if}
    {:else}
      <div class="message-loading" role="status" aria-live="polite">
        <span class="sr-only">Loading message</span>
        <div class="message-skeleton" aria-hidden="true">
          <span class="skeleton skeleton-title"></span>
          <span class="skeleton skeleton-meta"></span>
          <span class="skeleton skeleton-rule"></span>
          <span class="skeleton skeleton-copy wide"></span>
          <span class="skeleton skeleton-copy"></span>
          <span class="skeleton skeleton-copy short"></span>
        </div>
      </div>
    {/if}
  {/if}
</section>

<style>
  .message {
    /* Width of the reading sheet. It grows into the pane up to this measure; the
       old fixed 760px cap left the email frame ~700px of content, so mail wider
       than that scrolled sideways while the pane still had room to spare. */
    --message-measure: 1100px;
    flex: 1;
    min-width: 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
    background: transparent;
    overflow: hidden;
    padding: 12px 24px 0;
  }
  .message > header,
  .message > footer {
    flex-shrink: 0;
    width: 100%;
    max-width: min(100%, var(--message-measure));
    margin-inline: auto;
  }
  .message > header {
    position: relative;
    padding: 8px 16px 4px;
  }
  .message > .body {
    flex: 1;
    min-width: 0;
    min-height: 0;
    width: 100%;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    max-width: min(100%, var(--message-measure));
    margin-inline: auto;
    padding: 4px 16px 24px;
    animation: fade-in var(--transition-fast) both;
  }
  .message > .body.scrollable {
    overflow-y: auto;
    scrollbar-gutter: stable;
  }
  @keyframes fade-in {
    from { opacity: 0.4; }
    to { opacity: 1; }
  }
  .message-loading {
    width: 100%;
    max-width: min(100%, var(--message-measure));
    margin-inline: auto;
    padding-top: 8px;
  }
  .message-skeleton { display: grid; gap: 12px; }
  .message-skeleton .skeleton { display: block; border-radius: 4px; }
  .skeleton-title { width: min(72%, 520px); height: 22px; }
  .skeleton-meta { width: min(46%, 340px); height: 10px; }
  .skeleton-rule { width: 100%; height: 1px; margin: 8px 0 14px; border: 0; }
  .skeleton-copy { width: min(76%, 560px); height: 10px; }
  .skeleton-copy.wide { width: min(94%, 700px); }
  .skeleton-copy.short { width: min(52%, 380px); }
  .back-to-messages {
    display: none;
    align-items: center;
    min-height: var(--control-md);
    margin-bottom: 8px;
    padding: 4px 8px;
    border: 1px solid transparent;
    border-radius: var(--radius-sm);
    color: var(--fg-muted);
    font-size: var(--fs-11);
    font-weight: 650;
  }
  .back-to-messages::before { content: "←"; margin-right: 6px; color: var(--fg-subtle); }
  .back-to-messages:hover {
    border-color: var(--border);
    background: var(--bg-sunken);
    color: var(--fg);
  }
  :global(.reading) .back-to-messages { display: inline-flex; }
  .empty { color: var(--fg-muted); padding: 40px; text-align: center; display: grid; place-content: center; gap: 12px; }
  :global(.message-empty-art) { width: min(148px, 38vw); opacity: 0.64; }
  header h1 {
    min-width: 0;
    overflow-wrap: anywhere;
    text-wrap: balance;
    font: 400 clamp(25px, 3vw, 34px)/1.08 var(--font-display);
    letter-spacing: -0.025em;
    margin: 0;
  }
  /* Toolbar row above the subject: Back on the left, actions on the right,
     leaving the subject the full header width. */
  .header-top {
    display: flex;
    align-items: center;
    gap: 12px;
    margin-bottom: 10px;
  }
  .header-top .back-to-messages { margin-bottom: 0; }
  .subject-row { margin-bottom: 9px; }
  .message-actions {
    display: flex;
    max-width: 100%;
    gap: 6px;
    flex: 0 1 auto;
    flex-wrap: wrap;
    justify-content: flex-end;
    align-items: center;
    margin-left: auto;
  }
  .message-actions button {
    min-height: var(--control-lg);
    padding: 4px 9px;
    border: 1px solid transparent;
    border-radius: 999px;
    background: transparent;
    color: var(--fg-muted);
    font-size: var(--fs-11);
    font-weight: 600;
  }
  .message-actions button.icon {
    width: var(--control-lg);
    height: var(--control-lg);
    padding: 0;
    border-radius: 50%;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }
  .message-actions .sep { width: 1px; align-self: stretch; min-height: 16px; background: color-mix(in oklab, var(--border) 70%, transparent); margin: 0 1px; }
  .message-actions button:hover { color: var(--fg); background: var(--bg-sunken); }
  .message-actions button.active { color: var(--accent); background: color-mix(in oklab, var(--accent) 12%, transparent); }
  .content-mode {
    display: inline-flex;
    gap: 2px;
    border: 0;
    border-radius: var(--radius-sm);
    background: transparent;
  }
  .content-mode button { border: 0; border-radius: var(--radius-sm); min-height: var(--control-md); padding: 4px 10px; }
  .content-mode button.active { background: color-mix(in oklab, var(--accent) 14%, transparent); color: var(--accent); border-color: transparent; }
  .content-mode button.active:hover { background: color-mix(in oklab, var(--accent) 20%, transparent); color: var(--accent); }
  .meta {
    color: var(--fg-muted);
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 3px 0;
    font-size: var(--fs-12);
    margin-bottom: 14px;
  }
  .meta > span + span::before {
    content: "·";
    margin: 0 10px;
    color: var(--fg-subtle);
  }
  .meta .from { color: var(--fg); font-weight: 600; }
  .meta .address { color: var(--fg-subtle); overflow-wrap: anywhere; user-select: text; }
  .meta .date { margin-left: auto; color: var(--fg-subtle); font-variant-numeric: tabular-nums; }
  .meta .date::before { content: none; }
  .meta [role="status"] { color: var(--fg-subtle); }
  .meta .progress-line {
    position: relative;
    align-self: center;
    width: 72px;
    height: 2px;
    margin-left: 8px;
    overflow: hidden;
    border-radius: 999px;
    background: color-mix(in oklab, var(--accent) 22%, transparent);
  }
  .meta .progress-line::before { content: none; }
  .meta .progress-line::after {
    content: "";
    position: absolute;
    inset: 0;
    width: 38%;
    border-radius: inherit;
    background: var(--accent);
    animation: progress-line 1.1s ease-in-out infinite;
  }
  @keyframes progress-line {
    from { transform: translateX(-100%); }
    to { transform: translateX(265%); }
  }
  @media (prefers-reduced-motion: reduce) {
    :global(:root:not([data-motion="full"])) .progress-line::after {
      animation: none;
      width: 100%;
    }
  }
  :global(:root[data-motion="reduced"]) .progress-line::after {
    animation: none;
    width: 100%;
  }
  .recipients {
    display: flex;
    align-items: center;
    gap: 6px;
    min-height: 24px;
    margin: 0 0 10px;
    color: var(--fg-muted);
    font-size: var(--fs-12);
  }
  .recipients .to-label { color: var(--fg-subtle); }
  .recipients .to-value {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    user-select: text;
  }
  .details-toggle {
    flex: 0 0 auto;
    width: var(--control-md);
    height: var(--control-md);
    display: grid;
    place-items: center;
    border: 1px solid transparent;
    border-radius: 50%;
    color: var(--fg-muted);
    font-size: 12px;
    line-height: 1;
  }
  .details-toggle:hover { background: var(--bg-sunken); color: var(--fg); }
  .details-toggle.active { background: color-mix(in oklab, var(--accent) 12%, transparent); color: var(--accent); }
  .details-toggle span { transition: transform var(--transition-fast); }
  .details-toggle.active span { transform: rotate(180deg); }
  .details {
    display: grid;
    gap: 5px;
    margin: 0 0 16px;
    padding: 10px 12px;
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    background: color-mix(in oklab, var(--bg-sunken) 72%, var(--bg-raised));
    font-size: var(--fs-11);
  }
  .details div { display: grid; grid-template-columns: 92px minmax(0, 1fr); gap: 10px; }
  .details dt { color: var(--fg-subtle); font-weight: 700; }
  .details dd { min-width: 0; margin: 0; color: var(--fg-muted); overflow-wrap: anywhere; user-select: text; }
  .remote-bar,
  .parse-warning {
    flex-shrink: 0;
    width: 100%;
    max-width: min(100%, var(--message-measure));
    margin: 0 auto 10px;
    padding: 8px 12px;
    border: 1px solid color-mix(in oklab, var(--accent) 26%, var(--border));
    border-radius: var(--radius-md);
    display: flex;
    flex-wrap: wrap;
    gap: 6px 12px;
    align-items: baseline;
    background: color-mix(in oklab, var(--accent) 6%, transparent);
    color: var(--fg-muted);
    font-size: var(--fs-11);
  }
  .remote-bar strong { color: var(--accent); }
  .remote-actions {
    flex-basis: 100%;
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
  }
  .remote-actions button {
    min-height: var(--control-md);
    padding: 4px 7px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--bg-raised);
    color: var(--fg-muted);
    font-size: var(--fs-10);
  }
  .remote-actions button:hover { border-color: var(--accent); color: var(--accent); }
  .remote-actions button.risk {
    border-color: color-mix(in oklab, var(--warning) 48%, var(--border));
    background: color-mix(in oklab, var(--warning) 9%, var(--bg-raised));
    color: var(--warning);
  }
  .remote-actions button.risk:hover {
    border-color: var(--warning);
    background: color-mix(in oklab, var(--warning) 18%, var(--bg-raised));
    color: var(--warning);
  }
  .parse-warning {
    background: color-mix(in oklab, var(--danger) 6%, transparent);
    border-color: color-mix(in oklab, var(--danger) 38%, var(--border));
  }
  .conversation {
    margin: 0 0 14px;
    padding: 7px;
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    display: flex;
    align-items: center;
    gap: 5px;
    overflow-x: auto;
    background: color-mix(in oklab, var(--bg-sunken) 72%, var(--bg-raised));
  }
  .conversation span { margin-right: 3px; color: var(--fg-subtle); font-size: var(--fs-10); white-space: nowrap; }
  .conversation button {
    flex-shrink: 0;
    min-height: var(--control-md);
    padding: 3px 7px;
    border-radius: 999px;
    color: var(--fg-muted);
    font-size: var(--fs-10);
  }
  .conversation button:hover { background: var(--bg-sunken); }
  .conversation button.current { background: var(--accent); color: var(--accent-fg); }
  .body { min-width: 0; }
  /* The previous selection's body stays readable but visibly out of date.
     Cancel the fade-in fill, which would otherwise pin opacity at 1. */
  .body.stale { opacity: 0.55; animation: none; }
  /* Short HTML mail ends the sheet after its content instead of painting an
     empty full-height page; long mail still fills and scrolls inside. */
  .body.sheet-fit { flex: 0 1 auto; min-height: 0; }
  /* Programmatic focus on entry enables keyboard scrolling; the whole-body
     focus ring is noise, so suppress the outline for this scroll region. */
  .message:focus, .message > .body:focus { outline: none; }
  .frame-wrap {
    position: relative;
    flex: 1 1 auto;
    min-height: 180px;
    width: 100%;
    border-radius: var(--radius-sm);
    overflow: hidden;
    border: 0;
    background: transparent;
    box-shadow: none;
  }
  .frame-wrap.measured { flex: 0 0 auto; max-height: 100%; }
  .email-frame {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    border: 0;
    background: var(--bg);
  }
  .text {
    margin: 0 auto;
    max-width: min(100%, 78ch);
    font-family: var(--font-ui);
    font-size: var(--fs-14);
    line-height: 1.65;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    padding-bottom: 18px;
  }
  .body > p.empty {
    display: block;
    margin: auto 0;
    padding: 40px 0;
    text-align: center;
    color: var(--fg-subtle);
  }
  footer {
    margin-top: 24px;
    padding: 12px 16px 18px;
  }
  footer h2 { font-size: var(--fs-13); text-transform: uppercase; color: var(--fg-muted); margin: 0 0 8px; }
  footer ul { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 4px; }
  footer .file {
    display: flex;
    align-items: center;
    gap: 8px;
    background: var(--bg-sunken);
    border-radius: var(--radius-sm);
    padding: 6px 8px 6px 12px;
  }
  footer .file-name {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  footer .file-name strong { overflow-wrap: anywhere; }
  footer .file-actions { display: flex; flex-shrink: 0; gap: 4px; }
  footer .file-actions button {
    width: auto;
    min-height: var(--control-md);
    background: var(--bg-raised);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    padding: 6px 10px;
    color: var(--fg);
    font-size: var(--fs-12);
    font-weight: 650;
  }
  footer .file-actions button:hover { border-color: var(--accent); color: var(--accent); }
  footer .file-actions button:disabled { opacity: 0.55; }
  footer small { color: var(--fg-subtle); font-size: var(--fs-11); }
  .attachment-view {
    flex-shrink: 0;
    width: 100%;
    max-width: min(100%, var(--message-measure));
    margin: 0 auto 12px;
    max-height: 45vh;
    overflow: auto;
    padding: 12px 16px 16px;
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    background: var(--bg-sunken);
  }
  .attachment-view:focus { outline: 2px solid var(--accent); outline-offset: 2px; }
  .attachment-view-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 10px;
  }
  .attachment-view-bar strong { overflow-wrap: anywhere; }
  .attachment-view-bar button {
    flex-shrink: 0;
    min-height: var(--control-md);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--bg-raised);
    padding: 4px 8px;
    color: var(--fg-muted);
    font-size: var(--fs-12);
  }
  .attachment-view img {
    display: block;
    max-width: 100%;
    max-height: 36vh;
    margin: 0 auto;
    object-fit: contain;
  }
  .attachment-view pre {
    margin: 0;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    font-family: var(--font-mono);
    font-size: var(--fs-13);
    line-height: 1.5;
  }

  @media (max-width: 760px) {
    .back-to-messages { display: inline-flex; }
    .message > header { padding: 20px 18px 12px; }
    .message > .body { padding: 16px 18px 22px; }
    footer { padding: 16px 18px 22px; }
  }
</style>
