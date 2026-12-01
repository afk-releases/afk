/**
 * The still of AFK-4127: Activity's landing region for a landing whose
 * `test` check waits for `build`, hung under it on a wire (AFK-4953), beside
 * one whose `build` failed so `test` reads not run, "skipped: build failed".
 * No landing on this board has a check that needs another, so the board's
 * card and the landing's read are answered here with what afk's routes
 * answer for one. The figures are a neutral fixture's.
 */
import { expect, test, type Page } from "@playwright/test";
import { EVERY_PASSED, graphStep, landingViewOf } from "./landing-fixture";

const at = (min: number) => new Date(Date.parse("2026-11-01T12:00:00.000Z") + min * 60_000).toISOString();

const todo = {
  id: "e2e0needs0001",
  ref: "SHOP-12",
  productId: "e2e0prod0001",
  title: "The basket keeps its lines across a sign-in",
  state: "open",
  outcome: null,
  creator: "human",
  kind: "feature",
  createdAt: at(-60),
  updatedAt: at(-60),
  rankedAt: at(-60),
  closedAt: null,
  onActivityAt: at(-30),
  waitOn: { kind: "landing", landingId: "e2e0landing1" },
  startFailures: 0,
  owner: null,
};

const landing = (state: "running" | "failed") => ({
  id: "e2e0landing1",
  repo: "shop",
  state,
  ahead: 0,
  startsInMs: null,
  doing: state === "running" ? "checking: build" : null,
  doingSince: state === "running" ? at(-1) : null,
  landed: null,
  restart: null,
});

const board = (state: "running" | "failed") => ({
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
      landing: landing(state),
    },
  ],
  products: [{ id: todo.productId, name: "Shop", clientId: "e2e0client01", count: 1 }],
});

const view = (state: "running" | "failed") =>
  landingViewOf({
    id: "e2e0landing1",
    state,
    repo: "shop",
    ref: todo.ref,
    title: todo.title,
    branch: "s/SHOP-12/basket-sign-in",
    startedAt: at(-3),
    endedAt: state === "failed" ? at(0) : null,
    steps:
      state === "running"
        ? [
            graphStep("rebase", { ms: 9_000 }),
            ...EVERY_PASSED,
            graphStep("check:build", { state: "running", startedAt: at(-1) }),
            graphStep("check:test", { state: "need", needs: ["check:build"], detail: "waiting for build", waitingSince: at(-2) }),
            graphStep("check:lint", { ms: 21_000 }),
            graphStep("fast-forward", { state: "pending" }),
            graphStep("push", { state: "pending" }),
          ]
        : [
            graphStep("rebase", { ms: 9_000 }),
            ...EVERY_PASSED,
            graphStep("check:build", { state: "failed", ms: 96_000 }),
            graphStep("check:test", { state: "not_run", needs: ["check:build"], detail: "skipped: build failed" }),
            graphStep("check:lint", { ms: 21_000 }),
            graphStep("fast-forward", { state: "not_run" }),
            graphStep("push", { state: "not_run" }),
          ],
    output:
      state === "running"
        ? { step: "check:build", text: "vite v7 building for production...\n✓ 412 modules transformed.", live: true }
        : { step: "check:build", text: "src/basket.ts(14,3): error TS2304: Cannot find name 'lines'.", live: false },
  });

/** The region, as Activity shows it for the card, in the landing's state. */
async function shot(page: Page, state: "running" | "failed"): Promise<Buffer> {
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.route(/\/api\/activity(\?.*)?$/, (route) => route.fulfill({ json: board(state) }));
  await page.route(/\/api\/landings\/e2e0landing1(\?.*)?$/, (route) => {
    // The read answers the output of the step asked for, as afk's does.
    const asked = new URL(route.request().url()).searchParams.get("step");
    const landing = view(state);
    route.fulfill({ json: { landing: asked && asked !== landing.output?.step ? { ...landing, output: { step: asked, text: null, live: false } } : landing } });
  });
  await page.route(/\/api\/todos\/e2e0needs0001\/sessions(\?.*)?$/, (route) => route.fulfill({ json: { sessions: [], more: false, before: null } }));
  await page.goto(`/activity?todo=${todo.ref}&session=landing`);
  // test hangs under build, the check it needs, on a wire.
  const steps = page.getByRole("list", { name: "Steps" });
  const rows = steps.locator(":scope > li > button");
  await expect(rows.nth(2)).toHaveAttribute("data-row", "check:build", { timeout: 30_000 });
  await expect(rows.nth(3)).toHaveAttribute("data-row", "check:test");
  const test_ = steps.locator('[data-row="check:test"]');
  await expect(test_).toContainText(state === "running" ? "waiting for the checks it needs" : "not run");
  if (state === "failed") {
    await test_.click();
    await expect(page.getByText("skipped: build failed")).toBeVisible();
  }
  const region = page.getByRole("heading", { level: 2, name: state === "running" ? /Landing on shop/ : /Failed on shop: build/ }).locator("xpath=ancestor::div[contains(@class,'overflow-y-auto')][1]");
  return await region.screenshot();
}

test("A landing's test waiting for build, and skipped where build failed", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const waiting = await shot(page, "running");
  const skipped = await shot(page, "failed");
  // The two regions side by side, as one still.
  const img = (b: Buffer) => `<img src="data:image/png;base64,${b.toString("base64")}" style="display:block">`;
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.setContent(`<body style="margin:0;display:flex;gap:24px;padding:24px;background:#fff;align-items:flex-start">${img(waiting)}${img(skipped)}</body>`);
  await page.waitForFunction(() => Array.from(document.images).every((i) => i.complete && i.naturalWidth > 0));
  await testInfo.attach("landing-needs", { body: await page.locator("body").screenshot(), contentType: "image/png" });
});
