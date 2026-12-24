import { expect, test, type Page } from "@playwright/test";
import { installTauri, lastCall, tauriCalls } from "./tauri";

async function setSendDelay(page: Page, seconds: number) {
  await page.addInitScript((value) => {
    localStorage.setItem("origami-preferences", JSON.stringify({ sendDelay: value }));
  }, seconds);
}

async function setTheme(page: Page, theme: string) {
  await page.addInitScript((value) => {
    localStorage.setItem("origami-preferences", JSON.stringify({ theme: value }));
  }, theme);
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

function windowFor(page: Page, sessionId: string) {
  return page.locator(`.compose-window[data-session-id="${sessionId}"]`);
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

  // Minimized: only the window header bar remains, docked flush at the
  // bottom edge; the editor fields are gone but the draft lives in the store.
  await expect(pane.locator(".fields")).toBeHidden();
  const bar = page.locator(".compose-window.minimized");
  await expect(bar).toBeVisible();
  await expect(bar.getByRole("heading", { name: "Kept subject" })).toBeVisible();
  // Poll until the bar settles at header height (240ms settle).
  await expect
    .poll(async () => (await bar.boundingBox())?.height ?? 999)
    .toBeLessThanOrEqual(70);
  const viewport = page.viewportSize()!;
  // The 240ms minimize settle offsets the visual rect; poll until the
  // bar is flush with the bottom edge before measuring.
  await expect
    .poll(async () => {
      const box = await bar.boundingBox();
      return box ? Math.abs(box.y + box.height - viewport.height) : 999;
    })
    .toBeLessThanOrEqual(1);
  const barBox = (await bar.boundingBox())!;

  // The Compose button stays available, lifted above the minimized bar.
  const fab = page.getByRole("button", { name: "Compose new message", exact: true });
  await expect(fab).toBeVisible();
  const fabBox = (await fab.boundingBox())!;
  expect(fabBox.y + fabBox.height).toBeLessThanOrEqual(barBox.y);

  // Clicking the minimized header reopens the window on the same draft.
  await bar.getByRole("heading", { name: "Kept subject" }).click();
  const reopened = page.getByRole("region", { name: "Compose message" });
  await expect(reopened.getByLabel("Subject")).toHaveValue("Kept subject");
  await expect(reopened.locator(".ProseMirror")).toContainText("Body typed by the end-to-end test.");
});

