import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listOutbox: vi.fn(),
  retryOutbox: vi.fn(),
  reopenOutboxEntry: vi.fn(),
  discardOutboxEntry: vi.fn(),
  pollAccountErrors: vi.fn(),
  app: {
    value: {
      outboxAccountId: "account-1" as string | null,
      accounts: [{ id: "account-1", name: "Test" }],
      theme: "system" as const,
    },
  },
}));

vi.mock("./api", () => ({
  api: {
    listOutbox: mocks.listOutbox,
    retryOutbox: mocks.retryOutbox,
    reopenOutboxEntry: mocks.reopenOutboxEntry,
    discardOutboxEntry: mocks.discardOutboxEntry,
  },
}));
vi.mock("./stores.svelte", () => ({
  app: mocks.app,
  pollAccountErrors: mocks.pollAccountErrors,
}));

import Outbox from "./Outbox.svelte";

describe("Outbox", () => {
  beforeEach(() => {
    mocks.app.value.outboxAccountId = "account-1";
    mocks.listOutbox.mockReset().mockResolvedValue([
      {
        id: 7,
        kind: "Send",
        detail: "Send a queued message",
        createdAt: 0,
        attempts: 3,
        lastError: "auth failed",
        failedAt: 123,
      },
    ]);
    mocks.reopenOutboxEntry.mockReset().mockResolvedValue(undefined);
    mocks.discardOutboxEntry.mockReset().mockResolvedValue(undefined);
  });

  it("failed_rows_show_retry", async () => {
    render(Outbox);

    expect(await screen.findByText("Failed")).toBeInTheDocument();
    const retry = screen.getByRole("button", { name: "Retry" });
    await fireEvent.click(retry);
    expect(mocks.reopenOutboxEntry).toHaveBeenCalledWith(7);
    await waitFor(() => expect(mocks.listOutbox).toHaveBeenCalledTimes(2));
  });

  it("discard_requires_confirmation", async () => {
    render(Outbox);

    const discard = await screen.findByRole("button", { name: "Discard" });
    await fireEvent.click(discard);
    expect(mocks.discardOutboxEntry).not.toHaveBeenCalled();

    await fireEvent.click(screen.getByRole("button", { name: "Confirm discard" }));
    expect(mocks.discardOutboxEntry).toHaveBeenCalledWith(7);
  });

  it("outbox_chips_have_labels", async () => {
    mocks.listOutbox.mockResolvedValue([
      {
        id: 1,
        kind: "Send",
        detail: "Send a queued message",
        createdAt: 0,
        attempts: 0,
        lastError: null,
        failedAt: null,
      },
      {
        id: 2,
        kind: "Send",
        detail: "Send a queued message",
        createdAt: 0,
        attempts: 3,
        lastError: "auth failed",
        failedAt: 123,
      },
    ]);
    render(Outbox);

    expect(await screen.findByText("Pending")).toBeInTheDocument();
    expect(screen.getByText("Failed")).toBeInTheDocument();
  });

  it("escape_closes_the_outbox", async () => {
    render(Outbox);
    await screen.findByText("Failed");

    await fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });

    expect(mocks.app.value.outboxAccountId).toBeNull();
  });
});
