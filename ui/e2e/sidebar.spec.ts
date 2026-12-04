import { expect, test } from "@playwright/test";
import { account } from "./fixtures";
import { installTauri } from "./tauri";
import type { Mailbox } from "../src/lib/types";

const folder = (id: string, role: Mailbox["role"], total: number, unread = 0): Mailbox => ({
  subscribed: true,
  id,
  accountId: "db-1",
  name: id,
  role,
  total,
  unread,
  sourceIds: [id],
});

async function sidebarWithFolders(page: Parameters<typeof installTauri>[0]) {
  await installTauri(page, {
    accounts: [account()],
    folders: [
      folder("inbox", "Inbox", 5707, 12),
      folder("drafts", "Drafts", 2),
      folder("sent", "Sent", 76),
      folder("archive", "Archive", 5849, 2),
      folder("junk", "Junk", 13, 13),
      folder("trash", "Trash", 1),
      { ...folder("origami", "Other", 4), name: "Projects/Origami" },
    ],
  });
  await page.goto("/");
}

test("sidebar renders role icons and a unified unread pill", async ({ page }) => {
  await sidebarWithFolders(page);
  await expect(page.locator(".sidebar")).toBeVisible();
  await expect(page.locator(".unified .unread")).toHaveText("12");
  await expect(page.locator(".folder-glyph svg")).toHaveCount(6);
  await expect(page.locator(".folder", { hasText: "Projects" })).toContainText("4");
});

test("nested folders expand from a chevron and gain the folder glyph", async ({ page }) => {
  await sidebarWithFolders(page);
  const tree = page.getByRole("tree", { name: "Work folders" });
  await tree.getByRole("button", { name: "Expand Projects" }).click();
  await expect(tree).toContainText("Origami");
  await expect(page.locator(".folder-glyph svg")).toHaveCount(7);
});
