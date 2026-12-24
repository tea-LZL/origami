import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./api", () => ({
  api: {
    getCachedMessage: vi.fn(),
    getMessage: vi.fn(),
    getMessageAny: vi.fn(),
    storeFlags: vi.fn().mockResolvedValue(undefined),
    storeFlagsBatch: vi.fn().mockResolvedValue(undefined),
    storeKeywordsBatch: vi.fn().mockResolvedValue(undefined),
    listFolders: vi.fn().mockResolvedValue([]),
    listEnvelopes: vi.fn().mockResolvedValue([]),
    listUnifiedInbox: vi.fn().mockResolvedValue([]),
    searchPage: vi.fn().mockResolvedValue([]),
    searchCount: vi.fn().mockResolvedValue(0),
    prefetchDisplay: vi.fn().mockResolvedValue(undefined),
    prefetchSelectedFolder: vi.fn().mockResolvedValue(undefined),
    moveMessages: vi.fn().mockResolvedValue(undefined),
    deleteMessages: vi.fn().mockResolvedValue(undefined),
    emptyTrash: vi.fn().mockResolvedValue(0),
    threadEnvelopes: vi.fn().mockResolvedValue([]),
  },
  onSyncEvent: vi.fn().mockResolvedValue(() => {}),
}));

import { api } from "./api";
import type { MessageDto } from "./api";
import {
  app,
  emptyTrash,
  moveEnvelopeToRole,
  refreshAfterRules,
  moveSelectedToRole,
  openEnvelopeFullApp,
  recordFolderScroll,
  restoredFolderScroll,
  selectEnvelopeExclusive,
  selectFolder,
  selectUnifiedInbox,
  setEnvelopeFlag,
  toggleList,
  toggleSidebar,
  undoLastMessageAction,
} from "./stores.svelte";
import type { Envelope, Mailbox } from "./types";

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

function env(id: string, flags: Envelope["flags"] = []): Envelope {
  return {
    id,
    mailboxId: "inbox",
    subject: id,
    from: [],
    to: [],
    date: null,
    receivedAt: null,
    flags,
    keywords: [],
    hasAttachment: false,
    size: 10,
    serverUid: id.length,
    messageId: `<${id}@example.org>`,
    threadId: `<${id}@example.org>`,
    sources: [{ mailboxId: "inbox", serverUid: id.length }],
  };
}

function folder(id: string, role: Mailbox["role"], extra: Partial<Mailbox> = {}): Mailbox {
  return {
    id,
    accountId: "db-1",
    name: id,
    role,
    subscribed: true,
    total: 0,
    unread: 0,
    sourceIds: [],
    ...extra,
  };
}

