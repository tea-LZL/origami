import { expect, test } from "@playwright/test";
import { installTauri } from "./tauri";

test("palette highlights matches and scrolls the active option into view", async ({ page }) => {
  await installTauri(page);
  await page.goto("/");
  await page.keyboard.press("Control+k");

  const dialog = page.getByRole("dialog", { name: "Command palette" });
  await expect(dialog).toBeVisible();
  const box = dialog.getByRole("combobox", { name: "Command" });

  await box.fill("compose");
  await expect(dialog.locator(".option.active .match").first()).toHaveText(/compose/i);

  await box.fill("");
  for (let step = 0; step < 40; step += 1) await page.keyboard.press("ArrowDown");
  await page.waitForTimeout(150);
  const listBox = (await dialog.locator(".list").boundingBox())!;
  const activeBox = (await dialog.locator(".option.active").boundingBox())!;
  expect(activeBox.y).toBeGreaterThanOrEqual(listBox.y - 1);
  expect(activeBox.y + activeBox.height).toBeLessThanOrEqual(listBox.y + listBox.height + 1);
});
