/**
 * The still of AFK-7000: Deployments on a hub, with stg-hub's place in the
 * staging rung reading the version it last took, beside the hub's own place
 * and the cells that follow it. A copy names no release target, and this
 * board delivers nothing, so the product's Deployments read is answered here
 * as a hub answers it once Releases keeps chain `hub`'s steps before the hub
 * (`chainPath` in releases-read.ts). The versions are a neutral fixture's.
 */
import { expect, test } from "@playwright/test";

test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const sha = (s: string) => s.padEnd(40, "0");

const place = (over: Record<string, unknown>) => ({
  commit: true,
  repo: "afk-deploy",
  tone: "current",
  line: "Up to date",
  more: null,
  next: null,
  quiet: "nothing new",
  serves: false,
  ...over,
});

function deployments(productId: string, productName: string) {
  return {
    productId,
    productName,
    landed: [{ repo: "afk-deploy", version: sha("7326a22"), since: ago(95), line: "afk-deploy's main", url: null, building: null }],
    groups: [
      {
        name: "afk",
        counts: "3 up to date",
        rungs: [
          { rung: "staging", boxes: [{ installation: "Staging", places: [place({ key: "stg-hub", target: "stg-hub", name: "stg-hub", version: sha("7326a22"), since: ago(80) })] }] },
          {
            rung: "production",
            boxes: [
              {
                installation: "Hub",
                places: [
                  place({ key: "hub", target: "hub", name: "hub", version: sha("c964c59"), repo: "afk", since: ago(300), serves: true }),
                  place({ key: "follows:hub", target: null, name: "The cells", version: sha("c964c59"), repo: null, since: ago(290), line: "Follows hub", quiet: null }),
                ],
              },
            ],
          },
        ],
        outside: [],
      },
    ],
    unplaced: [],
    history: [
      { id: "m2", at: ago(80), target: "stg-hub", place: "stg-hub", rung: "staging", placed: true, version: sha("7326a22"), commit: true, repo: "afk-deploy", what: "Delivered", tone: "current", by: "the ops manager" },
      { id: "m1", at: ago(300), target: "hub", place: "hub", rung: "production", placed: true, version: sha("c964c59"), commit: true, repo: "afk", what: "Delivered", tone: "current", by: "the ops manager" },
    ],
  };
}

test("Deployments on a hub shows stg-hub's version in the staging rung", async ({ page }, testInfo) => {
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: { id: string; slug: string; name: string }[] };
  const product = products[0];
  await page.route(/\/api\/products\/[^/]+\/deployments(\?.*)?$/, (route) => route.fulfill({ json: deployments(product.id, product.name) }));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/p/${product.slug}/deployments`);
  await expect(page.getByText("stg-hub").first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText("7326a22").first()).toBeVisible();
  await expect(page.getByText("Nothing here yet")).toHaveCount(0);
  await testInfo.attach("deployments-stg-hub", { body: await page.screenshot(), contentType: "image/png" });
});
