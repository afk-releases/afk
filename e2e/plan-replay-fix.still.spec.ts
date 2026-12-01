/**
 * The still of AFK-7101: Plan with a refused round's fix todo first in
 * upkeep's order, filed at tier 1 since the step after staging reads
 * `journeys-replayed`, and its journey's item, under Not placed yet,
 * holding only the other todo that names the journey. The board is
 * `replay-fix-seed.ts`'s product, whose journey stands in for AFK-3530.
 */
import { expect, test } from "@playwright/test";
import { NAMING_TODO, REFUSALS_PRODUCT, REFUSED_JOURNEY, UPKEEP_TODO } from "./replay-fix-seed";

test("A refused round's fix todo leads upkeep, and its journey's item holds none", async ({ page }, testInfo) => {
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: { id: string; slug: string; name: string }[] };
  const product = products.find((p) => p.name === REFUSALS_PRODUCT);
  expect(product).toBeTruthy();

  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto(`/p/${product!.slug}/plan?unfold=upkeep`);
  const upkeep = page.locator('li[data-row="upkeep"]');
  const inUpkeep = upkeep.locator("li[data-todo]");
  await expect(inUpkeep.first()).toContainText(`Fix “${REFUSED_JOURNEY}” failing its round on stg`, { timeout: 30_000 });
  await expect(inUpkeep.nth(1)).toContainText(UPKEEP_TODO);

  await page.getByRole("button", { name: /Not placed yet/ }).first().click();
  const item = page.getByRole("list", { name: "Not placed yet" }).locator('li[data-row^="journey:"]');
  await expect(item).toHaveCount(1);
  await item.getByRole("button", { name: new RegExp(`^Unfold .*${REFUSED_JOURNEY}`) }).click();
  const inItem = item.locator("li[data-todo]");
  await expect(inItem).toHaveCount(1);
  await expect(inItem).toContainText(NAMING_TODO);
  await testInfo.attach("plan-replay-fix", { body: await page.screenshot({ fullPage: true }), contentType: "image/png" });
});
