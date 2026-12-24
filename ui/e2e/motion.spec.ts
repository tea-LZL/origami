import { expect, test } from "@playwright/test";
import { account, envelope, message } from "./fixtures";
import { installTauri } from "./tauri";

/** Parse a computed duration list ("0.14s", "1e-05s", "600ms") into seconds. */
function durationsInSeconds(value: string): number[] {
  return value.split(",").map((part) => {
    const text = part.trim();
    return text.endsWith("ms") ? parseFloat(text) / 1000 : parseFloat(text);
  });
}

/** app.css clamps reduced-motion durations to a 0.01 ms guard, not literally 0. */
const REDUCED_MOTION_LIMIT = 0.00001;

function expectReducedMotion(value: string) {
  const durations = durationsInSeconds(value);
  expect(durations.length).toBeGreaterThan(0);
  for (const duration of durations) expect(duration).toBeLessThanOrEqual(REDUCED_MOTION_LIMIT);
}

test("reduced motion zeroes the motion tokens", async ({ page }) => {
  await installTauri(page, {});
  await page.addInitScript(() => localStorage.setItem("origami-preferences", JSON.stringify({ motion: "reduced" })));
  await page.goto("/");
  const med = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--transition-med").trim());
  expect(med).toBe("0ms");
});

test("default surface duration is 150ms", async ({ page }) => {
  await installTauri(page, {});
  await page.goto("/");
  // --transition-med is a composed duration + easing token (all its consumers
  // use it inside `animation:` shorthands) and the built CSS minifies 150ms to
  // .15s, so the token string itself never equals "150ms". Probe the effective
  // duration of the surface animation instead.
  const duration = await page.evaluate(() => {
    const probe = document.createElement("div");
    probe.style.animation = "surface-in var(--transition-med) both";
    document.body.appendChild(probe);
    const value = getComputedStyle(probe).animationDuration;
    probe.remove();
    return value;
  });
  expect(duration).toBe("0.15s");
});

test("reduced motion collapses the compose pane transition to 0 ms", async ({ page }) => {
  await installTauri(page, {});
  await page.addInitScript(() => localStorage.setItem("origami-preferences", JSON.stringify({ motion: "reduced" })));
  await page.goto("/");
  await page.getByRole("button", { name: "Compose" }).click();
  const pane = page.getByRole("region", { name: "Compose message" });
  await expect(pane).toBeVisible();
  // Probe the settled open state, not the mount frame.
  await expect(pane).toHaveClass(/\bopen\b/);
  // app.css is the single reduced-motion switch and clamps every transition
  // to a 0.01 ms guard rather than literally 0; the browser serializes that
  // as "1e-05s", so compare in seconds and treat anything sub-millisecond
  // as disabled.
  const { reduced, full } = await pane.evaluate((element) => {
    const root = document.documentElement;
    const reduced = getComputedStyle(element).transitionDuration;
    root.dataset.motion = "full";
    const full = getComputedStyle(element).transitionDuration;
    root.dataset.motion = "reduced";
    return { reduced, full };
  });
  // Prove the pane really carries the 140 ms enter transition (opacity and
  // transform)...
  const fullDurations = durationsInSeconds(full);
  expect(fullDurations.length).toBeGreaterThan(0);
  for (const duration of fullDurations) expect(duration).toBe(0.14);
  // ...then that the reduced-motion switch fully disables it.
  expectReducedMotion(reduced);
});

test("reduced motion disables compose window mount and collapse transitions", async ({ page }) => {
  await installTauri(page, {});
  await page.goto("/");
  await page.getByRole("button", { name: "Compose" }).click();
  const win = page.locator(".compose-window");
  await expect(win).toBeVisible();
  await expect(win.getByLabel("Subject")).toBeVisible();
  const { winFull, winReduced, transFull, transReduced } = await win.evaluate((element) => {
    const root = document.documentElement;
    root.dataset.motion = "full";
    const winFull = getComputedStyle(element).animationDuration;
    const transFull = getComputedStyle(element).transitionDuration;
    root.dataset.motion = "reduced";
    const winReduced = getComputedStyle(element).animationDuration;
    const transReduced = getComputedStyle(element).transitionDuration;
    root.dataset.motion = "system";
    return { winFull, winReduced, transFull, transReduced };
  });
  // Positive controls: mount animation 150ms; the window's only CSS
  // transition is the 80ms opacity dim (size motion is WAAPI FLIP).
  expect(durationsInSeconds(winFull)).toEqual([0.15]);
  expect(durationsInSeconds(transFull)).toEqual([0.08]);
  // ...fully disabled under reduced motion, not merely shortened.
  expectReducedMotion(winReduced);
  expectReducedMotion(transReduced);
});

test("compose window expand moves via transform FLIP, instant under reduced motion", async ({ page }) => {
  await installTauri(page, {});
  await page.goto("/");
  await page.getByRole("button", { name: "Compose" }).click();
  const win = page.locator(".compose-window");
  await expect(win).toBeVisible();
  await expect(win.getByLabel("Subject")).toBeVisible();

  const transformAnims = () =>
    win.evaluate((element) =>
      element.getAnimations().flatMap((a) => {
        if (a.playState !== "running") return [];
        const effect = a.effect as KeyframeEffect | null;
        const keys = (effect?.getKeyframes() ?? []).flatMap((k) => Object.keys(k));
        return keys.includes("transform")
          ? [{ duration: effect?.getTiming().duration, keys }]
          : [];
      }),
    );

  // Geometry switches instantly; a WAAPI translate+opacity FLIP on the
  // 240ms --transition-panel token carries the window to the corner.
  await win.getByRole("button", { name: "Maximize composer" }).click();
  await expect.poll(async () => (await transformAnims()).length).toBeGreaterThanOrEqual(1);
  const anims = await transformAnims();
  for (const a of anims) expect(a.duration).toBe(240);
  await expect
    .poll(async () => ((await win.boundingBox())?.width ?? 0) > 1100)
    .toBe(true);

  await win.getByRole("button", { name: "Restore composer" }).click();
  await expect
    .poll(async () => {
      const w = (await win.boundingBox())?.width ?? 0;
      return w > 630 && w < 650;
    })
    .toBe(true);
  await page.waitForTimeout(300);

  // Under reduced motion the token is 0ms: no transform animation runs
  // and the geometry is still instant.
  await page.evaluate(() => {
    document.documentElement.dataset.motion = "reduced";
  });
  await win.getByRole("button", { name: "Maximize composer" }).click();
  expect(await transformAnims()).toEqual([]);
  await expect
    .poll(async () => ((await win.boundingBox())?.width ?? 0) > 1100)
    .toBe(true);
  await page.evaluate(() => {
    document.documentElement.dataset.motion = "system";
  });
});