test("fourth compose window is refused at the 3-window cap", async ({ page }) => {
  await installTauri(page, {
    composerDrafts: [
      draftFixture("cap-1", "Cap one"),
      draftFixture("cap-2", "Cap two"),
      draftFixture("cap-3", "Cap three"),
    ],
  });
  await page.goto("/");
  await expect(page.locator(".compose-window")).toHaveCount(3);

  // All three are minimized bars; opening a fourth is refused with a notice.
  await page.getByRole("button", { name: "Compose new message", exact: true }).click();
  await expect(page.getByText("You can have at most 3 compose windows open")).toBeVisible();
  await expect(page.locator(".compose-window")).toHaveCount(3);

  // Closing one (subject-bearing, so it confirms first) frees a slot.
  await windowFor(page, "cap-1").getByRole("button", { name: "Close composer" }).click();
  await windowFor(page, "cap-1").locator(".discard-confirm").getByRole("button", { name: "Discard" }).click();
  await expect(page.locator(".compose-window")).toHaveCount(2);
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

test("compose window floats over the reader on wide screens", async ({ page }) => {
  await page.setViewportSize({ width: 2400, height: 1200 });
  await installTauri(page);
  await page.goto("/");
  await page.getByRole("button", { name: "Compose" }).click();

  const pane = page.getByRole("region", { name: "Compose message" });
  await expect(pane).toBeVisible();
  const dock = page.locator(".compose-windows");
  const dockBox = (await dock.boundingBox())!;
  const paneBox = (await pane.boundingBox())!;
  // A docked window, not a pane of the reader: Proton window width 640px at 2400px;
  // the pane sits 1px inside the window border on each side (638).
  expect(paneBox.width).toBeCloseTo(638, 0);
  expect(2400 - (dockBox.x + dockBox.width)).toBeCloseTo(24, 0);
  expect(Math.abs(dockBox.y + dockBox.height - 1200)).toBeLessThanOrEqual(1);

  // The reader is neither displaced nor unmounted behind the composer.
  const reader = page.locator(".read-surface");
  await expect(reader).toBeVisible();
  const readerBox = (await reader.boundingBox())!;
  expect(readerBox.width).toBeGreaterThan(1500);
  expect(readerBox.x + readerBox.width).toBeGreaterThan(dockBox.x);
  expect(await dock.evaluate((element) => getComputedStyle(element).pointerEvents)).toBe("none");
});

test("maximize widens the compose surface and restore returns it", async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await installTauri(page);
  await page.goto("/");
  await page.getByRole("button", { name: "Compose" }).click();

  const pane = page.getByRole("region", { name: "Compose message" });
  await expect(pane).toBeVisible();
  const initial = (await pane.boundingBox())!;
  // Floating default: 640px window at 1400px; pane is 638 inside the border.
  expect(initial.width).toBeCloseTo(638, 0);

  await pane.getByRole("button", { name: "Maximize composer" }).click();
  await expect(pane.getByRole("button", { name: "Restore composer" })).toBeVisible();
  // Geometry is instant but the 150ms transform FLIP still travels:
  // poll until width is expanded AND x has settled at the 24px inset.
  await expect
    .poll(async () => {
      const box = await pane.boundingBox();
      return box !== null && box.width > 1349.5 && Math.abs(box.x - 25) < 0.5;
    })
    .toBe(true);
  const maximized = (await pane.boundingBox())!;
  // Expanded fills the content area at the 24px inset, tall editor included;
  // the pane is the window width minus its 1px side borders (1350).
  expect(maximized.width).toBeCloseTo(1400 - 50, 0);
  expect(maximized.x).toBeCloseTo(25, 0);
  expect(maximized.height).toBeGreaterThan(initial.height);
  expect(maximized.y).toBeLessThan(initial.y);

  await pane.getByRole("button", { name: "Restore composer" }).click();
  await expect(pane.getByRole("button", { name: "Maximize composer" })).toBeVisible();
  // The restore FLIP scales in over 240ms; poll until the visual rect
  // has settled at the docked size before measuring.
  await expect
    .poll(async () => {
      const box = await pane.boundingBox();
      return box !== null && box.width > 637.5 && Math.abs(box.height - initial.height) < 0.5;
    })
    .toBe(true);
  const restored = (await pane.boundingBox())!;
  expect(restored.width).toBeCloseTo(638, 0);
  expect(restored.height).toBeCloseTo(initial.height, 0);
});

test("window, sheet, toolbar and footer share edges in default and expanded states", async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await installTauri(page);
  await page.goto("/");
  await page.getByRole("button", { name: "Compose" }).click();

  const pane = page.getByRole("region", { name: "Compose message" });
  await expect(pane).toBeVisible();
  const windowEl = page.locator(".compose-window");

  const assertSharedEdges = async () => {
    // Wait for the window rect to stop moving (mount/FLIP travel), or
    // boxes captured sequentially would disagree by the travel amount.
    let lastWindowKey = "";
    await expect
      .poll(async () => {
        const box = await windowEl.boundingBox();
        if (!box) return false;
        const key = `${box.x},${box.y},${box.width},${box.height}`;
        const settled = key === lastWindowKey;
        lastWindowKey = key;
        return settled;
      })
      .toBe(true);
    await expect
      .poll(async () => {
        const paneBox = await pane.boundingBox();
        const windowBox = await windowEl.boundingBox();
        if (!paneBox || !windowBox) return Number.POSITIVE_INFINITY;
        return Math.abs(paneBox.y + paneBox.height - (windowBox.y + windowBox.height));
      })
      .toBeLessThanOrEqual(1);
    const boxes = {
      window: (await windowEl.boundingBox())!,
      pane: (await pane.boundingBox())!,
      sheet: (await pane.locator(".compose-sheet").boundingBox())!,
      toolbar: (await pane.locator(".toolbar").boundingBox())!,
      footer: (await pane.locator("footer").boundingBox())!,
    };
    for (const [name, box] of Object.entries(boxes)) {
      expect(Math.abs(box.x - boxes.window.x), `${name} left edge`).toBeLessThanOrEqual(1);
      expect(
        Math.abs(box.x + box.width - (boxes.window.x + boxes.window.width)),
        `${name} right edge`,
      ).toBeLessThanOrEqual(1);
    }
    return boxes;
  };

  const before = await assertSharedEdges();
  expect(before.window.width).toBeCloseTo(640, 0);
  // The window owns the outline: full border, bottom flush with the viewport.
  expect(await windowEl.evaluate((el) => getComputedStyle(el).borderBottomWidth)).toBe("0px");
  expect(await windowEl.evaluate((el) => getComputedStyle(el).overflowX)).toBe("hidden");

  await pane.getByRole("button", { name: "Maximize composer" }).click();
  await expect(pane.getByRole("button", { name: "Restore composer" })).toBeVisible();
  await expect
    .poll(async () => ((await pane.boundingBox())?.width ?? 0) > 1349)
    .toBe(true);
  const maximized = await assertSharedEdges();
  expect(maximized.window.width).toBeCloseTo(1400 - 48, 0);
  expect(maximized.window.x).toBeCloseTo(24, 0);
  expect(maximized.window.x + maximized.window.width).toBeCloseTo(1400 - 24, 0);
});

