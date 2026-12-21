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

test("reduced motion collapses the folder children transition to 0 ms", async ({ page }) => {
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
  // The `data-motion` switch: the stored preference drives the root attribute.
  await page.addInitScript(() => localStorage.setItem("origami-preferences", JSON.stringify({ motion: "reduced" })));
  await page.goto("/");
  const tree = page.getByRole("tree", { name: "Work folders" });
  await tree.getByRole("button", { name: "Expand Projects" }).click();
  const children = page.locator(".folder-children").first();
  await expect(children).toHaveClass(/\bopen\b/);
  const { reduced, full } = await children.evaluate((element) => {
    const root = document.documentElement;
    const reduced = getComputedStyle(element).transitionDuration;
    root.dataset.motion = "full";
    const full = getComputedStyle(element).transitionDuration;
    root.dataset.motion = "reduced";
    return { reduced, full };
  });
  // Prove the element really carries the 140 ms folder transition...
  expect(full).toBe("0.14s");
  // ...then that the reduced-motion switch fully disables it.
  expectReducedMotion(reduced);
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
