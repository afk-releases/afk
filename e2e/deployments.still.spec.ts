/**
 * The stills of AFK-5512's Deployments: a product's places at desk width
 * with one opened, its History, the same on a phone, and Deployments at All
 * clients. The state needs targets carrying installations and rungs, and
 * deliveries with a rollback among them, which this board hasn't got, so the
 * two reads are answered here with what afk's own routes answer for one.
 * The places, versions and moves are a neutral fixture's.
 */
import { expect, test, type Page } from "@playwright/test";

const at = (h: number, m = 0, daysAgo = 0) => {
  const d = new Date();
  d.setDate(d.getDate() - daysAgo);
  d.setHours(h, m, 0, 0);
  return d.toISOString();
};
const sha = (s: string) => s.padEnd(40, "0");

const place = (over: Record<string, unknown>) => ({
  target: over.key,
  name: over.key,
  version: sha("a3f9e10"),
  commit: true,
  repo: "shop-deploy",
  since: at(8, 58),
  tone: "current",
  line: "Up to date",
  more: null,
  next: null,
  quiet: "nothing new",
  serves: false,
  ...over,
});

const move = (id: string, when: string, target: string, rung: string | null, version: string, what: string, tone: string, by: string) => ({
  id,
  at: when,
  target,
  place: target,
  rung,
  placed: true,
  version: sha(version),
  commit: true,
  repo: "shop-deploy",
  what,
  tone,
  by,
});

function deployments(productId: string, productName: string) {
  return {
    productId,
    productName,
    landed: [{ repo: "shop-deploy", version: sha("f90ef04"), since: at(10, 40), line: "integration · follows main", url: null, building: { sha: sha("f90ef04"), startedAt: at(10, 41) } }],
    groups: [
      {
        name: "shop",
        counts: "1 on its way, 5 up to date, 1 with nothing yet",
        rungs: [
          {
            rung: "staging",
            boxes: [
              {
                installation: "Staging",
                places: [
                  place({ key: "stg-server", version: sha("7c21d4e"), since: at(9, 28) }),
                  place({ key: "stg-database", version: sha("7c21d4e"), since: at(9, 30) }),
                ],
              },
            ],
          },
          {
            rung: "production",
            boxes: [
              {
                installation: "Live",
                places: [
                  place({
                    key: "prd-server",
                    tone: "moving",
                    line: "7c21d4e on its way: soak: 1h 12m of 2h",
                    quiet: null,
                    next: {
                      version: sha("7c21d4e"),
                      commit: true,
                      deliveryId: null,
                      gates: [
                        { key: "soak", label: "soak: 1h 12m of 2h", mark: "under-way" },
                        { key: "targets", label: "within targets", mark: "met" },
                        { key: "verdicts", label: "every commit reviewed", mark: "met" },
                      ],
                    },
                  }),
                  place({ key: "prd-database", since: at(9, 0) }),
                  place({ key: "prd-infra", version: sha("907baa9"), since: at(14, 10, 2) }),
                ],
              },
            ],
          },
        ],
        outside: [place({ key: "rehearsal", version: null, since: null, tone: "waiting", line: "Nothing here yet" })],
      },
    ],
    unplaced: [],
    history: [
      move("m6", at(8, 58), "prd-server", "production", "a3f9e10", "Delivered", "current", "the ops manager"),
      move("m5", at(8, 52), "stg-server", "staging", "a3f9e10", "Delivered", "current", "the ops manager"),
      move("m4", at(3, 12), "prd-server", "production", "5e0c2b1", "Rolled back from 71e3d08", "rolled-back", "afk, on a breach"),
      move("m3", at(2, 41), "prd-server", "production", "71e3d08", "Delivered", "current", "the ops manager"),
      move("m2", at(7, 41, 1), "stg-server", "staging", "2d81c6a", "Refused: a journey failed at step 3", "failed", "the ops manager"),
      move("m1", at(14, 10, 2), "prd-infra", "production", "907baa9", "Delivered", "current", "a Do"),
    ],
  };
}

async function answer(page: Page): Promise<string> {
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: { id: string; slug: string; name: string }[] };
  const product = products[0];
  await page.route(/\/api\/products\/[^/]+\/deployments(\?.*)?$/, (route) => route.fulfill({ json: deployments(product.id, product.name) }));
  await page.route(/\/api\/deployments(\?.*)?$/, (route) =>
    route.fulfill({
      json: {
        rows: [
          {
            productId: product.id,
            slug: product.slug,
            name: product.name,
            clientName: "Journeys client",
            rungs: [
              { rung: "staging", places: 2, version: "7c21d4e", commit: true, tone: "current" },
              { rung: "production", places: 3, version: "a3f9e10", commit: true, tone: "moving" },
            ],
            outside: 1,
            unplaced: 0,
            line: "Delivering to prd-server",
            tone: "moving",
            movedAt: at(8, 58),
          },
        ],
      },
    }),
  );
  return product.slug;
}

test("Deployments with a place opened", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const slug = await answer(page);
  await page.goto(`/p/${slug}/deployments`);
  await page.getByRole("button", { name: /^prd-server\s/ }).first().click();
  await expect(page.getByRole("dialog").getByRole("region", { name: "The soak" })).toBeVisible();
  await testInfo.attach("deployments-place", { body: await page.screenshot(), contentType: "image/png" });
  await page.keyboard.press("Escape");
  await page.getByRole("tab", { name: "History" }).click();
  await expect(page.getByText("Rolled back from 71e3d08").first()).toBeVisible();
  await testInfo.attach("deployments-history", { body: await page.screenshot(), contentType: "image/png" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("tab", { name: "Now" }).click();
  await expect(page.getByText("prd-server").last()).toBeVisible();
  await testInfo.attach("deployments-phone", { body: await page.screenshot(), contentType: "image/png" });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/deployments");
  await expect(page.getByText("Delivering to prd-server").first()).toBeVisible();
  await testInfo.attach("deployments-all-clients", { body: await page.screenshot(), contentType: "image/png" });
});
