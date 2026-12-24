import { render, screen } from "@testing-library/svelte";
import { tick } from "svelte";
import { describe, expect, it, vi } from "vitest";
import VirtualListHarness from "../test/VirtualListHarness.svelte";
import VirtualListNativeHarness from "../test/VirtualListNativeHarness.svelte";

interface MockIntersectionObserverInstance {
  callback: IntersectionObserverCallback;
  options: IntersectionObserverInit | undefined;
  targets: Element[];
  disconnected: boolean;
}

function installMockIntersectionObserver() {
  const original = globalThis.IntersectionObserver;
  const instances: MockIntersectionObserverInstance[] = [];
  class MockIntersectionObserver {
    callback: IntersectionObserverCallback;
    options: IntersectionObserverInit | undefined;
    targets: Element[] = [];
    disconnected = false;
    constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
      this.callback = callback;
      this.options = options;
      instances.push(this);
    }
    observe(target: Element) {
      this.targets.push(target);
    }
    unobserve() {}
    disconnect() {
      this.disconnected = true;
    }
    takeRecords() {
      return [];
    }
  }
  globalThis.IntersectionObserver =
    MockIntersectionObserver as unknown as typeof IntersectionObserver;
  return {
    instances,
    restore() {
      globalThis.IntersectionObserver = original;
    },
  };
}

function triggerIntersection(observer: MockIntersectionObserverInstance) {
  observer.callback(
    [{ isIntersecting: true, target: observer.targets[0] } as IntersectionObserverEntry],
    observer as unknown as IntersectionObserver,
  );
}

