import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./api", () => ({
  api: {
    getCachedMessage: vi.fn(),
    getMessage: vi.fn(),
    storeFlags: vi.fn(),
    storeFlagsBatch: vi.fn().mockResolvedValue(undefined),
    markFolderRead: vi.fn().mockResolvedValue(0),
    listFolders: vi.fn().mockResolvedValue([]),
    searchPage: vi.fn().mockResolvedValue([]),
    searchCount: vi.fn().mockResolvedValue(0),
    prefetchDisplay: vi.fn().mockResolvedValue(undefined),
  },
  onSyncEvent: vi.fn().mockResolvedValue(() => {}),
}));

import { api } from "./api";
import { app, applyFontScale, applyInterfaceScale, markFolderAsRead, selectEnvelope, setPreferences, setSelectedFlag } from "./stores.svelte";
import type { MessageDto } from "./api";
import type { Envelope, Mailbox } from "./types";

const cached = vi.mocked(api.getCachedMessage);
const storeFlags = vi.mocked(api.storeFlags);

// jsdom may not provide localStorage in every environment (see
// MessageView.test.ts for the same pattern).
function stubLocalStorage() {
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
}

function envelope(id: string, flags: string[] = [], serverUid = 1): Envelope {
  return {
    id,
    mailboxId: "folder-1",
    subject: id,
    from: [],
    to: [],
    date: null,
    receivedAt: null,
    flags,
    keywords: [],
    hasAttachment: false,
    size: 10,
    serverUid,
    messageId: `<${id}@example.org>`,
    threadId: `<${id}@example.org>`,
    sources: [{ mailboxId: "folder-1", serverUid }],
  } as unknown as Envelope;
}

function message(id: string, flags: string[] = []): MessageDto {
  return {
    envelope: envelope(id, flags),
    text: "body",
    html: null,
    headers: {
      cc: [],
      replyTo: [],
      sender: [],
      messageId: null,
      inReplyTo: [],
      references: [],
      listUnsubscribe: [],
      authenticationResults: null,
    },
    attachments: [],
    parts: [],
    parseWarnings: [],
  } as unknown as MessageDto;
}

/** Cached body for a row the user has not read yet. */
function withoutSeen(id: string): MessageDto {
  return message(id, []);
}

