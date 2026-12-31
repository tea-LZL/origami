<script module lang="ts">
  import { Editor } from "@tiptap/core";
  import Image from "@tiptap/extension-image";
  import StarterKit from "@tiptap/starter-kit";
  import { app } from "./stores.svelte";

  // Pre-warmed TipTap editors (Proton pre-creates its empty draft at app
  // mount for the same reason): constructing ProseMirror on click is the
  // visible lag on slower engines, so editors are created at idle into a
  // hidden node and adopted by the first window that needs one.
  interface PooledEditor { editor: Editor; node: HTMLDivElement }
  const editorPool: PooledEditor[] = [];
  const EDITOR_POOL_MAX = 3;
  let warmingEditors = false;

  function createPooledEditor(): PooledEditor | null {
    try {
      const node = document.createElement("div");
      node.style.cssText = "position:fixed;left:-9999px;top:0;width:560px;visibility:hidden;";
      document.body.appendChild(node);
      const editor = new Editor({
        element: node,
        editable: false,
        extensions: [StarterKit.configure({ link: { openOnClick: false } }), Image.configure({ allowBase64: true })],
        content: "<p></p>",
        editorProps: {
          attributes: {
            class: "prose",
            role: "textbox",
            "aria-label": "Message body",
            "aria-multiline": "true",
          },
        },
        onUpdate: ({ editor: current }) => {
          const id = (current as unknown as { __origamiTargetId?: string }).__origamiTargetId;
          if (!id) return;
          const target = app.value.composerSessions.find((item) => item.id === id);
          if (target) target.draft.html = current.getHTML();
        },
      });
      return { editor, node };
    } catch {
      return null;
    }
  }

  export function warmComposeEditors(count = EDITOR_POOL_MAX) {
    if (warmingEditors || typeof document === "undefined") return;
    warmingEditors = true;
    const step = () => {
      if (editorPool.length >= count) { warmingEditors = false; return; }
      const pooled = createPooledEditor();
      if (pooled) editorPool.push(pooled);
      if (typeof requestIdleCallback === "function") {
        requestIdleCallback(step, { timeout: 2000 });
      } else {
        setTimeout(step, 50);
      }
    };
    if (typeof requestIdleCallback === "function") {
      requestIdleCallback(step, { timeout: 2000 });
    } else {
      setTimeout(step, 50);
    }
  }

  function acquirePooledEditor(): PooledEditor | null {
    return editorPool.pop() ?? null;
  }

  function releasePooledEditor(pooled: PooledEditor) {
    (pooled.editor as unknown as { __origamiTargetId?: string }).__origamiTargetId = undefined;
    pooled.editor.setEditable(false);
    pooled.node.style.cssText = "position:fixed;left:-9999px;top:0;width:560px;visibility:hidden;";
    document.body.appendChild(pooled.node);
    if (editorPool.length < EDITOR_POOL_MAX) editorPool.push(pooled);
    else pooled.editor.destroy();
  }
</script>

