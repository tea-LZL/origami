import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./api", () => ({
  api: {
    getCachedMessage: vi.fn(),
    getMessage: vi.fn(),
    getMessageAny: vi.fn(),
    storeFlags: vi.fn(),
    storeFlagsBatch: vi.fn().mockResolvedValue(undefined),
    markFolderRead: vi.fn().mockResolvedValue(0),
    listFolders: vi.fn().mockResolvedValue([]),
    searchPage: vi.fn().mockResolvedValue([]),
    searchCount: vi.fn().mockResolvedValue(0),
    prefetchDisplay: vi.fn().mockResolvedValue(undefined),
    listEnvelopes: vi.fn().mockResolvedValue([]),
    prefetchSelectedFolder: vi.fn().mockResolvedValue(undefined),
  },
  onSyncEvent: vi.fn().mockResolvedValue(() => {}),
}));

import { api } from "./api";
import { app, getThreadCounts, selectEnvelope, selectFolder } from "./stores.svelte";
import type { MessageDto } from "./api";
import type { Envelope } from "./types";

const getAny = vi.mocked(api.getMessageAny);

function envelope(id: string): Envelope {
  return {
    id,
    mailboxId: "folder-1",
    subject: id,
    from: [],
    to: [],
    date: null,
    receivedAt: null,
    flags: ["Seen"],
    keywords: [],
    hasAttachment: false,
    size: 10,
    serverUid: 1,
    messageId: `<${id}@example.org>`,
    threadId: `<${id}@example.org>`,
    sources: [{ mailboxId: "folder-1", serverUid: 1 }],
  } as unknown as Envelope;
}

function message(id: string): MessageDto {
  return {
    envelope: envelope(id),
    html: "<p>body</p>",
    text: "body",
    attachments: [],
    parseWarnings: [],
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
  } as unknown as MessageDto;
}

