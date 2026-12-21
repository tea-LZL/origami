import { fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { openUrl } from "@tauri-apps/plugin-opener";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
const originalExecCommand = Object.getOwnPropertyDescriptor(document, "execCommand");

afterEach(() => {
  vi.useRealTimers();
  if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
  else Reflect.deleteProperty(navigator, "clipboard");
  if (originalExecCommand) Object.defineProperty(document, "execCommand", originalExecCommand);
  else Reflect.deleteProperty(document, "execCommand");
});

const mocks = vi.hoisted(() => ({
  app: {
    value: {
      layout: "three-pane",
      message: null as unknown,
      messageLoading: false,
      messageZoom: 100,
      theme: "light" as string,
      threadCrossFolder: [] as unknown[],
      envelopes: [],
      selectedEnvelope: null as unknown,
      lastError: null as string | null,
      selectedFolderId: "folder-1" as string | null,
      listCollapsed: false,
      activeComposerId: null as string | null,
      commandPaletteOpen: false,
      shortcutsOpen: false,
      preferencesOpen: false,
      outboxAccountId: null as string | null,
      searchQuery: "",
      folders: [] as Array<{
        id: string;
        role: string;
        accountId: string;
        name: string;
        subscribed: boolean;
        total: number;
        unread: number;
        sourceIds: string[];
      }>,
    },
  },
  clearMessageView: vi.fn(),
  adoptServerDraft: vi.fn(),
  moveEnvelopeToRole: vi.fn(),
  deleteEnvelopePermanently: vi.fn(),
  openReplyComposer: vi.fn(),
  forwardMessage: vi.fn(),
  selectEnvelopeExclusive: vi.fn(),
  closeFullAppReader: vi.fn(),
  setEnvelopeFlag: vi.fn(),
  getAttachment: vi.fn(),
  openAttachment: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("./api", () => ({
  api: {
    getAttachment: mocks.getAttachment,
    openAttachment: mocks.openAttachment,
  },
}));
vi.mock("./stores.svelte", () => mocks);
vi.mock("./commands", () => ({
  dispatchCommand: vi.fn(() => false),
  commandChordLabel: (id: string) =>
    ({
      archive: "E",
      trash: "⌫",
      "delete-permanent": "⌫",
      junk: "!",
      star: "S",
      reply: "R",
      "reply-all": "A",
      forward: "F",
    }[id] ?? null),
}));

import MessageView from "./MessageView.svelte";

const message = {
  envelope: {
    id: "message-1",
    mailboxId: "folder-1",
    subject: "Remote images",
    from: [{ name: "Sender", addr: "sender@example.org" }],
    to: [],
    date: null,
    flags: ["Seen"],
    keywords: [],
    hasAttachment: false,
    size: 10,
    serverUid: 1,
    messageId: "message@example.org",
    threadId: "thread@example.org",
    sources: [{ mailboxId: "folder-1", serverUid: 1 }],
  },
  text: "fallback",
  html: '<p>Body</p><img src="https://images.example/photo.png" />',
  headers: {
    cc: [],
    replyTo: [],
    sender: [],
    messageId: "message@example.org",
    inReplyTo: [],
    references: [],
    listUnsubscribe: [],
    authenticationResults: null,
  },
  attachments: [],
  parts: [],
  parseWarnings: [],
  verificationCode: null,
};

describe("MessageView", () => {
  beforeEach(() => {
    const values = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      value: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
        removeItem: (key: string) => values.delete(key),
        clear: () => values.clear(),
      },
      configurable: true,
    });
    mocks.app.value = {
      layout: "three-pane",
      message,
      messageLoading: false,
      messageZoom: 100,
      theme: "light",
      threadCrossFolder: [] as unknown[],
      envelopes: [],
      selectedEnvelope: message.envelope,
      lastError: null,
      selectedFolderId: "folder-1",
      listCollapsed: false,
      activeComposerId: null,
      commandPaletteOpen: false,
      shortcutsOpen: false,
      preferencesOpen: false,
      outboxAccountId: null,
      searchQuery: "",
      folders: [{
        id: "folder-1",
        role: "Inbox",
        accountId: "db-1",
        name: "INBOX",
        subscribed: true,
        total: 1,
        unread: 0,
        sourceIds: [],
      }],
    };
    mocks.getAttachment.mockReset();
    mocks.openAttachment.mockReset();
    mocks.deleteEnvelopePermanently.mockReset();
    mocks.moveEnvelopeToRole.mockReset();
    mocks.setEnvelopeFlag.mockReset();
  });

  it("offers a one-message remote image override", async () => {
    render(MessageView);
    expect(screen.getByText("Remote content blocked")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Always allow these sources" })).toHaveClass("risk");
    const frame = screen.getByTitle("Email HTML body");
    expect(frame.getAttribute("srcdoc")).not.toContain('src="https://images.example/photo.png"');
    await fireEvent.click(screen.getByRole("button", { name: "Load images once" }));
    expect(screen.queryByText("Remote content blocked")).not.toBeInTheDocument();
    expect(frame.getAttribute("srcdoc")).toContain('src="https://images.example/photo.png"');
    expect(frame.getAttribute("srcdoc")).toContain("img-src data: cid: http: https:");
  });

  it("shows a verification-code banner and copies exactly the shown code", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    mocks.app.value.message = {
      ...message,
      verificationCode: { code: "181083", source: "text" },
    };
    const { container } = render(MessageView);

    const banner = container.querySelector(".code-banner") as HTMLElement;
    expect(banner).toBeTruthy();
    expect(within(banner).getByText("181083")).toBeInTheDocument();

    const copy = within(banner).getByRole("button", { name: "Copy" });
    expect(copy).toBeEnabled();
    await fireEvent.click(copy);

    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith("181083");
    await waitFor(() => {
      expect(within(banner).getByRole("status")).toHaveTextContent("Copied");
    });
  });

  it("shows no code banner when the message has no verification code", () => {
    render(MessageView);

    expect(document.querySelector(".code-banner")).toBeNull();
  });

  it("falls back to a hidden textarea when the clipboard API rejects", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    let copiedText: string | null = null;
    const execCommand = vi.fn(() => {
      copiedText = document.querySelector("textarea")?.value ?? null;
      return true;
    });
    Object.defineProperty(document, "execCommand", {
      value: execCommand,
      configurable: true,
    });
    mocks.app.value.message = {
      ...message,
      verificationCode: { code: "181083", source: "text" },
    };
    const { container } = render(MessageView);

    const banner = container.querySelector(".code-banner") as HTMLElement;
    const copy = within(banner).getByRole("button", { name: "Copy" });
    copy.focus();
    await fireEvent.click(copy);

    await waitFor(() => {
      expect(within(banner).getByRole("status")).toHaveTextContent("Copied");
    });
    expect(writeText).toHaveBeenCalledWith("181083");
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(copiedText).toBe("181083");
    expect(document.querySelector("textarea")).toBeNull();
    expect(document.activeElement).toBe(copy);
    expect(mocks.app.value.lastError).toBeNull();
  });

  it("drops a pending copy confirmation when the message switches", async () => {
    let resolveWrite!: () => void;
    const writeText = vi.fn(() => new Promise<void>((resolve) => {
      resolveWrite = resolve;
    }));
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    mocks.app.value.message = {
      ...message,
      verificationCode: { code: "181083", source: "text" },
    };
    const { container } = render(MessageView);

    const banner = container.querySelector(".code-banner") as HTMLElement;
    await fireEvent.click(within(banner).getByRole("button", { name: "Copy" }));
    expect(writeText).toHaveBeenCalledWith("181083");

    // Another message is selected before the clipboard write resolves.
    mocks.app.value.message = {
      ...message,
      envelope: { ...message.envelope, id: "message-2" },
      verificationCode: { code: "999111", source: "text" },
    };
    resolveWrite();
    await Promise.resolve();
    await Promise.resolve();

    expect(screen.queryByText("Copied")).toBeNull();
    expect(mocks.app.value.lastError).toBeNull();
  });

  it("reports a fixed error when every copy path fails", async () => {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
      configurable: true,
    });
    Object.defineProperty(document, "execCommand", {
      value: vi.fn(() => false),
      configurable: true,
    });
    mocks.app.value.message = {
      ...message,
      verificationCode: { code: "181083", source: "text" },
    };
    const { container } = render(MessageView);

    const banner = container.querySelector(".code-banner") as HTMLElement;
    await fireEvent.click(within(banner).getByRole("button", { name: "Copy" }));

    await waitFor(() => expect(mocks.app.value.lastError).toBe("Could not copy the code"));
    expect(mocks.app.value.lastError).not.toContain("181083");
    expect(screen.queryByText("Copied")).toBeNull();
  });

  it("renders HTML email in an isolated sandboxed document", () => {
    render(MessageView);

    const frame = screen.getByTitle("Email HTML body");
    expect(frame.tagName).toBe("IFRAME");
    // `allow-scripts` is required for WebKitGTK to dispatch the parent-side
    // click interceptor; the document CSP keeps `script-src 'none'`.
    expect(frame).toHaveAttribute("sandbox", "allow-same-origin allow-scripts");
    const srcdoc = frame.getAttribute("srcdoc") ?? "";
    expect(srcdoc).toContain("<p>Body</p>");
    expect(srcdoc).toContain("Content-Security-Policy");
    expect(srcdoc).toContain("script-src 'none'");
  });

  it("forwards wheel over the pane chrome to the email frame", async () => {
    const { container } = render(MessageView);
    const frame = screen.getByTitle("Email HTML body") as HTMLIFrameElement;
    const win = frame.contentWindow;
    expect(win).toBeTruthy();
    const scrollBy = vi.fn();
    Object.defineProperty(win, "scrollBy", { value: scrollBy, configurable: true });

    await fireEvent.wheel(container.querySelector(".message")!, { deltaY: 120 });

    expect(scrollBy).toHaveBeenCalledWith({ top: 120, left: 0, behavior: "auto" });
  });

  it("opens a clicked mail link through the system handler", async () => {
    vi.mocked(openUrl).mockResolvedValue(undefined);
    render(MessageView);
    const frame = screen.getByTitle("Email HTML body") as HTMLIFrameElement;

    await fireEvent.load(frame);
    const document = frame.contentDocument;
    expect(document).toBeTruthy();
    const link = document!.createElement("a");
    link.setAttribute("href", "https://example.org/read");
    link.textContent = "Read more";
    document!.body.appendChild(link);

    await fireEvent.click(link);

    expect(vi.mocked(openUrl)).toHaveBeenCalledWith("https://example.org/read");
    expect(mocks.app.value.lastError).toBeNull();
  });

  it("shows the sender address in the message metadata", () => {
    render(MessageView);

    expect(screen.getByText("sender@example.org")).toBeInTheDocument();
  });

  it("shows the message date in local time", () => {
    const envelope = {
      ...message.envelope,
      date: "Fri, 18 Sep 2026 09:52:41 +0000 (UTC)",
    };
    mocks.app.value.message = { ...message, envelope };
    mocks.app.value.selectedEnvelope = envelope;
    render(MessageView);
    const expected = new Intl.DateTimeFormat(undefined, {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(new Date("2026-09-18T09:52:41.000Z"));
    expect(screen.getByText(expected)).toBeInTheDocument();
    expect(screen.queryByText(/UTC|\+0000/)).not.toBeInTheDocument();
  });

  it("announces message loading while showing a non-interactive skeleton", () => {
    mocks.app.value.message = null;
    mocks.app.value.messageLoading = true;
    render(MessageView);

    // Header meta keeps its own "Fetching…" status; the skeleton one is
    // the region carrying "Loading message".
    const status = screen.getByText("Loading message").closest('[role="status"]')!;
    expect(status).toHaveTextContent("Loading message");
    expect(status.querySelector('[aria-hidden="true"]')).not.toBeNull();
  });

  it("keeps a cached message visible while a refresh is in flight", () => {
    mocks.app.value.message = message;
    mocks.app.value.messageLoading = true;
    render(MessageView);

    expect(screen.getByTitle("Email HTML body")).toBeInTheDocument();
    expect(screen.queryByText("Loading message")).toBeNull();
    expect(screen.getByText("Fetching…")).toBeInTheDocument();
  });

  it("marks a loaded message as stored locally", () => {
    mocks.app.value.message = message;
    mocks.app.value.messageLoading = false;
    render(MessageView);

    expect(screen.getByText("Stored locally")).toBeInTheDocument();
  });

  it("exposes every message action as an icon control with a stable name and tooltip", () => {
    render(MessageView);

    expect(screen.getByRole("button", { name: "Archive" })).toHaveAttribute("title", "Archive (E)");
    expect(screen.getByRole("button", { name: "Trash" })).toHaveAttribute("title", "Trash (⌫)");
    expect(screen.getByRole("button", { name: "Junk" })).toHaveAttribute("title", "Junk (!)");
    expect(screen.getByRole("button", { name: "Star" })).toHaveAttribute("title", "Star (S)");
    expect(screen.getByRole("button", { name: "Reply" })).toHaveAttribute("title", "Reply (R)");
    expect(screen.getByRole("button", { name: "Reply all" })).toHaveAttribute("title", "Reply all (A)");
    expect(screen.getByRole("button", { name: "Forward" })).toHaveAttribute("title", "Forward (F)");
    for (const name of ["Reply", "Reply all", "Forward", "Archive", "Trash", "Junk", "Star"]) {
      const button = screen.getByRole("button", { name });
      expect(button).toHaveClass("icon");
      expect(button.querySelector("svg")).not.toBeNull();
    }
  });

  it("trash_icon_in_trash_folder_deletes_permanently", async () => {
    mocks.app.value.selectedFolderId = "trash";
    mocks.app.value.searchQuery = "";
    mocks.app.value.folders = [{
      id: "trash",
      role: "Trash",
      accountId: "db-1",
      name: "Trash",
      subscribed: true,
      total: 1,
      unread: 0,
      sourceIds: [],
    }];
    render(MessageView);
    const button = screen.getByRole("button", { name: "Delete permanently" });
    expect(button).toHaveAttribute("title", "Delete permanently (⌫)");
    await fireEvent.click(button);
    expect(mocks.deleteEnvelopePermanently).toHaveBeenCalledWith(
      expect.objectContaining({ id: message.envelope.id }),
    );
    expect(mocks.moveEnvelopeToRole).not.toHaveBeenCalled();
  });

  it("routes icon actions to their message handlers", async () => {
    render(MessageView);

    await fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    expect(mocks.openReplyComposer).toHaveBeenCalledWith("reply");
    await fireEvent.click(screen.getByRole("button", { name: "Reply all" }));
    expect(mocks.openReplyComposer).toHaveBeenCalledWith("replyAll");
    await fireEvent.click(screen.getByRole("button", { name: "Forward" }));
    expect(mocks.forwardMessage).toHaveBeenCalled();

    await fireEvent.click(screen.getByRole("button", { name: "Archive" }));
    expect(mocks.moveEnvelopeToRole).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: message.envelope.id }),
      "Archive",
    );
    await fireEvent.click(screen.getByRole("button", { name: "Trash" }));
    expect(mocks.moveEnvelopeToRole).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: message.envelope.id }),
      "Trash",
    );
    await fireEvent.click(screen.getByRole("button", { name: "Junk" }));
    expect(mocks.moveEnvelopeToRole).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: message.envelope.id }),
      "Junk",
    );
  });

  it("offers_edit_draft_for_a_draft_message", async () => {
    mocks.app.value.message = {
      ...message,
      envelope: { ...message.envelope, flags: ["Draft"] },
    };
    render(MessageView);

    await fireEvent.click(screen.getByRole("button", { name: "Edit draft" }));
    expect(mocks.adoptServerDraft).toHaveBeenCalled();
  });

  it("offers_not_junk_inside_the_junk_folder", async () => {
    mocks.app.value.folders = [{
      id: "folder-1",
      role: "Junk",
      accountId: "db-1",
      name: "Junk",
      subscribed: true,
      total: 0,
      unread: 0,
      sourceIds: [],
    }];
    render(MessageView);

    await fireEvent.click(screen.getByRole("button", { name: "Not junk" }));
    expect(mocks.moveEnvelopeToRole).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: message.envelope.id }),
      "Inbox",
    );
  });

  it("keeps the star name stable and reports its state with aria-pressed", async () => {
    render(MessageView);

    const star = screen.getByRole("button", { name: "Star" });
    expect(star).toHaveAttribute("aria-pressed", "false");

    await fireEvent.click(star);
    expect(mocks.setEnvelopeFlag).toHaveBeenCalledWith(
      expect.objectContaining({ id: message.envelope.id }),
      "Flagged",
      true,
    );
  });

  it("marks a flagged message's star as pressed and filled", () => {
    const envelope = { ...message.envelope, flags: ["Seen", "Flagged"] };
    mocks.app.value.message = { ...message, envelope };
    mocks.app.value.selectedEnvelope = envelope;
    render(MessageView);

    const star = screen.getByRole("button", { name: "Star" });
    expect(star).toHaveAttribute("aria-pressed", "true");
    expect(star.querySelector("path")).toHaveAttribute("fill", "currentColor");
  });

  it("keeps the reading controls available next to the icon actions", async () => {
    render(MessageView);

    expect(screen.getByRole("button", { name: "HTML" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Text" })).toHaveAttribute("aria-pressed", "false");

    await fireEvent.click(screen.getByRole("button", { name: /details/i }));
    expect(screen.getByText("Message-ID")).toBeInTheDocument();
  });

  it("applies_message_zoom_to_text_body", () => {
    mocks.app.value.message = { ...message, html: null, text: "plain body" };
    mocks.app.value.messageZoom = 150;
    const { container } = render(MessageView);

    const body = container.querySelector(".body");
    expect(body).toBeTruthy();
    expect(body?.getAttribute("style")).toContain("font-size: 150%");
  });

  it("header_paints_from_envelope_while_loading", () => {
    mocks.app.value.message = null;
    mocks.app.value.messageLoading = true;
    mocks.app.value.selectedEnvelope = {
      ...message.envelope,
      subject: "Warm subject",
    };
    render(MessageView);

    expect(screen.getByRole("heading", { name: "Warm subject" })).toBeInTheDocument();
    expect(document.querySelector(".message-skeleton")).toBeTruthy();
  });

  it("skeleton_confined_to_body", () => {
    mocks.app.value.message = null;
    mocks.app.value.messageLoading = true;
    mocks.app.value.selectedEnvelope = message.envelope;
    const { container } = render(MessageView);

    expect(container.querySelector("header .message-skeleton")).toBeNull();
    expect(container.querySelector("header")).toBeTruthy();
  });

  it("header_falls_back_to_message_when_nothing_is_selected", () => {
    mocks.app.value.messageLoading = false;
    mocks.app.value.selectedEnvelope = null;
    mocks.app.value.message = message;
    render(MessageView);

    expect(screen.getByRole("heading", { name: "Remote images" })).toBeInTheDocument();
  });

  it("keeps the header on the selected envelope and disables reply while its body loads", () => {
    mocks.app.value.selectedEnvelope = { ...(message.envelope as object), id: "new-1", subject: "New subject" };
    mocks.app.value.message = {
      ...message,
      html: "",
      text: "old body",
      attachments: [{
        index: 0,
        partPath: "2",
        name: "photo.png",
        mime: "image/png",
        size: 5,
        inline: false,
        cid: null,
      }],
    };
    mocks.app.value.messageLoading = true;
    const { container } = render(MessageView);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("New subject");
    expect(screen.getByRole("button", { name: "Reply" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Reply all" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Forward" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "View photo.png" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Open photo.png" })).toBeDisabled();
    expect(screen.getByText("old body")).toBeInTheDocument();
    expect(container.querySelector(".body")).toHaveClass("stale");
    expect(container.querySelector(".progress-line")).not.toBeNull();
  });

  it("views an image attachment in the reading pane", async () => {
    mocks.getAttachment.mockResolvedValue("aGVsbG8=");
    mocks.app.value.message = {
      ...message,
      attachments: [{
        index: 0,
        partPath: "2",
        name: "photo.png",
        mime: "image/png",
        size: 5,
        inline: false,
        cid: null,
      }],
    };
    render(MessageView);

    await fireEvent.click(screen.getByRole("button", { name: "View photo.png" }));

    expect(mocks.getAttachment).toHaveBeenCalledWith("folder-1", 1, 0);
    expect(mocks.openAttachment).not.toHaveBeenCalled();
    const img = await screen.findByRole("img", { name: "photo.png" });
    expect(img).toHaveAttribute("src", "data:image/png;base64,aGVsbG8=");
    expect(document.querySelector("a[download]")).toBeNull();
  });

  it("views a text attachment in the reading pane", async () => {
    mocks.getAttachment.mockResolvedValue("aGVsbG8gd29ybGQ=");
    mocks.app.value.message = {
      ...message,
      attachments: [{
        index: 1,
        partPath: "2",
        name: "notes.txt",
        mime: "text/plain",
        size: 11,
        inline: false,
        cid: null,
      }],
    };
    render(MessageView);

    await fireEvent.click(screen.getByRole("button", { name: "View notes.txt" }));

    expect(await screen.findByRole("region", { name: "Preview of notes.txt" })).toHaveTextContent("hello world");
  });

  it("opens a non-previewable attachment with the system handler", async () => {
    mocks.openAttachment.mockResolvedValue(undefined);
    mocks.app.value.message = {
      ...message,
      attachments: [{
        index: 0,
        partPath: "2",
        name: "report.pdf",
        mime: "application/pdf",
        size: 20,
        inline: false,
        cid: null,
      }],
    };
    render(MessageView);

    expect(screen.queryByRole("button", { name: "View report.pdf" })).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "Open report.pdf" }));

    expect(mocks.openAttachment).toHaveBeenCalledWith("folder-1", 1, 0);
    expect(mocks.getAttachment).not.toHaveBeenCalled();
    expect(document.querySelector("a[download]")).toBeNull();
  });

  it("does not preview a hostile image mime", () => {
    mocks.app.value.message = {
      ...message,
      attachments: [{
        index: 0,
        partPath: "2",
        name: "photo.png",
        mime: 'image/png" onerror="alert(1)',
        size: 20,
        inline: false,
        cid: null,
      }],
    };
    render(MessageView);

    expect(screen.queryByRole("button", { name: "View photo.png" })).toBeNull();
    expect(screen.getByRole("button", { name: "Open photo.png" })).toBeInTheDocument();
  });

  it("defers sanitizing a large message until after the first paint", async () => {
    vi.useFakeTimers();
    const big = `<p>${"x".repeat(210 * 1024)}</p>`;
    mocks.app.value.selectedEnvelope = message.envelope;
    mocks.app.value.message = { ...message, html: big };
    render(MessageView);
    expect(screen.getByText("Rendering…")).toBeInTheDocument();
    await vi.runAllTimersAsync();
    expect(screen.queryByText("Rendering…")).not.toBeInTheDocument();
  });
});

describe("MessageView full-app reader", () => {
  it("Escape returns to the message list and keeps the selected row", async () => {
    mocks.clearMessageView.mockClear();
    mocks.closeFullAppReader.mockClear();
    mocks.app.value.listCollapsed = true;
    render(MessageView);
    await fireEvent.keyDown(window, { key: "Escape" });
    expect(mocks.closeFullAppReader).toHaveBeenCalled();
    // The reader closes over the list; the row must stay selected.
    expect(mocks.clearMessageView).not.toHaveBeenCalled();
  });
});
