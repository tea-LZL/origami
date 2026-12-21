import { expect, test, type Page } from "@playwright/test";
import { installTauri, lastCall, tauriCalls } from "./tauri";

async function setSendDelay(page: Page, seconds: number) {
  await page.addInitScript((value) => {
    localStorage.setItem("origami-preferences", JSON.stringify({ sendDelay: value }));
  }, seconds);
}

async function compose(page: Page, subject: string) {
  await page.getByRole("button", { name: "Compose" }).click();
  const pane = page.getByRole("region", { name: "Compose message" });
  await expect(pane).toBeVisible();

  const to = pane.getByRole("combobox", { name: "To" });
  await to.fill("ada@example.org");
  await to.press("Enter");
  await pane.getByLabel("Subject").fill(subject);

  const editor = pane.locator(".ProseMirror");
  await expect(editor).toBeVisible();
  await editor.click();
  await page.keyboard.type("Body typed by the end-to-end test.");
  return pane;
}

test("composes a message and hands it to the shell", async ({ page }) => {
  await installTauri(page);
  await setSendDelay(page, 0);
  await page.goto("/");

  const pane = await compose(page, "E2E subject");
  await pane.getByRole("button", { name: "Send", exact: true }).click();

  await expect(pane).toHaveCount(0);
  const sent = await lastCall(page, "send_message");
  const draft = sent?.args.draft;
  expect(draft).toMatchObject({
    subject: "E2E subject",
    to: ["ada@example.org"],
  });
  const html = typeof draft === "object" && draft !== null && "html" in draft ? draft.html : undefined;
  expect(String(html)).toContain("Body typed by the end-to-end test.");
  await expect(page.getByText("Sending message…")).toBeVisible();
  await expect(page.getByText("Sending message…")).toBeHidden({ timeout: 8_000 });
});

test("draft survives minimize and reopen", async ({ page }) => {
  await installTauri(page);
  await page.goto("/");

  const pane = await compose(page, "Kept subject");
  await pane.getByRole("button", { name: "Minimize composer" }).click();
  await expect(pane).toHaveCount(0);

  // The minimized tab bar must not take the Compose button with it: the
  // primary action stays available, lifted above the tab bar.
  const fab = page.getByRole("button", { name: "Compose" });
  await expect(fab).toBeVisible();
  const fabBox = (await fab.boundingBox())!;
  const tabsBox = (await page.locator(".compose-tabs").boundingBox())!;
  expect(fabBox.y + fabBox.height).toBeLessThanOrEqual(tabsBox.y);

  // Reopen from the compose tab; the draft lives in the store, so the
  // remounted pane must restore the subject and the editor body.
  await page.getByRole("button", { name: "Kept subject", exact: true }).click();
  const reopened = page.getByRole("region", { name: "Compose message" });
  await expect(reopened.getByLabel("Subject")).toHaveValue("Kept subject");
  await expect(reopened.locator(".ProseMirror")).toContainText("Body typed by the end-to-end test.");
});

test("undo send holds the message before delivery", async ({ page }) => {
  await installTauri(page);
  await setSendDelay(page, 5);
  await page.goto("/");

  const pane = await compose(page, "Held subject");
  await pane.getByRole("button", { name: "Send", exact: true }).click();

  await expect(pane).toHaveCount(0);
  const hold = page.locator(".send-hold");
  await expect(hold).toContainText(/Sending in \d+s/);
  await hold.getByRole("button", { name: "Undo" }).click();

  const restored = page.getByRole("region", { name: "Compose message" });
  await expect(restored).toBeVisible();
  await expect(restored.getByLabel("Subject")).toHaveValue("Held subject");
  const calls = await tauriCalls(page);
  expect(calls.some((call) => call.cmd === "send_message")).toBe(false);
});

test("compose floats over the reader on wide screens", async ({ page }) => {
  await page.setViewportSize({ width: 2400, height: 1200 });
  await installTauri(page);
  await page.goto("/");
  await page.getByRole("button", { name: "Compose" }).click();

  const pane = page.getByRole("region", { name: "Compose message" });
  await expect(pane).toBeVisible();
  const layer = page.locator(".compose-layer");
  const layerBox = (await layer.boundingBox())!;
  const paneBox = (await pane.boundingBox())!;
  // A floating panel, not a pane of the reader: min(560px, 46vw) at 2400px.
  expect(paneBox.width).toBeLessThanOrEqual(560);
  expect(paneBox.width).toBeGreaterThan(400);
  // Anchored to the bottom-right corner of the workspace.
  expect(2400 - (layerBox.x + layerBox.width)).toBeCloseTo(24, 0);
  expect(1200 - (layerBox.y + layerBox.height)).toBeCloseTo(24, 0);

  // The reader is neither displaced nor unmounted behind the composer: it
  // keeps its full width, and the overlay only captures pointer events on
  // its own surfaces so the rest of the workspace stays usable.
  const reader = page.locator(".read-surface");
  await expect(reader).toBeVisible();
  const readerBox = (await reader.boundingBox())!;
  expect(readerBox.width).toBeGreaterThan(1500);
  expect(readerBox.x + readerBox.width).toBeGreaterThan(layerBox.x);
  expect(await layer.evaluate((element) => getComputedStyle(element).pointerEvents)).toBe("none");
});

