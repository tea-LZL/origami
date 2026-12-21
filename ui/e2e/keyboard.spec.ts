import { expect, test } from "@playwright/test";
import { envelope, message } from "./fixtures";
import { installTauri } from "./tauri";

test("j/k move the list selection and Enter opens the focused row", async ({ page }) => {
  const first = envelope(1, "First message");
  const second = envelope(2, "Second message", ["Seen"]);
  await installTauri(page, {
    envelopes: [first, second],
    messages: { "inbox:2": message(second, "Second body.") },
  });
  await page.goto("/");

  await page.getByRole("option", { name: /First message/ }).click();
  await page.keyboard.press("j");

  const focused = page.getByRole("option", { name: /Second message/ });
  // Focus marks the reader row; aria-selected is reserved for checked rows.
  await expect(focused).toHaveAttribute("aria-selected", "false");
  await expect(focused).toHaveClass(/active/);
  await expect(focused).toBeFocused();

  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Second message" })).toBeVisible();
});

test("Escape closes preferences and Tab stays inside the dialog", async ({ page }) => {
  await installTauri(page);
  await page.goto("/");

  await page.getByRole("button", { name: "Preferences" }).click();
  const dialog = page.getByRole("dialog", { name: "Preferences" });
  await expect(dialog).toBeVisible();

  for (let step = 0; step < 40; step += 1) await page.keyboard.press("Tab");
  expect(await dialog.evaluate((node) => node.contains(document.activeElement))).toBe(true);

  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("question mark opens shortcuts and Escape closes them", async ({ page }) => {
  await installTauri(page);
  await page.goto("/");

  await page.keyboard.type("?");
  const dialog = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(dialog).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("narrow reader: Escape and the back button return to the list", async ({ page }) => {
  await page.setViewportSize({ width: 700, height: 900 });
  const first = envelope(1, "First message");
  const second = envelope(2, "Second message", ["Seen"]);
  await installTauri(page, {
    envelopes: [first, second],
    messages: {
      "inbox:1": message(first, "First body."),
      "inbox:2": message(second, "Second body."),
    },
  });
  await page.goto("/");

  const list = page.getByRole("listbox", { name: "Messages" });
  await page.getByRole("option", { name: /First message/ }).click();
  await expect(page.getByRole("heading", { name: "First message" })).toBeVisible();

  // Escape closes the narrow reader and keeps the row selected.
  await page.keyboard.press("Escape");
  await expect(list).toBeVisible();
  await expect(page.getByRole("option", { name: /First message/ })).toHaveClass(/active/);

  // The back button is a normal tab stop and works from the keyboard.
  await page.getByRole("option", { name: /First message/ }).click();
  const back = page.getByRole("button", { name: "Back to messages" });
  await expect(back).toBeVisible();
  await back.focus();
  await expect(back).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(list).toBeVisible();
});

test("narrow reader: Escape closes the command palette before the reader", async ({ page }) => {
  await page.setViewportSize({ width: 700, height: 900 });
  const target = envelope(1, "Palette target");
  await installTauri(page, {
    envelopes: [target],
    messages: { "inbox:1": message(target, "Palette body.") },
  });
  await page.goto("/");
  await page.getByRole("option", { name: /Palette target/ }).click();
  const heading = page.getByRole("heading", { name: "Palette target" });
  await expect(heading).toBeVisible();

  await page.keyboard.press("Control+k");
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await expect(palette).toBeVisible();

  // Only the palette closes: the reader must not back out underneath it.
  await page.keyboard.press("Escape");
  await expect(palette).toHaveCount(0);
  await expect(heading).toBeVisible();
  await expect(page.getByRole("listbox", { name: "Messages" })).toHaveCount(0);
});
