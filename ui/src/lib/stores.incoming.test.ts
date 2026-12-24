import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./api", () => ({
  api: {
    listAccounts: vi.fn().mockResolvedValue([]),
    listFolders: vi.fn().mockResolvedValue([]),
    listSavedSearches: vi.fn().mockResolvedValue([]),
    listCorrespondents: vi.fn().mockResolvedValue([]),
    listKeywords: vi.fn().mockResolvedValue([]),
    accountStatuses: vi.fn().mockResolvedValue({}),
    startupNotice: vi.fn().mockResolvedValue(null),
    listComposerDrafts: vi.fn().mockResolvedValue([]),
    deleteComposerDraft: vi.fn().mockResolvedValue(undefined),
    listEnvelopes: vi.fn().mockResolvedValue([]),
    listUnifiedInbox: vi.fn().mockResolvedValue([]),
    listFoldersForAccount: vi.fn(),
    searchPage: vi.fn().mockResolvedValue([]),
    searchCount: vi.fn().mockResolvedValue(0),
    prefetchDisplay: vi.fn().mockResolvedValue(undefined),
    prefetchSelectedFolder: vi.fn().mockResolvedValue(undefined),
    prefetchHistory: vi.fn().mockResolvedValue({ cached: 0, remaining: 0, failed: false }),
    trimDisplayCache: vi.fn().mockResolvedValue(0),
  },
  onSyncEvent: vi.fn(),
}));

import { api, onSyncEvent } from "./api";
import { app, bootstrap, clearIncomingPulse, getThreadCounts } from "./stores.svelte";
import type { Envelope, Mailbox } from "./types";

type SyncHandler = (event: unknown) => void;
/** The handler bootstrap registers with the shell's event stream. */
let syncHandler: SyncHandler | null = null;

function mailbox(id: string, role: Mailbox["role"]): Mailbox {
  return {
    subscribed: true,
    id,
    accountId: "db-1",
    name: id,
    role,
    total: 0,
    unread: 0,
    sourceIds: [id],
  };
}

function envelope(id: string, serverUid: number, receivedAt: number): Envelope {
  return {
    id,
    mailboxId: "folder-1",
    subject: id,
    from: [],
    to: [],
    date: null,
    receivedAt,
    flags: [],
    keywords: [],
    hasAttachment: false,
    size: 10,
    serverUid,
    messageId: `<${id}@example.org>`,
    threadId: `<${id}@example.org>`,
    sources: [{ mailboxId: "folder-1", serverUid }],
  } as unknown as Envelope;
}

// jsdom may not provide localStorage in every environment (see
// stores.startup.test.ts for the same pattern).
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

/** Deliver a pushed message exactly the way the shell event stream does. */
function pushEnvelope(item: Envelope) {
  expect(syncHandler).not.toBeNull();
  syncHandler!({ type: "newEnvelope", folder: "folder-1", envelope: item });
}

describe("incoming mail pulse", () => {
  beforeEach(async () => {
    stubLocalStorage();
    vi.useFakeTimers();
    syncHandler = null;
    vi.mocked(onSyncEvent).mockImplementation(async (handler) => {
      syncHandler = handler as SyncHandler;
      return () => {};
    });
    vi.mocked(api.listFolders).mockResolvedValue([mailbox("folder-1", "Inbox")]);
    vi.mocked(api.listEnvelopes).mockResolvedValue([]);
    app.value.envelopes = [];
    app.value.incomingPulseIds = [];
    await bootstrap();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("publishes inserted ids and clears one on demand", () => {
    pushEnvelope(envelope("arrived-1", 1, 300));

    // enqueueIncoming coalesces the burst for 100 ms before flushing.
    expect(app.value.incomingPulseIds).toEqual([]);
    vi.advanceTimersByTime(100);
    expect(app.value.envelopes.map((item) => item.id)).toEqual(["arrived-1"]);
    expect(app.value.incomingPulseIds).toEqual(["arrived-1"]);

    clearIncomingPulse("arrived-1");
    expect(app.value.incomingPulseIds).toEqual([]);
  });

  it("updates thread counts when incoming mail flushes", () => {
    const before = getThreadCounts();
    expect(before.get("thread-arrived") ?? 0).toBe(0);
    const first = {
      ...envelope("arrived-a", 1, 300),
      subject: "Arrived",
      threadId: "thread-arrived",
    };
    const second = {
      ...envelope("arrived-b", 2, 200),
      subject: "Arrived",
      threadId: "thread-arrived",
    };

    pushEnvelope(first);
    vi.advanceTimersByTime(100);
    const afterFirst = getThreadCounts();
    expect(afterFirst).not.toBe(before);
    expect(afterFirst.get("thread-arrived")).toBe(1);

    pushEnvelope(second);
    vi.advanceTimersByTime(100);
    expect(getThreadCounts().get("thread-arrived")).toBe(2);
  });

  it("expires pulses the row never acknowledged", () => {
    pushEnvelope(envelope("arrived-2", 2, 300));
    vi.advanceTimersByTime(100);
    expect(app.value.incomingPulseIds).toEqual(["arrived-2"]);

    // Fallback for rows outside the virtual window, which never fire
    // animationend: the pulse must not replay when they scroll into view.
    vi.advanceTimersByTime(699);
    expect(app.value.incomingPulseIds).toEqual(["arrived-2"]);
    vi.advanceTimersByTime(1);
    expect(app.value.incomingPulseIds).toEqual([]);
  });
});
