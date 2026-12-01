/**
 * The still of AFK-9801: Settings at All clients with the load line gone.
 * Version, the default pool, the model accounts and Models, then the Kill
 * switch card straight after, with no Sessions card between.
 */
import { expect, test } from "@playwright/test";

test("Settings at All clients has no Sessions card", async ({ page }, testInfo) => {
  await page.goto("/settings");
  const models = page.locator("#models");
  const killSwitch = page.locator("#kill-switch");
  await expect(models).toBeVisible({ timeout: 30_000 });
  await expect(killSwitch).toBeVisible();
  await expect(page.locator("#sessions")).toHaveCount(0);
  await expect(page.getByText(/Load line/i)).toHaveCount(0);
  // The Kill switch card is the next card after Models.
  const next = await models.evaluate((m) => {
    const cards = [...document.querySelectorAll("main [id]")].filter((e) => e.closest("[id]") === e && e.parentElement === m.parentElement);
    return cards[cards.indexOf(m) + 1]?.id ?? null;
  });
  expect(next).toBe("kill-switch");
  await testInfo.attach("settings-no-sessions", { body: await page.screenshot({ fullPage: true }), contentType: "image/png" });
});
