/**
 * The still of AFK-4640: Overview's Worth a look, with a route's Q2 row
 * raised by one person's slow request to a route too quiet for a p95. The
 * route's hours are made here as `route_readings` holds them: three of a
 * person's requests to Install now in the day, one of which took about 45 s.
 * `judge` reads them with the single-request rule on, as the route check
 * does, `routeRow` words its row as afk's finding words do, and Overview's
 * read is answered with that one finding. The route is afk's own, as every
 * route row is.
 */
import { expect, test } from "@playwright/test";
import type { RouteReading } from "../src/lib/domain/delivery-chains";
import { routeRow } from "../src/lib/finding-words";
import { BUCKETS, bucketOf, judge } from "../src/lib/route-judge";

const histogram = new Array<number>(BUCKETS).fill(0);
histogram[bucketOf(180)] = 2;
histogram[bucketOf(45_000)] = 1;
const quiet: RouteReading = {
  version: "v",
  method: "POST",
  route: "/api/release",
  hour: "2026-11-03T07:00:00.000Z",
  warm: false,
  requests: 3,
  errors: 0,
  timed: 3,
  histogram,
  counted: 0,
  statements: 0,
  statementsMax: 0,
  bytes: 0,
  bytesMax: 0,
  slow: 1,
};
const [condition] = judge({ version: "v", day: [quiet], life: [quiet], before: null, single: true });
const text = routeRow({ ...condition, key: "route:x", since: null, flag: condition.kind, owner: "tech_lead" }, "afk", false);

test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

test("Worth a look says one person's request to a quiet route was over its target", async ({ page }, testInfo) => {
  expect(text).toMatch(
    /^afk's POST \/api\/release took about [\d.]+ s on one person's request, over its 2 s target\. It had 3 requests in the last day, too few for a p95\.$/,
  );
  const since = new Date(Date.now() - 40 * 60_000).toISOString();
  await page.route(/\/api\/overview(\?.*)?$/, async (route) => {
    const read = await (await route.fetch()).json();
    const finding = {
      kind: "finding",
      reading: "route",
      key: `route:v:POST:/api/release:target:Q2`,
      since,
      href: "/p/afk/tech-lead",
      productId: "e2e0afk",
      productName: "afk",
      owner: "tech_lead",
      row: { text, label: "Tech lead" },
    };
    await route.fulfill({ json: { ...read, worthALook: [finding] } });
  });
  await page.goto("/");
  const look = page.getByRole("region", { name: "Worth a look" });
  await expect(look.getByText(text)).toBeVisible({ timeout: 30_000 });
  await look.scrollIntoViewIfNeeded();
  await testInfo.attach("single-slow", { body: await look.screenshot(), contentType: "image/png" });
});
