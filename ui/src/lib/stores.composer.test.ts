import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./api", () => ({
  api: {
    listComposerDrafts: vi.fn(),
    saveComposerDraft: vi.fn(),
    syncComposerDraft: vi.fn(),
    deleteComposerDraft: vi.fn(),
    adoptServerDraft: vi.fn(),
    sendMessage: vi.fn(),
    getMessageRaw: vi.fn().mockResolvedValue(""),
    getCachedMessage: vi.fn().mockResolvedValue(null),
    storeFlagsBatch: vi.fn().mockResolvedValue(undefined),
    storeKeywordsBatch: vi.fn().mockResolvedValue(undefined),
    listFolders: vi.fn().mockResolvedValue([]),
  },
  onSyncEvent: vi.fn().mockResolvedValue(() => {}),
}));

import { api, type AccountDto, type SavedComposerDraft } from "./api";
import type { Envelope } from "./types";
import {
  activateComposer,
  app,
  discardComposer,
  flushComposerSave,
  forwardAsAttachment,
  adoptServerDraft,
  minimizeComposer,
  openComposer,
  openReplyComposer,
  requestDiscardComposer,
  restoreComposerSessions,
  scheduleComposerSave,
  sendComposer,
  setComposerExpanded,
  syncComposerNow,
  undoSend,
} from "./stores.svelte";

function seedAccount() {
  app.value.accounts = [
    {
      id: "account-1",
      dbId: "db-1",
      name: "Work",
      email: "me@example.org",
      hasImap: true,
      hasSmtp: true,
    },
  ] as AccountDto[];
}

const saved = (fields: Partial<SavedComposerDraft["draft"]>): SavedComposerDraft => ({
  accountId: "account-1",
  draft: {
    to: "",
    cc: "",
    bcc: "",
    subject: "",
    html: "<p></p>",
    composeMode: "rich",
    ...fields,
  },
  attachments: [],
  threading: { inReplyTo: null, references: [] },
});

const listDrafts = vi.mocked(api.listComposerDrafts);
const saveDraft = vi.mocked(api.saveComposerDraft);
const syncDraft = vi.mocked(api.syncComposerDraft);
const deleteDraft = vi.mocked(api.deleteComposerDraft);
const sendMessage = vi.mocked(api.sendMessage);
const getMessageRaw = vi.mocked(api.getMessageRaw);
const adoptDraftApi = vi.mocked(api.adoptServerDraft);
const storeFlagsBatch = vi.mocked(api.storeFlagsBatch);
const storeKeywordsBatch = vi.mocked(api.storeKeywordsBatch);

