import { expect, test } from "@playwright/test";
import { account } from "./fixtures";
import { installTauri, lastCall } from "./tauri";

test("add-account wizard detects a provider and saves an app password", async ({ page }) => {
  await installTauri(page, {
    accounts: [],
    folders: [],
    addedAccount: {
      ...account(),
      id: "me",
      dbId: "db-me",
      name: "me",
      email: "me@gmail.com",
    },
    providerHints: {
      description: "Google / Gmail",
      imapHost: "imap.gmail.com",
      imapPort: 993,
      smtpHost: "smtp.gmail.com",
      smtpPort: 465,
      auth: "login",
      oauthProvider: "google",
    },
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Add account" }).click();

  const dialog = page.getByRole("dialog", { name: "Add an email account" });
  const email = dialog.getByLabel("Email address");
  await expect(email).toBeFocused();
  await email.fill("me@gmail.com");
  await dialog.getByRole("button", { name: "Next" }).click();

  await expect(page.getByRole("heading", { name: "Connect Gmail" })).toBeVisible();
  await expect(page.getByText(/2-Step Verification/i)).toBeVisible();

  const appPassword = page.getByLabel("App password");
  await expect(appPassword).toBeFocused();
  await appPassword.fill("abcd efgh ijkl mnop");
  await appPassword.press("Enter");

  await expect(page.getByRole("heading", { name: "Account added" })).toBeVisible();
  const add = await lastCall(page, "add_account");
  expect(add?.args).toMatchObject({ email: "me@gmail.com", auth: "login" });
});
