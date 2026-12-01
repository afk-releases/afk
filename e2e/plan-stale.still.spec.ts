/**
 * The still of AFK-4090: Plan's page when a fresh reading fails, in two
 * states side by side. On the left, a reading kept past a failed refresh,
 * which says how old it is; on the right, a product with no reading, whose
 * first read the door cut at 15 s, which says Plan couldn't be read in
 * place of Loading…. This board's reads don't fail, so Plan's read is
 * answered here: the first with the board's own reading read 22 minutes
 * ago, the second with the door's plain-text 504.
 */
import { expect, test, type Page } from "@playwright/test";

const PLAN = /\/api\/products\/[^/]+\/plan(\?.*)?$/;
/** The page's own read: lean rows at the product's own pace (AFK-3814), never a tried pace or the milestones. */
const ownPace = (url: string) => {
  const q = new URL(url).searchParams;
  return !q.has("pace") && !q.has("milestones");
};

// Its handler fetches, so it comes off before the page closes (AFK-4988).
test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

async function slug(page: Page): Promise<string> {
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: { slug: string }[] };
  return products[0].slug;
}

test("Plan says how old a reading is, and that it couldn't be read where it has none", async ({ page }, testInfo) => {
  const at = await slug(page);
  await page.setViewportSize({ width: 1280, height: 720 });

  await page.route(PLAN, async (route) => {
    if (route.request().method() !== "GET" || !ownPace(route.request().url())) return route.continue();
    const read = await (await route.fetch()).json();
    await route.fulfill({ json: { ...read, readAt: new Date(Date.now() - 22 * 60_000).toISOString() } });
  });
  await page.goto(`/p/${at}/plan`);
  await expect(page.locator("[data-age]")).toHaveText("Not read for 22m: Plan shows its last reading, since a fresh one hasn't come back.", { timeout: 30_000 });
  const old = await page.screenshot();

  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.route(PLAN, async (route) => {
    if (route.request().method() !== "GET" || !ownPace(route.request().url())) return route.continue();
    await route.fulfill({ status: 504, contentType: "text/plain", body: "upstream request timeout" });
  });
  await page.reload();
  await expect(page.getByRole("status").filter({ hasText: "Plan couldn't be read." })).toHaveText(
    "Plan couldn't be read. afk answered 504: upstream request timeout. It may still go through. Plan shows it once a later read brings it.",
    { timeout: 30_000 },
  );
  await expect(page.getByText("Loading…")).toHaveCount(0);
  const none = await page.screenshot();

  // The two states side by side, as one still.
  const img = (png: Buffer) => `<img style="width:640px" src="data:image/png;base64,${png.toString("base64")}">`;
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.setViewportSize({ width: 1290, height: 370 });
  await page.setContent(`<body style="margin:0;display:flex;gap:10px;background:#888">${img(old)}${img(none)}</body>`);
  await testInfo.attach("plan-stale", { body: await page.screenshot(), contentType: "image/png" });
});
