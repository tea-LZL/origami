import { expect, test } from "@playwright/test";
import { installTauri } from "./tauri";

test("trace maximize and minimize geometry per frame", async ({ page }) => {
  await page.setViewportSize({ width: 2560, height: 1440 });
  await installTauri(page, {});
  await page.goto("/");
  await page.getByRole("button", { name: "Compose" }).click();
  const win = page.locator(".compose-window");
  await expect(win).toBeVisible();
  await expect(win.getByLabel("Subject")).toBeVisible();
  await page.waitForTimeout(400);

  const traceMax = await page.evaluate(async () => {
    const el = document.querySelector<HTMLElement>(".compose-window")!;
    const btn = [...el.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === "Maximize composer")!;
    const samples: Array<Record<string, number>> = [];
    let start = 0;
    const loop = (t: number) => {
      if (!start) start = t;
      const r = el.getBoundingClientRect();
      samples.push({ t: Math.round(t - start), w: Math.round(r.width), h: Math.round(r.height), x: Math.round(r.x), y: Math.round(r.y) });
      if (t - start < 450) requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
    btn.click();
    await new Promise((r) => setTimeout(r, 500));
    return samples;
  });
  console.log("TRACE-MAX", JSON.stringify(traceMax));

  await page.screenshot({ path: "/tmp/opencode/proton-windows/anim-max-settled.png" });

  const traceMin = await page.evaluate(async () => {
    const el = document.querySelector<HTMLElement>(".compose-window")!;
    const btn = [...el.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === "Restore composer")!;
    btn.click();
    await new Promise((r) => setTimeout(r, 400));
    const min = [...el.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === "Minimize composer")!;
    const samples: Array<Record<string, number>> = [];
    let start = 0;
    const loop = (t: number) => {
      if (!start) start = t;
      const r = el.getBoundingClientRect();
      samples.push({ t: Math.round(t - start), w: Math.round(r.width), h: Math.round(r.height), x: Math.round(r.x), y: Math.round(r.y) });
      if (t - start < 450) requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
    min.click();
    await new Promise((r) => setTimeout(r, 500));
    return samples;
  });
  console.log("TRACE-MIN", JSON.stringify(traceMin));
  await page.screenshot({ path: "/tmp/opencode/proton-windows/anim-min-settled.png" });
  expect(traceMax.length).toBeGreaterThan(3);
});
