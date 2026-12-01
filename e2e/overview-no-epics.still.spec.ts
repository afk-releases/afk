/**
 * The still of AFK-6134: a product's Overview at the desk, where Goals is
 * followed by Releases and Repos, with no Epics in flight between them.
 * Plan is the one list of a product's epics.
 */
import { expect, test } from "@playwright/test";

test("A product's Overview shows Goals, then Releases and Repos, and no Epics in flight", async ({ page }, testInfo) => {
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: { id: string; slug: string }[] };
  const product = products[0];
  expect(product).toBeTruthy();

  await page.setViewportSize({ width: 1440, height: 1600 });
  await page.goto(`/p/${product.slug}`);
  const main = page.locator("main");
  await expect(main.getByRole("heading", { name: "Goals" })).toBeVisible({ timeout: 30_000 });
  await expect(main.getByRole("heading", { name: /^Repos/ })).toBeVisible({ timeout: 30_000 });
  await expect(main.getByText("Epics in flight")).toHaveCount(0);
  // The headings below the bands, in the page's order.
  const heads = (await main.locator("h2, h3").allInnerTexts()).map((h) => h.trim());
  const below = heads.slice(heads.findIndex((h) => /^goals$/i.test(h)));
  expect(below.map((h) => h.replace(/ · \d+$/, "").toLowerCase())).toEqual(["goals", "releases", "repos"]);
  await testInfo.attach("overview-no-epics", { body: await page.screenshot({ fullPage: true }), contentType: "image/png" });
});
