/**
 * The still of AFK-4128: Activity's landing region (AFK-4953) for a landing
 * whose `build` check was reused rather than run, since a landed run had
 * published its key: reused, untimed, and "reused from" that commit once
 * selected, beside `test`, which ran. No landing on this board has a keyed
 * check, so the board's card and the landing's read are answered here with
 * what afk's routes answer for one. The figures are a neutral fixture's.
 */
import { expect, test } from "@playwright/test";
import { EVERY_PASSED, graphStep, landingViewOf } from "./landing-fixture";

const at = (min: number) => new Date(Date.parse("2026-11-02T12:00:00.000Z") + min * 60_000).toISOString();
const FROM = "3f2a91c7d04e5b6a8c9d0e1f2a3b4c5d6e7f8a9b";

const todo = {
  id: "e2e0reuse0001",
  ref: "SHOP-14",
  productId: "e2e0prod0001",
  title: "The basket totals its lines in the shopper's currency",
  state: "open",
  outcome: null,
  creator: "human",
  kind: "feature",
  createdAt: at(-60),
  updatedAt: at(-60),
  rankedAt: at(-60),
  closedAt: null,
  onActivityAt: at(-30),
  waitOn: { kind: "landing", landingId: "e2e0landing2" },
  startFailures: 0,
  owner: null,
};

const landing = {
  id: "e2e0landing2",
  repo: "shop",
  state: "landed",
  ahead: 0,
  startsInMs: null,
  doing: null,
  doingSince: null,
  landed: "9c41d2e8b7a6f5e4d3c2b1a09f8e7d6c5b4a3928",
  restart: "restarted",
};

const board = {
  running: 0,
  cards: [
    {
      kind: "todo",
      todo,
      product: { id: todo.productId, name: "Shop" },
      column: "landing",
      state: "parked",
      session: null,
      enteredAt: at(-5),
      quietSince: null,
      unpushed: null,
      classifying: false,
      attachments: [],
      filedBy: null,
      epic: null,
      needs: { needs: [], neededBy: [] },
      placing: { row: null, queued: false, stopped: false, blockedBy: [], stalled: false },
      queued: null,
      chain: null,
      verify: null,
      landing,
    },
  ],
  products: [{ id: todo.productId, name: "Shop", clientId: "e2e0client01", count: 1 }],
};

const view = landingViewOf({
  id: "e2e0landing2",
  state: "landed",
  repo: "shop",
  ref: todo.ref,
  title: todo.title,
  branch: "s/SHOP-14/basket-currency",
  startedAt: at(-3),
  endedAt: at(-1),
  landedSha: landing.landed,
  steps: [
    graphStep("rebase", { ms: 9_000 }),
    ...EVERY_PASSED,
    graphStep("check:build", { state: "reused", detail: `reused from ${FROM.slice(0, 7)}` }),
    graphStep("check:test", { startedAt: at(-2), ms: 84_000 }),
    graphStep("check:lint", { startedAt: at(-2), ms: 21_000 }),
    graphStep("fast-forward"),
    graphStep("push"),
  ],
  output: { step: "check:test", text: "✓ src/basket.test.ts (12 tests)", live: false },
});

test("A landing whose build was reused from a landed run, beside test, which ran", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.route(/\/api\/activity(\?.*)?$/, (route) => route.fulfill({ json: board }));
  await page.route(/\/api\/landings\/e2e0landing2(\?.*)?$/, (route) => {
    // The read answers the output of the step asked for, as afk's does.
    const asked = new URL(route.request().url()).searchParams.get("step");
    route.fulfill({ json: { landing: asked && asked !== view.output?.step ? { ...view, output: { step: asked, text: null, live: false } } : view } });
  });
  await page.route(/\/api\/todos\/e2e0reuse0001\/sessions(\?.*)?$/, (route) => route.fulfill({ json: { sessions: [], more: false, before: null } }));
  await page.goto(`/activity?todo=${todo.ref}&session=landing`);
  const steps = page.getByRole("list", { name: "Steps" });
  const build = steps.locator('[data-row="check:build"]');
  await expect(build).toContainText("reused", { timeout: 30_000 });
  await expect(steps.locator('[data-row="check:test"]')).toContainText("1m 24s");
  // Selected, the reused check names the commit whose landed run it reused.
  await build.click();
  await expect(page.getByText(`reused from ${FROM.slice(0, 7)}`)).toBeVisible();
  const region = page.getByRole("heading", { level: 2, name: /Landed on shop/ }).locator("xpath=ancestor::div[contains(@class,'overflow-y-auto')][1]");
  await testInfo.attach("landing-reused", { body: await region.screenshot(), contentType: "image/png" });
});