test("minimize collapses to the header bar and restore reopens", async ({ page }) => {
  await installTauri(page, {});
  await page.goto("/");
  await page.getByRole("button", { name: "Compose" }).click();
  const win = page.locator(".compose-window");
  await expect(win).toBeVisible();
  await expect(win.getByLabel("Subject")).toBeVisible();
  const fullHeight = (await win.boundingBox())!.height;
  expect(fullHeight).toBeGreaterThan(300);

  await win.getByRole("button", { name: "Minimize composer" }).click();
  await expect(win).toHaveClass(/\bminimized\b/);
  await expect
    .poll(async () => (await win.boundingBox())?.height ?? 0)
    .toBeLessThan(70);

  await win.getByRole("button", { name: "Restore composer" }).click();
  await expect(win).not.toHaveClass(/\bminimized\b/);
  await expect(win.getByLabel("Subject")).toBeVisible();
  await expect
    .poll(async () => (await win.boundingBox())?.height ?? 0)
    .toBeGreaterThan(300);
});

test("folder children expand with no transition at all", async ({ page }) => {
  await installTauri(page, {
    accounts: [account()],
    folders: [
      {
        subscribed: true,
        id: "origami",
        accountId: "db-1",
        name: "Projects/Origami",
        role: "Other",
        total: 4,
        unread: 0,
        sourceIds: ["origami"],
      },
    ],
  });
  await page.goto("/");
  const tree = page.getByRole("tree", { name: "Work folders" });
  await tree.getByRole("button", { name: "Expand Projects" }).click();
  const children = page.locator(".folder-children").first();
  await expect(children).toHaveClass(/\bopen\b/);
  // Expanding and collapsing a folder is instant by design: the row track
  // flips 0fr <-> 1fr and the chevron rotates without any transition, at full
  // motion as well as reduced. Remaining animated surfaces keep their
  // reduced-motion coverage in the tests above and below.
  const { childrenDuration, twistDuration } = await children.evaluate((element) => {
    const twist = element.parentElement?.querySelector(".twist") ?? null;
    return {
      childrenDuration: getComputedStyle(element).transitionDuration,
      twistDuration: twist ? getComputedStyle(twist, "::before").transitionDuration : "0s",
    };
  });
  for (const duration of durationsInSeconds(childrenDuration)) expect(duration).toBe(0);
  for (const duration of durationsInSeconds(twistDuration)) expect(duration).toBe(0);
});

test("reduced motion disables the incoming-mail pulse", async ({ page }) => {
  await installTauri(page, {});
  // The `prefers-reduced-motion` switch, covering the media-query half of app.css.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  // A live sync event cannot be dispatched through the Tauri stub, so probe
  // the global `.row.pulse::after` arrival-pulse selector directly.
  const { reduced, full } = await page.evaluate(() => {
    const root = document.documentElement;
    root.dataset.motion = "system";
    const probe = document.createElement("div");
    probe.className = "row pulse";
    document.body.appendChild(probe);
    const reduced = getComputedStyle(probe, "::after").animationDuration;
    root.dataset.motion = "full";
    const full = getComputedStyle(probe, "::after").animationDuration;
    root.dataset.motion = "system";
    probe.remove();
    return { reduced, full };
  });
  // Prove the probe matches the 600 ms pulse animation...
  expect(full).toBe("0.6s");
  // ...then that the OS preference fully disables it.
  expectReducedMotion(reduced);
});

test("reduced motion disables the narrow reader enter and exit animations", async ({ page }) => {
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
  const { enter, exit, reducedEnter, reducedExit } = await reader.evaluate((node) => {
    const root = document.documentElement;
    const read = () => {
      const style = getComputedStyle(node);
      return { name: style.animationName, duration: style.animationDuration };
    };
    const enter = read();
    // The Back flow adds `.closing` for one 140 ms slide before the list
    // returns; toggle it directly so the exit keyframes can be measured
    // without racing that timer.
    node.classList.add("closing");
    const exit = read();
    root.dataset.motion = "reduced";
    const reducedExit = read();
    node.classList.remove("closing");
    const reducedEnter = read();
    root.dataset.motion = "system";
    return { enter, exit, reducedEnter, reducedExit };
  });
  // Both directions of the list <-> reader continuity really animate
  // (opacity + transform) at 140 ms...
  expect(enter.name).toContain("narrow-reader-in");
  expect(enter.duration).toBe("0.14s");
  expect(exit.name).toContain("narrow-reader-out");
  expect(exit.duration).toBe("0.14s");
  // ...and the reduced-motion switch fully disables them rather than
  // shortening them to something visible (app.css clamps to a 0.01 ms guard).
  expectReducedMotion(reducedEnter.duration);
  expectReducedMotion(reducedExit.duration);
});
