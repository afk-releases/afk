/**
 * The still of AFK-4932: Activity with every Do slot taken, each queued
 * card in the column its Do resumes into, saying `queued` after that
 * column's working cards, and each column's header reading `N · M queued`.
 * Blocked keeps only a Do parked on an open need and a rest for `blocked`
 * before any landing. This board has no such cards to make, so Activity's
 * read is answered here with `queued-columns-board.ts`'s cards.
 */
import { expect, test, type Page } from "@playwright/test";
import { figuresOf } from "./activity-figures";
import { cards, product, queued } from "./queued-columns-board";

// Its handler fetches, so it comes off before the page closes (AFK-4988).
test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

async function board(page: Page) {
  await page.route(/\/api\/activity(\?.*)?$/, async (route) => {
    const read = await (await route.fetch()).json();
    await route.fulfill({ json: { ...read, running: 4, cards, columns: figuresOf(cards), products: [{ ...product, clientId: "e2e0client01", count: cards.length }] } });
  });
}

test("Activity's queued cards sit in the column they resume into, after its working cards", async ({ page }, testInfo) => {
  expect(queued.map((c) => c.column)).toEqual(["landing", "landing", "building", "building", "building", "verifying", "proving", "proving", "proving"]);
  await board(page);
  await page.setViewportSize({ width: 2900, height: 1000 });
  await page.goto("/activity");
  await expect(page.getByText("1 · 3 queued")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText("1 · 1 queued")).toBeVisible();
  await expect(page.getByText("2 · 3 queued")).toBeVisible();
  await expect(page.getByText("1 · 2 queued")).toBeVisible();
  await expect(page.getByText("queued", { exact: true })).toHaveCount(9);
  await testInfo.attach("queued-columns", { body: await page.screenshot(), contentType: "image/png" });

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByText("1 · 3 queued")).toBeVisible({ timeout: 30_000 });
  await testInfo.attach("queued-columns-phone", { body: await page.screenshot({ fullPage: true }), contentType: "image/png" });
});
