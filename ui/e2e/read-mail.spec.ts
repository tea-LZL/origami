import { expect, test, type Page } from "@playwright/test";
import { envelope, message } from "./fixtures";
import { installTauri, lastCall } from "./tauri";

/** Scroll the list, open the row in the middle of the viewport, then go Back.
    Asserts the scroll offset and the selected row survive the round trip. */
async function openMiddleRowAndGoBack(page: Page) {
  const list = page.getByRole("listbox", { name: "Messages" });
  const virtual = page.locator(".virtual");
  await expect(list).toBeVisible();
  // Scroll deterministically, then wait for the virtual window to follow so
  // the click lands on a row that is already in view.
  await virtual.evaluate((node) => (node.scrollTop = 800));
  await expect
    .poll(() => page.locator(".row").first().getAttribute("data-item-id"))
    .not.toBe("envelope-1");
  const scrollBefore = await virtual.evaluate((node) => node.scrollTop);

  // Click a row in the middle of the viewport: Playwright never has to
  // scroll the list to reach it, so the recorded position is the user's.
  const box = (await virtual.boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);

  // The reader replaces the list: one page, not two panes.
  await expect(list).toHaveCount(0);
  const heading = page.getByRole("heading", { name: /Message \d+/ });
  await expect(heading).toBeVisible();
  const openedId = `envelope-${(await heading.textContent())!.replace("Message ", "")}`;
  const back = page.getByRole("button", { name: "Back to messages" });
  await expect(back).toBeVisible();
  await back.click();

  // Back returns to the same scroll position with the row still selected.
  await expect(list).toBeVisible();
  await expect
    .poll(() => page.locator(".virtual").evaluate((node) => node.scrollTop))
    .toBe(scrollBefore);
  await expect(page.locator(`.row[data-item-id="${openedId}"]`)).toHaveClass(/active/);
  await expect(list).toBeFocused();
}

test("opens a message from the list and renders the cached body", async ({ page }) => {
  const target = envelope(1, "Quarterly planning notes");
  const other = envelope(2, "Second message", ["Seen"]);
  await installTauri(page, {
    envelopes: [target, other],
    messages: { "inbox:1": message(target, "Hello from the reading pane.") },
  });
  await page.goto("/");

  const row = page.getByRole("option", { name: /Quarterly planning notes/ });
  await expect(row).toBeVisible();
  await expect(page.locator(".sidebar .folder-name").filter({ hasText: "Inbox" })).toBeVisible();
  await row.click();

  await expect(page.getByRole("heading", { name: "Quarterly planning notes" })).toBeVisible();
  await expect(page.locator("[aria-label='Message body'] pre")).toHaveText(
    "Hello from the reading pane.",
  );
  expect(await lastCall(page, "get_cached_message")).toBeDefined();
  await expect
    .poll(async () => (await lastCall(page, "store_flags"))?.args.flags)
    .toContain("Seen");
});

