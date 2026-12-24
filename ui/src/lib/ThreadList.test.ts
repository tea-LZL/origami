import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const app = {
    value: {
      density: "comfortable",
      fontScale: 100,
      interfaceScale: 100,
      layout: "three-pane",
      searchQuery: "",
      searchTotal: null as number | null,
      unifiedInbox: false,
      folders: [] as Array<{
        id: string;
        accountId: string;
        name: string;
        role: string;
        total: number;
        unread: number;
        sourceIds: string[];
      }>,
      selectedFolderId: null as string | null,
      selectedMessageIds: [] as string[],
      envelopes: [] as unknown[],
      envelopesLoading: false,
      envelopesLoadingMore: false,
      incomingPulseIds: [] as string[],
      searching: false,
      savedSearches: [] as unknown[],
      selectedEnvelope: null as unknown,
      unreadOnly: false,
      theme: "system" as const,
      selectingAll: false,
      activeComposerId: null,
    },
  };
  return {
    app,
    getThreadCounts: () => {
      const counts = new Map<string, number>();
      for (
        const item of app.value.envelopes as Array<{
          id?: string;
          threadId?: string;
          subject?: string;
          messageId?: string;
        }>
      ) {
        const key = item.threadId
          || (item.subject ?? "").trim().toLowerCase()
          || item.messageId
          || item.id
          || "";
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      return counts;
    },
    clearMessageSelection: vi.fn(),
  clearIncomingPulse: vi.fn(),
  deleteSelectedPermanently: vi.fn(),
  emptyTrash: vi.fn(),
  loadMoreEnvelopes: vi.fn(),
  markFolderAsRead: vi.fn(),
  moveSelectedToFolder: vi.fn(),
  moveSelectedToRole: vi.fn(),
  selectAllMessages: vi.fn(),
  selectEnvelope: vi.fn(),
  selectEnvelopeExclusive: vi.fn(),
  searchMessages: vi.fn(),
  saveCurrentSearch: vi.fn(),
  removeSavedSearch: vi.fn(),
  openEnvelopeFullApp: vi.fn(),
  setSelectedFlag: vi.fn(),
  setEnvelopeFlag: vi.fn(),
  moveEnvelopeToRole: vi.fn(),
  setSelectedKeyword: vi.fn(),
  toggleEnvelopeSelection: vi.fn(),
  recordFolderScroll: vi.fn(),
  restoredFolderScroll: vi.fn(() => null),
  setUnreadOnly: vi.fn(),
  syncNow: vi.fn(),
  prefetcher: {
    hover: vi.fn(),
    focusMove: vi.fn(),
    viewport: vi.fn(),
    cancel: vi.fn(),
  },
  };
});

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
      "mark-read": "Shift+I",
      "mark-unread": "Shift+U",
    }[id] ?? null),
}));

import ThreadList from "./ThreadList.svelte";