describe("message selection", () => {
  beforeEach(() => {
    // jsdom may not provide localStorage in every environment (see
    // stores.markread.test.ts for the same pattern).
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
    vi.clearAllMocks();
    vi.mocked(api.getMessage).mockReset();
    getAny.mockReset().mockResolvedValue(message("row-1"));
    app.value.message = null;
    app.value.selectedEnvelope = null;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("loads an already-selected envelope once", async () => {
    const row = envelope("row-1");
    await selectEnvelope(row);
    await selectEnvelope(row);
    expect(getAny).toHaveBeenCalledTimes(1);
  });

  it("reloads when the caller asks for it", async () => {
    const row = envelope("row-1");
    await selectEnvelope(row);
    await selectEnvelope(row, { reload: true });
    expect(getAny).toHaveBeenCalledTimes(2);
  });

  it("does not start a second load while the first is in flight", async () => {
    let resolve!: (value: MessageDto) => void;
    getAny.mockReturnValue(new Promise((done) => { resolve = done; }));
    const row = envelope("row-1");
    const first = selectEnvelope(row);
    const second = selectEnvelope(row);
    expect(getAny).toHaveBeenCalledTimes(1);
    resolve(message("row-1"));
    await Promise.all([first, second]);
  });

  it("keeps the previous body briefly before showing the skeleton", async () => {
    vi.useFakeTimers();
    getAny.mockResolvedValueOnce(message("row-1"));
    await selectEnvelope(envelope("row-1"));
    let resolvePending!: (value: MessageDto | null) => void;
    getAny.mockReturnValue(new Promise((done) => { resolvePending = done; }));
    const pending = selectEnvelope(envelope("row-2"));
    expect(app.value.message?.envelope.id).toBe("row-1");
    await vi.advanceTimersByTimeAsync(399);
    expect(app.value.message?.envelope.id).toBe("row-1");
    await vi.advanceTimersByTimeAsync(1);
    expect(app.value.message).toBeNull();
    // Let the late response land so no request stays in flight.
    resolvePending(message("row-2"));
    await pending;
  });

  it("clears the previous body when the fetch fails", async () => {
    getAny.mockResolvedValueOnce(message("row-1"));
    await selectEnvelope(envelope("row-1"));
    getAny.mockRejectedValue(new Error("imap down"));
    await selectEnvelope(envelope("row-2"));
    expect(app.value.message).toBeNull();
    expect(app.value.lastError).toContain("imap down");
  });

  it("resolves every physical source in one invoke, primary first", async () => {
    const row = envelope("multi");
    row.mailboxId = "folder-2";
    row.serverUid = 2;
    row.sources = [
      { mailboxId: "folder-1", serverUid: 1 },
      { mailboxId: "folder-2", serverUid: 2 },
      { mailboxId: "folder-3", serverUid: 3 },
    ];
    const body = message("multi");
    getAny.mockResolvedValueOnce({
      ...body,
      envelope: { ...body.envelope, mailboxId: "folder-2", serverUid: 2 },
    });

    await selectEnvelope(row);

    expect(getAny).toHaveBeenCalledTimes(1);
    expect(getAny).toHaveBeenCalledWith([
      { mailboxId: "folder-2", serverUid: 2 },
      { mailboxId: "folder-1", serverUid: 1 },
      { mailboxId: "folder-3", serverUid: 3 },
    ]);
    expect(app.value.message?.envelope.mailboxId).toBe("folder-2");
    expect(app.value.message?.envelope.serverUid).toBe(2);
  });

  it("patches only the opened row when hasAttachment changes", async () => {
    app.value.selectedFolderId = "folder-1";
    app.value.selectedEnvelope = null;
    app.value.envelopes = [envelope("row-1"), envelope("row-2")];
    const untouched = app.value.envelopes[1];
    getAny.mockResolvedValueOnce({
      ...message("row-1"),
      attachments: [{ name: "file.pdf", mime: "application/pdf", size: 10 } as never],
    });

    await selectEnvelope(envelope("row-1"));

    expect(app.value.envelopes[0]?.hasAttachment).toBe(true);
    expect(app.value.envelopes[1]).toBe(untouched);
    expect(app.value.message?.envelope.hasAttachment).toBe(true);
  });

  it("leaves the envelopes array untouched when hasAttachment is unchanged", async () => {
    app.value.selectedFolderId = "folder-1";
    app.value.selectedEnvelope = null;
    app.value.envelopes = [envelope("row-1"), envelope("row-2")];
    const before = app.value.envelopes;
    const beforeRow = app.value.envelopes[0];
    getAny.mockResolvedValueOnce(message("row-1"));

    await selectEnvelope(app.value.envelopes[0]!);

    expect(app.value.envelopes).toBe(before);
    expect(app.value.envelopes[0]).toBe(beforeRow);
  });

  it("keeps thread counts memoized across open and mark-read", async () => {
    vi.useFakeTimers();
    app.value.selectedFolderId = "folder-1";
    app.value.searchQuery = "";
    app.value.unreadOnly = false;
    app.value.markReadDelay = 0;
    app.value.selectedEnvelope = null;
    const row = {
      ...envelope("row-1"),
      flags: [] as Envelope["flags"],
      subject: "Shared",
      threadId: "thread-shared",
    };
    const sibling = {
      ...envelope("row-2"),
      subject: "Shared",
      threadId: "thread-shared",
    };
    app.value.envelopes = [row, sibling];
    const untouched = app.value.envelopes[1];
    const countsBefore = getThreadCounts();
    expect(countsBefore.get("thread-shared")).toBe(2);
    getAny.mockResolvedValueOnce({
      ...message("row-1"),
      envelope: { ...message("row-1").envelope, flags: [] },
    });

    await selectEnvelope(row);
    await vi.advanceTimersByTimeAsync(0);

    expect(app.value.envelopes[0]?.flags).toContain("Seen");
    expect(app.value.envelopes[1]).toBe(untouched);
    const countsAfter = getThreadCounts();
    expect(countsAfter).toBe(countsBefore);
    expect(countsAfter.get("thread-shared")).toBe(2);
  });

  it("recomputes thread counts after a folder change", async () => {
    vi.useRealTimers();
    app.value.selectedFolderId = null;
    app.value.unifiedInbox = false;
    app.value.searchQuery = "";
    app.value.unreadOnly = false;
    app.value.selectedEnvelope = null;
    app.value.envelopes = [];
    const threaded = (id: string, threadId: string) => ({
      ...envelope(id),
      subject: threadId,
      threadId,
    });
    vi.mocked(api.listEnvelopes).mockResolvedValueOnce([
      threaded("a1", "thread-a"),
      threaded("a2", "thread-a"),
    ]);

    await selectFolder("counts-folder-1");
    const first = getThreadCounts();
    expect(first.get("thread-a")).toBe(2);

    vi.mocked(api.listEnvelopes).mockResolvedValueOnce([threaded("b1", "thread-b")]);
    await selectFolder("counts-folder-2");
    const second = getThreadCounts();
    expect(second).not.toBe(first);
    expect(second.get("thread-a")).toBeUndefined();
    expect(second.get("thread-b")).toBe(1);
  });

  it("fetches again after a folder switch superseded the in-flight load", async () => {
    app.value.selectedFolderId = "folder-1";
    app.value.unifiedInbox = false;
    const row = envelope("row-1");
    // The first lookup hangs: the request stays in flight with its marker set.
    getAny.mockReturnValueOnce(new Promise(() => {}));
    void selectEnvelope(row);
    expect(getAny).toHaveBeenCalledTimes(1);

    // Folder switches bump the request counter but restore the same selection.
    await selectFolder("folder-2");
    await selectFolder("folder-1");
    expect(app.value.selectedEnvelope?.id).toBe(row.id);

    await selectEnvelope(row);
    expect(getAny).toHaveBeenCalledTimes(2);
  });
});