function message(id: string): MessageDto {
  return {
    envelope: env(id),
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
    verificationCode: null,
  };
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("auto-advance after destructive actions", () => {
  beforeEach(() => {
    stubLocalStorage();
    vi.useFakeTimers();
    vi.clearAllMocks();
    undoLastMessageAction();
    app.value.accounts = [
      { id: "account-1", dbId: "db-1", name: "Work", email: "me@example.org", hasImap: true, hasSmtp: true },
    ] as never;
    app.value.folders = [
      folder("inbox", "Inbox", { total: 3, unread: 3 }),
      folder("archive", "Archive"),
    ];
    app.value.selectedFolderId = "inbox";
    app.value.unifiedInbox = false;
    app.value.unreadOnly = false;
    app.value.searchQuery = "";
    app.value.markReadDelay = -1;
    app.value.hasMoreEnvelopes = false;
    app.value.envelopesLoading = false;
    app.value.envelopesLoadingMore = false;
    app.value.envelopePage = 1;
    app.value.message = null;
    app.value.selectedEnvelope = null;
    app.value.selectedMessageIds = [];
    app.value.selectionAnchorId = null;
    app.value.undoAction = null;
    vi.mocked(api.getMessageAny).mockImplementation(async (sources) =>
      message(sources[0]?.serverUid === env("page2").serverUid ? "page2" : "row"),
    );
    vi.mocked(api.listEnvelopes).mockResolvedValue([]);
    vi.mocked(api.listFolders).mockResolvedValue(app.value.folders);
    vi.mocked(api.moveMessages).mockResolvedValue(undefined);
  });

  afterEach(() => {
    undoLastMessageAction();
    vi.useRealTimers();
  });

  it("archive_selects_the_slot_next_remaining_row", async () => {
    app.value.envelopes = [env("a"), env("b"), env("c")];
    app.value.selectedEnvelope = env("a");
    app.value.selectedMessageIds = ["a"];
    app.value.hasMoreEnvelopes = false;
    await moveSelectedToRole("Archive");
    expect(app.value.envelopes.map((e) => e.id)).toEqual(["b", "c"]);
    expect(app.value.selectedEnvelope?.id).toBe("b");
    // Advancing opens the next row; bulk selection belongs to the checkboxes.
    expect(app.value.selectedMessageIds).toEqual([]);
  });

  it("archive_last_row_selects_previous", async () => {
    app.value.envelopes = [env("a"), env("b")];
    app.value.selectedEnvelope = env("b");
    app.value.selectedMessageIds = ["b"];
    await moveSelectedToRole("Archive");
    expect(app.value.envelopes.map((e) => e.id)).toEqual(["a"]);
    expect(app.value.selectedEnvelope?.id).toBe("a");
    expect(app.value.selectedMessageIds).toEqual([]);
  });

  it("archive_last_remaining_row_empties_the_pane", async () => {
    app.value.envelopes = [env("a")];
    app.value.selectedEnvelope = env("a");
    app.value.selectedMessageIds = ["a"];
    app.value.message = message("a");
    app.value.hasMoreEnvelopes = false;
    await moveSelectedToRole("Archive");
    expect(app.value.envelopes).toEqual([]);
    expect(app.value.selectedEnvelope).toBeNull();
    expect(app.value.message).toBeNull();
    expect(app.value.selectedMessageIds).toEqual([]);
  });

  it("unread_only_does_not_keep_the_archived_id", async () => {
    app.value.unreadOnly = true;
    app.value.envelopes = [env("a"), env("b")];
    app.value.selectedEnvelope = env("a");
    app.value.selectedMessageIds = ["a"];
    await moveSelectedToRole("Archive");
    expect(app.value.envelopes.map((e) => e.id)).toEqual(["b"]);
    expect(app.value.envelopes.some((e) => e.id === "a")).toBe(false);
  });

  it("keep_open_when_open_row_was_not_a_target", async () => {
    app.value.envelopes = [env("a"), env("b"), env("c")];
    app.value.selectedEnvelope = env("c");
    app.value.selectedMessageIds = ["a"];
    await moveSelectedToRole("Archive");
    expect(app.value.selectedEnvelope?.id).toBe("c");
    expect(app.value.selectedMessageIds).toEqual([]);
  });

  it("null_open_row_with_selected_ids_does_not_throw", async () => {
    app.value.envelopes = [env("a"), env("b")];
    app.value.selectedEnvelope = null;
    app.value.selectedMessageIds = ["a", "b"];
    await expect(moveSelectedToRole("Archive")).resolves.toBeUndefined();
    expect(app.value.envelopes).toEqual([]);
  });

  it("empty_page_load_more_selects_first_new_row", async () => {
    app.value.envelopes = [env("only")];
    app.value.selectedEnvelope = env("only");
    app.value.selectedMessageIds = ["only"];
    app.value.hasMoreEnvelopes = true;
    app.value.selectedFolderId = "inbox";
    vi.mocked(api.listEnvelopes).mockResolvedValue([env("page2")]);
    await moveSelectedToRole("Archive");
    await flush();
    expect(app.value.selectedEnvelope?.id).toBe("page2");
    expect(app.value.selectedMessageIds).toEqual([]);
  });

  it("undo_restores_envelopes_and_selection_and_drops_inflight_loadMore", async () => {
    app.value.envelopes = [env("only")];
    app.value.selectedEnvelope = env("only");
    app.value.selectedMessageIds = ["only"];
    app.value.hasMoreEnvelopes = true;
    app.value.selectedFolderId = "inbox";
    let resolvePage: (rows: Envelope[]) => void = () => {};
    vi.mocked(api.listEnvelopes).mockImplementation(
      () => new Promise((resolve) => { resolvePage = resolve; }),
    );
    await moveSelectedToRole("Archive");
    expect(app.value.envelopes).toEqual([]);
    undoLastMessageAction();
    expect(app.value.envelopes.map((e) => e.id)).toEqual(["only"]);
    expect(app.value.envelopesLoadingMore).toBe(false);
    resolvePage([env("page2")]);
    await flush();
    expect(app.value.envelopes.map((e) => e.id)).toEqual(["only"]);
    expect(app.value.selectedMessageIds).toEqual(["only"]);
  });

  it("opening_a_row_does_not_enter_bulk_selection", async () => {
    app.value.envelopes = [env("a"), env("b")];
    app.value.selectedMessageIds = [];
    await selectEnvelopeExclusive(app.value.envelopes[0]!);
    expect(app.value.selectedEnvelope?.id).toBe("a");
    expect(app.value.selectedMessageIds).toEqual([]);
  });

  it("open_message_actions_ignore_checked_rows", async () => {
    app.value.envelopes = [env("a"), env("b")];
    app.value.selectedEnvelope = app.value.envelopes[1]!;
    app.value.selectedMessageIds = ["a"];
    await moveEnvelopeToRole(app.value.selectedEnvelope, "Archive");
    expect(app.value.envelopes.map((e) => e.id)).toEqual(["a"]);
  });

  it("open_message_star_ignores_checked_rows", async () => {
    app.value.envelopes = [env("a"), env("b")];
    app.value.selectedEnvelope = app.value.envelopes[1]!;
    app.value.selectedMessageIds = ["a"];
    await setEnvelopeFlag(app.value.selectedEnvelope, "Flagged", true);
    expect(app.value.envelopes.find((e) => e.id === "a")?.flags).toEqual([]);
    expect(app.value.envelopes.find((e) => e.id === "b")?.flags).toContain("Flagged");
  });

  it("showing_the_list_from_the_full_app_reader_restores_the_saved_layout", () => {
    const saved = env("full-app");
    app.value.layout = "three-pane";
    app.value.sidebarCollapsed = false;
    app.value.listCollapsed = false;
    app.value.selectedEnvelope = saved;
    openEnvelopeFullApp(saved);
    expect(app.value.layout).toBe("reading");
    expect(app.value.sidebarCollapsed).toBe(true);
    expect(app.value.listCollapsed).toBe(true);
    const stored = JSON.parse(localStorage.getItem("origami-preferences") ?? "{}");
    expect(stored.layout).not.toBe("reading");

    toggleList();
    expect(app.value.layout).toBe("three-pane");
    expect(app.value.sidebarCollapsed).toBe(false);
    expect(app.value.listCollapsed).toBe(false);
    expect(app.value.selectedEnvelope?.id).toBe("full-app");
  });

  it("sidebar_and_list_collapse_independently", () => {
    app.value.sidebarCollapsed = false;
    app.value.listCollapsed = false;
    toggleSidebar();
    expect(app.value.sidebarCollapsed).toBe(true);
    toggleList();
    expect(app.value.listCollapsed).toBe(true);
    toggleSidebar();
    expect(app.value.sidebarCollapsed).toBe(false);
    expect(app.value.listCollapsed).toBe(true);
  });

  it("junk_move_marks_the_keyword_before_moving", async () => {
    app.value.folders = [folder("inbox", "Inbox"), folder("junk", "Junk")];
    app.value.envelopes = [env("a")];
    app.value.selectedEnvelope = app.value.envelopes[0]!;
    app.value.selectedMessageIds = ["a"];

    await moveSelectedToRole("Junk");
    await vi.advanceTimersByTimeAsync(6000);

    expect(api.storeKeywordsBatch).toHaveBeenCalledWith("inbox", [
      { serverUid: 1, flags: [], keywords: ["$Junk"] },
    ]);
    expect(api.moveMessages).toHaveBeenCalledWith("inbox", "junk", [1]);
    expect(vi.mocked(api.storeKeywordsBatch).mock.invocationCallOrder[0]!)
      .toBeLessThan(vi.mocked(api.moveMessages).mock.invocationCallOrder[0]!);
  });

  it("not_junk_marks_not_junk_and_moves_to_inbox", async () => {
    app.value.folders = [folder("inbox", "Inbox"), folder("junk", "Junk")];
    const junk = {
      ...env("a"),
      mailboxId: "junk",
      sources: [{ mailboxId: "junk", serverUid: 1 }],
      keywords: ["$Junk"],
    };
    app.value.envelopes = [junk];
    app.value.selectedEnvelope = junk;
    app.value.selectedMessageIds = ["a"];

    await moveSelectedToRole("Inbox");
    await vi.advanceTimersByTimeAsync(6000);

    expect(api.storeKeywordsBatch).toHaveBeenCalledWith("junk", [
      { serverUid: 1, flags: [], keywords: ["$NotJunk"] },
    ]);
    expect(api.moveMessages).toHaveBeenCalledWith("junk", "inbox", [1]);
    expect(vi.mocked(api.storeKeywordsBatch).mock.invocationCallOrder[0]!)
      .toBeLessThan(vi.mocked(api.moveMessages).mock.invocationCallOrder[0]!);
  });

  it("empty_trash_runs_only_after_the_undo_window", async () => {
    app.value.folders = [folder("inbox", "Inbox"), folder("trash", "Trash")];
    app.value.selectedFolderId = "trash";
    app.value.envelopes = [env("a"), env("b")];

    emptyTrash();
    expect(api.emptyTrash).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(6000);
    expect(api.emptyTrash).toHaveBeenCalledWith("trash");
  });

  it("empty_trash_failure_refreshes_folder_counts", async () => {
    app.value.folders = [folder("inbox", "Inbox"), folder("trash", "Trash")];
    app.value.selectedFolderId = "trash";
    app.value.envelopes = [env("a")];
    app.value.unifiedInbox = false;
    app.value.searchQuery = "";
    vi.mocked(api.emptyTrash).mockRejectedValueOnce(new Error("offline"));
    vi.mocked(api.listEnvelopes).mockResolvedValueOnce([]);
    vi.mocked(api.listFolders).mockResolvedValueOnce(app.value.folders);

    emptyTrash();
    await vi.advanceTimersByTimeAsync(6000);
    await vi.waitFor(() => expect(api.listFolders).toHaveBeenCalled());

    expect(api.emptyTrash).toHaveBeenCalledWith("trash");
  });

  it("refresh_after_rules_reloads_the_selected_folder", async () => {
    app.value.folders = [folder("inbox", "Inbox")];
    app.value.selectedFolderId = "inbox";
    app.value.unifiedInbox = false;
    app.value.searchQuery = "";
    vi.mocked(api.listFolders).mockResolvedValue(app.value.folders);
    vi.mocked(api.listEnvelopes).mockResolvedValue([]);

    await refreshAfterRules();

    expect(api.listFolders).toHaveBeenCalled();
    expect(api.listEnvelopes).toHaveBeenCalledWith("inbox", 1, 200, false);
  });

  it("unified_inbox_restores_its_recorded_scroll_baseline", async () => {
    app.value.unifiedInbox = true;
    app.value.selectedFolderId = null;
    app.value.listCollapsed = false;
    app.value.searchQuery = "";
    recordFolderScroll(120);

    // Switching away snapshots the unified view and resets the live baseline.
    await selectFolder("scroll-folder");
    // Coming back must restore the baseline from the unified cache, not 0.
    await selectUnifiedInbox();
    openEnvelopeFullApp(env("full-app"));

    expect(restoredFolderScroll()).toBe(120);
  });

  it("opening_the_reader_does_not_snapshot_when_the_list_is_already_hidden", () => {
    app.value.selectedFolderId = "snapshot-folder";
    app.value.unifiedInbox = false;
    app.value.searchQuery = "";
    app.value.listCollapsed = false;
    recordFolderScroll(50);
    // The first open legitimately snapshots the list (50) and hides it.
    openEnvelopeFullApp(env("reader-first"));
    // A different view holds the live baseline now, so a second snapshot would
    // store 0 over the cached 50.
    app.value.selectedFolderId = "other-folder";
    recordFolderScroll(0);
    app.value.selectedFolderId = "snapshot-folder";

    openEnvelopeFullApp(env("reader-again"));

    expect(restoredFolderScroll()).toBe(50);
  });

  it("opening_the_reader_does_not_snapshot_while_searching", () => {
    app.value.selectedFolderId = "search-folder";
    app.value.unifiedInbox = false;
    app.value.searchQuery = "";
    app.value.listCollapsed = false;
    recordFolderScroll(60);
    // Cache the folder view, then reopen the list and search in it.
    openEnvelopeFullApp(env("search-first"));
    app.value.listCollapsed = false;
    app.value.selectedFolderId = "other-folder";
    recordFolderScroll(0);
    app.value.selectedFolderId = "search-folder";
    app.value.searchQuery = "invoice";
    app.value.envelopes = [env("search-hit")];

    openEnvelopeFullApp(env("search-hit"));

    expect(restoredFolderScroll()).toBe(60);
    app.value.searchQuery = "";
  });

  it("search_scroll_does_not_overwrite_the_folder_snapshot", () => {
    app.value.selectedFolderId = "search-guard-folder";
    app.value.unifiedInbox = false;
    app.value.searchQuery = "";
    app.value.listCollapsed = false;
    recordFolderScroll(75);
    openEnvelopeFullApp(env("guard-first"));
    app.value.searchQuery = "invoice";
    recordFolderScroll(0);

    expect(restoredFolderScroll()).toBe(75);
    app.value.searchQuery = "";
  });

  it("folder_restores_scroll_and_selection_after_visiting_the_unified_inbox", async () => {
    const folderRows = [env("f1"), env("f2"), env("f3")];
    app.value.selectedFolderId = "return-folder";
    app.value.unifiedInbox = false;
    app.value.searchQuery = "";
    app.value.listCollapsed = false;
    app.value.envelopes = folderRows;
    app.value.selectedEnvelope = folderRows[1]!;
    app.value.selectedMessageIds = ["f2", "f3"];
    app.value.selectionAnchorId = "f2";
    vi.mocked(api.listEnvelopes).mockResolvedValue(folderRows);
    recordFolderScroll(240);

    await selectUnifiedInbox();
    expect(app.value.unifiedInbox).toBe(true);
    expect(app.value.selectedFolderId).toBeNull();

    // Switching back restores the snapshot taken when leaving the folder.
    await selectFolder("return-folder");
    expect(app.value.unifiedInbox).toBe(false);
    expect(app.value.selectedFolderId).toBe("return-folder");
    expect(app.value.envelopes.map((e) => e.id)).toEqual(["f1", "f2", "f3"]);
    expect(app.value.selectedEnvelope?.id).toBe("f2");
    expect(app.value.selectedMessageIds).toEqual(["f2", "f3"]);
    expect(app.value.selectionAnchorId).toBe("f2");
    expect(restoredFolderScroll()).toBe(240);
  });

  it("selecting_the_unified_inbox_again_keeps_the_current_list", async () => {
    app.value.unifiedInbox = true;
    app.value.selectedFolderId = null;
    app.value.searchQuery = "";
    const row = env("kept-row");
    app.value.envelopes = [row];
    app.value.selectedEnvelope = row;
    app.value.selectedMessageIds = ["kept-row"];
    recordFolderScroll(90);

    await selectUnifiedInbox();

    expect(api.listUnifiedInbox).not.toHaveBeenCalled();
    expect(app.value.envelopes).toEqual([row]);
    expect(app.value.selectedEnvelope?.id).toBe("kept-row");
    expect(app.value.selectedMessageIds).toEqual(["kept-row"]);
    expect(restoredFolderScroll()).toBe(90);
  });

  it("hiding_and_showing_the_list_preserves_scroll_for_a_never_snapshotted_folder", () => {
    app.value.selectedFolderId = "toggle-never-snapshotted";
    app.value.unifiedInbox = false;
    app.value.searchQuery = "";
    app.value.listCollapsed = false;
    recordFolderScroll(180);

    // No cached view yet: the live baseline still answers while on screen.
    expect(restoredFolderScroll()).toBe(180);

    toggleList();
    expect(app.value.listCollapsed).toBe(true);
    expect(restoredFolderScroll()).toBe(180);

    toggleList();
    expect(app.value.listCollapsed).toBe(false);
    expect(restoredFolderScroll()).toBe(180);
  });

  it("hiding_the_list_does_not_snapshot_search_results_over_the_folder_view", async () => {
    const folderRow = env("keep-row");
    app.value.selectedFolderId = "toggle-search-guard";
    app.value.unifiedInbox = false;
    app.value.searchQuery = "";
    app.value.listCollapsed = false;
    app.value.envelopes = [folderRow];
    app.value.selectedEnvelope = folderRow;
    app.value.selectedMessageIds = ["keep-row"];
    vi.mocked(api.listEnvelopes).mockResolvedValue([folderRow]);
    recordFolderScroll(30);

    // Cache the browse view by hiding and showing the list once.
    toggleList();
    toggleList();
    expect(app.value.listCollapsed).toBe(false);

    // Search results replace the list; hiding now must skip the snapshot.
    app.value.searchQuery = "invoice";
    app.value.envelopes = [env("search-hit")];
    app.value.selectedEnvelope = env("search-hit");
    app.value.selectedMessageIds = ["search-hit"];
    toggleList();
    toggleList();

    // Switch away while still searching, then come back: the browse view is
    // restored with its cached selection and scroll.
    await selectFolder("other-after-toggle");
    await selectFolder("toggle-search-guard");
    app.value.searchQuery = "";
    expect(app.value.selectedEnvelope?.id).toBe("keep-row");
    expect(app.value.selectedMessageIds).toEqual(["keep-row"]);
    expect(restoredFolderScroll()).toBe(30);
  });

  it("clearing_a_search_restores_the_live_folder_scroll_without_a_snapshot", () => {
    app.value.selectedFolderId = "search-live-fallback";
    app.value.unifiedInbox = false;
    app.value.searchQuery = "";
    recordFolderScroll(320);

    app.value.searchQuery = "invoice";
    // Search scrolling is ignored; the folder position stays restorable.
    recordFolderScroll(40);
    expect(restoredFolderScroll()).toBe(320);

    app.value.searchQuery = "";
    expect(restoredFolderScroll()).toBe(320);
  });
});
