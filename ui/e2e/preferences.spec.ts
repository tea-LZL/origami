import { expect, test } from "@playwright/test";
import { installTauri } from "./tauri";

test("preferences sections switch as tabs and adapt orientation", async ({ page }) => {
  await installTauri(page);
  await page.goto("/");
  await page.getByRole("button", { name: "Preferences" }).click();

  const dialog = page.getByRole("dialog", { name: "Preferences" });
  const tablist = dialog.getByRole("tablist", { name: "Preference sections" });
  const appearance = dialog.getByRole("tab", { name: "Appearance" });
  const notifications = dialog.getByRole("tab", { name: "Notifications" });

  await expect(appearance).toHaveAttribute("aria-selected", "true");
  await expect(dialog.getByRole("tabpanel", { name: "Appearance" })).toBeVisible();
  await expect(tablist).toHaveAttribute("aria-orientation", "vertical");

  await notifications.click();
  await expect(notifications).toHaveAttribute("aria-selected", "true");
  await expect(dialog.getByRole("tabpanel", { name: "Notifications" })).toBeVisible();
  await expect(dialog.getByRole("tabpanel", { name: "Appearance" })).toBeHidden();

  await notifications.press("Home");
  await expect(appearance).toHaveAttribute("aria-selected", "true");
  await expect(appearance).toBeFocused();
  await expect(dialog.getByRole("tabpanel", { name: "Appearance" })).toBeVisible();

  await page.setViewportSize({ width: 520, height: 800 });
  await expect(tablist).toHaveAttribute("aria-orientation", "horizontal");
});

test("offline cache preference toggles and persists", async ({ page }) => {
  await installTauri(page);
  await page.goto("/");
  await page.getByRole("button", { name: "Preferences" }).click();

  const dialog = page.getByRole("dialog", { name: "Preferences" });
  await dialog.getByRole("tab", { name: "Reading" }).click();
  const toggle = dialog.getByRole("checkbox", {
    name: "Keep messages available offline",
  });
  await expect(toggle).not.toBeChecked();
  await toggle.check();
  await expect(toggle).toBeChecked();

  const saved = await page.evaluate(() => localStorage.getItem("origami-preferences"));
  expect(JSON.parse(saved ?? "{}")).toMatchObject({ offlineCache: true });
});
