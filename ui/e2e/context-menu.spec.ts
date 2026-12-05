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
  await expect(menu.getByRole("menuitem")).toHaveCount(4);

  await menu.getByRole("menuitem", { name: "Mark as read" }).click();
  await expect(menu).toBeHidden();

  await expect.poll(async () => (await lastCall(page, "store_flags_batch"))?.args)
    .toMatchObject({ folderId: "inbox", flag: "Seen", enabled: true });
  const call = await lastCall(page, "store_flags_batch");
  expect(call?.args.updates).toEqual([{ serverUid: 1, flags: ["Seen"] }]);
});
