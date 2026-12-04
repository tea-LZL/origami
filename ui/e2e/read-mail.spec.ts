import { expect, test } from "@playwright/test";
import { envelope, message } from "./fixtures";
import { installTauri, lastCall } from "./tauri";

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
