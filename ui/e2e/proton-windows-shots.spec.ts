import { expect, test } from "@playwright/test";
import { installTauri } from "./tauri";

const draft = (id: string, subject: string) => ({
  id,
  draft: {
    accountId: null,
    draft: { to: "", cc: "", bcc: "", subject, html: "<p></p>" },
    attachments: [],
  },
});

test("proton window screenshots", async ({ page }) => {
  await page.setViewportSize({ width: 2560, height: 1440 });
  await page.addInitScript(() => {
    localStorage.setItem("origami-preferences", JSON.stringify({ theme: "cyberpunk" }));
  });
  await installTauri(page, {
    composerDrafts: [
      draft("shot-1", "Quarterly report draft"),
      draft("shot-2", "Follow-up notes"),
    ],
  });
  await page.goto("/");
  const win = (id: string) => page.locator(`.compose-window[data-session-id="${id}"]`);
  await expect(win("shot-1")).toBeVisible();
  await page.screenshot({ path: "/tmp/opencode/proton-windows/01-two-minimized.png" });

  await win("shot-1").click({ position: { x: 20, y: 10 } });
  await expect(win("shot-1").getByLabel("Subject")).toHaveValue("Quarterly report draft");
  await page.screenshot({ path: "/tmp/opencode/proton-windows/02-one-open-one-minimized.png" });

  await win("shot-2").click({ position: { x: 20, y: 10 } });
  await expect(win("shot-2").getByLabel("Subject")).toHaveValue("Follow-up notes");
  await page.screenshot({ path: "/tmp/opencode/proton-windows/03-two-open.png" });

  await win("shot-2").getByRole("button", { name: "Maximize composer" }).click();
  await expect(win("shot-2").getByRole("button", { name: "Restore composer" })).toBeVisible();
  await page.screenshot({ path: "/tmp/opencode/proton-windows/04-expanded.png" });
});
