/**
 * A stored Kiro account's model map, edited from its Check (AFK-6878). The
 * account is added through the API with a map that leaves every alias out,
 * so Check fills each alias's input with the seat's newest of its family and
 * says the map isn't saved: that dialog is the todo's still,
 * `check-kiro-map`. Save map stores it, and the second Check serves every
 * row. The board this test serves is a tier (`AFK_TIER=1` in e2e/serve.sh),
 * so the stand-in in `src/lib/kiro-stub.ts` answers for Kiro.
 */
import { expect, test } from "@playwright/test";

// The stand-in's key (`KIRO_STANDIN_KEY`): no real Kiro key is in any test.
const KEY = "ksk_standin_fixture_key";
// A model the stand-in seat serves, for a row that is no alias, so no suggestion fills it (a role's Fable).
const SERVED = "claude-opus-5.5";
const ALIAS = /^(opus|sonnet|haiku|default)$/;

test("Check edits a stored Kiro account's map: suggestions filled, saved, then every row served", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 1100 });
  const name = `Kiro map ${testInfo.retry}`;

  await test.step("1. Add a Kiro account whose map leaves the aliases out", async () => {
    const models = ((await (await page.request.get("/api/accounts/check?provider=kiro")).json()) as { models: { model: string }[] }).models;
    expect(models.some((m) => ALIAS.test(m.model))).toBe(true);
    const modelMap = Object.fromEntries(models.filter((m) => !ALIAS.test(m.model)).map((m) => [m.model, SERVED]));
    const res = await page.request.post("/api/accounts", {
      data: { name, provider: "kiro", apiKey: KEY, providerSettings: { region: "eu-central-1", creditPrice: "0.04" }, modelMap },
    });
    expect(res.ok()).toBe(true);
  });

  await test.step("2. Check it from its row", async () => {
    await page.goto("/settings#model-accounts");
    await page.locator("#model-accounts").getByRole("button", { name: `More for ${name}` }).click();
    await page.getByRole("menuitem", { name: "Check" }).click();
  });
  const dialog = page.getByRole("dialog", { name: `Check · ${name}` });

  await test.step("3. Each alias's input holds the seat's newest of its family, and the map isn't saved", async () => {
    await expect(dialog.getByText(/Checked just now: Kiro accepted the key, \d+ of \d+ models served\./)).toBeVisible({ timeout: 30_000 });
    await expect(dialog.getByText("The map isn't saved: Check reads the stored map until you save it.")).toBeVisible();
    const filled = await dialog.getByPlaceholder("not mapped").evaluateAll((inputs) => inputs.map((i) => (i as HTMLInputElement).value));
    expect(filled.every((v) => /^claude-/.test(v))).toBe(true);
    await expect(dialog.getByRole("columnheader", { name: "Auto mode" })).toHaveCount(0);
    // afk's own calls run on a Kiro account too, so their rows are on its map (AFK-7009).
    await expect(dialog.getByText(/todo kinds|rest verdicts|question routing/).first()).toBeVisible();
    await testInfo.attach("check-kiro-map", { body: await page.screenshot(), contentType: "image/png" });
  });

  await test.step("4. Save map, and the second Check serves every row", async () => {
    await dialog.getByRole("button", { name: "Save map" }).click();
    await expect(dialog.getByText("The map isn't saved: Check reads the stored map until you save it.")).toHaveCount(0);
    const summary = dialog.getByText(/Checked just now: Kiro accepted the key, (\d+) of \1 models served\./);
    await expect(summary).toBeVisible({ timeout: 30_000 });
    await expect(dialog.getByRole("button", { name: "Save map" })).toBeDisabled();
  });
});
