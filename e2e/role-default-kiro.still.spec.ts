/**
 * The still of AFK-7050: Settings › Models on a product whose pool holds
 * only a Kiro seat, which serves Opus and no Fable. The seed (`e2e/seed.mts`)
 * makes the seat, "Studio seat", the pool of "Kiro work", with no model
 * stored at any level, so each standing role shows its own default: the
 * strongest model the pool serves, in the row's label and in the picker's
 * Inherit line. Both read as `model-dial-words.ts` words them (AFK-12463):
 * the row is model, effort, then the marker, and the Inherit line takes the
 * marker after a comma.
 */
import { expect, test } from "@playwright/test";

test("A standing role's default on a Kiro-only pool is the strongest model it serves", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: { name: string; slug: string }[] };
  const slug = products.find((p) => p.name === "Kiro work")!.slug;
  await page.goto(`/p/${slug}/settings#models`);
  const card = page.locator("#models");
  const row = card.getByRole("button", { name: /^opus · auto · a role's default$/i }).first();
  await expect(row).toBeVisible({ timeout: 30_000 });
  await expect(card.getByText(/fable/i)).toHaveCount(0);
  await row.scrollIntoViewIfNeeded();
  await row.click();
  await expect(page.getByText(/^opus, a role's default today, and whatever that becomes$/i)).toBeVisible();
  await testInfo.attach("role-default-kiro", { body: await page.screenshot(), contentType: "image/png" });
});
