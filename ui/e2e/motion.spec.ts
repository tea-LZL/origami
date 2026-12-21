import { expect, test } from "@playwright/test";
import { installTauri } from "./tauri";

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