for (const theme of ["cyberpunk", "light"] as const) {
  for (const viewport of [
    { width: 2560, height: 1440 },
    { width: 1920, height: 1080 },
    { width: 1400, height: 900 },
  ]) {
    test(`minimized window bar hugs bottom edge without scrollbar at ${viewport.width} (${theme})`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await setTheme(page, theme);
      await installTauri(page);
      await page.goto("/");
      await page.getByRole("button", { name: "Compose" }).click();
      const pane = page.getByRole("region", { name: "Compose message" });
      await expect(pane).toBeVisible();
      await pane.getByRole("button", { name: "Minimize composer" }).click();
      await expect(pane.locator(".fields")).toBeHidden();

      const bar = page.locator(".compose-window.minimized");
      await expect(bar).toBeVisible();
      const title = bar.getByRole("heading", { name: "New message" });
      await expect(title).toBeVisible();
      expect(await title.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);

      // The 240ms minimize swoop scales+travels the bar; poll until it
      // is settled (full width, flush with the bottom edge).
      await expect
        .poll(async () => {
          const box = await bar.boundingBox();
          return (
            box !== null &&
            box.width > 639.5 &&
            Math.abs(box.y + box.height - viewport.height) <= 1
          );
        })
        .toBe(true);
      const barBox = (await bar.boundingBox())!;
      // Window-width bar, flush with the bottom edge, 24px from the right;
      // the dock can never paint a scrollbar.
      expect(barBox.width).toBeCloseTo(Math.min(640, viewport.width - 48), 0);
      expect(Math.abs(barBox.y + barBox.height - viewport.height)).toBeLessThanOrEqual(1);
      expect(barBox.x + barBox.width).toBeCloseTo(viewport.width - 24, 0);
      expect(await page.locator(".compose-windows").evaluate((el) => getComputedStyle(el).overflowX)).toBe("hidden");
      expect(await bar.evaluate((el) => getComputedStyle(el).overflowX)).toBe("hidden");
    });
  }
}

test("compose becomes a full-height sheet at narrow widths", async ({ page }) => {
  await page.setViewportSize({ width: 700, height: 900 });
  await installTauri(page);
  await page.goto("/");
  await page.getByRole("button", { name: "Compose" }).click();

  const pane = page.getByRole("region", { name: "Compose message" });
  await expect(pane).toBeVisible();
  const titlebar = (await page.locator(".titlebar").boundingBox())!;
  const windowEl = page.locator(".compose-window.focused");
  const windowBox = (await windowEl.boundingBox())!;
  // The focused window is a sheet below the titlebar, edge to edge,
  // sitting above the minimized-bars row at the bottom.
  expect(windowBox.x).toBe(0);
  expect(windowBox.width).toBe(700);
  // The window mounts with a short surface-in animation; poll until settled.
  await expect
    .poll(async () => Math.abs(((await windowEl.boundingBox())?.y ?? -1) - titlebar.height))
    .toBeLessThanOrEqual(1);
  // Single draft, no minimized bars: the sheet is full-height to the
  // bottom edge (poll: mount animation moves the box briefly).
  await expect
    .poll(async () => {
      const box = await windowEl.boundingBox();
      return box ? box.y + box.height : -1;
    })
    .toBeCloseTo(900, 0);
  expect(await pane.evaluate((element) => getComputedStyle(element).borderTopLeftRadius)).toBe("0px");

  // Minimizing collapses the sheet back to its docked header bar.
  await pane.getByRole("button", { name: "Minimize composer" }).click();
  await expect(pane.locator(".fields")).toBeHidden();
  const bar = page.locator(".compose-window.minimized");
  await expect(bar).toBeVisible();
  await expect
    .poll(async () => {
      const box = await bar.boundingBox();
      return box ? Math.abs(box.y + box.height - 900) : 999;
    })
    .toBeLessThanOrEqual(1);
});

