import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./api", () => ({
  api: {
    getCachedMessage: vi.fn(),
    getMessage: vi.fn(),
    getMessageAny: vi.fn(),
    prefetchDisplay: vi.fn().mockResolvedValue(undefined),
    storeFlags: vi.fn().mockResolvedValue(undefined),
  },
  onSyncEvent: vi.fn().mockResolvedValue(() => {}),
}));

import { api } from "./api";
import { app, prefetcher, selectEnvelope } from "./stores.svelte";
import type { Envelope } from "./types";

const getAny = vi.mocked(api.getMessageAny);
const prefetch = vi.mocked(api.prefetchDisplay);

function envelope(id: string, serverUid: number): Envelope {
  return {
    id,
    mailboxId: "folder-1",
    subject: `Subject ${id}`,
    from: [{ name: null, addr: "a@example.org" }],
    to: [],
    date: null,
    receivedAt: null,
    flags: ["Seen"],
    keywords: [],
    hasAttachment: false,
    size: 10,
    serverUid,
    messageId: `<${id}@example.org>`,
    threadId: `<${id}@example.org>`,
    sources: [{ mailboxId: "folder-1", serverUid }],
  } as unknown as Envelope;
}

describe("prefetch cancellation on selection change", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    prefetch.mockClear();
    prefetch.mockResolvedValue(undefined);
    getAny.mockReset();
    app.value.selectedEnvelope = null;
    app.value.message = null;
  });

  it("cancel_on_selection_change", async () => {
    const rowA = envelope("a", 1);
    const rowB = envelope("b", 2);

    getAny.mockImplementation(async () => ({
      envelope: rowB,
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
    }) as never);

    prefetcher.hover(rowA);
    await selectEnvelope(rowB);
    await vi.advanceTimersByTimeAsync(250);

    expect(prefetch).toHaveBeenCalledTimes(1);
    const requested = prefetch.mock.calls[0][0] as { serverUid: number }[];
    expect(requested.map((r) => r.serverUid)).toEqual([2]);
    expect(requested.every((r) => r.serverUid !== 1)).toBe(true);
  });

  it("resolves_every_physical_source_in_one_hop", async () => {
    const row = envelope("multi", 1);
    row.sources = [
      { mailboxId: "folder-1", serverUid: 1 },
      { mailboxId: "folder-2", serverUid: 2 },
    ];
    getAny.mockResolvedValue({
      envelope: { ...row, mailboxId: "folder-2", serverUid: 2 },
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
    } as never);

    await selectEnvelope(row);

    expect(getAny).toHaveBeenCalledTimes(1);
    expect(getAny).toHaveBeenCalledWith([
      { mailboxId: "folder-1", serverUid: 1 },
      { mailboxId: "folder-2", serverUid: 2 },
    ]);
    expect(app.value.message?.text).toBe("body");
  });

  it("keeps_the_primary_source_first_in_one_hop", async () => {
    const row = envelope("multi", 1);
    row.sources = [
      { mailboxId: "folder-2", serverUid: 2 },
      { mailboxId: "folder-1", serverUid: 1 },
    ];
    getAny.mockResolvedValue({
      envelope: { ...row, mailboxId: "folder-1", serverUid: 1 },
      text: "cached",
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
    } as never);

    await selectEnvelope(row);

    expect(getAny).toHaveBeenCalledTimes(1);
    expect(getAny).toHaveBeenCalledWith([
      { mailboxId: "folder-1", serverUid: 1 },
      { mailboxId: "folder-2", serverUid: 2 },
    ]);
    expect(app.value.message?.text).toBe("cached");
  });
});