<script lang="ts">
  import { onMount } from "svelte";
  import { getCurrentWebview } from "@tauri-apps/api/webview";
  import { fileToInlineImage } from "./inlineImage";
  import { api } from "./api";
  import {
    type ComposerSession,
    activateComposer,
    cancelDiscardComposer,
    discardComposer,
    flushComposerSave,
    minimizeComposer,
    requestDiscardComposer,
    scheduleComposerSave,
    sendComposer,
    syncComposerNow,
  } from "./stores.svelte";
  import Select from "./Select.svelte";
  import RecipientInput from "./RecipientInput.svelte";
  import { parseRecipientList, recipientLabel } from "./recipients";
  import ActionIcon from "./ActionIcon.svelte";

  let {
    open = true,
    maximized = false,
    ontogglemaximize,
    onclosed,
    sessionId,
    focused,
    minimized = false,
    windowMode = false,
    onminimizewindow,
    onrestorewindow,
  }: {
    open?: boolean;
    maximized?: boolean;
    ontogglemaximize?: () => void;
    onclosed?: () => void;
    /** Dock-window mode: bind this pane to one session instead of the active one. */
    sessionId?: string;
    focused?: boolean;
    minimized?: boolean;
    windowMode?: boolean;
    onminimizewindow?: () => void;
    onrestorewindow?: () => void;
  } = $props();

  let editor: Editor | null = null;
  let paneEl = $state<HTMLDivElement | null>(null);
  let ccVisible = $state(false);
  let linkOpen = $state(false);
  let linkUrl = $state("");
  let inlineInput = $state<HTMLInputElement | null>(null);

  // In window mode each pane instance is bound to its own session; in the
  // legacy single-pane mode it follows the active composer.
  const activeSession = $derived(
    app.value.composerSessions.find(
      (item) => item.id === (sessionId ?? app.value.activeComposerId),
    ) ?? null,
  );
  const isFocusedWindow = $derived(
    focused ?? (sessionId ? sessionId === app.value.activeComposerId : true),
  );
  // The pane stays mounted while it animates out, but the store has already
  // cleared the active composer by then. Keep the last session for display
  // only; draft state lives in the store and survives minimize -> reopen.
  // Window-mode instances are keyed by session, so no closing retention.
  let closingSession = $state<ComposerSession | null>(null);
  $effect(() => {
    if (activeSession && !sessionId) closingSession = activeSession;
  });
  const session = $derived(
    activeSession ?? (!sessionId && !open ? closingSession : null),
  );
  // Restored minimized windows must not pay TipTap startup until first
  // opened; the editor mounts lazily on first un-minimize.
  let editorWarmed = $state(false);
  $effect(() => {
    if (!minimized) editorWarmed = true;
  });
  const sending = $derived(activeSession !== null && app.value.sendingComposerId === activeSession.id);
  const confirmingDiscard = $derived(
    activeSession !== null && app.value.discardConfirmId === activeSession.id,
  );

  // Autosave: touch every field the draft payload includes so any edit
  // schedules a save for this session.
  $effect(() => {
    const current = activeSession;
    if (!current) return;
    void [
      current.accountId,
      current.draft.to,
      current.draft.cc,
      current.draft.bcc,
      current.draft.subject,
      current.draft.html,
      current.draft.composeMode,
      current.attachments.length,
      current.threading.inReplyTo,
      current.threading.references.length,
    ];
    scheduleComposerSave(current.id);
  });

  // Quit/teardown flush: persist the draft immediately, no debounce wait.
  $effect(() => {
    const flush = () => {
      const current = activeSession;
      if (current) void flushComposerSave(current.id);
    };
    window.addEventListener("beforeunload", flush);
    return () => window.removeEventListener("beforeunload", flush);
  });

  // New sessions focus To (RecipientInput); restored ones focus the pane once
  // when they become active. Never refocus on saveState changes: autosave
  // flips saving/saved while the user types, and focusing the pane there
  // steals focus from the Subject field.
  let focusedComposerId: string | null = null;
  $effect(() => {
    if (!isFocusedWindow || minimized) focusedComposerId = null;
    const current = activeSession;
    if (!current || !isFocusedWindow || minimized || focusedComposerId === current.id) return;
    focusedComposerId = current.id;
    if (current.saveState === "idle") return;
    const frame = requestAnimationFrame(() => paneEl?.focus());
    return () => cancelAnimationFrame(frame);
  });

  // Enter transition: the pane mounts closed, then the `open` class is added
  // on the next frame so the 140 ms transition runs instead of being skipped.
  let entered = $state(false);
  onMount(() => {
    const frame = requestAnimationFrame(() => (entered = true));
    return () => cancelAnimationFrame(frame);
  });

  function onPaneTransitionEnd(event: TransitionEvent) {
    if (event.target !== event.currentTarget || open) return;
    if (event.propertyName !== "opacity" && event.propertyName !== "transform") return;
    onclosed?.();
  }

  // Editor editability follows window focus (inactive windows are visible
  // but not editable; pointerdown on the window activates it first).
  $effect(() => {
    editor?.setEditable(isFocusedWindow && !minimized);
  });

  function mountEditor(node: HTMLDivElement) {
    const mountTargetId = sessionId ?? app.value.activeComposerId;
    let instance: Editor | null = null;
    let pooled: PooledEditor | null = null;
    let disposed = false;
    // Defer TipTap construction one frame: the window chrome and fields
    // paint immediately on open, the editor follows on the next frame
    // instead of blocking the click-to-paint path. A pre-warmed pooled
    // editor (created at idle) is adopted instead of constructing one.
    const frame = requestAnimationFrame(() => {
      if (disposed) return;
      const initial = app.value.composerSessions.find(
        (item) => item.id === mountTargetId,
      );
      const initialHtml = initial?.draft.html ?? "<p></p>";
      pooled = acquirePooledEditor();
      if (pooled) {
        instance = pooled.editor;
        pooled.node.removeAttribute("style");
        node.appendChild(pooled.node);
        (instance as unknown as { __origamiTargetId?: string | null }).__origamiTargetId = mountTargetId;
        if (instance.getHTML() !== initialHtml) instance.commands.setContent(initialHtml);
        instance.setEditable(isFocusedWindow && !minimized);
      } else {
        instance = new Editor({
          element: node,
          editable: isFocusedWindow && !minimized,
          extensions: [StarterKit.configure({ link: { openOnClick: false } }), Image.configure({ allowBase64: true })],
          content: initialHtml,
          editorProps: {
            attributes: {
              class: "prose",
              role: "textbox",
              "aria-label": "Message body",
              "aria-multiline": "true",
            },
          },
          onUpdate: ({ editor: current }) => {
            const targetId = (current as unknown as { __origamiTargetId?: string }).__origamiTargetId;
            const target = app.value.composerSessions.find(
              (item) => item.id === targetId,
            );
            if (target) target.draft.html = current.getHTML();
          },
        });
        (instance as unknown as { __origamiTargetId?: string | null }).__origamiTargetId = mountTargetId;
      }
      editor = instance;
      const focusOnBlankArea = (event: MouseEvent) => {
        if (event.target === event.currentTarget) instance!.chain().focus().run();
      };
      node.addEventListener("click", focusOnBlankArea);
      (node as HTMLDivElement & { _focusOnBlankArea?: typeof focusOnBlankArea })._focusOnBlankArea = focusOnBlankArea;
    });
    return {
      destroy() {
        disposed = true;
        cancelAnimationFrame(frame);
        const handler = (node as HTMLDivElement & { _focusOnBlankArea?: (e: MouseEvent) => void })._focusOnBlankArea;
        if (handler) node.removeEventListener("click", handler);
        if (pooled && instance) {
          releasePooledEditor(pooled);
        } else {
          instance?.destroy();
        }
        if (editor === instance) editor = null;
        instance = null;
        pooled = null;
      },
    };
  }

  function exec(
    cmd: "bold" | "italic" | "underline" | "bulletList" | "orderedList" | "h2" | "blockquote" | "code" | "undo" | "redo",
  ) {
    if (!editor) return;
    const chain = editor.chain().focus();
    switch (cmd) {
      case "bold": chain.toggleBold().run(); break;
      case "italic": chain.toggleItalic().run(); break;
      case "underline": chain.toggleUnderline().run(); break;
      case "bulletList": chain.toggleBulletList().run(); break;
      case "orderedList": chain.toggleOrderedList().run(); break;
      case "h2": chain.toggleHeading({ level: 2 }).run(); break;
      case "blockquote": chain.toggleBlockquote().run(); break;
      case "code": chain.toggleCode().run(); break;
      case "undo": chain.undo().run(); break;
      case "redo": chain.redo().run(); break;
    }
  }

  function applyLink() {
    const href = linkUrl.trim();
    if (!editor || !href) return;
    editor.chain().focus().extendMarkRange("link").setLink({ href }).run();
    linkUrl = "";
    linkOpen = false;
  }

  function removeLink() {
    editor?.chain().focus().unsetLink().run();
    linkOpen = false;
  }

  $effect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey)) return;
      const current = activeSession;
      const target = event.target as Node | null;
      if (!current || !isFocusedWindow || !paneEl || !target || !paneEl.contains(target)) return;
      event.preventDefault();
      void sendComposer(current.id);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  function bytesToBase64(bytes: Uint8Array): string {
    let binary = "";
    const chunkSize = 0x8000;
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
    }
    return btoa(binary);
  }

  async function addAttachmentFiles(files: File[]) {
    for (const file of files) {
      const current = activeSession;
      if (!current) continue;
      const totalSize = current.attachments.reduce((total, item) => total + item.size, 0);
      if (totalSize + file.size > 25 * 1024 * 1024) {
        app.value.lastError = "Attachments are limited to 25 MB per message";
        continue;
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      current.attachments.push({
        name: file.name,
        mime: file.type || "application/octet-stream",
        size: file.size,
        dataBase64: bytesToBase64(bytes),
      });
    }
  }

  async function addAttachments(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    await addAttachmentFiles([...(input.files ?? [])]);
    input.value = "";
  }

  async function addDroppedPaths(paths: string[]) {
    const current = activeSession;
    if (!current || paths.length === 0) return;
    for (const path of paths) {
      try {
        const file = await api.readDroppedFile(path);
        const totalSize = current.attachments.reduce((total, item) => total + item.size, 0);
        if (totalSize + file.size > 25 * 1024 * 1024) {
          app.value.lastError = "Attachments are limited to 25 MB per message";
          continue;
        }
        current.attachments.push(file);
      } catch (cause) {
        app.value.lastError = String(cause);
      }
    }
  }

  // Native drag-drop: Tauri's GTK handler consumes the drop before HTML5
  // sees it, so attachments come from the webview event and a Rust read of
  // the authorized path. Single owner: only the focused, non-minimized
  // window listens, otherwise one drop would fan out to every draft.
  $effect(() => {
    if (!isFocusedWindow || minimized) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void getCurrentWebview()
      .onDragDropEvent((event) => {
        if (event.payload.type === "drop") void addDroppedPaths(event.payload.paths);
      })
      .then((stop) => {
        if (disposed) stop();
        else unlisten = stop;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  });

  function attachmentTotal(current: ComposerSession): number {
    return current.attachments.reduce((total, item) => total + item.size, 0);
  }

  async function addInlineImages(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    for (const file of Array.from(input.files ?? [])) {
      try {
        const src = await fileToInlineImage(file);
        editor?.chain().focus().setImage({ src }).run();
      } catch (cause) {
        app.value.lastError = String(cause);
      }
    }
    input.value = "";
  }

  function removeAttachment(index: number) {
    const current = activeSession;
    if (!current) return;
    current.attachments = current.attachments.filter((_, item) => item !== index);
  }

  function formatSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  function focusOnMount(node: HTMLElement) {
    const frame = requestAnimationFrame(() => node.focus());
    return {
      destroy() {
        cancelAnimationFrame(frame);
      },
    };
  }

  function composeTitle(current: ComposerSession): string {
    if (current.threading.inReplyTo) return "Reply";
    if (/^Fwd:/i.test(current.draft.subject)) return "Forward";
    return "New message";
  }

  function statusLabel(current: ComposerSession): string {
    if (current.saveState === "saving") return "Saving…";
    if (current.saveState === "error") return "Save failed";
    if (current.syncState === "syncing") return "Syncing…";
    if (current.syncState === "synced") return "Synced to server";
    if (current.lastSavedAt) {
      const time = new Date(current.lastSavedAt).toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
      });
      return `Saved locally ${time}`;
    }
    return "Draft saved locally";
  }
</script>

{#if session}
  <div
    class="compose-pane"
    class:window-mode={windowMode}
    class:window-minimized={windowMode && minimized}
    class:inactive={windowMode && !isFocusedWindow}
    class:open={windowMode ? true : open && entered}
    inert={!windowMode && !open ? true : undefined}
    aria-hidden={!windowMode && !open ? "true" : undefined}
    id={`compose-pane-${session.id}`}
    bind:this={paneEl}
    role="region"
    tabindex="-1"
    aria-label="Compose message"
    ontransitionend={onPaneTransitionEnd}
  >
    <div class="compose-sheet">
    <header>
      {#if windowMode}
        <span class="window-grip" aria-hidden="true"></span>
      {/if}
      <div class="compose-title">
        {#if !windowMode}
          <span class="eyebrow">Compose</span>
        {/if}
        <h2>{windowMode
          ? (session.draft.subject.trim()
            || (() => {
              const recipient = parseRecipientList(session.draft.to)[0];
              return recipient ? recipientLabel(recipient) : "";
            })()
            || composeTitle(session))
          : composeTitle(session)}</h2>
      </div>
      <div class="pane-actions">
        {#if !(windowMode && minimized)}
        <button
          type="button"
          class="cc-toggle"
          aria-expanded={ccVisible || session.draft.cc.trim() !== "" || session.draft.bcc.trim() !== ""}
          onclick={() => {
            if (windowMode) activateComposer(session!.id);
            ccVisible = !ccVisible;
          }}
        >Cc/Bcc</button>
        {/if}
        {#if ontogglemaximize}
          <button
            type="button"
            class="maximize"
            onclick={ontogglemaximize}
            aria-label={maximized ? "Restore composer" : "Maximize composer"}
            title={maximized ? "Restore" : "Maximize"}
          >
            {#if maximized}
              <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
                <path d="M2.5 2.5 6.5 6.5M6.5 6.5V2.5M6.5 6.5H2.5" />
                <path d="M13.5 13.5 9.5 9.5M9.5 9.5v4M9.5 9.5h4" />
              </svg>
            {:else}
              <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
                <path d="M6.5 6.5 2.5 2.5M2.5 2.5H6M2.5 2.5V6" />
                <path d="M9.5 9.5 13.5 13.5M13.5 13.5H10M13.5 13.5V10" />
              </svg>
            {/if}
          </button>
        {/if}
        <button
          type="button"
          class="minimize"
          onclick={() => {
            if (windowMode && minimized) {
              if (onrestorewindow) onrestorewindow();
              else activateComposer(session!.id);
            } else if (onminimizewindow) {
              onminimizewindow();
            } else {
              minimizeComposer(session!.id);
            }
          }}
          aria-label={windowMode && minimized ? "Restore composer" : "Minimize composer"}
          title={windowMode && minimized ? "Restore" : "Minimize"}
        >{#if windowMode && minimized}<span aria-hidden="true">∧</span>{:else}<ActionIcon name="minimize" />{/if}</button>
        {#if windowMode}
          <button
            type="button"
            class="window-close"
            onclick={() => {
              activateComposer(session!.id);
              requestDiscardComposer(session!.id);
            }}
            aria-label="Close composer"
            title="Close"
          ><span aria-hidden="true">×</span></button>
        {/if}
      </div>
    </header>

    <div class="pane-body-wrap" class:collapsed={windowMode && minimized}>
    <div class="pane-body">
    <div class="fields">
      <div class="field-row from-row">
        <span class="field-label">From</span>
        <div class="from-select">
          <Select
            bind:value={session.accountId}
            ariaLabel="Sender account"
            options={app.value.accounts.map((account) => ({
              value: account.id,
              label: `${account.name} <${account.email}>`,
            }))}
          />
        </div>
      </div>
      <RecipientInput
        label="To"
        value={session.draft.to}
        correspondents={app.value.correspondents}
        onChange={(value) => (session!.draft.to = value)}
        focusOnMount={session.saveState === "idle" && (!windowMode || isFocusedWindow)}
      />
      {#if ccVisible || session.draft.cc.trim() !== "" || session.draft.bcc.trim() !== ""}
        <RecipientInput
          label="Cc"
          value={session.draft.cc}
          correspondents={app.value.correspondents}
          onChange={(value) => (session!.draft.cc = value)}
        />
        <RecipientInput
          label="Bcc"
          value={session.draft.bcc}
          correspondents={app.value.correspondents}
          onChange={(value) => (session!.draft.bcc = value)}
        />
      {/if}
      <label class="subject field-row">
        <span class="field-label">Subject</span>
        <input type="text" bind:value={session.draft.subject} />
      </label>
    </div>

    <div class="toolbar" role="toolbar" aria-label="Formatting">
      <div class="mode-group" role="group" aria-label="Compose format">
        <button
          type="button"
          class="mode-toggle"
          class:active={session.draft.composeMode === "rich"}
          aria-pressed={session.draft.composeMode === "rich"}
          title="Rich text"
          onclick={() => (session!.draft.composeMode = "rich")}
        >Rich</button>
        <button
          type="button"
          class="mode-toggle"
          class:active={session.draft.composeMode === "plain"}
          aria-pressed={session.draft.composeMode === "plain"}
          title="Plain text"
          onclick={() => (session!.draft.composeMode = "plain")}
        >Plain</button>
      </div>
      <span class="sep" aria-hidden="true"></span>
      {#if session.draft.composeMode === "rich"}
        <button type="button" class="tool" aria-label="Bold" title="Bold" onclick={() => exec("bold")}><ActionIcon name="bold" /></button>
        <button type="button" class="tool" aria-label="Italic" title="Italic" onclick={() => exec("italic")}><ActionIcon name="italic" /></button>
        <button type="button" class="tool" aria-label="Underline" title="Underline" onclick={() => exec("underline")}><ActionIcon name="underline" /></button>
        <button type="button" class="tool" aria-label="Heading" title="Heading" onclick={() => exec("h2")}><ActionIcon name="heading" /></button>
        <button type="button" class="tool" aria-label="Bulleted list" title="Bulleted list" onclick={() => exec("bulletList")}><ActionIcon name="list" /></button>
        <button type="button" class="tool" aria-label="Numbered list" title="Numbered list" onclick={() => exec("orderedList")}><ActionIcon name="ordered-list" /></button>
        <button type="button" class="tool" aria-label="Quote" title="Quote" onclick={() => exec("blockquote")}><ActionIcon name="quote" /></button>
        <button type="button" class="tool" aria-label="Code" title="Code" onclick={() => exec("code")}><ActionIcon name="code" /></button>
        <button
          type="button"
          class="tool"
          class:active={linkOpen}
          aria-label="Link"
          title="Link"
          aria-pressed={linkOpen}
          onclick={() => (linkOpen = !linkOpen)}
        ><ActionIcon name="link" /></button>
        <span class="sep" aria-hidden="true"></span>
        <button type="button" class="tool" aria-label="Undo" title="Undo" onclick={() => exec("undo")}><ActionIcon name="undo" /></button>
        <button type="button" class="tool" aria-label="Redo" title="Redo" onclick={() => exec("redo")}><ActionIcon name="redo" /></button>
        <button
          type="button"
          class="tool"
          aria-label="Insert image"
          title="Insert image"
          onclick={() => inlineInput?.click()}
        ><ActionIcon name="image" /></button>
        <input
          bind:this={inlineInput}
          type="file"
          accept="image/*"
          multiple
          hidden
          onchange={addInlineImages}
        />
      {/if}
      <label class="tool attach-button push-end" title="Attach files">
        <ActionIcon name="paperclip" />
        <span>Attach</span>
        <input type="file" multiple aria-label="Attach files" onchange={addAttachments} />
      </label>
    </div>

    {#if linkOpen}
      <div class="link-row">
        <label>Link <input
          type="url"
          bind:value={linkUrl}
          placeholder="https://example.org"
          onkeydown={(event) => {
            if (event.key === "Enter") applyLink();
          }}
        /></label>
        <button type="button" onclick={applyLink}>Apply</button>
        <button type="button" onclick={removeLink}>Remove</button>
      </div>
    {/if}

    {#if session.draft.composeMode === "plain"}
      <textarea
        class="plain-editor"
        aria-label="Plain text body"
        placeholder="Write your message…"
        disabled={windowMode && !isFocusedWindow}
        bind:value={session.draft.html}
      ></textarea>
    {:else}
      {#key session.id}
        {#if editorWarmed}
          <div class="editor" use:mountEditor></div>
        {:else}
          <div class="editor" aria-hidden="true"></div>
        {/if}
      {/key}
    {/if}

    {#if session.attachments.length > 0}
      <div class="attachments" aria-label="Attachments">
        {#each session.attachments as attachment, index (`${attachment.name}-${index}`)}
          <span>
            {#if attachment.mime.startsWith("image/")}
              <img
                class="thumb"
                src={`data:${attachment.mime};base64,${attachment.dataBase64}`}
                alt=""
              />
            {/if}
            <strong>{attachment.name}</strong>
            <small>{formatSize(attachment.size)}</small>
            <button
              type="button"
              onclick={() => removeAttachment(index)}
              aria-label={`Remove ${attachment.name}`}
            >×</button>
          </span>
        {/each}
        <small class="attach-total">
          {formatSize(attachmentTotal(session))} / 25 MB
        </small>
      </div>
    {/if}

    {#if confirmingDiscard}
      <div class="discard-confirm" role="alertdialog" aria-label="Discard draft?">
        <span>Discard draft?</span>
        <button type="button" use:focusOnMount onclick={cancelDiscardComposer}>Keep editing</button>
        <button type="button" class="discard" onclick={() => void discardComposer(session!.id)}>
          Discard
        </button>
      </div>
    {/if}

    <footer>
      {#if session.syncState === "error"}
        <button
          type="button"
          class="sync-retry"
          onclick={() => void syncComposerNow(session!.id)}
        >Sync failed · Retry</button>
      {:else}
        <span class="draft-state">
          <span
            class="ink-dot"
            class:saving={session.saveState === "saving" || session.syncState === "syncing"}
            class:error={session.saveState === "error"}
            aria-hidden="true"
          ></span>{statusLabel(session)}
        </span>
      {/if}
      <button
        type="button"
        class="cancel"
        onclick={() => requestDiscardComposer(session!.id)}
        disabled={sending}
      >
        Discard
      </button>
      <button
        type="button"
        class="send"
        title="Send (Ctrl/Cmd+Enter)"
        onclick={() => void sendComposer(session!.id)}
        disabled={sending}
      >
        {sending ? "Sending…" : "Send"}
        <span class="send-fold" aria-hidden="true"></span>
      </button>
    </footer>
    </div>
    </div>
    </div>
  </div>
{/if}

<style>
  /* The pane is a floating surface, not a pane of the reader column: the
     overlay layer in App.svelte only positions it. */
  .compose-pane {
    flex: 1;
    min-width: 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    background:
      radial-gradient(circle at 12% 0, color-mix(in oklab, var(--accent) 7%, transparent), transparent 32%),
      var(--bg-raised);
    border: 1px solid var(--border);
    border-bottom: none;
    border-radius: var(--radius-md) var(--radius-md) 0 0;
    box-shadow: var(--shadow-panel);
    opacity: 1;
    transform: translateY(0);
    transition: opacity 120ms ease, transform 120ms ease;
  }
  .compose-pane.open { transition-duration: 140ms; }
  /* Window mode: the dock window in App.svelte owns the surface outline;
     the pane fills it without its own border/shadow. Minimized windows
     render only the header bar (body unmounted above). */
  .compose-pane.window-mode {
    border: none;
    border-radius: inherit;
    box-shadow: none;
    background: transparent;
  }
  .compose-pane.window-mode header {
    padding: 8px 12px;
    grid-template-columns: auto minmax(0, 1fr) auto;
  }
  .compose-pane.window-mode .compose-title h2 {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .compose-pane.window-minimized header { border-bottom: none; box-shadow: none; }
  .pane-body {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  /* Minimized windows collapse via grid rows; the body stays mounted
     (editor state intact) but inert + invisible after the collapse. */
  .pane-body-wrap {
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template-rows: 1fr;
  }
  .pane-body-wrap > .pane-body { overflow: hidden; }
  /* Instant collapse (no layout animation in WebKitGTK); App runs a
     fade-settle WAAPI pulse on the window when minimized flips. */
  .pane-body-wrap.collapsed { grid-template-rows: 0fr; }
  .pane-body-wrap.collapsed > .pane-body { visibility: hidden; }
  /* No content-visibility:hidden on the editor here: un-minimizing
     would then pay a full subtree layout in the animation's first
     frame (harness-measured ~100ms hitch at 150% scale). */
  .window-grip {
    flex: 0 0 auto;
    width: 10px;
    height: 18px;
    background-image: radial-gradient(circle, var(--fg-subtle) 1.5px, transparent 1.6px);
    background-size: 5px 6px;
    background-position: center;
    background-repeat: repeat;
    opacity: 0.6;
  }
  .window-close {
    display: grid;
    place-items: center;
    width: var(--control-md);
    height: var(--control-md);
    border-radius: var(--radius-sm);
    color: var(--fg-muted);
    font-size: var(--fs-16);
    line-height: 1;
  }
  .window-close:hover { background: var(--bg-sunken); color: var(--fg); }
  /* inert (above) handles interaction and focus; pointer-events is the
     WebKitGTK fallback for older webviews without inert support. */
  .compose-pane:not(.open) { opacity: 0; transform: translateY(6px); pointer-events: none; }
  .compose-pane:focus { outline: none; }
  /* The sheet fills the pane edge-to-edge so the toolbar and footer span
     the full pane width and their edges coincide with the pane borders.
     The editor card keeps its own inset margins inside this surface. */
  .compose-sheet {
    flex: 1;
    min-height: 0;
    width: 100%;
    display: flex;
    flex-direction: column;
  }
  header {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    gap: 12px 16px;
    padding: 12px 18px;
    border-bottom: 1px solid var(--border);
    box-shadow: inset 0 1px var(--paper-highlight);
  }
  .compose-title { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
  .eyebrow {
    color: var(--fg-subtle);
    font-size: var(--fs-9);
    font-weight: 700;
    letter-spacing: 0.16em;
    text-transform: uppercase;
  }
  .compose-title h2 {
    margin: 0;
    color: var(--fg);
    font: 500 19px/1.15 var(--font-display);
    letter-spacing: -0.015em;
  }
  .pane-actions { display: flex; align-items: center; gap: 6px; }
  .cc-toggle {
    min-height: var(--control-md);
    padding: 4px 11px;
    border: 1px solid var(--border);
    border-radius: 999px;
    font-size: var(--fs-11);
    color: var(--fg-muted);
    background: var(--bg-raised);
  }
  .cc-toggle:hover,
  .cc-toggle[aria-expanded="true"] {
    border-color: var(--accent);
    color: var(--accent);
    background: color-mix(in oklab, var(--accent) 8%, var(--bg-raised));
  }
  .minimize,
  .maximize {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: var(--control-md);
    min-height: var(--control-md);
    border-radius: 999px;
    color: var(--fg-muted);
  }
  .minimize:hover,
  .maximize:hover { background: var(--bg-sunken); color: var(--fg); }
  .fields {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 10px 18px 6px;
  }
  .fields label,
  .fields .field-row {
    display: grid;
    grid-template-columns: 58px minmax(0, 1fr);
    align-items: center;
    gap: 12px;
    border-bottom: 1px solid color-mix(in oklab, var(--border) 72%, transparent);
    font-size: var(--fs-12);
    color: var(--fg-muted);
  }
  .field-label {
    color: var(--fg-subtle);
    font-size: var(--fs-9);
    font-weight: 700;
    letter-spacing: 0.14em;
    text-transform: uppercase;
  }
  .fields input {
    flex: 1;
    min-height: var(--control-lg);
    padding: 7px 0;
    border: none;
    border-radius: 0;
    background: transparent;
    color: var(--fg);
    font: inherit;
    outline: none;
  }
  .fields input:focus-visible {
    box-shadow: inset 0 -2px var(--accent);
  }
  .from-row .field-label { align-self: center; }
  .from-select { width: fit-content; max-width: min(100%, 360px); }
  .from-select :global(.select-trigger) { width: auto; min-width: 220px; min-height: var(--control-lg); }
  .fields label.subject {
    grid-template-columns: 58px minmax(0, 1fr);
    border-bottom-color: var(--border-strong);
    font-size: var(--fs-13);
  }
  .fields label.subject input {
    min-height: 44px;
    font: 500 21px/1.2 var(--font-display);
    letter-spacing: -0.01em;
  }
  .toolbar {
    position: relative;
    display: flex;
    align-items: center;
    gap: 4px;
    flex-wrap: wrap;
    padding: 7px 18px;
    border-block: 1px solid var(--border);
    background:
      linear-gradient(180deg, color-mix(in oklab, var(--paper-highlight) 55%, transparent), transparent 70%),
      color-mix(in oklab, var(--bg-sunken) 70%, var(--bg-raised));
  }
  .mode-group {
    display: inline-flex;
    padding: 2px;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: var(--bg-raised);
  }
  .toolbar button,
  .tool {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    min-width: var(--control-md);
    min-height: var(--control-md);
    padding: 4px 8px;
    border: 1px solid transparent;
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--fg-muted);
    font-size: var(--fs-12);
    line-height: 1;
    cursor: pointer;
  }
  .toolbar .tool {
    min-width: var(--control-lg);
    min-height: var(--control-lg);
  }
  .toolbar button:hover,
  .tool:hover {
    border-color: color-mix(in oklab, var(--accent) 35%, transparent);
    background: color-mix(in oklab, var(--accent) 9%, var(--bg-raised));
    color: var(--accent);
  }
  .toolbar .tool.active,
  .toolbar button.active {
    border-color: var(--accent);
    background: var(--accent);
    color: var(--accent-fg);
  }
  .attach-button {
    padding: 4px 10px;
    border: 1px solid color-mix(in oklab, var(--border) 78%, var(--paper-highlight));
    border-radius: 999px;
    background: var(--bg-raised);
    color: var(--fg-muted);
    cursor: pointer;
  }
  .attach-button:hover { border-color: var(--accent); color: var(--accent); }
  .attach-button.push-end { margin-left: auto; }
  .attach-button input { display: none; }
  .editor {
    flex: 1;
    overflow-y: auto;
    margin: 10px 18px 12px;
    padding: 14px 18px 14px 22px;
    min-height: 160px;
    cursor: text;
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-sheet);
    background:
      linear-gradient(90deg, transparent 0 15px, color-mix(in oklab, var(--accent) 26%, transparent) 15px 16px, transparent 16px),
      linear-gradient(to bottom, transparent 0, transparent 29px, color-mix(in oklab, var(--paper-rule) 34%, transparent) 30px) 0 5px / 100% 30px,
      radial-gradient(circle at 20% 10%, var(--paper-grain), transparent 55%),
      var(--bg-raised);
  }
  .editor:focus-within {
    border-color: color-mix(in oklab, var(--accent) 32%, var(--border));
    box-shadow: var(--shadow-sheet), inset 3px 0 0 var(--accent);
  }
  .editor :global(.prose) { min-height: 100%; outline: none; }
  .editor :global(.prose p) { margin: 0 0 8px; }
  .attachments {
    padding: 8px 18px 10px;
    border-top: 1px solid color-mix(in oklab, var(--border) 70%, transparent);
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }
  .attachments span {
    position: relative;
    padding: 5px 8px;
    border: 1px solid var(--border);
    border-radius: 3px 8px 3px 3px;
    display: flex;
    align-items: center;
    gap: 7px;
    background:
      linear-gradient(135deg, transparent calc(100% - 9px), color-mix(in oklab, var(--paper-crease) 70%, var(--bg-raised)) calc(100% - 8px)),
      color-mix(in oklab, var(--bg-sunken) 72%, var(--bg-raised));
    font-size: var(--fs-11);
  }
  .attachments small { color: var(--fg-subtle); }
  .attachments .thumb {
    width: 26px;
    height: 26px;
    object-fit: cover;
    border-radius: 3px;
    border: 1px solid var(--border);
  }
  .attachments .attach-total { margin-left: auto; align-self: center; }
  .attachments button {
    width: var(--control-md);
    height: var(--control-md);
    margin: calc(-1 * var(--space-3));
    display: grid;
    place-items: center;
    border-radius: 50%;
  }
  .attachments button:hover { background: var(--border); }
  .link-row {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 6px 16px;
    border-bottom: 1px solid var(--border);
    background: color-mix(in oklab, var(--bg-sunken) 50%, var(--bg-raised));
    font-size: var(--fs-12);
  }
  .link-row label { display: flex; align-items: center; gap: 6px; flex: 1; color: var(--fg-muted); }
  .link-row input {
    flex: 1;
    min-height: var(--control-md);
    padding: 4px 8px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--bg-raised);
    color: var(--fg);
    font: inherit;
  }
  .link-row button {
    min-height: var(--control-md);
    padding: 4px 10px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--bg-raised);
    font-size: var(--fs-12);
  }
  .link-row button:hover { border-color: var(--accent); color: var(--accent); }
  .discard-confirm {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
    padding: 8px 16px;
    border-top: 1px solid color-mix(in oklab, var(--warning) 40%, var(--border));
    background: color-mix(in oklab, var(--warning) 12%, var(--bg-raised));
    font-size: var(--fs-12);
  }
  .discard-confirm span { margin-right: auto; }
  .discard-confirm button {
    min-height: var(--control-md);
    padding: 4px 12px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--bg-raised);
    font-size: var(--fs-12);
  }
  .discard-confirm .discard { background: var(--danger); color: var(--danger-fg); border-color: var(--danger); }
  footer {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
    padding: 10px 18px;
    border-top: 1px solid var(--border);
    background:
      linear-gradient(0deg, color-mix(in oklab, var(--paper-highlight) 42%, transparent), transparent 70%),
      color-mix(in oklab, var(--bg-sunken) 56%, var(--bg-raised));
  }
  .mode-toggle { min-height: var(--control-md); padding: 3px 10px; border: 1px solid transparent; border-radius: 999px; font-size: var(--fs-11); cursor: pointer; color: var(--fg-muted); background: transparent; }
  .mode-toggle.active { color: var(--accent-fg); background: var(--accent); border-color: var(--accent); }
  .toolbar .sep { width: 1px; height: 18px; background: color-mix(in oklab, var(--border) 80%, transparent); }
  .plain-editor {
    flex: 1;
    min-height: 160px;
    resize: none;
    padding: 14px 18px 14px 22px;
    margin: 10px 18px 12px;
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-sheet);
    background:
      linear-gradient(90deg, transparent 0 15px, color-mix(in oklab, var(--accent) 26%, transparent) 15px 16px, transparent 16px),
      linear-gradient(to bottom, transparent 0, transparent 29px, color-mix(in oklab, var(--paper-rule) 34%, transparent) 30px) 0 5px / 100% 30px,
      var(--bg-raised);
    color: var(--fg);
    font: 13px/30px var(--font-mono);
    white-space: pre-wrap;
    outline: none;
  }
  .plain-editor::placeholder { color: var(--fg-subtle); }
  .plain-editor:focus-visible {
    border-color: color-mix(in oklab, var(--accent) 62%, var(--border));
    box-shadow: var(--shadow-sheet), inset 3px 0 0 var(--accent);
  }
  .draft-state {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    margin-right: auto;
    align-self: center;
    color: var(--fg-subtle);
    font-size: var(--fs-10);
    letter-spacing: 0.02em;
  }
  .ink-dot {
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: var(--success);
    box-shadow: 0 0 0 2px color-mix(in oklab, var(--success) 18%, transparent);
  }
  .ink-dot.saving {
    background: var(--accent);
    box-shadow: 0 0 0 2px color-mix(in oklab, var(--accent) 18%, transparent);
    animation: dot-pulse 1.2s ease-in-out infinite;
  }
  .ink-dot.error {
    background: var(--danger);
    box-shadow: 0 0 0 2px color-mix(in oklab, var(--danger) 18%, transparent);
  }
  @keyframes dot-pulse {
    0%, 100% { opacity: 0.35; }
    50% { opacity: 1; }
  }
  @media (prefers-reduced-motion: reduce) {
    .ink-dot.saving { animation: none; }
  }
  .sync-retry {
    margin-right: auto;
    align-self: center;
    min-height: var(--control-md);
    padding: 3px 10px;
    border: 1px solid color-mix(in oklab, var(--warning) 45%, var(--border));
    border-radius: var(--radius-sm);
    background: color-mix(in oklab, var(--warning) 12%, var(--bg-raised));
    color: var(--fg);
    font-size: var(--fs-11);
  }
  .sync-retry:hover { border-color: var(--warning); }
  .cancel {
    padding: 6px 12px;
    border-radius: 999px;
    color: var(--fg-muted);
  }
  .cancel:hover { background: var(--bg-sunken); color: var(--fg); }
  .send {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 10px;
    padding: 7px 20px 7px 18px;
    border-radius: 3px 10px 3px 3px;
    background: var(--accent);
    color: var(--accent-fg);
    font-weight: 650;
    letter-spacing: 0.01em;
    box-shadow: 0 2px 0 color-mix(in oklab, var(--accent-active) 38%, transparent);
  }
  .send:hover { background: var(--accent-hover); }
  .send:disabled { opacity: 0.6; cursor: wait; }
  .send-fold {
    width: 0;
    height: 0;
    border-style: solid;
    border-width: 0 0 7px 7px;
    border-color: transparent transparent color-mix(in oklab, var(--accent-fg) 55%, transparent) transparent;
  }
  /* Narrow: the composer is a full-height sheet, so it loses the floating
     chrome and fills the content area. */
  @media (max-width: 760px) {
    .compose-pane {
      border: none;
      border-radius: 0;
      box-shadow: none;
    }
    /* The sheet already fills the screen; maximizing is meaningless there. */
    .maximize { display: none; }
  }
</style>