describe("composer sessions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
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
    Object.assign(app.value, {
      accounts: [],
      folders: [],
      selectedFolderId: null,
      composerSessions: [],
      activeComposerId: null,
      sendingComposerId: null,
      heldSends: {},
      sendDelay: 0,
      discardConfirmId: null,
      lastError: null,
      lastNotice: null,
    });
    listDrafts.mockReset().mockResolvedValue([]);
    saveDraft.mockReset().mockResolvedValue(undefined);
    syncDraft.mockReset().mockResolvedValue(undefined);
    deleteDraft.mockReset().mockResolvedValue(undefined);
    sendMessage.mockReset().mockResolvedValue({ accepted: true });
    localStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("restore_skips_without_accounts", async () => {
    app.value.accounts = [];

    await restoreComposerSessions();

    expect(listDrafts).not.toHaveBeenCalled();
    expect(app.value.composerSessions).toEqual([]);
  });

  it("restore_maps_rows_to_minimized_sessions_and_drops_blank", async () => {
    seedAccount();
    listDrafts.mockResolvedValue([
      { id: "b", draft: saved({ subject: "real" }) },
      { id: "a", draft: saved({}) },
    ]);

    await restoreComposerSessions();

    expect(app.value.composerSessions.map((session) => session.id)).toEqual(["b"]);
    expect(app.value.composerSessions[0].draft.subject).toBe("real");
    expect(app.value.composerSessions[0].minimized).toBe(true);
    expect(app.value.composerSessions[0].expanded).toBe(false);
    expect(app.value.activeComposerId).toBeNull();
    expect(app.value.composerSessions[0].saveState).toBe("saved");
    expect(deleteDraft).toHaveBeenCalledWith("a");
  });

  it("legacy_composer_row_is_adopted", async () => {
    seedAccount();
    listDrafts.mockResolvedValue([{ id: "composer", draft: saved({ subject: "old" }) }]);

    await restoreComposerSessions();

    expect(app.value.composerSessions.map((session) => session.id)).toEqual(["composer"]);
    expect(app.value.composerSessions[0].draft.subject).toBe("old");
  });

  it("corrupt_legacy_localstorage_is_dropped", async () => {
    seedAccount();
    listDrafts.mockResolvedValue([]);
    localStorage.setItem("origami-composer-draft", "{not json");

    await restoreComposerSessions();

    expect(app.value.composerSessions).toEqual([]);
    expect(localStorage.getItem("origami-composer-draft")).toBeNull();
  });

  it("legacy_localstorage_draft_becomes_session", async () => {
    seedAccount();
    listDrafts.mockResolvedValue([]);
    localStorage.setItem(
      "origami-composer-draft",
      JSON.stringify({ to: "a@example.org", cc: "", bcc: "", subject: "legacy", html: "<p>x</p>" }),
    );

    await restoreComposerSessions();

    expect(app.value.composerSessions).toHaveLength(1);
    expect(app.value.composerSessions[0].draft.subject).toBe("legacy");
    expect(app.value.composerSessions[0].minimized).toBe(true);
    expect(app.value.composerSessions[0].expanded).toBe(false);
    expect(localStorage.getItem("origami-composer-draft")).toBeNull();
  });

  it("open_composer_creates_a_new_active_session", async () => {
    seedAccount();

    openComposer({ subject: "one" });
    openComposer({ subject: "two" });

    expect(app.value.composerSessions).toHaveLength(2);
    expect(app.value.composerSessions.map((session) => session.draft.subject)).toEqual(["one", "two"]);
    expect(app.value.composerSessions[1].minimized).toBe(false);
    expect(app.value.composerSessions[1].expanded).toBe(false);
    expect(app.value.activeComposerId).toBe(app.value.composerSessions[1].id);
  });

  it("new_composer_is_open_and_focused_while_other_sessions_keep_state", () => {
    seedAccount();
    openComposer({ subject: "first" });
    setComposerExpanded(app.value.composerSessions[0].id, true);
    minimizeComposer();
    openComposer({ subject: "second" });

    const [first, second] = app.value.composerSessions;
    expect(first.minimized).toBe(true);
    expect(second.minimized).toBe(false);
    expect(second.expanded).toBe(false);
    expect(app.value.activeComposerId).toBe(second.id);
  });

  it("minimizing_one_session_leaves_other_sessions_open_and_activatable", () => {
    seedAccount();
    openComposer({ subject: "a" });
    openComposer({ subject: "b" });
    const [first, second] = app.value.composerSessions;

    activateComposer(first.id);
    minimizeComposer();

    expect(first.minimized).toBe(true);
    expect(second.minimized).toBe(false);
    // Focus moves to the remaining open session, last in list.
    expect(app.value.activeComposerId).toBe(second.id);

    activateComposer(first.id);

    expect(first.minimized).toBe(false);
    expect(second.minimized).toBe(false);
    expect(app.value.activeComposerId).toBe(first.id);
  });

  it("minimizing_active_focuses_last_open_session_then_none", () => {
    seedAccount();
    openComposer({ subject: "a" });
    openComposer({ subject: "b" });
    openComposer({ subject: "c" });
    const [first, second, third] = app.value.composerSessions;

    activateComposer(second.id);
    minimizeComposer();

    expect(second.minimized).toBe(true);
    expect(app.value.activeComposerId).toBe(third.id);

    minimizeComposer();

    expect(third.minimized).toBe(true);
    expect(app.value.activeComposerId).toBe(first.id);

    minimizeComposer();

    expect(first.minimized).toBe(true);
    expect(app.value.activeComposerId).toBeNull();
  });

  it("minimizing_active_skips_held_send_sessions", () => {
    seedAccount();
    app.value.sendDelay = 5;
    openComposer({ to: "a@example.org", subject: "a" });
    openComposer({ subject: "b" });
    const [held, open] = app.value.composerSessions;
    void sendComposer(held.id);
    // Hold state is applied synchronously before the send delay timer fires.
    expect(app.value.heldSends[held.id]).toBeTypeOf("number");
    activateComposer(open.id);

    minimizeComposer();

    expect(open.minimized).toBe(true);
    expect(app.value.activeComposerId).toBeNull();

    undoSend(held.id);
  });

  it("expanded_state_is_per_session", () => {
    seedAccount();
    openComposer({ subject: "a" });
    openComposer({ subject: "b" });
    const [first, second] = app.value.composerSessions;

    setComposerExpanded(first.id, true);

    expect(first.expanded).toBe(true);
    expect(second.expanded).toBe(false);

    setComposerExpanded(second.id, true);
    expect(first.expanded).toBe(true);
    expect(second.expanded).toBe(true);

    setComposerExpanded(first.id, false);
    expect(first.expanded).toBe(false);
    expect(second.expanded).toBe(true);
  });

  it("activating_a_restored_draft_unminimizes_it", async () => {
    seedAccount();
    listDrafts.mockResolvedValue([{ id: "x", draft: saved({ subject: "resume" }) }]);
    await restoreComposerSessions();
    const session = app.value.composerSessions[0];
    expect(session.minimized).toBe(true);
    expect(app.value.activeComposerId).toBeNull();

    activateComposer(session.id);

    expect(session.minimized).toBe(false);
    expect(app.value.activeComposerId).toBe(session.id);
  });

  it("pending_saves_are_per_session", async () => {
    vi.useFakeTimers();
    seedAccount();
    openComposer({ subject: "one" });
    const first = app.value.composerSessions[0].id;
    openComposer({ subject: "two" });
    const second = app.value.composerSessions[1].id;

    scheduleComposerSave(first);
    scheduleComposerSave(second);
    await vi.runAllTimersAsync();

    expect(saveDraft).toHaveBeenCalledWith(
      first,
      expect.objectContaining({ draft: expect.objectContaining({ subject: "one" }) }),
    );
    expect(saveDraft).toHaveBeenCalledWith(
      second,
      expect.objectContaining({ draft: expect.objectContaining({ subject: "two" }) }),
    );
  });

  it("window_state_is_not_persisted_to_drafts", async () => {
    seedAccount();
    openComposer({ subject: "persist" });
    const session = app.value.composerSessions[0];
    session.minimized = true;
    session.expanded = true;

    await flushComposerSave(session.id);

    const payload = saveDraft.mock.calls[0]?.[1];
    expect(payload).toBeDefined();
    expect(payload).not.toHaveProperty("minimized");
    expect(payload).not.toHaveProperty("expanded");
  });

  it("blank_body_counts_as_blank", async () => {
    vi.useFakeTimers();
    seedAccount();
    openComposer({ html: "<p>&nbsp;</p>" });

    scheduleComposerSave(app.value.composerSessions[0].id);
    await vi.runAllTimersAsync();

    expect(saveDraft).not.toHaveBeenCalled();
  });

  it("discard_confirms_then_removes_and_activates_neighbor", async () => {
    seedAccount();
    openComposer({ subject: "a" });
    openComposer({ subject: "b" });
    const [first, second] = app.value.composerSessions.map((session) => session.id);

    requestDiscardComposer(first);
    expect(app.value.discardConfirmId).toBe(first);

    await discardComposer(first);

    expect(deleteDraft).toHaveBeenCalledWith(first);
    expect(app.value.composerSessions.map((session) => session.id)).toEqual([second]);
    expect(app.value.activeComposerId).toBe(second);
    expect(app.value.discardConfirmId).toBeNull();
  });

  it("blank_discard_skips_confirmation", async () => {
    seedAccount();
    openComposer();
    const id = app.value.composerSessions[0].id;

    requestDiscardComposer(id);

    expect(app.value.discardConfirmId).toBeNull();
    expect(app.value.composerSessions).toEqual([]);
    // Never persisted (nothing typed): no draft row exists to delete.
    expect(deleteDraft).not.toHaveBeenCalled();
  });

  it("caps visible compose windows at 3 with a notice", () => {
    seedAccount();
    openComposer({ subject: "one" });
    openComposer({ subject: "two" });
    openComposer({ subject: "three" });

    openComposer({ subject: "four" });

    expect(app.value.composerSessions).toHaveLength(3);
    expect(app.value.lastNotice).toContain("at most 3 compose windows");
  });

  it("signature_only_body_is_pristine_and_not_persisted_until_typed", async () => {
    seedAccount();
    openComposer({ html: "<p></p><p>-- </p><p>Me</p>" });
    const id = app.value.composerSessions[0].id;

    scheduleComposerSave(id);
    await flushComposerSave(id);
    expect(saveDraft).not.toHaveBeenCalled();

    app.value.composerSessions[0].draft.subject = "typed now";
    await flushComposerSave(id);
    expect(saveDraft).toHaveBeenCalledTimes(1);
  });

  it("persisted_then_cleared_draft_still_deletes_its_row", async () => {
    seedAccount();
    openComposer({ subject: "typed" });
    const id = app.value.composerSessions[0].id;
    await flushComposerSave(id);
    expect(saveDraft).toHaveBeenCalledTimes(1);

    app.value.composerSessions[0].draft.subject = "";
    requestDiscardComposer(id);

    expect(app.value.discardConfirmId).toBeNull();
    expect(deleteDraft).toHaveBeenCalledWith(id);
  });

  it("discard_during_inflight_save_does_not_resurrect", async () => {
    seedAccount();
    openComposer({ subject: "race" });
    const id = app.value.composerSessions[0].id;
    let release: (() => void) | undefined;
    saveDraft.mockImplementation(() => new Promise<void>((resolve) => {
      release = resolve;
    }));

    const saving = flushComposerSave(id);
    await discardComposer(id);
    expect(deleteDraft).toHaveBeenCalledWith(id);

    release?.();
    await saving;

    expect(deleteDraft).toHaveBeenCalledTimes(2);
    expect(app.value.composerSessions).toEqual([]);
  });

  it("edit_during_sync_causes_followup_sync", async () => {
    seedAccount();
    listDrafts.mockResolvedValue([{ id: "x", draft: saved({ subject: "s" }) }]);
    await restoreComposerSessions();
    let release: (() => void) | undefined;
    syncDraft.mockImplementationOnce(() => new Promise<void>((resolve) => {
      release = resolve;
    }));

    const syncing = syncComposerNow("x");
    await vi.waitFor(() => expect(syncDraft).toHaveBeenCalledTimes(1));
    app.value.composerSessions[0].draft.subject = "s2";
    release?.();
    await syncing;

    await syncComposerNow("x");

    expect(syncDraft).toHaveBeenCalledTimes(2);
  });

  it("send_removes_session_without_waiting_on_remote_draft_delete", async () => {
    seedAccount();
    sendMessage.mockResolvedValue({ accepted: true });
    let releaseDelete: (() => void) | undefined;
    deleteDraft.mockReturnValue(new Promise<void>((resolve) => {
      releaseDelete = resolve;
    }));
    openComposer({ to: "a@example.org" });
    const id = app.value.composerSessions[0].id;

    await sendComposer(id);

    expect(deleteDraft).toHaveBeenCalledWith(id);
    expect(app.value.composerSessions).toEqual([]);
    expect(app.value.lastNotice).toBe("Sending message…");
    expect(app.value.correspondents).toContainEqual(
      expect.objectContaining({ addr: "a@example.org", messageCount: 1 }),
    );
    releaseDelete?.();
  });

  it("send_closes_the_composer_without_activating_another_draft", async () => {
    seedAccount();
    openComposer({ to: "a@example.org", subject: "sending" });
    const sentId = app.value.composerSessions[0].id;
    openComposer({ to: "b@example.org", subject: "keep me" });
    const keptId = app.value.composerSessions[1].id;
    activateComposer(sentId);

    await sendComposer(sentId);

    expect(app.value.composerSessions.map((session) => session.id)).toEqual([keptId]);
    expect(app.value.activeComposerId).toBeNull();
  });

  it("send_holds_for_the_undo_window_then_delivers", async () => {
    vi.useFakeTimers();
    seedAccount();
    app.value.sendDelay = 5;
    openComposer({ to: "a@example.org" });
    const id = app.value.composerSessions[0].id;

    await sendComposer(id);

    expect(sendMessage).not.toHaveBeenCalled();
    expect(app.value.heldSends[id]).toBeTypeOf("number");
    expect(app.value.composerSessions).toHaveLength(1);
    expect(app.value.activeComposerId).toBeNull();

    await vi.advanceTimersByTimeAsync(5_000);

    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(app.value.composerSessions).toEqual([]);
    expect(app.value.heldSends[id]).toBeUndefined();
  });

  it("undo_send_cancels_the_hold", async () => {
    vi.useFakeTimers();
    seedAccount();
    app.value.sendDelay = 5;
    openComposer({ to: "a@example.org" });
    const id = app.value.composerSessions[0].id;

    await sendComposer(id);
    expect(app.value.activeComposerId).toBeNull();
    undoSend(id);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(sendMessage).not.toHaveBeenCalled();
    expect(app.value.composerSessions).toHaveLength(1);
    expect(app.value.heldSends[id]).toBeUndefined();
    expect(app.value.activeComposerId).toBe(id);
    expect(app.value.lastNotice).toBe("Send undone");
  });

  it("send_blocks_invalid_recipient", async () => {
    seedAccount();
    openComposer({ to: "nope" });

    await sendComposer(app.value.composerSessions[0].id);

    expect(sendMessage).not.toHaveBeenCalled();
    expect(app.value.lastError).toContain("invalid recipient");
    expect(app.value.composerSessions).toHaveLength(1);
  });

  it("minimize_flushes_and_syncs", async () => {
    vi.useFakeTimers();
    seedAccount();
    openComposer({ subject: "keep" });
    const id = app.value.composerSessions[0].id;

    minimizeComposer();
    await vi.runAllTimersAsync();

    expect(app.value.activeComposerId).toBeNull();
    expect(saveDraft).toHaveBeenCalledWith(id, expect.anything());
    expect(syncDraft).toHaveBeenCalledWith(id);
  });

  it("sync_error_then_retry_recovers", async () => {
    seedAccount();
    listDrafts.mockResolvedValue([{ id: "x", draft: saved({ subject: "s" }) }]);
    await restoreComposerSessions();
    syncDraft
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(undefined);

    await syncComposerNow("x");
    expect(app.value.composerSessions[0].syncState).toBe("error");

    await syncComposerNow("x");
    expect(app.value.composerSessions[0].syncState).toBe("synced");
  });

  it("marks_the_original_answered_after_a_reply_is_sent", async () => {
    seedAccount();
    openComposer(
      { to: "a@example.org", subject: "Re: hi" },
      {
        inReplyTo: "<orig@example.org>",
        references: ["<orig@example.org>"],
        answered: [{ mailboxId: "inbox", serverUid: 7, flags: ["Seen"], keywords: [] }],
      },
    );
    const id = app.value.composerSessions[0].id;

    await sendComposer(id);

    await vi.waitFor(() => {
      expect(storeFlagsBatch).toHaveBeenCalledWith("inbox", "Answered", true, [
        { serverUid: 7, flags: ["Seen", "Answered"] },
      ]);
    });
  });

  it("marks_the_original_forwarded_after_a_forward_is_sent", async () => {
    seedAccount();
    openComposer(
      { to: "a@example.org", subject: "Fwd: hi" },
      {
        forwarded: [{ mailboxId: "inbox", serverUid: 9, flags: [], keywords: ["work"] }],
      },
    );
    const id = app.value.composerSessions[0].id;

    await sendComposer(id);

    await vi.waitFor(() => {
      expect(storeKeywordsBatch).toHaveBeenCalledWith("inbox", [
        { serverUid: 9, flags: [], keywords: ["work", "$Forwarded"] },
      ]);
    });
  });

  it("forward_marker_uses_the_freshest_cached_flags", async () => {
    seedAccount();
    vi.mocked(api.getCachedMessage).mockResolvedValueOnce({
      envelope: { flags: ["Seen"], keywords: ["keep"] },
    } as never);
    openComposer(
      { to: "a@example.org", subject: "Fwd: hi" },
      {
        forwarded: [{ mailboxId: "inbox", serverUid: 9, flags: [], keywords: ["stale"] }],
      },
    );
    const id = app.value.composerSessions[0].id;

    await sendComposer(id);

    await vi.waitFor(() => {
      expect(storeKeywordsBatch).toHaveBeenCalledWith("inbox", [
        { serverUid: 9, flags: ["Seen"], keywords: ["keep", "$Forwarded"] },
      ]);
    });
  });

  it("forwards_a_message_as_an_rfc822_attachment", async () => {
    seedAccount();
    const raw = "RnJvbTogYWxpY2VAZXhhbXBsZS5vcmcNCg0KYm9keQ==";
    getMessageRaw.mockResolvedValue(raw);
    const envelope: Envelope = {
      id: "m1",
      mailboxId: "inbox",
      subject: "Quarterly report",
      from: [{ name: "Alice", addr: "alice@example.org" }],
      to: [],
      date: null,
      receivedAt: null,
      flags: ["Seen"],
      keywords: [],
      hasAttachment: false,
      size: 100,
      serverUid: 7,
      messageId: "<m1@example.org>",
      threadId: null,
      sources: [{ mailboxId: "inbox", serverUid: 7 }],
    };

    await forwardAsAttachment(envelope);

    expect(getMessageRaw).toHaveBeenCalledWith("inbox", 7);
    const session = app.value.composerSessions[0];
    expect(session.draft.subject).toBe("Fwd: Quarterly report");
    expect(session.draft.html).toBe("<p></p>");
    expect(session.attachments).toEqual([
      {
        name: "Quarterly report.eml",
        mime: "message/rfc822",
        size: expect.any(Number),
        dataBase64: raw,
      },
    ]);
    expect(session.threading.forwarded?.[0]).toMatchObject({
      mailboxId: "inbox",
      serverUid: 7,
    });
  });

  it("clearing_a_saved_draft_deletes_its_row_on_flush", async () => {
    seedAccount();
    openComposer({ subject: "typed" });
    const id = app.value.composerSessions[0].id;
    await flushComposerSave(id);
    expect(saveDraft).toHaveBeenCalledTimes(1);

    app.value.composerSessions[0].draft.subject = "";
    await flushComposerSave(id);

    expect(deleteDraft).toHaveBeenCalledWith(id);
    expect(app.value.composerSessions[0].saveState).toBe("idle");
  });

  it("send_extracts_addresses_from_display_name_recipients", async () => {
    seedAccount();
    openComposer({
      to: '"Alice Smith" <alice@example.org>, bob@example.org',
      cc: "Carol <carol@example.org>",
    });
    const id = app.value.composerSessions[0].id;

    await sendComposer(id);

    expect(sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        to: ["alice@example.org", "bob@example.org"],
        cc: ["carol@example.org"],
      }),
    );
  });

  it("reply_uses_the_account_owning_the_message_folder", async () => {
    app.value.accounts = [
      { id: "account-1", dbId: "db-1", name: "Work", email: "work@example.org", hasImap: true, hasSmtp: true },
      { id: "account-2", dbId: "db-2", name: "Home", email: "home@example.org", hasImap: true, hasSmtp: true },
    ] as AccountDto[];
    app.value.folders = [
      { id: "inbox-work", accountId: "db-1", name: "INBOX", role: "Inbox", sourceIds: [] },
      { id: "inbox-home", accountId: "db-2", name: "INBOX", role: "Inbox", sourceIds: [] },
    ] as any;
    app.value.selectedFolderId = null;
    app.value.message = {
      envelope: {
        id: "m-home",
        mailboxId: "inbox-home",
        subject: "Hi",
        from: [{ name: "Alice", addr: "alice@example.org" }],
        to: [],
        date: null,
        receivedAt: null,
        flags: [],
        keywords: [],
        hasAttachment: false,
        size: 10,
        serverUid: 7,
        messageId: "<m-home@example.org>",
        threadId: null,
        sources: [{ mailboxId: "inbox-home", serverUid: 7 }],
      },
      headers: { messageId: "<m-home@example.org>", references: [], replyTo: [], cc: [] },
      text: "hello",
      html: null,
      attachments: [],
      parts: [],
    } as any;

    await openReplyComposer("reply");

    expect(app.value.composerSessions[0].accountId).toBe("account-2");
  });

  it("adopts_a_server_draft_once_and_reopens_its_tab", async () => {
    seedAccount();
    adoptDraftApi.mockResolvedValue({
      id: "remote-7",
      draft: saved({ to: "a@example.org", subject: "Resume me", html: "<p>hello</p>" }),
    });
    const envelope: Envelope = {
      id: "m1",
      mailboxId: "drafts",
      subject: "Resume me",
      from: [{ name: "Me", addr: "me@example.org" }],
      to: [{ name: null, addr: "a@example.org" }],
      date: null,
      receivedAt: null,
      flags: ["Draft"],
      keywords: [],
      hasAttachment: false,
      size: 100,
      serverUid: 7,
      messageId: "<m1@example.org>",
      threadId: null,
      sources: [{ mailboxId: "drafts", serverUid: 7 }],
    };

    await adoptServerDraft(envelope);

    expect(adoptDraftApi).toHaveBeenCalledWith("drafts", 7);
    expect(app.value.composerSessions).toHaveLength(1);
    expect(app.value.composerSessions[0].id).toBe("remote-7");
    expect(app.value.composerSessions[0].draft.subject).toBe("Resume me");
    expect(app.value.composerSessions[0].minimized).toBe(false);
    expect(app.value.composerSessions[0].expanded).toBe(false);
    expect(app.value.activeComposerId).toBe("remote-7");

    await adoptServerDraft(envelope);

    expect(app.value.composerSessions).toHaveLength(1);
    expect(app.value.activeComposerId).toBe("remote-7");
  });
});
