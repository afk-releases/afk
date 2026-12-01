/**
 * Add account's Kiro seat (AFK-6738): Kiro in the Provider picker with its
 * hint, then its API key, Region and Price per credit, and Check, which asks
 * Kiro's management API from afk's server and takes no turn. The board this
 * test serves is a tier (`AFK_TIER=1` in e2e/serve.sh), so the stand-in in
 * `src/lib/kiro-stub.ts` answers for Kiro and takes its fixture key. The
 * dialog after Check, with the Kiro model each of afk's models runs as, is
 * the todo's still, `add-account-kiro`; then the account is added and its
 * row reads Kiro.
 */
import { expect, test } from "@playwright/test";

// The stand-in's key (`KIRO_STANDIN_KEY`): no real Kiro key is in any test.
const KEY = "ksk_standin_fixture_key";

test("Add account adds and Checks a Kiro seat", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 1100 });
  const name = `Kiro seat ${testInfo.retry}`;

  await test.step("1. Open Add account and pick Kiro", async () => {
    await page.goto("/settings#model-accounts");
    await page.getByRole("button", { name: "+ Account" }).click();
  });
  const dialog = page.getByRole("dialog", { name: "Add a model account" });

  await test.step("2. Give its key, Region and price", async () => {
    await dialog.getByRole("radio", { name: "Kiro" }).click();
    await expect(dialog.getByText("A Kiro seat's API key. Sessions run on kiro-cli.")).toBeVisible();
    await dialog.getByPlaceholder("Name, e.g. Acme").fill(name);
    await dialog.getByRole("textbox", { name: "Region" }).fill("eu-central-1");
    await expect(dialog.getByRole("textbox", { name: "Price per credit" })).toHaveValue("0.04");
    await dialog.getByPlaceholder("API key").fill(KEY);
  });

  await test.step("3. Check it", async () => {
    await dialog.getByRole("button", { name: "Check" }).click();
    await expect(dialog.getByText(/Checked just now: Kiro accepted the key, \d+ of \d+ models served\./)).toBeVisible({ timeout: 30_000 });
    await expect(dialog.getByRole("columnheader", { name: "Kiro model" })).toBeVisible();
    await expect(dialog.getByRole("columnheader", { name: "Auto mode" })).toHaveCount(0);
    await testInfo.attach("add-account-kiro", { body: await page.screenshot(), contentType: "image/png" });
  });

  await test.step("4. Add it, and its row reads Kiro", async () => {
    await dialog.getByRole("button", { name: "Add", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    const row = page.locator("#model-accounts").getByText(name, { exact: true });
    await expect(row).toBeVisible();
    await expect(row.locator("..").getByText("Kiro", { exact: true })).toBeVisible();
  });
});
