import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { describe, expect, it, vi } from "vitest";
import MessageContextMenu from "./MessageContextMenu.svelte";

function menuProps(overrides: Record<string, unknown> = {}) {
  return {
    x: 10,
    y: 10,
    seen: false,
    selectionCount: 1,
    onMarkSeen: vi.fn(),
    onMove: vi.fn(),
    onForwardAttachment: vi.fn(),
    onCreateRule: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  };
}

describe("MessageContextMenu", () => {
  it("focuses the first action and invokes the callbacks", async () => {
    const props = menuProps();
    render(MessageContextMenu, { props });

    await waitFor(() =>
      expect(screen.getByRole("menuitem", { name: "Mark as read" })).toHaveFocus()
    );
    await fireEvent.click(screen.getByRole("menuitem", { name: "Mark as read" }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Archive" }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Create rule from sender…" }));

    expect(props.onMarkSeen).toHaveBeenCalledWith(true);
    expect(props.onMove).toHaveBeenCalledWith("Archive");
    expect(props.onCreateRule).toHaveBeenCalled();
  });

  it("offers the inverse read action and closes on Escape", async () => {
    const props = menuProps({ seen: true });
    render(MessageContextMenu, { props });

    expect(screen.getByRole("menuitem", { name: "Mark as unread" })).toBeInTheDocument();
    await fireEvent.keyDown(window, { key: "Escape" });

    expect(props.onClose).toHaveBeenCalled();
  });

  it("moves focus with the arrow keys", async () => {
    render(MessageContextMenu, { props: menuProps() });

    const first = screen.getByRole("menuitem", { name: "Mark as read" });
    await waitFor(() => expect(first).toHaveFocus());
    await fireEvent.keyDown(window, { key: "ArrowDown" });

    expect(screen.getByRole("menuitem", { name: "Archive" })).toHaveFocus();
  });

  it("names a bulk menu with the selection size", () => {
    render(MessageContextMenu, { props: menuProps({ selectionCount: 3 }) });

    expect(screen.getByRole("menu", { name: "3 message actions" })).toBeInTheDocument();
    expect(
      screen.queryByRole("menuitem", { name: "Forward as attachment…" }),
    ).not.toBeInTheDocument();
  });

  it("forwards a single message as an attachment", async () => {
    const props = menuProps();
    render(MessageContextMenu, { props });

    await fireEvent.click(
      screen.getByRole("menuitem", { name: "Forward as attachment…" }),
    );
    expect(props.onForwardAttachment).toHaveBeenCalled();
  });
});
