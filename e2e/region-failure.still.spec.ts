/**
 * The still of AFK-4652: two regions whose first read the door cut at 15 s,
 * each saying it couldn't be read, in afk's words, in place of a Loading…
 * that would no longer be true. On the left Journeys, a whole page drawn by
 * `MissingOrLoading`; on the right Releases' versions, a region under its
 * page's header drawn by `Loading`. This board's reads don't fail, so each
 * read is answered here with the door's plain-text 504.
 */
import { expect, test, type Page } from "@playwright/test";

const JOURNEYS = /\/api\/products\/[^/]+\/journeys$/;
const VERSIONS = /\/api\/products\/[^/]+\/releases\?versions=1/;
const DOOR_504 = { status: 504, contentType: "text/plain", body: "upstream request timeout" };

// Its handlers come off before the page closes (AFK-4988).
test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

async function slug(page: Page): Promise<string> {
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: { slug: string }[] };
  return products[0].slug;
}

test("a region whose first read fails says it couldn't be read, not Loading…", async ({ page }, testInfo) => {
  const at = await slug(page);
  await page.setViewportSize({ width: 1280, height: 720 });

  await page.route(JOURNEYS, (route) => (route.request().method() === "GET" ? route.fulfill(DOOR_504) : route.continue()));
  await page.goto(`/p/${at}/journeys`);
  await expect(page.getByRole("status").filter({ hasText: "couldn't be read" })).toHaveText(
    "Journeys couldn't be read. afk answered 504: upstream request timeout. It may still go through.",
    { timeout: 30_000 },
  );
  await expect(page.getByText("Loading…")).toHaveCount(0);
  const journeys = await page.screenshot();

  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.route(VERSIONS, (route) => (route.request().method() === "GET" ? route.fulfill(DOOR_504) : route.continue()));
  await page.goto(`/p/${at}/releases`);
  await expect(page.getByRole("status").filter({ hasText: "couldn't be read" })).toHaveText(
    "Releases couldn't be read. afk answered 504: upstream request timeout. It may still go through.",
    { timeout: 30_000 },
  );
  await expect(page.getByText("Loading…")).toHaveCount(0);
  const releases = await page.screenshot();

  // The two side by side, as one still.
  const img = (png: Buffer) => `<img style="width:640px" src="data:image/png;base64,${png.toString("base64")}">`;
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.setViewportSize({ width: 1290, height: 370 });
  await page.setContent(`<body style="margin:0;display:flex;gap:10px;background:#888">${img(journeys)}${img(releases)}</body>`);
  await testInfo.attach("region-failure", { body: await page.screenshot(), contentType: "image/png" });
});
