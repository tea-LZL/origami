import { expect, test } from "@playwright/test";
import { installTauri } from "./tauri";

test("rules tab authors a rule and previews matches", async ({ page }) => {
  await installTauri(page, {
    rulePreview: { total: 3, rows: [] },
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Preferences" }).click();

  const dialog = page.getByRole("dialog", { name: "Preferences" });
  await dialog.getByRole("tab", { name: "Rules" }).click();
  await expect(dialog.getByRole("tabpanel", { name: "Rules" })).toBeVisible();

  await dialog.getByRole("button", { name: "New rule" }).click();
  const editor = dialog.getByRole("group", { name: "Rule editor" });
  await expect(editor).toBeVisible();

  await editor.getByRole("textbox", { name: "Name" }).fill("Newsletters");
  await editor.getByRole("textbox", { name: "Condition" }).fill("from:news@example.com");
  await expect(editor.getByText(/3 existing messages match/)).toBeVisible();
  await dialog.getByRole("button", { name: "Save rule" }).click();
  await expect(dialog.getByText("Newsletters")).toBeVisible();
  await expect(dialog.getByText("from:news@example.com")).toBeVisible();

  const calls = await page.evaluate(() => window.__TAURI_CALLS__);
  const saved = calls?.find((call) => call.cmd === "save_rule");
  expect(saved?.args.rule).toMatchObject({
    name: "Newsletters",
    matchQuery: "from:news@example.com",
  });
});

test("broad conditions use a one-line warning", async ({ page }) => {
  await installTauri(page, {
    rulePreview: { total: 501, rows: [] },
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Preferences" }).click();

  const dialog = page.getByRole("dialog", { name: "Preferences" });
  await dialog.getByRole("tab", { name: "Rules" }).click();
  await dialog.getByRole("button", { name: "New rule" }).click();
  const editor = dialog.getByRole("group", { name: "Rule editor" });

  await editor.getByRole("textbox", { name: "Condition" }).fill("from:example.com");
  await expect(
    editor.getByText(/501 matches — broad condition; new mail is filed silently\./),
  ).toBeVisible();
  await expect(editor.getByText(/very broad condition/)).toHaveCount(0);
});