test("compose becomes a full-height sheet at narrow widths", async ({ page }) => {
  await page.setViewportSize({ width: 700, height: 900 });
  await installTauri(page);
  await page.goto("/");
  await page.getByRole("button", { name: "Compose" }).click();

  const pane = page.getByRole("region", { name: "Compose message" });
  await expect(pane).toBeVisible();
  const titlebar = (await page.locator(".titlebar").boundingBox())!;
  const layerBox = (await page.locator(".compose-layer").boundingBox())!;
  // The sheet covers the content area below the titlebar, edge to edge.
  expect(layerBox.x).toBe(0);
  expect(layerBox.width).toBe(700);
  expect(layerBox.y).toBeCloseTo(titlebar.height, 0);
  expect(layerBox.y + layerBox.height).toBeCloseTo(900, 0);
  // The floating chrome (radius, border) is dropped for the sheet.
  expect(await pane.evaluate((element) => getComputedStyle(element).borderTopLeftRadius)).toBe("0px");

  // Minimizing collapses the sheet back to the tab bar.
  await pane.getByRole("button", { name: "Minimize composer" }).click();
  await expect(page.getByRole("region", { name: "Compose message" })).toHaveCount(0);
  await expect(page.locator(".compose-tabs")).toBeVisible();
});

test("switches drafts from the tab strip without minimizing at narrow widths", async ({ page }) => {
  const draft = (id: string, subject: string): StoredComposerDraft => ({
    id,
    draft: {
      accountId: null,
      draft: { to: "", cc: "", bcc: "", subject, html: "<p></p>" },
      attachments: [],
    },
  });
  await page.setViewportSize({ width: 700, height: 900 });
  await installTauri(page, {
    composerDrafts: [draft("draft-1", "First draft"), draft("draft-2", "Second draft")],
  });
  await page.goto("/");

  await page.getByRole("button", { name: "First draft", exact: true }).click();
  const pane = page.getByRole("region", { name: "Compose message" });
  await expect(pane.getByLabel("Subject")).toHaveValue("First draft");

  // The tab strip stays pinned at the bottom of the open sheet, so drafts
  // switch without a minimize -> tap tab -> reopen round trip.
  const tabs = page.locator(".compose-tabs");
  await expect(tabs).toBeVisible();
  const tabsBox = (await tabs.boundingBox())!;
  expect(tabsBox.y + tabsBox.height).toBeCloseTo(900, 0);

  await page.getByRole("button", { name: "Second draft", exact: true }).click();
  await expect(pane.getByLabel("Subject")).toHaveValue("Second draft");
});

test("tab indicator lands on the active tab after rapid switching", async ({ page }) => {
  const draft = (id: string, subject: string): StoredComposerDraft => ({
    id,
    draft: {
      accountId: null,
      draft: { to: "", cc: "", bcc: "", subject, html: "<p></p>" },
      attachments: [],
    },
  });
  // Restored drafts are the only way to get several tabs at once: the
  // Compose button is hidden while a composer is active.
  await installTauri(page, {
    composerDrafts: [draft("draft-1", "First draft"), draft("draft-2", "Second draft")],
  });
  await page.goto("/");

  const first = page.getByRole("button", { name: "First draft", exact: true });
  const second = page.getByRole("button", { name: "Second draft", exact: true });
  await expect(first).toBeVisible();
  await expect(second).toBeVisible();
  // Bounce between the tabs; each click switches because the previous click
  // left the other tab active (clicking the active tab would minimize).
  for (let i = 0; i < 4; i++) {
    await first.click();
    await second.click();
  }
  await first.click();

  const indicator = page.locator(".tab-indicator");
  await expect(indicator).toHaveCount(1);
  await expect(indicator).toHaveClass(/\bshown\b/);
  // The single indicator must settle exactly on the active tab, not lag
  // behind or pile up after the interrupted transitions.
  await expect
    .poll(async () => {
      const tab = await first.boundingBox();
      const bar = await indicator.boundingBox();
      if (!tab || !bar) return null;
      return Math.abs(bar.x - tab.x);
    })
    .toBeLessThan(1);
});
