/**
 * The still of AFK-6133: Plan at the desk and on a phone, upkeep keeping its
 * words, a row with a todo under way drawing its bar and "N of M", and a
 * waiting row whose wait runs past the cell on a line beneath, its count
 * whole. This board places no such epics, so Plan's read is answered here
 * with `plan-todos-bar-board.ts`'s rows and upkeep's figures.
 */
import { expect, test, type Page } from "@playwright/test";
import { WRITTEN, rows, upkeepStatus } from "./plan-todos-bar-board";

// Its handler fetches, so it comes off before the page closes (AFK-4988).
test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

async function board(page: Page) {
  await page.route(/\/api\/products\/[^/]+\/plan(\?.*)?$/, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const read = await (await route.fetch()).json();
    await route.fulfill({ json: { ...read, incidents: [], rows, upkeep: { ...read.upkeep, status: upkeepStatus } } });
  });
}

test("Plan's Todos draw the bar and N of M, with a waiting row's wait beneath", async ({ page }, testInfo) => {
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: { id: string; slug: string }[] };
  const product = products.find((p) => p.slug === "afk") ?? products[0];
  expect(product).toBeTruthy();
  await board(page);

  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto(`/p/${product.slug}/plan`);
  const row = (key: string) => page.locator(`li[data-row="${key}"]`);
  await expect(row("epic:e2e0epic0001").locator("[data-bar-todos]")).toHaveText("9 of 16", { timeout: 30_000 });
  await expect(row("epic:e2e0epic0001").getByRole("img", { name: "9 done, 2 in flight, 5 open" })).toBeVisible();
  await expect(row("epic:e2e0epic0002").locator("[data-bar-todos]")).toHaveText("3 of 6");
  await expect(row("epic:e2e0epic0002").locator("[data-wait]")).toHaveText("Needs JRN-31 +1");
  await expect(row("epic:e2e0epic0003").locator("[data-bar-todos]")).toHaveText("66 of 68");
  await expect(row("epic:e2e0epic0003").locator("[data-wait]")).toHaveText(`Waits until ${WRITTEN}`);
  // The wait is cut at the cell's edge, and the count beside the bar stays whole.
  const cut = await row("epic:e2e0epic0003").locator("[data-wait]").evaluate((e) => e.scrollWidth > e.clientWidth);
  expect(cut).toBe(true);
  await expect(row("upkeep").locator("[data-status]")).toHaveText("2 running · 14 ready · 6 waiting · 1 proof");
  await expect(row("upkeep").locator("[data-bar-todos]")).toHaveCount(0);
  await testInfo.attach("plan-todos-bar-desk", { body: await page.screenshot(), contentType: "image/png" });

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(row("epic:e2e0epic0003").locator("[data-line] [data-bar-todos]")).toHaveText("66 of 68", { timeout: 30_000 });
  await expect(row("epic:e2e0epic0002").locator("[data-line] [data-wait]")).toHaveText("Needs JRN-31 +1");
  await expect(row("upkeep").locator("[data-status]")).toHaveText("2 running · 14 ready · 6 waiting · 1 proof");
  await testInfo.attach("plan-todos-bar-phone", { body: await page.screenshot({ fullPage: true }), contentType: "image/png" });
});
