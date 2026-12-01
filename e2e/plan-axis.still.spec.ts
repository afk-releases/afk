/**
 * The still of AFK-6113: Plan's chart reaching the last dated end, in the
 * width the item column gives up, at a 2160px window, a 1920px desk and a
 * 1440px laptop with the sidebar, with one row unfolded, and on a phone.
 * This board has no placed items to draw, so Plan's read is answered here
 * with `plan-axis-board.ts`'s rows around the board's own `now`, folded as
 * the page asks for them, and an unfolded row's todos from the same rows.
 */
import { expect, test, type Page } from "@playwright/test";
import { foldPlan, type FoldedPlanPayload, type PlanPayload } from "../src/lib/plan-rows";
import { planBoard } from "./plan-axis-board";

// Its handler fetches, so it comes off before the page closes (AFK-4988).
test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

async function board(page: Page): Promise<string> {
  // The page reads Plan folded and a row's todos as it unfolds (AFK-4525): both from the same board.
  let shown: PlanPayload | null = null;
  await page.route(/\/api\/products\/[^/]+\/plan(\?.*)?$/, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const read = (await (await route.fetch()).json()) as FoldedPlanPayload;
    shown = planBoard({ ...read, rows: [], upkeep: { ...read.upkeep, todos: [] } });
    await route.fulfill({ json: foldPlan(shown) });
  });
  await page.route(/\/api\/products\/[^/]+\/plan\/todos\?/, async (route) => {
    const row = new URL(route.request().url()).searchParams.get("row");
    const todos = row === "upkeep" ? (shown?.upkeep.todos ?? []) : (shown?.rows.find((r) => r.key === row)?.todos ?? []);
    await route.fulfill({ json: { todos } });
  });
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: { slug: string }[] };
  return products[0].slug;
}

test("Plan's chart reaches the last dated end, in the width the item column gives up", async ({ page }, testInfo) => {
  const slug = await board(page);
  await page.setViewportSize({ width: 1920, height: 900 });
  await page.goto(`/p/${slug}/plan`);
  const head = page.locator("[data-chart-head]");
  await expect(head.getByText("Later")).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: /Unfold Search finds a dish/ }).click();
  await expect(page.getByText("Say when nothing matches")).toBeVisible();

  for (const width of [2160, 1920, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(head.getByText("Now")).toBeVisible();
    // The chart never narrows past its 355px, and Later holds only the undated wait.
    expect((await head.boundingBox())!.width).toBeGreaterThanOrEqual(355);
    await testInfo.attach(`plan-axis-${width}`, { body: await page.screenshot(), contentType: "image/png" });
  }

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('li[data-row="milestone:e2e103"] [data-line]')).toBeVisible({ timeout: 30_000 });
  await testInfo.attach("plan-axis-phone", { body: await page.screenshot({ fullPage: true }), contentType: "image/png" });
});
