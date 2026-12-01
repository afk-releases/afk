/**
 * The still of AFK-5906: Releases with the release in motion open in
 * place, whose move onto the hub names `journeys-accepted`, where the one
 * complete journey changed after
 * its Accept and its newest recording failed, so there is nothing to accept
 * yet. Its setup is AFK-5513's board (`releases-board.ts`), its hub move's
 * gates answered here with the words `journeys-gates.ts` and
 * `releases-read.ts` give that state: this board delivers nothing.
 */
import { expect, test, type Page } from "@playwright/test";
import type { ReleaseMoveSheet } from "../src/lib/domain/releases";
import { OPENED, across, places, todosOf, versionsPayload } from "./releases-board";

// Its handlers fetch, so they come off before the page closes (AFK-4988).
test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

const FIX = "AFK-5887";
const LINE = `AFK-3530 changed after it was accepted at a6acdce: its test changed (e2e/explore.spec.ts); AFK-5668 landed naming it, so it needs a new acceptance; its new recording failed on 8 Nov at 21:40 UTC at step 3. The Do lands it, so there is nothing to accept yet, and ${FIX} is its fix`;
const READING = `journeys accepted: 1 of 1 complete journey not accepted: ${LINE}`;
const GATES = [
  { key: "built", label: "built", mark: "met" as const },
  { key: "journeys-accepted", label: "journeys accepted: nothing to accept yet", detail: READING, mark: "not-yet" as const, overridable: true },
];

function sheet(): ReleaseMoveSheet {
  return {
    row: "afk",
    index: 0,
    name: "afk",
    from: "Workshop",
    to: "hub",
    version: OPENED,
    here: "a3f9e10" + "d".repeat(33),
    line: "7 commits since a3f9e10, which hub runs now.",
    gates: [
      { ...GATES[0], reading: "built", lines: [], overridable: false, override: null },
      { ...GATES[1], reading: READING, lines: [LINE], overridable: true, override: null },
    ],
    recordedAt: new Date(Date.now() - 20 * 60_000).toISOString(),
    deliveryId: "e2e0delivery01",
    waiting: [],
    links: [],
    carries: null,
    carriesWhy: "this board keeps no commits",
    rollbacks: [],
  };
}

async function board(page: Page, productId: string) {
  const placed = places(productId);
  placed.groups[0].rows[0].moves[0].gates = GATES;
  await page.route(/\/api\/products\/[^/]+\/releases\/move(\?.*)?$/, (route) => route.fulfill({ json: sheet() }));
  await page.route(/\/api\/products\/[^/]+\/releases(\?.*)?$/, async (route) => {
    const q = new URL(route.request().url()).searchParams;
    if (q.get("todos")) return route.fulfill({ json: todosOf(q.get("todos")!) });
    if (q.get("versions")) return route.fulfill({ json: versionsPayload(productId) });
    return route.fulfill({ json: placed });
  });
  await page.route(/\/api\/releases(\?.*)?$/, (route) => route.fulfill({ json: across() }));
}

test("Releases says a journey whose new recording failed has nothing to accept yet, and offers Override", async ({ page }, testInfo) => {
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: { id: string; slug: string }[] };
  const product = products[0];
  expect(product).toBeTruthy();
  await board(page, product.id);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/p/${product.slug}/releases?v=${OPENED}`);
  const gates = page.getByRole("region", { name: "Gates for production" });
  await expect(gates.getByText("journeys accepted: nothing to accept yet")).toBeVisible({ timeout: 30_000 });
  await expect(gates.getByRole("button", { name: /^Override/ })).toBeVisible();
  await testInfo.attach("releases-nothing-to-accept", { body: await page.screenshot(), contentType: "image/png" });

  await gates.getByRole("button", { name: /Each gate, what it carries/ }).click();
  const opened = page.getByRole("dialog");
  await expect(opened.getByText(READING)).toBeVisible({ timeout: 30_000 });
  await testInfo.attach("move-sheet-nothing-to-accept", { body: await page.screenshot(), contentType: "image/png" });
});
