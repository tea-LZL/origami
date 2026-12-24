import { expect, test, type Locator, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { installTauri } from "./tauri";

/**
 * Compose-window motion evidence spec.
 *
 * Protocol (per animation-change instructions):
 * - reproduce with installTauri() in Chromium,
 * - capture a frame strip at 0/25/50/75/100% of the 240ms token plus an
 *   rAF geometry trace (rect + computed opacity/transform per frame),
 * - assert hybrid motion on the --transition-panel token (240ms,
 *   never over 300ms, no ease-in/scale(0)): grow transitions are a
 *   transform+opacity FLIP; shrink transitions travel on transform
 *   with the old geometry pinned and switch at the end pose (both
 *   alternatives break or lag in WebKitGTK - harness-proven),
 * - ship prefers-reduced-motion / data-motion="reduced" handling.
 *
 * CAPTURE_LABEL=before|after selects the strip directory under
 * /tmp/opencode/compose-motion/. This spec runs in Chromium; the
 * WebKitGTK behavior was verified separately with the GTK harness
 * in /tmp/opencode/wkharness (grim frame captures + rAF traces).
 */
const LABEL = process.env.CAPTURE_LABEL ?? "after";
const STRIP_DIR = `/tmp/opencode/compose-motion/${LABEL}`;
const FRACTIONS = [0, 25, 50, 75, 100] as const;
const TOKEN_MS = 240;

interface Sample {
  t: number;
  x: number;
  y: number;
  w: number;
  h: number;
  opacity: number;
  transform: string;
}

async function startRecorder(page: Page, win: Locator) {
  await win.evaluate((element) => {
    const w = window as unknown as {
      __cmTrace: Sample[];
      __cmStart: number;
      __cmRaf: number;
    };
    w.__cmTrace = [];
    w.__cmStart = performance.now();
    cancelAnimationFrame(w.__cmRaf);
    const step = () => {
      const r = element.getBoundingClientRect();
      const cs = getComputedStyle(element);
      w.__cmTrace.push({
        t: Math.round(performance.now() - w.__cmStart),
        x: Math.round(r.x),
        y: Math.round(r.y),
        w: Math.round(r.width),
        h: Math.round(r.height),
        opacity: parseFloat(cs.opacity),
        transform: cs.transform,
      });
      w.__cmRaf = requestAnimationFrame(step);
    };
    step();
  });
}

async function stopRecorder(page: Page): Promise<Sample[]> {
  return page.evaluate(() => {
    const w = window as unknown as { __cmTrace: Sample[]; __cmRaf: number };
    cancelAnimationFrame(w.__cmRaf);
    return w.__cmTrace;
  });
}

async function openCompose(page: Page): Promise<Locator> {
  await installTauri(page, {});
  await page.goto("/");
  await page.getByRole("button", { name: "Compose" }).click();
  const win = page.locator(".compose-window");
  await expect(win).toBeVisible();
  await expect(win.getByLabel("Subject")).toBeVisible();
  await page.waitForTimeout(300);
  return win;
}

interface AnimInfo {
  duration: number | null;
  props: string[];
  transforms: string[];
}

async function captureStrip(
  page: Page,
  win: Locator,
  actionLabel: string,
  buttonName: string,
): Promise<{ trace: Sample[]; anims: AnimInfo[] }> {
  const dir = `${STRIP_DIR}/${actionLabel}`;
  await mkdir(dir, { recursive: true });
  await startRecorder(page, win);
  const clickedAt = Date.now();
  await win.getByRole("button", { name: buttonName }).click();
  const anims: AnimInfo[] = await win.evaluate((element) =>
    element.getAnimations().map((a) => {
      const effect = a.effect as KeyframeEffect | null;
      return {
        duration: effect?.getTiming().duration ?? null,
        props: (effect?.getKeyframes() ?? []).flatMap((k) => Object.keys(k)),
        transforms: (effect?.getKeyframes() ?? []).map((k) => String(k.transform ?? "")),
      };
    }),
  );
  for (const pct of FRACTIONS) {
    const wait = clickedAt + (pct / 100) * TOKEN_MS - Date.now();
    if (wait > 0) await page.waitForTimeout(wait);
    await page.screenshot({ path: `${dir}/${String(pct).padStart(3, "0")}.png` });
  }
  await page.waitForTimeout(250);
  const trace = await stopRecorder(page);
  console.log(`TRACE-${LABEL}-${actionLabel}`, JSON.stringify(trace));
  return { trace, anims };
}

function expectShrinkMotion(trace: Sample[], anims: AnimInfo[]) {
  // Shrink (restore/minimize): delayed-geometry transform travel on
  // the panel token (old box pinned, geometry switches at the end
  // pose). Travelling while shrinking and size animation both fail
  // in WebKitGTK (harness-proven); this neither resizes nor shrinks
  // mid-flight. Restore contracts via scale, which is fine here.
  const settleAnims = anims.filter((a) => a.props.includes("transform"));
  expect(settleAnims.length).toBeGreaterThanOrEqual(1);
  for (const a of settleAnims) expect(a.duration).toBe(TOKEN_MS);
  expect(anims.some((a) => a.props.includes("width"))).toBe(false);
  const moving = trace.filter((s) => s.transform !== "none");
  expect(moving.length).toBeGreaterThanOrEqual(2);
  const positions = new Set(moving.map((s) => `${s.x},${s.y}`));
  expect(positions.size).toBeGreaterThanOrEqual(2);
}

function expectTransformMotion(trace: Sample[], anims: AnimInfo[]) {
  // On-the-token: a running WAAPI/CSS animation whose keyframes carry
  // transform, lasting exactly --transition-panel (240ms < 300ms cap).
  const transformAnims = anims.filter((a) => a.props.includes("transform"));
  expect(transformAnims.length).toBeGreaterThanOrEqual(1);
  for (const a of transformAnims) {
    expect(a.duration).toBe(TOKEN_MS);
    // No scale in the keyframes: scaling an overflow:hidden window
    // per frame makes WebKitGTK lag its raster/clip behind the
    // transform (sliced text, blank regions mid-animation).
    for (const t of a.transforms) expect(t).not.toContain("scale");
  }

  // rAF trace: the window actually travels (distinct positions) while
  // a transform is applied, and the whole motion fits under 300ms.
  const moving = trace.filter((s) => s.transform !== "none");
  expect(moving.length).toBeGreaterThanOrEqual(2);
  expect(moving[moving.length - 1].t - moving[0].t).toBeLessThanOrEqual(300);
  const positions = new Set(moving.map((s) => `${s.x},${s.y}`));
  expect(positions.size).toBeGreaterThanOrEqual(2);
  expect(moving[0].opacity).toBeLessThan(1);
}

test("compose expand and restore move via transform on the med token", async ({ page }) => {
  const win = await openCompose(page);

  const expand = await captureStrip(page, win, "expand", "Maximize composer");
  await expect
    .poll(async () => ((await win.boundingBox())?.width ?? 0) > 1100)
    .toBe(true);
  expectTransformMotion(expand.trace, expand.anims);

  const restore = await captureStrip(page, win, "restore", "Restore composer");
  await expect
    .poll(async () => {
      const w = (await win.boundingBox())?.width ?? 0;
      return w > 630 && w < 650;
    })
    .toBe(true);
  expectShrinkMotion(restore.trace, restore.anims);
});

test("compose minimize swoops to the bar and restore rises back", async ({ page }) => {
  const win = await openCompose(page);

  const minimize = await captureStrip(page, win, "minimize", "Minimize composer");
  await expect
    .poll(async () => (await win.boundingBox())?.height ?? 999)
    .toBeLessThanOrEqual(70);
  expectShrinkMotion(minimize.trace, minimize.anims);
  // The bar travels the height delta: samples cover a large y range.
  const ys = minimize.trace.map((s) => s.y);
  expect(Math.max(...ys) - Math.min(...ys)).toBeGreaterThan(100);

  const restore = await captureStrip(page, win, "restore-from-bar", "Restore composer");
  await expect
    .poll(async () => (await win.boundingBox())?.height ?? 0)
    .toBeGreaterThan(300);
  expectTransformMotion(restore.trace, restore.anims);
});

test("compose motion is instant under reduced motion", async ({ page }) => {
  const win = await openCompose(page);
  await page.evaluate(() => {
    document.documentElement.dataset.motion = "reduced";
  });
  await startRecorder(page, win);
  await win.getByRole("button", { name: "Maximize composer" }).click();
  await page.waitForTimeout(300);
  const trace = await stopRecorder(page);
  console.log(`TRACE-${LABEL}-reduced`, JSON.stringify(trace));
  const moving = trace.filter((s) => s.transform !== "none");
  expect(moving.length).toBe(0);
  await expect
    .poll(async () => ((await win.boundingBox())?.width ?? 0) > 1100)
    .toBe(true);
  await page.evaluate(() => {
    document.documentElement.dataset.motion = "system";
  });
});
