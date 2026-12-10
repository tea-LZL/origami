import { expect, test } from "@playwright/test";
import { envelope } from "./fixtures";
import { installTauri, lastCall } from "./tauri";

test("right click opens quick actions and marks mail read", async ({ page }) => {
  await installTauri(page, {
    envelopes: [envelope(1, "Context menu target")],
  });
  await page.goto("/");

  await page.getByRole("option").first().click({ button: "right" });
  const menu = page.getByRole("menu", { name: "Message actions" });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("menuitem")).toHaveCount(6);
  await expect(menu.getByRole("menuitem", { name: "Forward as attachment…" })).toBeVisible();

  await menu.getByRole("menuitem", { name: "Mark as read" }).click();
  await expect(menu).toBeHidden();

  await expect.poll(async () => (await lastCall(page, "store_flags_batch"))?.args)
    .toMatchObject({ folderId: "inbox", flag: "Seen", enabled: true });
  const call = await lastCall(page, "store_flags_batch");
  expect(call?.args.updates).toEqual([{ serverUid: 1, flags: ["Seen"] }]);
});

test("right click creates a rule from the sender", async ({ page }) => {
  await installTauri(page, {
    envelopes: [envelope(2, "Rule target")],
  });
  await page.goto("/");

  await page.getByRole("option").first().click({ button: "right" });
  await page.getByRole("menuitem", { name: "Create rule from sender…" }).click();

  const dialog = page.getByRole("dialog", { name: "Preferences" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("tab", { name: "Rules" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  const editor = dialog.getByRole("group", { name: "Rule editor" });
  await expect(editor).toBeVisible();
  await expect(editor.getByRole("textbox", { name: "Name" })).toHaveValue("Ada Lovelace");
  await expect(editor.getByRole("textbox", { name: "Condition" })).toHaveValue(
    "from:ada@example.org",
  );
  await expect(editor.getByRole("button", { name: "Save rule" })).toBeEnabled();
});
