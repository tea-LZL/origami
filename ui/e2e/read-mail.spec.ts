import { expect, test, type Page } from "@playwright/test";
import { envelope, message } from "./fixtures";
import { installTauri, lastCall } from "./tauri";

/** Scroll the list, open the row in the middle of the viewport, then go Back.
    Asserts the scroll offset and the selected row survive the round trip. */
async function openMiddleRowAndGoBack(page: Page) {
  const list = page.getByRole("listbox", { name: "Messages" });
  const virtual = page.locator(".virtual");
  await expect(list).toBeVisible();
  // Native rendering keeps every loaded row in the DOM.
  await expect(page.getByRole("option")).toHaveCount(60);
  await virtual.evaluate((node) => (node.scrollTop = 800));
  await expect.poll(() => virtual.evaluate((node) => node.scrollTop)).toBe(800);
  const scrollBefore = await virtual.evaluate((node) => node.scrollTop);

  // Click a row in the middle of the viewport: Playwright never has to
  // scroll the list to reach it, so the recorded position is the user's.
  const box = (await virtual.boundingBox())!;
  const clickedId = await virtual.evaluate((node) => {
    const rect = node.getBoundingClientRect();
    const target = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    return target?.closest<HTMLElement>(".row")?.dataset.itemId ?? null;
  });
  expect(clickedId).toBeTruthy();
  expect(clickedId).not.toBe("envelope-1");
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);

  // The reader replaces the list: one page, not two panes.
  await expect(list).toHaveCount(0);
  const heading = page.getByRole("heading", { name: /Message \d+/ });
  await expect(heading).toBeVisible();
  const openedId = `envelope-${(await heading.textContent())!.replace("Message ", "")}`;
  expect(openedId).toBe(clickedId);
  const back = page.getByRole("button", { name: "Back to messages" });
  await expect(back).toBeVisible();
  await back.click();

  // Back returns to the same scroll position with the row still selected.
  await expect(list).toBeVisible();
  await expect
    .poll(() => page.locator(".virtual").evaluate((node) => node.scrollTop))
    .toBe(scrollBefore);
  await expect(page.locator(`.row[data-item-id="${openedId}"]`)).toHaveClass(/active/);
  await expect(list).toBeFocused();
}

test("opens a message from the list and renders the cached body", async ({ page }) => {
  const target = envelope(1, "Quarterly planning notes");
  const other = envelope(2, "Second message", ["Seen"]);
  await installTauri(page, {
    envelopes: [target, other],
    messages: { "inbox:1": message(target, "Hello from the reading pane.") },
  });
  await page.goto("/");

  const row = page.getByRole("option", { name: /Quarterly planning notes/ });
  await expect(row).toBeVisible();
  await expect(page.locator(".sidebar .folder-name").filter({ hasText: "Inbox" })).toBeVisible();
  await row.click();

  await expect(page.getByRole("heading", { name: "Quarterly planning notes" })).toBeVisible();
  await expect(page.locator("[aria-label='Message body'] pre")).toHaveText(
    "Hello from the reading pane.",
  );
  expect(await lastCall(page, "get_message_any")).toBeDefined();
  await expect
    .poll(async () => (await lastCall(page, "store_flags"))?.args.flags)
    .toContain("Seen");
});