describe("VirtualList", () => {
  it("provides a keyboard focus entry point and listbox semantics", () => {
    render(VirtualListHarness);
    const list = screen.getByRole("listbox", { name: "Messages" });

    expect(list).toHaveAttribute("tabindex", "0");
    expect(list).toHaveAttribute("aria-multiselectable", "true");
    expect(list).toHaveAttribute("aria-keyshortcuts", "J K ArrowDown ArrowUp Enter Space T S Shift+F10 Home End PageUp PageDown");
    expect(screen.getAllByRole("option")).toHaveLength(2);
    list.focus();
    expect(list).toHaveFocus();
  });

  it("marks unread rows for styling", () => {
    render(VirtualListHarness);
    const rows = screen.getAllByRole("option");
    expect(rows[0]).toHaveClass("unread");
    expect(rows[1]).not.toHaveClass("unread");
  });

  it("renders all rows natively without a virtual window", () => {
    const items = Array.from({ length: 25 }, (_, i) => `row-${i}`);
    const { container } = render(VirtualListNativeHarness, { props: { items } });
    const rows = screen.getAllByRole("option");
    expect(rows).toHaveLength(25);
    expect(container.querySelector(".spacer")).toBeNull();
    expect(container.querySelector(".window")).toBeNull();
    for (const row of rows) {
      expect((row as HTMLElement).style.height).toBe("40px");
      expect((row as HTMLElement).style.getPropertyValue("content-visibility")).toBe("auto");
      expect((row as HTMLElement).style.getPropertyValue("contain-intrinsic-size")).toBe(
        "auto 40px",
      );
    }
  });

  it("records scroll position without replacing rows and prefetches only changed ranges", async () => {
    const items = Array.from({ length: 40 }, (_, i) => `row-${i}`);
    const onScrollPosition = vi.fn();
    const onVisibleRange = vi.fn();
    render(VirtualListNativeHarness, {
      props: { items, onScrollPosition, onVisibleRange },
    });
    await tick();
    const list = screen.getByRole("listbox", { name: "Messages" });
    const firstRow = screen.getAllByRole("option")[0];
    expect(onVisibleRange).toHaveBeenCalledTimes(1);

    list.scrollTop = 320;
    list.dispatchEvent(new Event("scroll"));
    await tick();

    expect(onScrollPosition).toHaveBeenCalledWith(320);
    expect(onVisibleRange).toHaveBeenCalledTimes(2);
    expect(onVisibleRange).toHaveBeenLastCalledWith({ start: 6, end: 11 });
    expect(screen.getAllByRole("option")[0]).toBe(firstRow);
    expect(screen.getAllByRole("option")).toHaveLength(40);

    // Repeating the same scroll position does not re-emit the same range.
    list.dispatchEvent(new Event("scroll"));
    await tick();
    expect(onVisibleRange).toHaveBeenCalledTimes(2);
  });

  it("restores scrollTop on mount from restoreScroll", async () => {
    const items = Array.from({ length: 10 }, (_, i) => `row-${i}`);
    render(VirtualListNativeHarness, {
      props: { items, restoreScroll: 240, restoreKey: "inbox" },
    });
    await tick();
    const list = screen.getByRole("listbox", { name: "Messages" });
    expect(list.scrollTop).toBe(240);
  });

  it("loads more when the bottom sentinel intersects the scroller", async () => {
    const mock = installMockIntersectionObserver();
    try {
      const onEndReached = vi.fn();
      const items = ["a", "b"];
      render(VirtualListNativeHarness, { props: { items, onEndReached } });
      await tick();
      const list = screen.getByRole("listbox", { name: "Messages" });
      const sentinel = list.querySelector("[data-list-sentinel]");
      const observer = mock.instances.find((entry) => entry.targets.includes(sentinel!))!;
      expect(observer.options?.root).toBe(list);
      expect(observer.options?.rootMargin).toBe("400px");
      expect(observer.targets[0]).toBe(sentinel);

      triggerIntersection(observer);
      expect(onEndReached).toHaveBeenCalledTimes(1);
    } finally {
      mock.restore();
    }
  });

  it("caps rendered rows at 600 and follows the active row", async () => {
    const items = Array.from({ length: 800 }, (_, i) => `item-${i}`);
    const { container, rerender } = render(VirtualListNativeHarness, {
      props: { items, itemHeight: 40, restoreKey: "inbox" },
    });
    await tick();
    let rows = container.querySelectorAll(".row");
    expect(rows).toHaveLength(600);
    expect(rows[0]).toHaveAttribute("data-item-id", "item-0");
    expect(rows[599]).toHaveAttribute("data-item-id", "item-599");

    rerender({ items, itemHeight: 40, restoreKey: "inbox", activeId: "item-700" });
    await tick();
    rows = container.querySelectorAll(".row");
    expect(rows).toHaveLength(600);
    expect(rows[0]).toHaveAttribute("data-item-id", "item-200");
    expect(container.querySelector('[data-item-id="item-700"]')).toHaveAttribute("tabindex", "0");

    rerender({ items, itemHeight: 40, restoreKey: "inbox", activeId: "item-5" });
    await tick();
    rows = container.querySelectorAll(".row");
    expect(rows).toHaveLength(600);
    expect(rows[0]).toHaveAttribute("data-item-id", "item-0");
    expect(container.querySelector('[data-item-id="item-5"]')).toHaveAttribute("tabindex", "0");
  });

  it("restores a deep scroll position into a >600 list with that row mounted", async () => {
    const items = Array.from({ length: 800 }, (_, i) => `item-${i}`);
    const { container } = render(VirtualListNativeHarness, {
      props: { items, itemHeight: 40, restoreScroll: 700 * 40, restoreKey: "inbox" },
    });
    await tick();
    const list = screen.getByRole("listbox", { name: "Messages" });
    const rows = container.querySelectorAll(".row");
    expect(rows).toHaveLength(600);
    expect(rows[0]).toHaveAttribute("data-item-id", "item-200");
    const row = container.querySelector('[data-item-id="item-700"]');
    expect(row).toBeTruthy();
    // The saved offset is absolute in the full list; scrollTop is local to the
    // mounted window, so row 700 lands at the top of the viewport.
    expect(list.scrollTop).toBe(700 * 40 - 200 * 40);
  });

  it("restores scroll with an active row that also fits in the window", async () => {
    const items = Array.from({ length: 800 }, (_, i) => `item-${i}`);
    const { container } = render(VirtualListNativeHarness, {
      props: {
        items,
        itemHeight: 40,
        restoreScroll: 700 * 40,
        restoreKey: "inbox",
        activeId: "item-690",
      },
    });
    await tick();
    const list = screen.getByRole("listbox", { name: "Messages" });
    const rows = container.querySelectorAll(".row");
    const active = container.querySelector('[data-item-id="item-690"]');
    expect(active).toBeTruthy();
    expect(active).toHaveAttribute("tabindex", "0");
    expect(container.querySelector('[data-item-id="item-700"]')).toBeTruthy();
    // The restored row is the row at the top of the viewport, even if the
    // active-follow pass moved the slice while restore was queued.
    const start = Number(rows[0]!.getAttribute("data-item-id")!.replace("item-", ""));
    expect(start + list.scrollTop / 40).toBe(700);
  });

  it("keeps the restore window when restoreKey changes with the same active row", async () => {
    const items = Array.from({ length: 800 }, (_, i) => `item-${i}`);
    const { container, rerender } = render(VirtualListNativeHarness, {
      props: {
        items,
        itemHeight: 40,
        restoreScroll: 100 * 40,
        restoreKey: "inbox:all",
        activeId: "item-100",
      },
    });
    await tick();
    rerender({
      items,
      itemHeight: 40,
      restoreScroll: 700 * 40,
      restoreKey: "archive:all",
      activeId: "item-100",
    });
    await tick();
    const list = screen.getByRole("listbox", { name: "Messages" });
    const rows = container.querySelectorAll(".row");
    // Restore row wins when both cannot fit in the 600-row window.
    expect(rows[599]).toHaveAttribute("data-item-id", "item-700");
    expect(container.querySelector('[data-item-id="item-100"]')).toBeNull();
    const start = Number(rows[0]!.getAttribute("data-item-id")!.replace("item-", ""));
    expect(start + list.scrollTop / 40).toBe(700);
  });

  it("resets the mounted window to the top when a search restore key starts at 0", async () => {
    const items = Array.from({ length: 800 }, (_, i) => `item-${i}`);
    const { container, rerender } = render(VirtualListNativeHarness, {
      props: {
        items,
        itemHeight: 40,
        restoreScroll: 700 * 40,
        restoreKey: "inbox:all:browse",
      },
    });
    await tick();
    expect(container.querySelectorAll(".row")[0]).toHaveAttribute("data-item-id", "item-200");

    // Entering search changes the key and restores to 0: the mounted window
    // goes back to the top instead of staying where the folder was scrolled.
    rerender({
      items,
      itemHeight: 40,
      restoreScroll: 0,
      restoreKey: "inbox:all:search",
    });
    await tick();
    const list = screen.getByRole("listbox", { name: "Messages" });
    let rows = container.querySelectorAll(".row");
    expect(rows).toHaveLength(600);
    expect(rows[0]).toHaveAttribute("data-item-id", "item-0");
    expect(list.scrollTop).toBe(0);

    // Keystrokes within the same search keep the key stable: scrolling the
    // results is not reset by further prop updates.
    list.scrollTop = 4000;
    rerender({
      items,
      itemHeight: 40,
      restoreScroll: 0,
      restoreKey: "inbox:all:search",
    });
    await tick();
    rows = container.querySelectorAll(".row");
    expect(rows[0]).toHaveAttribute("data-item-id", "item-0");
    expect(list.scrollTop).toBe(4000);

    // Clearing search changes the key back to browse and reapplies the
    // folder's saved offset.
    rerender({
      items,
      itemHeight: 40,
      restoreScroll: 700 * 40,
      restoreKey: "inbox:all:browse",
    });
    await tick();
    rows = container.querySelectorAll(".row");
    expect(rows[0]).toHaveAttribute("data-item-id", "item-200");
    expect(list.scrollTop).toBe(500 * 40);
  });

  it("records absolute scroll offsets so a shifted slice restores the same row", async () => {
    const items = Array.from({ length: 800 }, (_, i) => `item-${i}`);
    const onScrollPosition = vi.fn();
    const first = render(VirtualListNativeHarness, {
      props: {
        items,
        itemHeight: 40,
        restoreScroll: 500 * 40,
        restoreKey: "inbox",
        onScrollPosition,
      },
    });
    await tick();
    const firstList = screen.getByRole("listbox", { name: "Messages" });
    firstList.scrollTop = 13000;
    firstList.dispatchEvent(new Event("scroll"));
    await tick();
    expect(onScrollPosition).toHaveBeenLastCalledWith(200 * 40 + 13000);
    first.unmount();

    const second = render(VirtualListNativeHarness, {
      props: {
        items,
        itemHeight: 40,
        restoreScroll: 200 * 40 + 13000,
        restoreKey: "inbox",
      },
    });
    await tick();
    const secondList = screen.getByRole("listbox", { name: "Messages" });
    const rows = second.container.querySelectorAll(".row");
    const start = Number(rows[0]!.getAttribute("data-item-id")!.replace("item-", ""));
    expect(start + secondList.scrollTop / 40).toBe(525);
    expect(second.container.querySelector('[data-item-id="item-525"]')).toBeTruthy();
  });

  it("runs the end fallback once on mount when IntersectionObserver is unavailable", async () => {
    const original = globalThis.IntersectionObserver;
    globalThis.IntersectionObserver =
      undefined as unknown as typeof IntersectionObserver;
    try {
      const onEndReached = vi.fn();
      render(VirtualListNativeHarness, {
        props: { items: ["a", "b"], onEndReached },
      });
      await tick();
      expect(onEndReached).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.IntersectionObserver = original;
    }
  });

  it("compensates scrollTop once for a tail append after scrolling over the cap", async () => {
    const initial = Array.from({ length: 600 }, (_, i) => `item-${i}`);
    const { container, rerender } = render(VirtualListNativeHarness, {
      props: { items: initial, itemHeight: 40, restoreScroll: 5000, restoreKey: "inbox" },
    });
    await tick();
    const list = screen.getByRole("listbox", { name: "Messages" });
    expect(container.querySelectorAll(".row")).toHaveLength(600);
    expect(list.scrollTop).toBe(5000);

    list.scrollTop = 5000;
    list.dispatchEvent(new Event("scroll"));
    await tick();

    const next = [...initial, ...Array.from({ length: 100 }, (_, i) => `item-${600 + i}`)];
    rerender({ items: next, itemHeight: 40, restoreScroll: 5000, restoreKey: "inbox" });
    await tick();

    const rows = container.querySelectorAll(".row");
    expect(rows).toHaveLength(600);
    expect(rows[0]).toHaveAttribute("data-item-id", "item-100");
    expect(rows[599]).toHaveAttribute("data-item-id", "item-699");
    // 100 dropped rows * 40px were removed above the viewport.
    expect(list.scrollTop).toBe(1000);
  });

  it("does not compensate scrollTop for a mid-list thread expansion", async () => {
    const items = Array.from({ length: 700 }, (_, i) => `item-${i}`);
    const { container, rerender } = render(VirtualListNativeHarness, {
      props: { items, itemHeight: 40, restoreScroll: 5000, restoreKey: "inbox" },
    });
    await tick();
    const list = screen.getByRole("listbox", { name: "Messages" });
    list.scrollTop = 5000;
    list.dispatchEvent(new Event("scroll"));
    await tick();

    const expanded = [...items.slice(0, 300), "thread-child", ...items.slice(300)];
    rerender({ items: expanded, itemHeight: 40, restoreScroll: 5000, restoreKey: "inbox" });
    await tick();

    const rows = container.querySelectorAll(".row");
    expect(list.scrollTop).toBe(5000);
    expect(rows).toHaveLength(600);
    expect(rows[0]).toHaveAttribute("data-item-id", "item-25");
  });

  it("shifts the window up at the top sentinel and keeps the viewport fixed", async () => {
    const mock = installMockIntersectionObserver();
    try {
      const items = Array.from({ length: 800 }, (_, i) => `item-${i}`);
      const { container } = render(VirtualListNativeHarness, {
        props: { items, itemHeight: 40, restoreScroll: 700 * 40, restoreKey: "inbox" },
      });
      await tick();
      const list = screen.getByRole("listbox", { name: "Messages" });
      const topSentinel = list.querySelector("[data-list-top]");
      const observer = mock.instances.find((entry) => entry.targets.includes(topSentinel!))!;

      list.scrollTop = 0;
      list.dispatchEvent(new Event("scroll"));
      await tick();
      triggerIntersection(observer);
      await tick();

      const rows = container.querySelectorAll(".row");
      expect(rows[0]).toHaveAttribute("data-item-id", "item-0");
      expect(container.querySelector('[data-item-id="item-200"]')).toBeTruthy();
      // 200 rows were prepended above the viewport; scrollTop moved by 200*40.
      expect(list.scrollTop).toBe(200 * 40);
    } finally {
      mock.restore();
    }
  });

  it("shifts the window down at the bottom sentinel within loaded rows", async () => {
    const mock = installMockIntersectionObserver();
    try {
      const items = Array.from({ length: 800 }, (_, i) => `item-${i}`);
      const onEndReached = vi.fn();
      const { container } = render(VirtualListNativeHarness, {
        props: { items, itemHeight: 40, restoreKey: "inbox", onEndReached },
      });
      await tick();
      const list = screen.getByRole("listbox", { name: "Messages" });
      const bottomSentinel = list.querySelector("[data-list-sentinel]");
      const observer = mock.instances.find((entry) => entry.targets.includes(bottomSentinel!))!;

      list.scrollTop = 20000;
      list.dispatchEvent(new Event("scroll"));
      await tick();
      triggerIntersection(observer);
      await tick();

      const rows = container.querySelectorAll(".row");
      expect(rows[0]).toHaveAttribute("data-item-id", "item-200");
      expect(rows[599]).toHaveAttribute("data-item-id", "item-799");
      expect(list.scrollTop).toBe(20000 - 200 * 40);
      expect(onEndReached).not.toHaveBeenCalled();
    } finally {
      mock.restore();
    }
  });

  it("scrolls immediately on wheel without waiting for animation frames", () => {
    render(VirtualListHarness);
    const list = screen.getByRole("listbox", { name: "Messages" });
    Object.defineProperty(list, "clientHeight", { value: 400, configurable: true });
    Object.defineProperty(list, "scrollHeight", { value: 2000, configurable: true });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const event = new WheelEvent("wheel", { deltaY: 240, deltaMode: 0, cancelable: true });
    list.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    expect(list.scrollTop).toBe(240);
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    warn.mockRestore();
    error.mockRestore();
  });

  it("converts wheel line deltas to pixels immediately", () => {
    render(VirtualListHarness);
    const list = screen.getByRole("listbox", { name: "Messages" });
    Object.defineProperty(list, "clientHeight", { value: 400, configurable: true });
    Object.defineProperty(list, "scrollHeight", { value: 2000, configurable: true });

    const event = new WheelEvent("wheel", { deltaY: 3, deltaMode: 1, cancelable: true });
    list.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    expect(list.scrollTop).toBe(99);
  });

  it("converts wheel page deltas to pixels immediately", () => {
    render(VirtualListHarness);
    const list = screen.getByRole("listbox", { name: "Messages" });
    Object.defineProperty(list, "clientHeight", { value: 400, configurable: true });
    Object.defineProperty(list, "scrollHeight", { value: 2000, configurable: true });

    const event = new WheelEvent("wheel", { deltaY: 1, deltaMode: 2, cancelable: true });
    list.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    expect(list.scrollTop).toBe(400);
  });

  it("leaves ctrl+wheel pinch-zoom untouched", () => {
    render(VirtualListHarness);
    const list = screen.getByRole("listbox", { name: "Messages" });
    Object.defineProperty(list, "clientHeight", { value: 400, configurable: true });
    Object.defineProperty(list, "scrollHeight", { value: 2000, configurable: true });

    const event = new WheelEvent("wheel", {
      deltaY: 240,
      deltaMode: 0,
      ctrlKey: true,
      cancelable: true,
    });
    list.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(false);
    expect(list.scrollTop).toBe(0);
  });
});
