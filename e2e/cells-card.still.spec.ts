/**
 * The still of AFK-2467: Settings' Cells card at All clients, drawn from
 * `/api/cells` once every cell's room comes from one pass, as main drew it
 * before: the cell, its ceiling and each client's share.
 */
import { expect, test } from "@playwright/test";

test("Settings' Cells card at All clients", async ({ page }, testInfo) => {
  await page.goto("/settings#cells");
  const card = page.locator("#cells");
  await expect(card.getByText(/Cells · \d+/).first()).toBeVisible({ timeout: 30_000 });
  await card.scrollIntoViewIfNeeded();
  await testInfo.attach("cells-card", { body: await card.screenshot(), contentType: "image/png" });
});