test("double click opens the message in the full-app reader", async ({ page }) => {
  const target = envelope(1, "Full app target");
  await installTauri(page, {
    envelopes: [target],
    messages: { "inbox:1": message(target, "Full app body.") },
  });
  await page.goto("/");

  const row = page.getByRole("option", { name: /Full app target/ });
  await expect(row).toBeVisible();
  await row.dblclick();

  await expect(page.getByRole("heading", { name: "Full app target" })).toBeVisible();
  await expect(page.getByRole("listbox", { name: "Messages" })).toHaveCount(0);
  await expect(page.locator(".sidebar")).toHaveCount(0);
  await expect(page.locator("[aria-label='Message body'] pre")).toHaveText("Full app body.");
  // The full-app reader is transient: it must not rewrite the saved layout.
  const storedLayout = await page.evaluate(() => {
    const raw = localStorage.getItem("origami-preferences");
    return raw ? (JSON.parse(raw) as { layout?: string }).layout : null;
  });
  expect(storedLayout).not.toBe("reading");

  await page.getByRole("button", { name: "Back to messages" }).click();
  await expect(page.getByRole("listbox", { name: "Messages" })).toBeVisible();
  await expect(page.getByRole("listbox", { name: "Messages" })).toBeFocused();
  await expect(page.locator(".sidebar .folder-name").filter({ hasText: "Inbox" })).toBeVisible();

  const again = page.getByRole("option", { name: /Full app target/ });
  await again.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("listbox", { name: "Messages" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("listbox", { name: "Messages" })).toBeVisible();
  await expect(page.getByRole("listbox", { name: "Messages" })).toBeFocused();
  await expect(page.locator(".sidebar .folder-name").filter({ hasText: "Inbox" })).toBeVisible();

  // The titlebar "Show message list" control restores the saved layout and
  // keeps the open message, without a trip through Back.
  await page.getByRole("option", { name: /Full app target/ }).dblclick();
  await expect(page.getByRole("listbox", { name: "Messages" })).toHaveCount(0);
  await page.getByRole("button", { name: "Show message list" }).click();
  await expect(page.getByRole("listbox", { name: "Messages" })).toBeVisible();
  await expect(page.locator(".sidebar .folder-name").filter({ hasText: "Inbox" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Full app target" })).toBeVisible();
});

test("short HTML messages end the sheet after their content", async ({ page }) => {
  const target = envelope(1, "Short HTML");
  const short = message(target, "Short body.");
  await installTauri(page, {
    envelopes: [target],
    messages: { "inbox:1": { ...short, html: "<p>Short body.</p>" } },
  });
  await page.goto("/");
  await page.getByRole("option", { name: /Short HTML/ }).click();

  const frame = page.locator(".frame-wrap.measured");
  await expect(frame).toBeVisible();
  const frameBox = (await frame.boundingBox())!;
  expect(frameBox.height).toBeGreaterThanOrEqual(180);
  expect(frameBox.height).toBeLessThan(300);

  const bodyBox = (await page.locator("[aria-label='Message body']").boundingBox())!;
  const messageBox = (await page.locator(".message").boundingBox())!;
  expect(bodyBox.height).toBeLessThan(messageBox.height - 80);
});

test("narrow reader: back restores the list scroll and the selected row", async ({ page }) => {
  await page.setViewportSize({ width: 700, height: 900 });
  const rows = Array.from({ length: 60 }, (_, i) => envelope(i + 1, `Message ${i + 1}`));
  await installTauri(page, {
    envelopes: rows,
    messages: Object.fromEntries(
      rows.map((row) => [`inbox:${row.serverUid}`, message(row, `Body ${row.serverUid}`)]),
    ),
  });
  await page.goto("/");
  await openMiddleRowAndGoBack(page);
});

test("narrow reader: back restores the unified inbox scroll", async ({ page }) => {
  await page.setViewportSize({ width: 700, height: 900 });
  const rows = Array.from({ length: 60 }, (_, i) => envelope(i + 1, `Message ${i + 1}`));
  await installTauri(page, {
    envelopes: rows,
    messages: Object.fromEntries(
      rows.map((row) => [`inbox:${row.serverUid}`, message(row, `Body ${row.serverUid}`)]),
    ),
  });
  // The unified inbox has no folder id: it must still be a restorable view.
  await page.addInitScript(() => localStorage.setItem("origami-last-folder", "unified"));
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Unified Inbox" })).toBeVisible();
  await openMiddleRowAndGoBack(page);
});

test("narrow reader motion is 140 ms and disabled under reduced motion", async ({ page }) => {
  await page.setViewportSize({ width: 700, height: 900 });
  const target = envelope(1, "Motion target");
  await installTauri(page, {
    envelopes: [target],
    messages: { "inbox:1": message(target, "Motion body.") },
  });
  await page.goto("/");
  await page.getByRole("option", { name: /Motion target/ }).click();
  const reader = page.locator(".message");
  await expect(reader).toBeVisible();
  const { name, full, reduced } = await reader.evaluate((node) => {
    const root = document.documentElement;
    const style = getComputedStyle(node);
    const name = style.animationName;
    const full = style.animationDuration;
    root.dataset.motion = "reduced";
    const reduced = getComputedStyle(node).animationDuration;
    root.dataset.motion = "system";
    return { name, full, reduced };
  });
  // The reader slides in with the narrow-reader keyframes at 140 ms...
  expect(name).toContain("narrow-reader-in");
  expect(full).toBe("0.14s");
  // ...and the reduced-motion switch disables it rather than shortening it
  // to something visible (app.css clamps to a 0.01 ms guard).
  expect(parseFloat(reduced)).toBeLessThanOrEqual(0.00001);
});

test("list toolbar selects all, refreshes, filters unread, and runs overflow actions", async ({ page }) => {
  await installTauri(page, {
    envelopes: [envelope(1, "First message"), envelope(2, "Second message", ["Seen"])],
  });
  await page.goto("/");

  const toolbar = page.getByRole("toolbar", { name: "Message list actions" });
  await expect(toolbar).toBeVisible();
  const selectAll = toolbar.getByRole("checkbox", { name: "Select all messages" });

  // Select all reuses the store action; unchecking clears the selection.
  await selectAll.click();
  await expect(page.getByText("2 selected")).toBeVisible();
  await expect(selectAll).toBeChecked();
  await selectAll.click();
  await expect(page.getByText("2 selected")).toHaveCount(0);
  await expect(selectAll).not.toBeChecked();

  // Refresh asks the shell to sync the current view.
  await toolbar.getByRole("button", { name: "Refresh messages" }).click();
  await expect.poll(async () => (await lastCall(page, "sync_now")) !== undefined).toBe(true);

  // Unread-only is a pressed toggle and reaches the list query.
  const unread = toolbar.getByRole("button", { name: "Unread" });
  await expect(unread).toHaveAttribute("aria-pressed", "false");
  await unread.click();
  await expect(unread).toHaveAttribute("aria-pressed", "true");
  await expect
    .poll(async () => (await lastCall(page, "list_envelopes"))?.args.unreadOnly)
    .toBe(true);
  await unread.click();
  await expect(unread).toHaveAttribute("aria-pressed", "false");
  await expect
    .poll(async () => (await lastCall(page, "list_envelopes"))?.args.unreadOnly)
    .toBe(false);

  // Overflow is an honest disclosure group: Tab reaches its buttons, an
  // action runs from the keyboard and returns focus to the trigger, and
  // Escape closes it back onto the trigger.
  const trigger = toolbar.getByRole("button", { name: "More list actions" });
  await trigger.click();
  const group = toolbar.getByRole("group", { name: "More list actions" });
  await expect(group).toBeVisible();
  await page.keyboard.press("Tab"); // Select all messages
  await page.keyboard.press("Tab"); // Mark all as read
  const markAll = group.getByRole("button", { name: "Mark all as read" });
  await expect(markAll).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(group).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect.poll(async () => (await lastCall(page, "mark_folder_read")) !== undefined).toBe(true);

  await trigger.click();
  await expect(group).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(group).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test("row star is keyboard reachable and toggles the flag", async ({ page }) => {
  const target = envelope(1, "Star target");
  await installTauri(page, { envelopes: [target] });
  await page.goto("/");

  const row = page.getByRole("option", { name: /Star target/ });
  await expect(row).toBeVisible();
  const star = row.locator(".star-control");
  // The option carries the star state for screen readers, and the listbox
  // advertises the S shortcut.
  await expect(star.locator(".sr-only")).toHaveText("Not starred");
  await expect(page.getByRole("listbox", { name: "Messages" })).toHaveAttribute(
    "aria-keyshortcuts",
    "J K Enter Space T S Shift+F10",
  );

  // Hover and keyboard focus reveal the star without overflowing the row.
  const overflows = () => row.evaluate((node) => node.scrollHeight > node.clientHeight + 1);
  expect(await overflows()).toBe(false);
  await expect(star).toHaveCSS("opacity", "0");
  await row.hover();
  await expect(star).toHaveCSS("opacity", "1");
  expect(await overflows()).toBe(false);

  await page.mouse.move(0, 0);
  await expect(star).toHaveCSS("opacity", "0");
  await row.focus();
  await expect(star).toHaveCSS("opacity", "1");
  expect(await overflows()).toBe(false);

  // S stars the focused row...
  await page.keyboard.press("s");
  await expect(star).toHaveClass(/flagged/);
  await expect(star.locator(".sr-only")).toHaveText("Starred");
  await expect
    .poll(async () => (await lastCall(page, "store_flags_batch"))?.args.flag)
    .toBe("Flagged");
  await expect
    .poll(async () => (await lastCall(page, "store_flags_batch"))?.args.enabled)
    .toBe(true);

  // ...and S again unstars it.
  await page.keyboard.press("s");
  await expect(star).not.toHaveClass(/flagged/);
  await expect(star.locator(".sr-only")).toHaveText("Not starred");
  await expect
    .poll(async () => (await lastCall(page, "store_flags_batch"))?.args.enabled)
    .toBe(false);
  await expect(page.getByRole("listbox", { name: "Messages" })).toBeVisible();
});

test("verification code banner is keyboard reachable and copies exactly the shown code", async ({ page }) => {
  const target = envelope(1, "Your sign-in code");
  const code = "481920";
  const text = `Your verification code is ${code}. It expires in 10 minutes.`;
  await installTauri(page, {
    envelopes: [target],
    messages: {
      "inbox:1": {
        ...message(target, text),
        html: `<p>Your verification code is <strong>${code}</strong>. It expires in 10 minutes.</p>`,
        verificationCode: { code, source: "html" },
      },
    },
  });
  // Stub the clipboard: assert what the app copies, not the system clipboard.
  await page.addInitScript(() => {
    const copied: string[] = [];
    (window as unknown as { __COPIED_CODES__: string[] }).__COPIED_CODES__ = copied;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (value: string) => {
          copied.push(value);
        },
      },
    });
  });
  await page.goto("/");
  await page.getByRole("option", { name: /Your sign-in code/ }).click();

  const banner = page.locator(".code-banner");
  await expect(banner).toBeVisible();
  await expect(banner.locator(".code-value")).toHaveText(code);

  // Focus Copy, activate from the keyboard, and confirm exactly the shown
  // code reached the clipboard with an announced confirmation.
  const copy = banner.getByRole("button", { name: "Copy" });
  await copy.focus();
  await expect(copy).toBeFocused();
  await page.keyboard.press("Enter");

  await expect(banner.getByRole("status")).toHaveText("Copied");
  const copied = await page.evaluate(
    () => (window as unknown as { __COPIED_CODES__?: string[] }).__COPIED_CODES__ ?? [],
  );
  expect(copied).toEqual([code]);
});
