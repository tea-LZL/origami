import { expect, test, type Page } from "@playwright/test";
import type { Envelope } from "../src/lib/types";
import { envelope, message } from "./fixtures";
import { installTauri } from "./tauri";

/** Key into Scenario.messages, matching the stub's `folderId:serverUid`. */
const keyOf = (item: Envelope) => `${item.mailboxId}:${item.serverUid}`;

const rowA = envelope(1, "A subject", ["Seen"]);
const rowB = envelope(2, "B subject");
const bodyA = message(rowA, "A body text");
const bodyB = message(rowB, "B body text");

/** How many times the page has sent `cmd` to the stubbed shell so far. */
const callCount = (page: Page, cmd: string) =>
  page.evaluate(
    (name) => (window.__TAURI_CALLS__ ?? []).filter((call) => call.cmd === name).length,
    cmd,
  );

test("header follows the click while the old body stays until the new one arrives", async ({ page }) => {
  await installTauri(page, {
    envelopes: [rowA, rowB],
    messages: { [keyOf(rowA)]: bodyA },
    // B is not cached: its body comes from the (delayed) network fetch.
    networkMessages: { [keyOf(rowB)]: bodyB },
    delays: { get_message_any: 300 },
  });
  await page.goto("/");

  // A is cached and already Seen: opening it schedules no body fetch and no
  // mark-read, so the folder-list baseline is stable.
  await page.getByRole("option", { name: /A subject/ }).click();
  await expect(page.getByRole("heading", { name: /A subject/ })).toBeVisible();
  await expect(page.getByText("A body text")).toBeVisible();
  const foldersAfterBoot = await callCount(page, "list_folders");

  // B is not cached, so its body load is held for 300 ms.
  await page.getByRole("option", { name: /B subject/ }).click();
  // The header follows the click immediately, not the body load.
  await expect(page.getByRole("heading", { name: /B subject/ })).toBeVisible({ timeout: 200 });
  // Check late in the window: 200 ms after the click is still under the 300 ms
  // body delay and under the 400 ms retention grace for the old body.
  await page.waitForTimeout(200);
  // The previous body stays on screen until the new one is ready.
  await expect(page.getByText("A body text")).toBeVisible();
  // While B's body is pending, nothing may refresh the folder list. Once the
  // body arrives, the deferred mark-read is allowed to refresh it.
  expect(await callCount(page, "list_folders")).toBe(foldersAfterBoot);
  await expect(page.getByText("B body text")).toBeVisible();
});

test("double click loads the message once", async ({ page }) => {
  await installTauri(page, {
    envelopes: [rowB],
    messages: { [keyOf(rowB)]: bodyB },
  });
  await page.goto("/");

  await page.getByRole("option", { name: /B subject/ }).dblclick();
  await expect(page.getByText("B body text")).toBeVisible();
  expect(await callCount(page, "get_message_any")).toBe(1);
});
