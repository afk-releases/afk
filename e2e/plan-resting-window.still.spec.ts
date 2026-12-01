/**
 * The still of AFK-4135: Plan at the desk with a placed item whose only open
 * todo rests for proving until four days from now, read as waiting 168 hours
 * after an install. Its bar and its Done by end on the rest's day, not a
 * week later, since a Do resting through its window doesn't wait it again.
 * This board has no such Do to rest, so Plan's read is answered with its own
 * product and `plan-resting-window-board.ts`'s row.
 */
import { expect, test } from "@playwright/test";
import { doneByWords, type PlanPayload } from "../src/lib/plan-rows";
import { now, planRow, restUntil } from "./plan-resting-window-board";

test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

test("A resting Do's item ends on its rest's day on Plan", async ({ page }, testInfo) => {
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: { id: string; slug: string }[] };
  const product = products[0];
  const row = planRow(product.id);
  const doneBy = doneByWords(row.bar, now.toISOString());
  // The rest's own day, as Done by says a day: not Later, a week on.
  const restH = (Date.parse(restUntil) - now.getTime()) / 3_600_000;
  expect(doneBy).toBe(doneByWords({ segments: [{ kind: "work", fromH: 0, toH: restH }] }, now.toISOString()));
  await page.route(/\/api\/products\/[^/]+\/plan(\?.*)?$/, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const plan = (await (await route.fetch()).json()) as PlanPayload;
    await route.fulfill({ json: { ...plan, now: now.toISOString(), perDay: 100, incidents: [], rows: [row] } satisfies PlanPayload });
  });
  await page.goto(`/p/${product.slug}/plan`);
  const item = page.getByRole("list", { name: "Your Plan" }).getByRole("listitem").filter({ hasText: row.title }).first();
  await expect(item.getByText(doneBy, { exact: true })).toBeVisible({ timeout: 30_000 });
  await testInfo.attach("plan-resting-window", { body: await page.screenshot(), contentType: "image/png" });
});
