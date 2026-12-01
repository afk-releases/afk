/**
 * The still of AFK-4641: Overview's Worth a look, with a route's Q5 row
 * raised by 5xx the hub's front door gave people. This board has no door, so
 * the door's hours are made here as `door_readings` holds them: the door
 * timed out two of a person's 42 requests to one route with a 504, which the
 * server answered later with a 202. `judge` reads them beside the server's
 * own figures as the route check does, `routeRow` words its row as afk's
 * finding words do, and Overview's read is answered with that one finding.
 * The route is afk's own, as every route row is.
 */
import { expect, test } from "@playwright/test";
import type { DoorReading, RouteReading } from "../src/lib/domain/delivery-chains";
import { routeRow } from "../src/lib/finding-words";
import { BUCKETS, bucketOf, judge } from "../src/lib/route-judge";

const hour = "2026-11-03T07:00:00.000Z";
const histogram = (ms: number, n: number) => {
  const h = new Array<number>(BUCKETS).fill(0);
  h[bucketOf(ms)] = n;
  return h;
};
const server: RouteReading = {
  version: "v",
  method: "POST",
  route: "/api/release",
  hour,
  warm: false,
  requests: 40,
  errors: 0,
  timed: 40,
  histogram: histogram(180, 40),
  counted: 0,
  statements: 0,
  statementsMax: 0,
  bytes: 0,
  bytesMax: 0,
};
const door: DoorReading[] = [
  { hour, method: "POST", route: "/api/release", status: 202, automated: false, requests: 40, histogram: histogram(180, 40) },
  { hour, method: "POST", route: "/api/release", status: 504, automated: false, requests: 2, histogram: histogram(15_000, 2) },
];
const [condition] = judge({ version: "v", day: [server], life: [server], before: null, door }).filter((c) => c.quality === "Q5");
const text = routeRow({ ...condition, key: "route:x", since: null, flag: condition.kind, owner: "tech_lead" }, "afk", false);

test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

test("Worth a look says a route's server errors were given at the front door", async ({ page }, testInfo) => {
  expect(text).toBe(
    "afk's POST /api/release failed 2 of its 42 requests with a server error in the last day, 2 of them at the front door, not afk's server.",
  );
  const since = new Date(Date.now() - 40 * 60_000).toISOString();
  await page.route(/\/api\/overview(\?.*)?$/, async (route) => {
    const read = await (await route.fetch()).json();
    const finding = {
      kind: "finding",
      reading: "route",
      key: `route:v:POST:/api/release:target:Q5`,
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
  await testInfo.attach("door-errors", { body: await look.screenshot(), contentType: "image/png" });
});
