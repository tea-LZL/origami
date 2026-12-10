import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  editorFocus: vi.fn(),
  readDroppedFile: vi.fn(),
  dragDropHandler: null as ((event: { payload: Record<string, unknown> }) => void) | null,
}));

vi.mock("@tiptap/core", () => ({
  Editor: class MockEditor {
    commands = { focus: mocks.editorFocus };

    constructor(options: { onUpdate: (value: { editor: MockEditor }) => void }) {
      void options;
    }

    chain() {
      return {
        focus: () => ({ run: mocks.editorFocus }),
      };
    }

    getHTML() {
      return "<p></p>";
    }

    destroy() {}
  },
}));
vi.mock("@tiptap/starter-kit", () => ({ default: { configure: () => ({}) } }));
vi.mock("@tiptap/extension-image", () => ({
  default: { configure: () => ({ name: "image" }) },
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: async (handler: (event: { payload: Record<string, unknown> }) => void) => {
      mocks.dragDropHandler = handler;
      return () => {
        mocks.dragDropHandler = null;
      };
    },
  }),
}));
vi.mock("./api", () => ({
  api: { readDroppedFile: mocks.readDroppedFile },
}));
vi.mock("./stores.svelte", () => import("./composer-test-store.svelte"));

import ComposePane from "./ComposePane.svelte";
import {
  app,
  flushComposerSave,
  makeSession,
  minimizeComposer,
  resetComposerTestStore,
  scheduleComposerSave,
  sendComposer,
  syncComposerNow,
} from "./composer-test-store.svelte";

describe("ComposePane", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.dragDropHandler = null;
    mocks.readDroppedFile.mockReset();
    resetComposerTestStore();
  });

  it("focuses To for a new session", async () => {
    render(ComposePane);

    await waitFor(() => expect(screen.getByLabelText("To")).toHaveFocus());
  });

  it("autosave_state_changes_do_not_steal_subject_focus", async () => {
    app.value.composerSessions = [makeSession("session-1", { saveState: "saved" })];
    render(ComposePane);

    const pane = document.querySelector(".compose-pane")!;
    await waitFor(() => expect(pane).toHaveFocus());

    const subject = screen.getByLabelText("Subject");
    subject.focus();
    expect(subject).toHaveFocus();

    // Autosave flips saving/saved while the user types; the pane must not
    // reclaim focus on those transitions.
    app.value.composerSessions[0].saveState = "saving";
    await new Promise((resolve) => setTimeout(resolve, 30));
    app.value.composerSessions[0].saveState = "saved";
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(subject).toHaveFocus();
  });

  it("renders the active session subject", () => {
    render(ComposePane);

    expect(screen.getByLabelText("Subject")).toHaveValue("Draft subject");
    expect(screen.getByRole("heading", { name: "New message" })).toBeInTheDocument();
  });

  it("exposes_labelled_formatting_controls", () => {
    render(ComposePane);

    expect(screen.getByRole("button", { name: "Bold" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Bulleted list" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Link" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(screen.getByLabelText("Attach files")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Insert image" })).toBeInTheDocument();
  });

  it("minimizes from the header button", async () => {
    render(ComposePane);

    await fireEvent.click(screen.getByRole("button", { name: "Minimize composer" }));

    expect(minimizeComposer).toHaveBeenCalledTimes(1);
  });

  it("shows_saved_locally_for_saved_session", () => {
    app.value.composerSessions = [
      makeSession("session-1", { saveState: "saved", lastSavedAt: Date.now() }),
    ];
    render(ComposePane);

    expect(screen.getByText(/Saved locally/)).toBeInTheDocument();
  });

  it("schedules an autosave for the session", async () => {
    render(ComposePane);

    await waitFor(() => expect(scheduleComposerSave).toHaveBeenCalledWith("session-1"));
  });

  it("flushes on beforeunload", () => {
    render(ComposePane);

    window.dispatchEvent(new Event("beforeunload"));

    expect(flushComposerSave).toHaveBeenCalledWith("session-1");
  });

  it("shows_sync_retry_on_error", async () => {
    app.value.composerSessions = [makeSession("session-1", { syncState: "error" })];
    render(ComposePane);

    await fireEvent.click(screen.getByRole("button", { name: /Retry/i }));

    expect(syncComposerNow).toHaveBeenCalledWith("session-1");
  });

  it("native_drop_reads_the_dropped_path", async () => {
    mocks.readDroppedFile.mockResolvedValue({
      name: "dropped.pdf",
      mime: "application/pdf",
      size: 10,
      dataBase64: "AA==",
    });
    render(ComposePane);
    await waitFor(() => expect(mocks.dragDropHandler).not.toBeNull());

    mocks.dragDropHandler!({
      payload: { type: "drop", paths: ["/tmp/dropped.pdf"], position: { x: 1, y: 1 } },
    });

    await waitFor(() => expect(screen.getByText("dropped.pdf")).toBeInTheDocument());
    expect(mocks.readDroppedFile).toHaveBeenCalledWith("/tmp/dropped.pdf");
  });

  it("native_drop_enforces_the_25mb_total", async () => {
    const limit = 25 * 1024 * 1024;
    render(ComposePane);
    await waitFor(() => expect(mocks.dragDropHandler).not.toBeNull());

    mocks.readDroppedFile.mockResolvedValueOnce({
      name: "exact.bin",
      mime: "application/octet-stream",
      size: limit,
      dataBase64: "",
    });
    mocks.dragDropHandler!({
      payload: { type: "drop", paths: ["/tmp/exact.bin"], position: { x: 1, y: 1 } },
    });
    await waitFor(() => expect(screen.getByText("exact.bin")).toBeInTheDocument());

    mocks.readDroppedFile.mockResolvedValueOnce({
      name: "over.bin",
      mime: "application/octet-stream",
      size: 1,
      dataBase64: "",
    });
    mocks.dragDropHandler!({
      payload: { type: "drop", paths: ["/tmp/over.bin"], position: { x: 1, y: 1 } },
    });
    await waitFor(() => expect(app.value.lastError).toContain("25 MB"));
    expect(screen.queryByText("over.bin")).not.toBeInTheDocument();
  });

  it("cc_bcc_hidden_until_toggled", async () => {
    render(ComposePane);
    expect(screen.queryByLabelText("Cc")).not.toBeInTheDocument();

    await fireEvent.click(screen.getByRole("button", { name: "Cc/Bcc" }));

    expect(screen.getByLabelText("Cc")).toBeInTheDocument();
    expect(screen.getByLabelText("Bcc")).toBeInTheDocument();
  });

  it("ctrl_enter_sends", async () => {
    render(ComposePane);

    await fireEvent.keyDown(document.querySelector(".compose-pane")!, {
      key: "Enter",
      ctrlKey: true,
    });

    expect(sendComposer).toHaveBeenCalledWith("session-1");
  });

  it("ctrl_enter_ignored_outside_pane", async () => {
    render(ComposePane);
    const outside = document.createElement("input");
    document.body.appendChild(outside);
    outside.focus();

    await fireEvent.keyDown(outside, { key: "Enter", ctrlKey: true });

    expect(sendComposer).not.toHaveBeenCalled();
    outside.remove();
  });
});
