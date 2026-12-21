import { expect, test } from "@playwright/test";
import { account } from "./fixtures";
import { installTauri, lastCall } from "./tauri";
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

test("collapsing a folder rolls its totals back up and hides the children", async ({ page }) => {
  await sidebarWithFolders(page);
  const tree = page.getByRole("tree", { name: "Work folders" });
  const projects = page.locator(".folder", { hasText: "Projects" });

  // Collapsed: the child's total is rolled into the parent and the child is
  // not rendered (the glyph-count test above depends on this initial state).
  await expect(projects.locator(".total")).toHaveText("4");
  await expect(tree.getByRole("treeitem", { name: /Origami/ })).toHaveCount(0);

  await tree.getByRole("button", { name: "Expand Projects" }).click();
  await expect(tree.getByRole("treeitem", { name: /Origami/ })).toHaveCount(1);
  await expect(projects.locator(".total")).toHaveText("0");

  await tree.getByRole("button", { name: "Collapse Projects" }).click();
  await expect(projects.locator(".total")).toHaveText("4");
  const children = page.locator(".folder-children").first();
  await expect(children).toHaveAttribute("aria-hidden", "true");
  await expect(children).toHaveAttribute("inert", "");
  // aria-hidden removes the still-mounted child from the accessibility tree.
  await expect(tree.getByRole("treeitem", { name: /Origami/ })).toHaveCount(0);

  // Re-expanding restores it without remounting from scratch.
  await tree.getByRole("button", { name: "Expand Projects" }).click();
  await expect(tree.getByRole("treeitem", { name: /Origami/ })).toHaveCount(1);
  await expect(projects.locator(".total")).toHaveText("0");
});

test("right clicking a folder marks all of its mail read", async ({ page }) => {
  await sidebarWithFolders(page);
  await page.locator(".folder-select").filter({ hasText: "Inbox" }).click({ button: "right" });
  const menu = page.getByRole("menu");
  await menu.getByRole("menuitem", { name: "Mark all as read" }).click();

  await expect(menu).toBeHidden();
  await expect.poll(async () => (await lastCall(page, "mark_folder_read"))?.args)
    .toMatchObject({ folderId: "inbox" });
});

test("folder context menu opens at the pointer", async ({ page }) => {
  await sidebarWithFolders(page);
  const row = page.locator(".folder-select").filter({ hasText: "Inbox" });
  const box = await row.boundingBox();
  if (!box) throw new Error("Inbox row has no box");
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;

  await page.mouse.click(x, y, { button: "right" });

  // The menu entry animation settles to an identity transform; until then
  // bounding box reflects the 7px slide, so poll.
  await expect.poll(async () => {
    const menu = await page.getByRole("menu").boundingBox();
    return menu ? Math.max(Math.abs(menu.x - x), Math.abs(menu.y - y)) : Infinity;
  }).toBeLessThan(2);
});

test("a read special folder offers no context menu", async ({ page }) => {
  await sidebarWithFolders(page);
  await page.locator(".folder-select").filter({ hasText: "Trash" }).click({ button: "right" });
  await expect(page.getByRole("menu")).toHaveCount(0);
});
