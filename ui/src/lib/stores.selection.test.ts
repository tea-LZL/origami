import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
    listEnvelopes: vi.fn().mockResolvedValue([]),
    prefetchSelectedFolder: vi.fn().mockResolvedValue(undefined),
  },
  onSyncEvent: vi.fn().mockResolvedValue(() => {}),
}));

import { api } from "./api";
import { app, selectEnvelope, selectFolder } from "./stores.svelte";
import type { MessageDto } from "./api";
import type { Envelope } from "./types";

const cached = vi.mocked(api.getCachedMessage);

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
    cached.mockReset().mockResolvedValue(message("row-1"));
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
    expect(cached).toHaveBeenCalledTimes(1);
  });

  it("reloads when the caller asks for it", async () => {
    const row = envelope("row-1");
    await selectEnvelope(row);
    await selectEnvelope(row, { reload: true });
    expect(cached).toHaveBeenCalledTimes(2);
  });

  it("does not start a second load while the first is in flight", async () => {
    let resolve!: (value: MessageDto) => void;
    cached.mockReturnValue(new Promise((done) => { resolve = done; }));
    const row = envelope("row-1");
    const first = selectEnvelope(row);
    const second = selectEnvelope(row);
    expect(cached).toHaveBeenCalledTimes(1);
    resolve(message("row-1"));
    await Promise.all([first, second]);
  });

  it("keeps the previous body briefly before showing the skeleton", async () => {
    vi.useFakeTimers();
    cached.mockResolvedValueOnce(message("row-1"));
    await selectEnvelope(envelope("row-1"));
    let resolvePending!: (value: MessageDto | null) => void;
    cached.mockReturnValue(new Promise((done) => { resolvePending = done; }));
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
    cached.mockResolvedValueOnce(message("row-1"));
    await selectEnvelope(envelope("row-1"));
    cached.mockResolvedValue(null);
    vi.mocked(api.getMessage).mockRejectedValue(new Error("imap down"));
    await selectEnvelope(envelope("row-2"));
    expect(app.value.message).toBeNull();
    expect(app.value.lastError).toContain("imap down");
  });

  it("fetches again after a folder switch superseded the in-flight load", async () => {
    app.value.selectedFolderId = "folder-1";
    app.value.unifiedInbox = false;
    const row = envelope("row-1");
    // The first lookup hangs: the request stays in flight with its marker set.
    cached.mockReturnValueOnce(new Promise(() => {}));
    void selectEnvelope(row);
    expect(cached).toHaveBeenCalledTimes(1);

    // Folder switches bump the request counter but restore the same selection.
    await selectFolder("folder-2");
    await selectFolder("folder-1");
    expect(app.value.selectedEnvelope?.id).toBe(row.id);

    await selectEnvelope(row);
    expect(cached).toHaveBeenCalledTimes(2);
  });
});