test("double click opens the message in the full-app reader", async ({ page }) => {
  const target = envelope(1, "Full app target");
  await installTauri(page, {
    envelopes: [target],
    messages: { "inbox:1": message(target, "Full app body.") },
  });
  await page.goto("/");

  const row = page.getByRole("option", { name: /Full app target/ });
  await expect(row).toBeVisible();
  await row.dblclick();

  await expect(page.getByRole("heading", { name: "Full app target" })).toBeVisible();
  await expect(page.getByRole("listbox", { name: "Messages" })).toHaveCount(0);
  await expect(page.locator(".sidebar")).toHaveCount(0);
  await expect(page.locator("[aria-label='Message body'] pre")).toHaveText("Full app body.");
  // The full-app reader is transient: it must not rewrite the saved layout.
  const storedLayout = await page.evaluate(() => {
    const raw = localStorage.getItem("origami-preferences");
    return raw ? (JSON.parse(raw) as { layout?: string }).layout : null;
  });
  expect(storedLayout).not.toBe("reading");

  await page.getByRole("button", { name: "Back to messages" }).click();
  await expect(page.getByRole("listbox", { name: "Messages" })).toBeVisible();
  await expect(page.getByRole("listbox", { name: "Messages" })).toBeFocused();
  await expect(page.locator(".sidebar .folder-name").filter({ hasText: "Inbox" })).toBeVisible();

  const again = page.getByRole("option", { name: /Full app target/ });
  await again.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("listbox", { name: "Messages" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("listbox", { name: "Messages" })).toBeVisible();
  await expect(page.getByRole("listbox", { name: "Messages" })).toBeFocused();
  await expect(page.locator(".sidebar .folder-name").filter({ hasText: "Inbox" })).toBeVisible();

  // The titlebar "Show message list" control restores the saved layout and
  // keeps the open message, without a trip through Back.
  await page.getByRole("option", { name: /Full app target/ }).dblclick();
  await expect(page.getByRole("listbox", { name: "Messages" })).toHaveCount(0);
  await page.getByRole("button", { name: "Show message list" }).click();
  await expect(page.getByRole("listbox", { name: "Messages" })).toBeVisible();
  await expect(page.locator(".sidebar .folder-name").filter({ hasText: "Inbox" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Full app target" })).toBeVisible();
});

test("short HTML messages end the sheet after their content", async ({ page }) => {
  const target = envelope(1, "Short HTML");
  const short = message(target, "Short body.");
  await installTauri(page, {
    envelopes: [target],
    messages: { "inbox:1": { ...short, html: "<p>Short body.</p>" } },
  });
  await page.goto("/");
  await page.getByRole("option", { name: /Short HTML/ }).click();

  const frame = page.locator(".frame-wrap.measured");
  await expect(frame).toBeVisible();
  const frameBox = (await frame.boundingBox())!;
  expect(frameBox.height).toBeGreaterThanOrEqual(180);
  expect(frameBox.height).toBeLessThan(300);

  const bodyBox = (await page.locator(".message [aria-label='Message body']").boundingBox())!;
  const messageBox = (await page.locator(".message").boundingBox())!;
  expect(bodyBox.height).toBeLessThan(messageBox.height - 80);
});

test("hovered row stops at the scrollbar gutter", async ({ page }) => {
  const rows = Array.from({ length: 60 }, (_, i) => envelope(i + 1, `Gutter row ${i + 1}`));
  await installTauri(page, { envelopes: rows });
  await page.goto("/");

  const virtual = page.locator(".virtual");
  await expect(virtual).toBeVisible();
  await expect.poll(() => virtual.evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(
    true,
  );
  const fixtureRow = page.getByRole("option", { name: /Gutter row 8/ });
  await fixtureRow.hover();

  const geometry = await virtual.evaluate((node) => {
    const hovered = node.querySelector<HTMLElement>(".row:hover");
    const scrollerBox = node.getBoundingClientRect();
    const rowBox = hovered?.getBoundingClientRect();
    return {
      scrollbarGutter: getComputedStyle(node).scrollbarGutter,
      paddingRight: parseFloat(getComputedStyle(node).paddingRight),
      gutter: node.offsetWidth - node.clientWidth,
      scrollerRight: scrollerBox.right,
      rowRight: rowBox?.right ?? Number.POSITIVE_INFINITY,
    };
  });

  expect(geometry.scrollbarGutter).toBe("stable");
  expect(geometry.paddingRight).toBeGreaterThanOrEqual(10);
  expect(geometry.gutter).toBeGreaterThan(0);
  expect(geometry.rowRight).toBeLessThanOrEqual(
    geometry.scrollerRight - geometry.gutter - 8,
  );
});

test("search restores the top, keeps result scroll across keystrokes, and restores folder scroll on clear", async ({ page }) => {
  const rows = Array.from({ length: 60 }, (_, i) => envelope(i + 1, `Folder row ${i + 1}`));
  const hits = Array.from({ length: 60 }, (_, i) => envelope(i + 101, `Search row ${i + 1}`));
  await installTauri(page, { envelopes: rows, searchResults: hits });
  await page.goto("/");

  const virtual = page.locator(".virtual");
  const scrollTop = () => virtual.evaluate((node) => node.scrollTop);
  const settleScroll = () =>
    page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    );
  await expect(virtual).toBeVisible();
  await expect.poll(() => virtual.evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(
    true,
  );
  await virtual.evaluate((node) => (node.scrollTop = 800));
  await expect.poll(scrollTop).toBe(800);
  await settleScroll();

  // Entering search starts the result list at the top.
  const search = page.getByRole("searchbox", { name: "Search all mail" });
  await search.fill("row");
  await expect.poll(async () => (await lastCall(page, "search_page"))?.args.query).toBe("row");
  await expect(page.getByRole("option", { name: /Search row 1$/ })).toBeVisible();
  await expect.poll(scrollTop).toBe(0);

  // Scrolling the results sticks across further keystrokes in the same search.
  await virtual.evaluate((node) => (node.scrollTop = 600));
  await expect.poll(scrollTop).toBe(600);
  await settleScroll();
  await search.focus();
  await search.press("End");
  await page.keyboard.type(" 2");
  await expect.poll(async () => (await lastCall(page, "search_page"))?.args.query).toBe("row 2");
  await expect.poll(scrollTop).toBe(600);

  // Clearing search brings back the folder rows at the saved folder offset.
  await search.fill("");
  await expect(page.getByRole("option", { name: /Folder row 1$/ })).toBeVisible();
  await expect(page.getByRole("option", { name: /Search row 1$/ })).toHaveCount(0);
  await expect.poll(scrollTop).toBe(800);
});

test("narrow reader: back restores the list scroll and the selected row", async ({ page }) => {
  await page.setViewportSize({ width: 700, height: 900 });
  const rows = Array.from({ length: 60 }, (_, i) => envelope(i + 1, `Message ${i + 1}`));
  await installTauri(page, {
    envelopes: rows,
    messages: Object.fromEntries(
      rows.map((row) => [`inbox:${row.serverUid}`, message(row, `Body ${row.serverUid}`)]),
    ),
  });
  await page.goto("/");
  await openMiddleRowAndGoBack(page);
});

test("narrow reader: back restores the unified inbox scroll", async ({ page }) => {
  await page.setViewportSize({ width: 700, height: 900 });
  const rows = Array.from({ length: 60 }, (_, i) => envelope(i + 1, `Message ${i + 1}`));
  await installTauri(page, {
    envelopes: rows,
    messages: Object.fromEntries(
      rows.map((row) => [`inbox:${row.serverUid}`, message(row, `Body ${row.serverUid}`)]),
    ),
  });
  // The unified inbox has no folder id: it must still be a restorable view.
  await page.addInitScript(() => localStorage.setItem("origami-last-folder", "unified"));
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Unified Inbox" })).toBeVisible();
  await openMiddleRowAndGoBack(page);
});

test("narrow reader motion is 140 ms and disabled under reduced motion", async ({ page }) => {
  await page.setViewportSize({ width: 700, height: 900 });
  const target = envelope(1, "Motion target");
  await installTauri(page, {
    envelopes: [target],
    messages: { "inbox:1": message(target, "Motion body.") },
  });
  await page.goto("/");
  await page.getByRole("option", { name: /Motion target/ }).click();
  const reader = page.locator(".message");
  await expect(reader).toBeVisible();
  const { name, full, reduced } = await reader.evaluate((node) => {
    const root = document.documentElement;
    const style = getComputedStyle(node);
    const name = style.animationName;
    const full = style.animationDuration;
    root.dataset.motion = "reduced";
    const reduced = getComputedStyle(node).animationDuration;
    root.dataset.motion = "system";
    return { name, full, reduced };
  });
  // The reader slides in with the narrow-reader keyframes at 140 ms...
  expect(name).toContain("narrow-reader-in");
  expect(full).toBe("0.14s");
  // ...and the reduced-motion switch disables it rather than shortening it
  // to something visible (app.css clamps to a 0.01 ms guard).
  expect(parseFloat(reduced)).toBeLessThanOrEqual(0.00001);
});

test("list toolbar selects all, refreshes, filters unread, and runs overflow actions", async ({ page }) => {
  await installTauri(page, {
    envelopes: [envelope(1, "First message"), envelope(2, "Second message", ["Seen"])],
  });
  await page.goto("/");

  const toolbar = page.getByRole("toolbar", { name: "Message list actions" });
  await expect(toolbar).toBeVisible();
  const selectAll = toolbar.getByRole("checkbox", { name: "Select all messages" });

  // Select all reuses the store action; unchecking clears the selection.
  await selectAll.click();
  await expect(page.getByText("2 selected")).toBeVisible();
  await expect(selectAll).toBeChecked();
  await selectAll.click();
  await expect(page.getByText("2 selected")).toHaveCount(0);
  await expect(selectAll).not.toBeChecked();

  // Refresh asks the shell to sync the current view.
  await toolbar.getByRole("button", { name: "Refresh messages" }).click();
  await expect.poll(async () => (await lastCall(page, "sync_now")) !== undefined).toBe(true);

  // Unread-only is a pressed toggle and reaches the list query.
  const unread = toolbar.getByRole("button", { name: "Unread" });
  await expect(unread).toHaveAttribute("aria-pressed", "false");
  await unread.click();
  await expect(unread).toHaveAttribute("aria-pressed", "true");
  await expect
    .poll(async () => (await lastCall(page, "list_envelopes"))?.args.unreadOnly)
    .toBe(true);
  await unread.click();
  await expect(unread).toHaveAttribute("aria-pressed", "false");
  await expect
    .poll(async () => (await lastCall(page, "list_envelopes"))?.args.unreadOnly)
    .toBe(false);

  // Overflow is an honest disclosure group: Tab reaches its buttons, an
  // action runs from the keyboard and returns focus to the trigger, and
  // Escape closes it back onto the trigger.
  const trigger = toolbar.getByRole("button", { name: "More list actions" });
  await trigger.click();
  const group = toolbar.getByRole("group", { name: "More list actions" });
  await expect(group).toBeVisible();
  await page.keyboard.press("Tab"); // Select all messages
  await page.keyboard.press("Tab"); // Mark all as read
  const markAll = group.getByRole("button", { name: "Mark all as read" });
  await expect(markAll).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(group).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect.poll(async () => (await lastCall(page, "mark_folder_read")) !== undefined).toBe(true);

  await trigger.click();
  await expect(group).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(group).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test("row star is keyboard reachable and toggles the flag", async ({ page }) => {
  const target = envelope(1, "Star target");
  await installTauri(page, { envelopes: [target] });
  await page.goto("/");

  const row = page.getByRole("option", { name: /Star target/ });
  await expect(row).toBeVisible();
  const star = row.locator(".star-control");
  // The option carries the star state for screen readers, and the listbox
  // advertises the S shortcut.
  await expect(star.locator(".sr-only")).toHaveText("Not starred");
  await expect(page.getByRole("listbox", { name: "Messages" })).toHaveAttribute(
    "aria-keyshortcuts",
    "J K ArrowDown ArrowUp Enter Space T S Shift+F10 Home End PageUp PageDown",
  );

  // Hover and keyboard focus reveal the star without overflowing the row.
  const overflows = () => row.evaluate((node) => node.scrollHeight > node.clientHeight + 1);
  expect(await overflows()).toBe(false);
  await expect(star).toHaveCSS("opacity", "0");
  await row.hover();
  await expect(star).toHaveCSS("opacity", "1");
  expect(await overflows()).toBe(false);

  await page.mouse.move(0, 0);
  await expect(star).toHaveCSS("opacity", "0");
  await row.focus();
  await expect(star).toHaveCSS("opacity", "1");
  expect(await overflows()).toBe(false);

  // S stars the focused row...
  await page.keyboard.press("s");
  await expect(star).toHaveClass(/flagged/);
  await expect(star.locator(".sr-only")).toHaveText("Starred");
  await expect
    .poll(async () => (await lastCall(page, "store_flags_batch"))?.args.flag)
    .toBe("Flagged");
  await expect
    .poll(async () => (await lastCall(page, "store_flags_batch"))?.args.enabled)
    .toBe(true);

  // ...and S again unstars it.
  await page.keyboard.press("s");
  await expect(star).not.toHaveClass(/flagged/);
  await expect(star.locator(".sr-only")).toHaveText("Not starred");
  await expect
    .poll(async () => (await lastCall(page, "store_flags_batch"))?.args.enabled)
    .toBe(false);
  await expect(page.getByRole("listbox", { name: "Messages" })).toBeVisible();
});

test("verification code banner is keyboard reachable and copies exactly the shown code", async ({ page }) => {
  const target = envelope(1, "Your sign-in code");
  const code = "481920";
  const text = `Your verification code is ${code}. It expires in 10 minutes.`;
  await installTauri(page, {
    envelopes: [target],
    messages: {
      "inbox:1": {
        ...message(target, text),
        html: `<p>Your verification code is <strong>${code}</strong>. It expires in 10 minutes.</p>`,
        verificationCode: { code, source: "html" },
      },
    },
  });
  // Stub the clipboard: assert what the app copies, not the system clipboard.
  await page.addInitScript(() => {
    const copied: string[] = [];
    (window as unknown as { __COPIED_CODES__: string[] }).__COPIED_CODES__ = copied;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (value: string) => {
          copied.push(value);
        },
      },
    });
  });
  await page.goto("/");
  await page.getByRole("option", { name: /Your sign-in code/ }).click();

  const banner = page.locator(".code-banner");
  await expect(banner).toBeVisible();
  await expect(banner.locator(".code-value")).toHaveText(code);

  // Focus Copy, activate from the keyboard, and confirm exactly the shown
  // code reached the clipboard with an announced confirmation.
  const copy = banner.getByRole("button", { name: "Copy" });
  await copy.focus();
  await expect(copy).toBeFocused();
  await page.keyboard.press("Enter");

  await expect(banner.getByRole("status")).toHaveText("Copied");
  const copied = await page.evaluate(
    () => (window as unknown as { __COPIED_CODES__?: string[] }).__COPIED_CODES__ ?? [],
  );
  expect(copied).toEqual([code]);
});

test("switching messages reuses one iframe document and swaps the body", async ({ page }) => {
  const first = envelope(1, "First HTML");
  const second = envelope(2, "Second HTML", ["Seen"]);
  await installTauri(page, {
    envelopes: [first, second],
    messages: {
      "inbox:1": {
        ...message(first, "First fallback"),
        html: '<div style="height: 1600px">First HTML body</div>',
      },
      "inbox:2": {
        ...message(second, "Second fallback"),
        html: "<p>Second HTML body</p>",
      },
    },
  });
  await page.goto("/");
  await page.getByRole("option", { name: /First HTML/ }).click();

  const frame = page.locator("iframe.email-frame");
  const frameBody = page.frameLocator("iframe.email-frame");
  await expect(frame).toBeVisible();
  await expect(frameBody.getByText("First HTML body")).toBeVisible();

  const frameElement = await frame.elementHandle();
  const frameDocument = await frame.evaluateHandle(
    (node) => (node as HTMLIFrameElement).contentDocument,
  );

  // Scroll the first document so the swap's reset-to-top is observable.
  const scrollBefore = await frame.evaluate((node) => {
    const iframe = node as HTMLIFrameElement;
    iframe.contentWindow!.scrollTo(0, 400);
    return iframe.contentWindow!.scrollY;
  });
  expect(scrollBefore).toBeGreaterThan(0);

  await page.getByRole("option", { name: /Second HTML/ }).click();
  await expect(page.getByRole("heading", { name: "Second HTML" })).toBeVisible();
  await expect(frameBody.getByText("Second HTML body")).toBeVisible();
  await expect(frameBody.getByText("First HTML body")).toHaveCount(0);

  // Both the iframe element and its loaded document survive the switch.
  expect(
    await frameElement!.evaluate((node) => node === document.querySelector("iframe.email-frame")),
  ).toBe(true);
  expect(
    await frameDocument!.evaluate(
      (doc) => doc === document.querySelector("iframe.email-frame")?.contentDocument,
    ),
  ).toBe(true);
  // The shell srcdoc was not rewritten; only the body was swapped.
  expect(await frame.evaluate((node) => node.getAttribute("srcdoc"))).toContain(
    "First HTML body",
  );

  const scrollAfter = await frame.evaluate((node) => {
    const iframe = node as HTMLIFrameElement;
    return {
      windowY: iframe.contentWindow!.scrollY,
      documentY:
        iframe.contentDocument!.scrollingElement?.scrollTop
        ?? iframe.contentDocument!.documentElement.scrollTop,
    };
  });
  expect(scrollAfter.windowY).toBe(0);
  expect(scrollAfter.documentY).toBe(0);
});

test("hostile HTML stays inert when swapped into the reused iframe", async ({ page }) => {
  const clean = envelope(1, "Clean HTML");
  const hostile = envelope(2, "Hostile HTML", ["Seen"]);
  const hostileRequests: string[] = [];
  const hostileBlockedByCsp: string[] = [];
  const hostileResponses: string[] = [];
  const isHostile = (url: string) => url.includes("hostile.example");
  page.on("request", (request) => {
    if (isHostile(request.url())) hostileRequests.push(request.url());
  });
  page.on("requestfailed", (request) => {
    if (isHostile(request.url()) && request.failure()?.errorText === "csp") {
      hostileBlockedByCsp.push(request.url());
    }
  });
  page.on("response", (response) => {
    if (isHostile(response.url())) hostileResponses.push(response.url());
  });
  await installTauri(page, {
    envelopes: [clean, hostile],
    messages: {
      "inbox:1": {
        ...message(clean, "Clean fallback"),
        html: "<p>Clean body</p>",
      },
      "inbox:2": {
        ...message(hostile, "Hostile fallback"),
        html: "<script>window.__ORIGAMI_HOSTILE__ = true;</script>"
          + '<link rel="stylesheet" href="https://hostile.example/style.css">'
          + '<form action="https://hostile.example/post"><input name="x"></form>'
          + '<a href="javascript:window.__ORIGAMI_JAVASCRIPT__ = true">Script link</a>'
          + '<a href="https://example.org/ok">Safe link</a>'
          + '<img src="https://hostile.example/pixel.png" width="1" height="1">'
          + "<style>body{background-image:url(https://hostile.example/bg.png)}</style>"
          + "<p>Hostile text</p>",
      },
    },
  });
  await page.goto("/");
  await page.getByRole("option", { name: /Clean HTML/ }).click();
  await expect(page.frameLocator("iframe.email-frame").getByText("Clean body")).toBeVisible();

  await page.getByRole("option", { name: /Hostile HTML/ }).click();
  const frame = page.locator("iframe.email-frame");
  await expect(page.frameLocator("iframe.email-frame").getByText("Hostile text")).toBeVisible();
  await expect(page.locator(".remote-bar")).toContainText("Remote content blocked");

  const state = await frame.evaluate((node) => {
    const iframe = node as HTMLIFrameElement;
    const doc = iframe.contentDocument!;
    const win = iframe.contentWindow as Window & {
      __ORIGAMI_HOSTILE__?: boolean;
      __ORIGAMI_JAVASCRIPT__?: boolean;
    };
    return {
      frameScriptRan: Boolean(win.__ORIGAMI_HOSTILE__),
      parentScriptRan: Boolean(
        (window as unknown as { __ORIGAMI_HOSTILE__?: boolean }).__ORIGAMI_HOSTILE__,
      ),
      scripts: doc.querySelectorAll("script").length,
      links: doc.querySelectorAll("link").length,
      forms: doc.querySelectorAll("form").length,
      inputs: doc.querySelectorAll("input").length,
      javascriptHrefs: [...doc.querySelectorAll("a")].filter((anchor) =>
        (anchor.getAttribute("href") ?? "").trim().toLowerCase().startsWith("javascript:")
      ).length,
      safeLink: doc.querySelector('a[href="https://example.org/ok"]') !== null,
      remoteImageSrc: [...doc.querySelectorAll("img")].some((image) =>
        (image.getAttribute("src") ?? "").includes("hostile.example")
      ),
      csp: doc
        .querySelector('meta[http-equiv="Content-Security-Policy"]')
        ?.getAttribute("content") ?? "",
    };
  });

  expect(state.frameScriptRan).toBe(false);
  expect(state.parentScriptRan).toBe(false);
  expect(state.scripts).toBe(0);
  expect(state.links).toBe(0);
  expect(state.forms).toBe(0);
  expect(state.inputs).toBe(0);
  expect(state.javascriptHrefs).toBe(0);
  expect(state.safeLink).toBe(true);
  expect(state.remoteImageSrc).toBe(false);
  expect(state.csp).toContain("script-src 'none'");
  expect(state.csp).toContain("img-src data: cid:");
  expect(state.csp).toContain("default-src 'none'");

  // The retained CSS background URL is conservatively probed by Chromium and
  // rejected by the document CSP (requestfailed error "csp"), just as on a
  // freshly loaded srcdoc document. What must be absent is any request that
  // escapes that policy or reaches the network.
  await expect.poll(() => hostileBlockedByCsp.length).toBeGreaterThan(0);
  const leakedHostileRequests = hostileRequests.filter(
    (url) => !hostileBlockedByCsp.includes(url),
  );
  expect(
    leakedHostileRequests,
    JSON.stringify({ hostileRequests, hostileBlockedByCsp, hostileResponses }, null, 2),
  ).toEqual([]);
  expect(hostileResponses).toEqual([]);
});