describe("delayed mark as read", () => {
  beforeEach(() => {
    stubLocalStorage();
    vi.useFakeTimers();
    vi.clearAllMocks();
    app.value.accounts = [
      { id: "account-1", dbId: "db-1", name: "Work", email: "me@example.org", hasImap: true, hasSmtp: true },
    ] as never;
    app.value.selectedFolderId = "folder-1";
    app.value.envelopes = [envelope("row-1")];
    app.value.selectedEnvelope = null;
    app.value.message = null;
    app.value.markReadDelay = 0;
    app.value.unreadOnly = false;
    cached.mockReset().mockImplementation(async (folderId: string, serverUid: number) =>
      message("row-1"),
    );
    storeFlags.mockReset().mockResolvedValue(undefined);
  });

  it("instant_marks_seen_immediately", async () => {
    app.value.markReadDelay = 0;
    await selectEnvelope(envelope("row-1"));
    // The mark-read chore runs after the paint boundary, not during the click.
    await vi.advanceTimersByTimeAsync(0);

    expect(storeFlags).toHaveBeenCalledTimes(1);
    expect(app.value.envelopes[0].flags).toContain("Seen");
  });

  it("marks read after the open, not inside the click handler", async () => {
    vi.useFakeTimers();
    cached.mockResolvedValue(withoutSeen("row-1"));
    const order: string[] = [];
    setTimeout(() => order.push("paint-boundary"), 0);
    storeFlags.mockImplementation(async () => { order.push("storeFlags"); });
    const pending = selectEnvelope(envelope("row-1"));
    await vi.runAllTimersAsync();
    await pending;
    expect(order).toEqual(["paint-boundary", "storeFlags"]);
  });

  it("coalesces folder refreshes after opening messages", async () => {
    vi.useFakeTimers();
    // Each cached body must belong to the row being opened; a body for the
    // wrong id would short-circuit the open before the mark-read block.
    cached.mockImplementation(async (_folderId: string, serverUid: number) =>
      withoutSeen(serverUid === 2 ? "row-2" : "row-1"),
    );
    await selectEnvelope(envelope("row-1", [], 1));
    await vi.advanceTimersByTimeAsync(0);
    // Letting the first mark run proves both opens reach the refresh request;
    // otherwise the guard in markSeen would skip the first one and a single
    // listFolders call would prove nothing about coalescing.
    expect(storeFlags).toHaveBeenCalledTimes(1);
    await selectEnvelope(envelope("row-2", [], 2));
    await vi.advanceTimersByTimeAsync(0);
    expect(storeFlags).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(100);
    expect(vi.mocked(api.listFolders)).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it("unread_only_drops_the_previous_row_after_opening_another", async () => {
    app.value.unreadOnly = true;
    app.value.envelopes = [envelope("row-1"), envelope("row-2", [], 2)];
    cached.mockImplementation(async (_folderId: string, serverUid: number) =>
      withoutSeen(serverUid === 2 ? "row-2" : "row-1"),
    );
    await selectEnvelope(envelope("row-1"));
    await vi.advanceTimersByTimeAsync(0);
    await selectEnvelope(envelope("row-2", [], 2));
    await vi.advanceTimersByTimeAsync(0);
    expect(app.value.envelopes.map((item) => item.id)).toEqual(["row-2"]);
  });

  it("delayed_waits_before_marking", async () => {
    app.value.markReadDelay = 3;
    const openPromise = selectEnvelope(envelope("row-1"));
    await vi.advanceTimersByTimeAsync(0);
    await openPromise;

    expect(app.value.messageLoading).toBe(false);
    expect(storeFlags).not.toHaveBeenCalled();
    expect(app.value.envelopes[0].flags).not.toContain("Seen");

    await vi.advanceTimersByTimeAsync(3_000);

    expect(storeFlags).toHaveBeenCalledTimes(1);
    expect(app.value.envelopes[0].flags).toContain("Seen");
  });

  it("delayed_cancelled_when_selection_moves", async () => {
    app.value.markReadDelay = 3;
    // The coalesced folder refresh now runs during the long advance; keep the
    // selected folder alive so it reconciles instead of emptying the page.
    app.value.folders = [{
      id: "folder-1",
      accountId: "db-1",
      name: "INBOX",
      role: "Inbox",
      subscribed: true,
      total: 1,
      unread: 1,
      sourceIds: ["folder-1"],
    }] as never;
    vi.mocked(api.listFolders).mockResolvedValue(app.value.folders);
    const first = selectEnvelope(envelope("row-1"));
    await vi.advanceTimersByTimeAsync(0);
    await first;

    // Moving to another row cancels the pending flip for row-1; row-2's own
    // delayed mark is legitimate.
    await selectEnvelope(envelope("row-2"));
    await vi.advanceTimersByTimeAsync(10_000);

    expect(app.value.envelopes.find((item) => item.id === "row-1")!.flags).not.toContain("Seen");
  });

  it("never_never_marks", async () => {
    app.value.markReadDelay = -1;
    await selectEnvelope(envelope("row-1"));
    await vi.advanceTimersByTimeAsync(60_000);

    expect(storeFlags).not.toHaveBeenCalled();
    expect(app.value.envelopes[0].flags).not.toContain("Seen");
  });

  it("explicit_unread_cancels_pending_mark_read", async () => {
    app.value.markReadDelay = 3;
    app.value.selectedMessageIds = ["row-1"];
    await selectEnvelope(envelope("row-1"));
    await vi.advanceTimersByTimeAsync(0);
    await setSelectedFlag("Seen", false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(app.value.envelopes[0].flags).not.toContain("Seen");
  });
});

describe("folder mark read", () => {
  const inbox: Mailbox = {
    id: "folder-1",
    accountId: "db-1",
    name: "INBOX",
    role: "Inbox",
    subscribed: true,
    total: 2,
    unread: 2,
    sourceIds: ["folder-1"],
  };
  const markFolderRead = vi.mocked(api.markFolderRead);

  beforeEach(() => {
    vi.useRealTimers();
    stubLocalStorage();
    vi.clearAllMocks();
    markFolderRead.mockResolvedValue(2);
    vi.mocked(api.listFolders).mockResolvedValue([{ ...inbox, unread: 0 }]);
    app.value.selectedFolderId = "folder-1";
    app.value.unifiedInbox = false;
    app.value.searchQuery = "";
    app.value.unreadOnly = false;
    app.value.folders = [inbox];
    app.value.envelopes = [envelope("row-1"), envelope("row-2")];
    app.value.selectedMessageIds = [];
    app.value.selectedEnvelope = null;
    app.value.message = null;
  });

  it("unread_only_drops_rows_after_marking_the_folder_read", async () => {
    app.value.unreadOnly = true;

    await markFolderAsRead(inbox);

    expect(markFolderRead).toHaveBeenCalledWith("folder-1");
    expect(app.value.envelopes).toHaveLength(0);
    expect(app.value.folders[0]?.unread).toBe(0);
  });

  it("failed mark read reloads the active search", async () => {
    markFolderRead.mockRejectedValueOnce(new Error("busy"));
    app.value.searchQuery = "hello";
    vi.mocked(api.searchPage).mockResolvedValue([]);
    vi.mocked(api.searchCount).mockResolvedValue(0);

    await markFolderAsRead(inbox);

    expect(markFolderRead).toHaveBeenCalledWith("folder-1");
    expect(api.searchPage).toHaveBeenCalled();
  });
});

describe("message zoom", () => {
  beforeEach(() => {
    stubLocalStorage();
    vi.clearAllMocks();
    app.value.messageZoom = 100;
  });

  it("zoom_clamps_to_bounds", () => {
    setPreferences({ messageZoom: 999 });
    expect(app.value.messageZoom).toBe(300);
    setPreferences({ messageZoom: 1 });
    expect(app.value.messageZoom).toBe(50);
  });

  it("zoom_steps", () => {
    setPreferences({ messageZoom: 100 });
    app.value.messageZoom = Math.min(300, app.value.messageZoom + 10);
    expect(app.value.messageZoom).toBe(110);
  });
});

describe("font scale", () => {
  beforeEach(() => {
    stubLocalStorage();
    vi.clearAllMocks();
    app.value.fontScale = 100;
  });

  it("font_scale_clamps_to_bounds", () => {
    setPreferences({ fontScale: 999 });
    expect(app.value.fontScale).toBe(150);
    setPreferences({ fontScale: 10 });
    expect(app.value.fontScale).toBe(85);
  });

  it("font_scale_persists_with_preferences", () => {
    setPreferences({ fontScale: 125 });
    const saved = JSON.parse(localStorage.getItem("origami-preferences") ?? "{}");
    expect(saved.fontScale).toBe(125);
  });

  it("apply_font_scale_sets_the_root_multiplier", () => {
    applyFontScale(125);
    expect(document.documentElement.style.getPropertyValue("--ui-font-scale")).toBe("1.25");
    applyFontScale(60);
    expect(document.documentElement.style.getPropertyValue("--ui-font-scale")).toBe("0.85");
  });
});

describe("interface scale", () => {
  beforeEach(() => {
    stubLocalStorage();
    vi.clearAllMocks();
    app.value.interfaceScale = 110;
  });

  it("interface_scale_clamps_to_bounds", () => {
    setPreferences({ interfaceScale: 999 });
    expect(app.value.interfaceScale).toBe(140);
    setPreferences({ interfaceScale: 10 });
    expect(app.value.interfaceScale).toBe(90);
  });

  it("interface_scale_persists_with_preferences", () => {
    setPreferences({ interfaceScale: 120 });
    const saved = JSON.parse(localStorage.getItem("origami-preferences") ?? "{}");
    expect(saved.interfaceScale).toBe(120);
  });

  it("apply_interface_scale_sets_the_root_multiplier", () => {
    applyInterfaceScale(120);
    expect(document.documentElement.style.getPropertyValue("--ui-scale")).toBe("1.2");
    applyInterfaceScale(60);
    expect(document.documentElement.style.getPropertyValue("--ui-scale")).toBe("0.9");
  });
});

describe("send delay", () => {
  beforeEach(() => {
    stubLocalStorage();
    app.value.sendDelay = 5;
  });

  it("send_delay_accepts_known_windows", () => {
    setPreferences({ sendDelay: 20 });
    expect(app.value.sendDelay).toBe(20);
    setPreferences({ sendDelay: 0 });
    expect(app.value.sendDelay).toBe(0);
  });

  it("send_delay_falls_back_for_unknown_values", () => {
    setPreferences({ sendDelay: 7 });
    expect(app.value.sendDelay).toBe(5);
  });

  it("send_delay_persists", () => {
    setPreferences({ sendDelay: 30 });
    const saved = JSON.parse(localStorage.getItem("origami-preferences") ?? "{}");
    expect(saved.sendDelay).toBe(30);
  });
});
