/**
 * The still of AFK-8579: Plan with a milestone placed below the epic that
 * holds its needs, its own todo a proof, in Waiting at its place and led by
 * its first need, while an epic whose proof needs nothing open sits in
 * Proving at the foot. The board is `plan-proof-waiting-seed.ts`'s product.
 */
import { expect, test } from "@playwright/test";
import { BELOW_MILESTONE, BELOW_PRODUCT } from "./plan-proof-waiting-seed";

test("A milestone whose needs show under the epic above it waits, led by its first need", async ({ page }, testInfo) => {
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: { id: string; slug: string; name: string }[] };
  const product = products.find((p) => p.name === BELOW_PRODUCT);
  expect(product).toBeTruthy();

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/p/${product!.slug}/plan`);
  const milestone = page.locator('li[data-row^="milestone:"]');
  await expect(milestone).toContainText(BELOW_MILESTONE, { timeout: 30_000 });
  await expect(milestone.locator('[data-lead="needs"]')).toContainText(/Needs MBE-\d+ \+1/);
  const proving = page.getByRole("list", { name: "Proving" });
  await expect(proving.locator("li[data-row]")).toHaveCount(1);
  await expect(proving).not.toContainText(BELOW_MILESTONE);
  await testInfo.attach("still", { body: await page.screenshot({ fullPage: true }), contentType: "image/png" });
});
