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

test("native list renders every loaded row and navigates across the set", async ({ page }) => {
  const rows = Array.from({ length: 200 }, (_, i) => envelope(i + 1, `Loaded ${i + 1}`));
  await installTauri(page, { envelopes: rows });
  await page.goto("/");

  const list = page.getByRole("listbox", { name: "Messages" });
  await expect(list).toBeVisible();
  await expect(page.getByRole("option")).toHaveCount(200);
  await expect(page.locator(".virtual .spacer, .virtual .window")).toHaveCount(0);

  // Programmatic scrolling must not churn JS state or replace row nodes.
  const scrolled = await page.evaluate(async () => {
    const scroller = document.querySelector<HTMLElement>(".virtual")!;
    const first = document.querySelector<HTMLElement>('[data-item-id="envelope-1"]')!;
    const records: MutationRecord[] = [];
    const observer = new MutationObserver((batch) => records.push(...batch));
    observer.observe(scroller, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
    scroller.scrollTop = 4000;
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
    observer.disconnect();
    return {
      mutations: records.length,
      sameNode: document.querySelector('[data-item-id="envelope-1"]') === first,
      scrollTop: scroller.scrollTop,
    };
  });
  expect(scrolled.scrollTop).toBe(4000);
  expect(scrolled.sameNode).toBe(true);
  expect(scrolled.mutations).toBe(0);

  // Keyboard movement works across all rendered rows and scrolls the target
  // into view.
  const first = page.locator('[data-item-id="envelope-1"]');
  await first.click();
  await expect(first).toHaveClass(/active/);
  await page.keyboard.press("j");
  const second = page.locator('[data-item-id="envelope-2"]');
  await expect(second).toBeFocused();
  await expect(second).toHaveClass(/active/);

  await page.keyboard.press("PageDown");
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.getAttribute("data-item-id") ?? ""))
    .not.toBe("envelope-2");
  const pagedId = (await page.evaluate(
    () => document.activeElement?.getAttribute("data-item-id") ?? "",
  ));
  expect(Number(pagedId.replace("envelope-", ""))).toBeGreaterThan(2);
  await expect(page.locator(`[data-item-id="${pagedId}"]`)).toHaveClass(/active/);
  await expect(page.locator(`[data-item-id="${pagedId}"]`)).toBeInViewport();

  await page.keyboard.press("End");
  const last = page.locator('[data-item-id="envelope-200"]');
  await expect(last).toBeFocused();
  await expect(last).toHaveClass(/active/);
  await expect(last).toBeInViewport();

  await page.keyboard.press("PageUp");
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.getAttribute("data-item-id") ?? ""))
    .not.toBe("envelope-200");
  const pageUpId = await page.evaluate(
    () => document.activeElement?.getAttribute("data-item-id") ?? "",
  );
  expect(Number(pageUpId.replace("envelope-", ""))).toBeLessThan(200);
  await expect(page.locator(`[data-item-id="${pageUpId}"]`)).toBeFocused();
  await expect(page.locator(`[data-item-id="${pageUpId}"]`)).toBeInViewport();

  await page.keyboard.press("Home");
  await expect(first).toBeFocused();
  await expect(first).toHaveClass(/active/);
  await expect(first).toBeInViewport();
});

test("keyboard keeps the 600-row window following the active row", async ({ page }) => {
  const rows = Array.from({ length: 800 }, (_, i) => envelope(i + 1, `Capped ${i + 1}`));
  await installTauri(page, { envelopes: rows });
  await page.goto("/");

  const list = page.getByRole("listbox", { name: "Messages" });
  await expect(list).toBeVisible();
  await expect(page.getByRole("option")).toHaveCount(600);

  const first = page.locator('[data-item-id="envelope-1"]');
  await first.click();
  await expect(first).toHaveClass(/active/);

  await page.keyboard.press("End");
  const last = page.locator('[data-item-id="envelope-800"]');
  await expect(last).toBeFocused();
  await expect(last).toHaveClass(/active/);
  await expect(last).toBeInViewport();
  await expect(page.locator('[data-item-id="envelope-1"]')).toHaveCount(0);

  await page.keyboard.press("Home");
  await expect(first).toBeFocused();
  await expect(first).toHaveClass(/active/);
  await expect(first).toBeInViewport();
  await expect(page.getByRole("option")).toHaveCount(600);
});

test("Escape closes preferences and Tab stays inside the dialog", async ({ page }) => {  await installTauri(page);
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