test("switches drafts from their minimized bars at narrow widths", async ({ page }) => {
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

  // Both drafts start as minimized header bars docked at the bottom.
  await expect(page.locator(".compose-window.minimized")).toHaveCount(2);
  await windowFor(page, "draft-2").getByRole("heading", { name: "Second draft" }).click();

  const pane = windowFor(page, "draft-2").getByRole("region", { name: "Compose message" });
  await expect(pane.getByLabel("Subject")).toHaveValue("Second draft");
  await expect(windowFor(page, "draft-2")).toHaveClass(/\bfocused\b/);
});

test("many minimized windows stay reachable without a scrollbar", async ({ page }) => {
  const draft = (id: string, subject: string): StoredComposerDraft => ({
    id,
    draft: {
      accountId: null,
      draft: { to: "", cc: "", bcc: "", subject, html: "<p></p>" },
      attachments: [],
    },
  });
  await page.setViewportSize({ width: 420, height: 800 });
  await installTauri(page, {
    composerDrafts: [
      draft("draft-1", "First draft about the quarterly report"),
      draft("draft-2", "Second draft about the quarterly report"),
      draft("draft-3", "Third draft about the quarterly report"),
    ],
  });
  await page.goto("/");

  const dock = page.locator(".compose-windows");
  await expect(dock).toBeVisible();
  expect(await dock.evaluate((el) => getComputedStyle(el).overflowX)).toBe("hidden");
  // Every minimized bar is inside the dock bounds (flex shrink at narrow
  // widths, auto-minimise on wide) - no scrollbar, nothing unreachable.
  for (const id of ["draft-1", "draft-2", "draft-3"]) {
    const win = windowFor(page, id);
    await expect(win).toBeVisible();
    const dockBox = (await dock.boundingBox())!;
    const winBox = (await win.boundingBox())!;
    expect(winBox.x).toBeGreaterThanOrEqual(dockBox.x - 1);
    expect(winBox.x + winBox.width).toBeLessThanOrEqual(dockBox.x + dockBox.width + 1);
  }

  await windowFor(page, "draft-3").click({ position: { x: 8, y: 8 } });
  const pane = windowFor(page, "draft-3").getByRole("region", { name: "Compose message" });
  await expect(pane.getByLabel("Subject")).toHaveValue("Third draft about the quarterly report");
});

const draftFixture = (id: string, subject: string): StoredComposerDraft => ({
  id,
  draft: {
    accountId: null,
    draft: { to: "", cc: "", bcc: "", subject, html: "<p></p>" },
    attachments: [],
  },
});

test("rapid window switching lands focus on the last clicked window", async ({ page }) => {
  await installTauri(page, {
    composerDrafts: [draftFixture("draft-1", "First draft"), draftFixture("draft-2", "Second draft")],
  });
  await page.goto("/");

  const first = windowFor(page, "draft-1");
  const second = windowFor(page, "draft-2");
  await expect(first).toBeVisible();
  await expect(second).toBeVisible();
  // Both windows start minimized; clicking a header activates that window.
  for (let i = 0; i < 4; i++) {
    await first.getByRole("heading", { name: "First draft" }).click();
    await second.getByRole("heading", { name: "Second draft" }).click();
  }
  await first.getByRole("heading", { name: "First draft" }).click();

  await expect(first).toHaveClass(/\bfocused\b/);
  await expect(second).toHaveClass(/\binactive\b/);
  const pane = first.getByRole("region", { name: "Compose message" });
  await expect(pane.getByLabel("Subject")).toHaveValue("First draft");
});
