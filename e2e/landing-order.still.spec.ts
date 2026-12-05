/**
 * The still of AFK-5129: Activity's Landing column in the lander's order, at
 * desk and on a phone: the train's head, the landing behind it, the
 * incident's queued card, the other queued cards by place with the two repos
 * interleaved, and the Do queued to resume after its Verify passed last. This
 * board runs no lander, so Activity's read is answered here with
 * `landing-order-board.ts`'s cards, in the order afk's route sorts them.
 */
import { expect, test, type Page } from "@playwright/test";
import { figuresOf } from "./activity-figures";
import { cards, expected } from "./landing-order-board";
import { product } from "./queued-columns-board";

// Its handler fetches, so it comes off before the page closes (AFK-4988).
test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

async function board(page: Page) {
  await page.route(/\/api\/activity(\?.*)?$/, async (route) => {
    const read = await (await route.fetch()).json();
    await route.fulfill({ json: { ...read, running: 4, cards, columns: figuresOf(cards), products: [{ ...product, clientId: "e2e0client01", count: cards.length }] } });
  });
}

/** The fixture's cards as the page draws them, top to bottom, among those visible. */
async function drawn(page: Page): Promise<string[]> {
  const labels = await page.locator('a[aria-label^="JRN-5"]:visible').evaluateAll((as) => as.map((a) => a.getAttribute("aria-label") ?? ""));
  return labels.map((l) => l.split(" ")[0]);
}

test("Activity's Landing column draws its cards in the lander's order", async ({ page }, testInfo) => {
  expect(cards.map((c) => c.todo.ref)).toEqual(expected);
  await board(page);
  await page.setViewportSize({ width: 2900, height: 1400 });
  await page.goto("/activity");
  await expect(page.getByText("next on app").first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText("2 ahead on admin").first()).toBeVisible();
  expect(await drawn(page)).toEqual(expected);
  await testInfo.attach("landing-order", { body: await page.screenshot(), contentType: "image/png" });

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByText("next on app").first()).toBeVisible({ timeout: 30_000 });
  expect(await drawn(page)).toEqual(expected);
  // The phone's board scrolls inside its own box, so the still is the column brought into view, its third card at the top.
  await page.locator('a[aria-label^="JRN-503"]:visible').evaluate((a) => a.scrollIntoView({ block: "start" }));
  await testInfo.attach("landing-order-phone", { body: await page.screenshot(), contentType: "image/png" });
});