describe("ThreadList", () => {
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
      density: "comfortable",
      fontScale: 100,
      interfaceScale: 100,
      layout: "three-pane",
      searchQuery: "",
      searchTotal: null as number | null,
      unifiedInbox: false,
      folders: [],
      selectedFolderId: null,
      selectedMessageIds: [],
      envelopes: [],
      envelopesLoading: false,
      envelopesLoadingMore: false,
      incomingPulseIds: [],
      searching: false,
      savedSearches: [],
      selectedEnvelope: null,
      unreadOnly: false,
      theme: "system",
      selectingAll: false,
      activeComposerId: null,
    };
    mocks.setUnreadOnly = vi.fn();
  });

  it("toggles unread-only and reports pressed state", async () => {
    mocks.setUnreadOnly = vi.fn(async (value: boolean) => {
      mocks.app.value.unreadOnly = value;
    });
    render(ThreadList);
    const toggle = screen.getByRole("button", { name: "Unread" });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    await fireEvent.click(toggle);
    expect(mocks.setUnreadOnly).toHaveBeenCalledWith(true);
  });

  it("uses unread empty copy and folder unread count when filtering", () => {
    mocks.app.value.unreadOnly = true;
    mocks.app.value.envelopes = [];
    mocks.app.value.selectedFolderId = "inbox";
    mocks.app.value.folders = [{
      id: "inbox", accountId: "a", name: "INBOX", role: "Inbox",
      total: 12, unread: 3, sourceIds: [],
    }];
    const { container } = render(ThreadList);
    const empty = container.querySelector(".list-body > .empty");
    expect(empty).toBeTruthy();
    expect(empty).toContainElement(screen.getByText("No unread messages"));
    expect(empty?.querySelector(".origami-artwork.empty-art")).toBeTruthy();
    expect(screen.getByText("3")).toBeInTheDocument();
  });

  it("shows unread pip and screen-reader label for unread rows", () => {
    mocks.app.value.envelopes = [
      {
        id: "unread-1",
        mailboxId: "inbox",
        subject: "Unread subject",
        from: [{ name: "Alice", addr: "alice@example.org" }],
        to: [],
        date: null,
        flags: [],
        hasAttachment: false,
        size: 10,
        serverUid: 1,
        messageId: "unread@example.org",
        threadId: "thread-unread",
        keywords: [],
        sources: [{ mailboxId: "inbox", serverUid: 1 }],
      },
      {
        id: "read-1",
        mailboxId: "inbox",
        subject: "Read subject",
        from: [{ name: "Bob", addr: "bob@example.org" }],
        to: [],
        date: null,
        flags: ["Seen"],
        hasAttachment: false,
        size: 10,
        serverUid: 2,
        messageId: "read@example.org",
        threadId: "thread-read",
        keywords: [],
        sources: [{ mailboxId: "inbox", serverUid: 2 }],
      },
    ];
    render(ThreadList);
    const unreadLabel = document.querySelector(".row-content.unread .sr-only");
    expect(unreadLabel).toHaveTextContent("Unread");
    expect(document.querySelector(".unread-pip")).toBeTruthy();
    expect(document.querySelectorAll(".unread-pip")).toHaveLength(1);
  });

  it("pulses only the arriving row and clears it on animationend", async () => {
    const base = {
      mailboxId: "inbox",
      from: [{ name: "Alice", addr: "alice@example.org" }],
      to: [],
      date: null,
      flags: [],
      hasAttachment: false,
      size: 10,
      keywords: [],
    };
    const arrived = {
      ...base,
      id: "arrived-1",
      subject: "Arrived",
      serverUid: 1,
      messageId: "arrived@example.org",
      threadId: "thread-arrived",
      sources: [{ mailboxId: "inbox", serverUid: 1 }],
    };
    const other = {
      ...base,
      id: "other-1",
      subject: "Other",
      serverUid: 2,
      messageId: "other@example.org",
      threadId: "thread-other",
      sources: [{ mailboxId: "inbox", serverUid: 2 }],
    };
    mocks.app.value.envelopes = [arrived, other];
    // "not-visible" is outside the virtual window: it must not decorate any
    // rendered row, recycled or otherwise.
    mocks.app.value.incomingPulseIds = ["arrived-1", "not-visible"];
    mocks.clearIncomingPulse.mockClear();
    render(ThreadList);

    const rows = screen.getAllByRole("option");
    expect(rows[0]).toHaveClass("pulse");
    expect(rows[1]).not.toHaveClass("pulse");

    await fireEvent.animationEnd(rows[0]);
    expect(mocks.clearIncomingPulse).toHaveBeenCalledWith("arrived-1");
  });

  it("opens quick actions on right click and marks the row read", async () => {
    const message = {
      id: "menu-1",
      mailboxId: "inbox",
      subject: "Context target",
      from: [{ name: "Alice", addr: "alice@example.org" }],
      to: [],
      date: null,
      flags: [],
      hasAttachment: false,
      size: 10,
      serverUid: 1,
      messageId: "menu@example.org",
      threadId: "thread-menu",
      keywords: [],
      sources: [{ mailboxId: "inbox", serverUid: 1 }],
    };
    mocks.app.value.envelopes = [message];
    render(ThreadList);

    await fireEvent.contextMenu(screen.getByRole("option"), {
      clientX: 40,
      clientY: 60,
    });
    expect(await screen.findByRole("menu", { name: "Message actions" })).toBeInTheDocument();

    await fireEvent.click(screen.getByRole("menuitem", { name: "Mark as read" }));
    expect(mocks.setEnvelopeFlag).toHaveBeenCalledWith(message, "Seen", true);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });

  it("applies a move to the selection when the row is selected", async () => {
    const first = {
      id: "menu-a",
      mailboxId: "inbox",
      subject: "First",
      from: [{ name: "Alice", addr: "alice@example.org" }],
      to: [],
      date: null,
      flags: [],
      hasAttachment: false,
      size: 10,
      serverUid: 1,
      messageId: "a@example.org",
      threadId: "thread-a",
      keywords: [],
      sources: [{ mailboxId: "inbox", serverUid: 1 }],
    };
    const second = { ...first, id: "menu-b", serverUid: 2, messageId: "b@example.org" };
    mocks.app.value.envelopes = [first, second];
    mocks.app.value.selectedMessageIds = [first.id, second.id];
    render(ThreadList);

    await fireEvent.contextMenu(screen.getByRole("option", { name: /First/ }), {
      clientX: 40,
      clientY: 60,
    });
    expect(
      await screen.findByRole("menu", { name: "2 message actions" }),
    ).toBeInTheDocument();

    await fireEvent.click(screen.getByRole("menuitem", { name: "Archive" }));
    expect(mocks.moveSelectedToRole).toHaveBeenCalledWith("Archive");
  });

  it("row_height_follows_the_font_scale", () => {
    mocks.app.value.density = "compact";
    mocks.app.value.fontScale = 150;
    mocks.app.value.interfaceScale = 100;
    mocks.app.value.envelopes = [
      {
        id: "scaled-1",
        mailboxId: "inbox",
        subject: "Scaled subject",
        from: [{ name: "Alice", addr: "alice@example.org" }],
        to: [],
        date: null,
        flags: [],
        hasAttachment: false,
        size: 10,
        serverUid: 1,
        messageId: "scaled@example.org",
        threadId: "thread-scaled",
        keywords: [],
        sources: [{ mailboxId: "inbox", serverUid: 1 }],
      },
    ];
    render(ThreadList);
    const row = document.querySelector(".row") as HTMLElement | null;
    expect(row?.style.height).toBe("84px");
  });

  it("row_height_follows_the_interface_scale", () => {
    mocks.app.value.density = "comfortable";
    mocks.app.value.fontScale = 100;
    mocks.app.value.interfaceScale = 140;
    mocks.app.value.envelopes = [
      {
        id: "scaled-1",
        mailboxId: "inbox",
        subject: "Scaled subject",
        from: [{ name: "Alice", addr: "alice@example.org" }],
        to: [],
        date: null,
        flags: [],
        hasAttachment: false,
        size: 10,
        serverUid: 1,
        messageId: "scaled@example.org",
        threadId: "thread-scaled",
        keywords: [],
        sources: [{ mailboxId: "inbox", serverUid: 1 }],
      },
    ];
    render(ThreadList);
    const row = document.querySelector(".row") as HTMLElement | null;
    expect(row?.style.height).toBe("90px");
  });

  it("row_height_stacks_font_and_interface_scale", () => {
    mocks.app.value.density = "compact";
    mocks.app.value.fontScale = 150;
    mocks.app.value.interfaceScale = 140;
    mocks.app.value.envelopes = [
      {
        id: "scaled-1",
        mailboxId: "inbox",
        subject: "Scaled subject",
        from: [{ name: "Alice", addr: "alice@example.org" }],
        to: [],
        date: null,
        flags: [],
        hasAttachment: false,
        size: 10,
        serverUid: 1,
        messageId: "scaled@example.org",
        threadId: "thread-scaled",
        keywords: [],
        sources: [{ mailboxId: "inbox", serverUid: 1 }],
      },
    ];
    render(ThreadList);
    const row = document.querySelector(".row") as HTMLElement | null;
    expect(row?.style.height).toBe("118px");
  });

  it("row affordances toggle selection and expand threads without opening", async () => {
    const shared = {
      mailboxId: "inbox",
      subject: "Threaded subject",
      from: [{ name: "Alice", addr: "alice@example.org" }],
      to: [],
      date: null,
      hasAttachment: false,
      size: 10,
      keywords: [],
      threadId: "thread-shared",
    };
    mocks.app.value.envelopes = [
      { ...shared, id: "thread-1", flags: [], serverUid: 1, messageId: "t1@example.org", sources: [{ mailboxId: "inbox", serverUid: 1 }] },
      { ...shared, id: "thread-2", flags: ["Seen"], serverUid: 2, messageId: "t2@example.org", sources: [{ mailboxId: "inbox", serverUid: 2 }] },
    ];
    render(ThreadList);

    expect(document.querySelectorAll(".row")).toHaveLength(1);
    expect(document.querySelector(".thread-count")).toHaveTextContent("+2");
    await fireEvent.click(document.querySelector(".thread-count")!);
    expect(document.querySelectorAll(".row")).toHaveLength(2);
    expect(document.querySelector(".thread-count")).toHaveTextContent("−2");
    expect(mocks.selectEnvelopeExclusive).not.toHaveBeenCalled();

    await fireEvent.click(document.querySelector(".select-control")!);
    expect(mocks.toggleEnvelopeSelection).toHaveBeenCalled();
    expect(mocks.selectEnvelopeExclusive).not.toHaveBeenCalled();
  });

  it("double click opens the message in the full-app reader", async () => {
    mocks.openEnvelopeFullApp.mockClear();
    mocks.selectEnvelopeExclusive.mockClear();
    mocks.toggleEnvelopeSelection.mockClear();
    mocks.app.value.envelopes = [
      {
        id: "open-1",
        mailboxId: "inbox",
        subject: "Open me",
        from: [{ name: "Alice", addr: "alice@example.org" }],
        to: [],
        date: null,
        flags: [],
        hasAttachment: false,
        size: 10,
        serverUid: 1,
        messageId: "open@example.org",
        threadId: "thread-open",
        keywords: [],
        sources: [{ mailboxId: "inbox", serverUid: 1 }],
      },
    ];
    mocks.app.value.selectedEnvelope = null;
    render(ThreadList);
    await fireEvent.dblClick(document.querySelector(".row")!);
    expect(mocks.openEnvelopeFullApp).toHaveBeenCalled();
  });

  it("Enter opens the focused message in the full-app reader", async () => {
    mocks.openEnvelopeFullApp.mockClear();
    mocks.selectEnvelopeExclusive.mockClear();
    mocks.app.value.envelopes = [
      {
        id: "open-enter",
        mailboxId: "inbox",
        subject: "Enter me",
        from: [],
        to: [],
        date: null,
        flags: [],
        hasAttachment: false,
        size: 10,
        serverUid: 3,
        messageId: "enter@example.org",
        threadId: "thread-enter",
        keywords: [],
        sources: [{ mailboxId: "inbox", serverUid: 3 }],
      },
    ];
    render(ThreadList);
    await fireEvent.keyDown(document.querySelector(".row")!, { key: "Enter" });
    expect(mocks.openEnvelopeFullApp).toHaveBeenCalled();
  });

  it("double click on the selection affordance does not open the reader", async () => {
    mocks.openEnvelopeFullApp.mockClear();
    mocks.selectEnvelopeExclusive.mockClear();
    mocks.toggleEnvelopeSelection.mockClear();
    mocks.app.value.envelopes = [
      {
        id: "open-2",
        mailboxId: "inbox",
        subject: "Checkbox",
        from: [],
        to: [],
        date: null,
        flags: [],
        hasAttachment: false,
        size: 10,
        serverUid: 2,
        messageId: "open2@example.org",
        threadId: "thread-open2",
        keywords: [],
        sources: [{ mailboxId: "inbox", serverUid: 2 }],
      },
    ];
    render(ThreadList);
    await fireEvent.dblClick(document.querySelector(".select-control")!);
    expect(mocks.openEnvelopeFullApp).not.toHaveBeenCalled();
    expect(mocks.selectEnvelopeExclusive).not.toHaveBeenCalled();
  });

  it("t toggles the selected conversation from the keyboard", async () => {
    const shared = {
      mailboxId: "inbox",
      subject: "Threaded subject",
      from: [],
      to: [],
      date: null,
      hasAttachment: false,
      size: 10,
      keywords: [],
      threadId: "thread-shared",
    };
    mocks.app.value.envelopes = [
      { ...shared, id: "thread-1", flags: [], serverUid: 1, messageId: "t1@example.org", sources: [{ mailboxId: "inbox", serverUid: 1 }] },
      { ...shared, id: "thread-2", flags: ["Seen"], serverUid: 2, messageId: "t2@example.org", sources: [{ mailboxId: "inbox", serverUid: 2 }] },
    ];
    mocks.app.value.selectedEnvelope = mocks.app.value.envelopes[0];
    render(ThreadList);

    await fireEvent.keyDown(document.querySelector(".row")!, { key: "t" });
    expect(document.querySelectorAll(".row")).toHaveLength(2);
  });

  it("s flags once and ignores held or shifted presses", async () => {
    mocks.setEnvelopeFlag.mockClear();
    mocks.app.value.envelopes = [
      {
        id: "flag-1",
        mailboxId: "inbox",
        subject: "Flag me",
        from: [],
        to: [],
        date: null,
        flags: [],
        hasAttachment: false,
        size: 10,
        serverUid: 1,
        messageId: "flag@example.org",
        threadId: "thread-flag",
        keywords: [],
        sources: [{ mailboxId: "inbox", serverUid: 1 }],
      },
    ];
    render(ThreadList);
    const row = document.querySelector(".row")!;

    await fireEvent.keyDown(row, { key: "s" });
    expect(mocks.setEnvelopeFlag).toHaveBeenCalledTimes(1);

    mocks.setEnvelopeFlag.mockClear();
    await fireEvent.keyDown(row, { key: "s", repeat: true });
    await fireEvent.keyDown(row, { key: "S", shiftKey: true });
    expect(mocks.setEnvelopeFlag).not.toHaveBeenCalled();
  });

  it("shows row dates in local time", () => {
    mocks.app.value.envelopes = [
      {
        id: "unread-1",
        mailboxId: "inbox",
        subject: "Unread subject",
        from: [{ name: "Alice", addr: "alice@example.org" }],
        to: [],
        date: "Fri, 18 Sep 2026 09:52:41 +0000 (UTC)",
        flags: [],
        hasAttachment: false,
        size: 10,
        serverUid: 1,
        messageId: "unread@example.org",
        threadId: "thread-unread",
        keywords: [],
        sources: [{ mailboxId: "inbox", serverUid: 1 }],
      },
    ];
    render(ThreadList);
    const expected = new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
    }).format(new Date("2026-09-18T09:52:41.000Z"));
    expect(document.querySelector(".date")).toHaveTextContent(expected);
    expect(document.querySelector(".date")?.textContent).not.toMatch(/UTC|\+0000/);
  });

  it("labels_search_context_and_total", () => {
    mocks.app.value = {
      ...mocks.app.value,
      searchQuery: "invoice",
      searchTotal: 42,
      envelopes: [
        { id: "e1", mailboxId: "folder-1", subject: "invoice from acme", from: [], to: [], date: null, flags: [], keywords: [], hasAttachment: false, size: 1, serverUid: 1, messageId: "<1@x>", threadId: "<1@x>", sources: [] },
        { id: "e2", mailboxId: "folder-1", subject: "invoice from glob", from: [], to: [], date: null, flags: [], keywords: [], hasAttachment: false, size: 1, serverUid: 2, messageId: "<2@x>", threadId: "<2@x>", sources: [] },
      ],
    };
    render(ThreadList);

    expect(screen.getByText("Search")).toBeInTheDocument();
    expect(screen.getByText("\u201cinvoice\u201d")).toBeInTheDocument();
    expect(screen.getByText("42")).toBeInTheDocument();
  });

  it("falls_back_to_loaded_count_without_total", () => {
    mocks.app.value = {
      ...mocks.app.value,
      searchQuery: "invoice",
      searchTotal: null,
      envelopes: [
        { id: "e1", mailboxId: "folder-1", subject: "invoice", from: [], to: [], date: null, flags: [], keywords: [], hasAttachment: false, size: 1, serverUid: 1, messageId: "<1@x>", threadId: "<1@x>", sources: [] },
      ],
    };
    render(ThreadList);

    expect(screen.getByText("1")).toBeInTheDocument();
  });
});
