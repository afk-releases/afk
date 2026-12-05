/**
 * The still of AFK-4129: a landing whose `test` check declares `shards: 3`,
 * its three shards running side by side as rows "test 1 of 3" to "test 3 of
 * 3", beside Activity's card reading "checking: test". This board runs no
 * cell, so the landing is answered here as afk's own routes answer for one:
 * Activity's read gains a card for a todo filed on the board, and the
 * landing's read is the view `landing-read.ts` builds from three shard runs,
 * which Activity's region lists as one row that opens on its shards
 * (AFK-4953). The figures are a neutral fixture's.
 */
import { expect, test } from "@playwright/test";
import type { LandingOnCard } from "../src/lib/domain/chrome-status";
import type { ActivityBoard, ActivityTodoCard } from "../src/lib/domain/route-contracts";
import type { Todo } from "../src/lib/domain/todos";
import { figuresWith } from "./activity-figures";
import { EVERY_PASSED, graphStep, landingViewOf } from "./landing-fixture";

// The handler fetches through the page, so it is taken off before the page closes: one left on runs after the test, and fails the run outside any test (AFK-4988).
test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

test("A sharded check's rows in the landing pane, beside Activity's card", async ({ page }, testInfo) => {
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: { id: string; name: string }[] };
  const product = products[0];
  const filed = await page.request.post(`/api/products/${product.id}/todos`, { data: { title: "Orders read their totals from one place" } });
  const { todo } = (await filed.json()) as { todo: Todo };
  const now = Date.now();
  const ago = (s: number) => new Date(now - s * 1000).toISOString();

  const landing: LandingOnCard = {
    id: "e2e-landing-shards",
    repo: "app",
    state: "running",
    ahead: 0,
    train: 0,
    startsInMs: null,
    doing: "checking: test",
    doingSince: ago(150),
    landed: null,
    restart: null,
    pull: null,
  };
  const shard = (n: number, s: number) => graphStep(`check:test#${n}`, { label: `test ${n} of 3`, state: "running", startedAt: ago(s) });
  const view = landingViewOf({
    id: landing.id,
    state: "running",
    repo: "app",
    ref: todo.ref,
    title: todo.title,
    branch: `s/${todo.ref}/order-totals`,
    headSha: "5c1e8d0aa4b7",
    createdAt: ago(180),
    startedAt: ago(170),
    steps: [graphStep("rebase", { ms: 9_000 }), ...EVERY_PASSED, graphStep("check:types", { ms: 41_000 }), shard(1, 151), shard(2, 150), shard(3, 150), graphStep("fast-forward", { state: "pending" }), graphStep("push", { state: "pending" })],
    output: { step: "check:test#2", text: "✓ src/orders/totals.test.ts (12 tests)\n✓ src/orders/refunds.test.ts (8 tests)", live: true },
  });
  const card: ActivityTodoCard = {
    kind: "todo",
    todo: { ...todo, onActivityAt: ago(900) },
    product: { id: product.id, name: product.name },
    column: "landing",
    state: "parked",
    session: null,
    enteredAt: ago(180),
    quietSince: null,
    unpushed: null,
    classifying: false,
    retryComing: false,
    attachments: [],
    filedBy: null,
    epic: null,
    needs: { needs: [], neededBy: [] },
    placing: { row: null, queued: false, stopped: false, marks: [], blockedBy: [], stalled: false },
    queued: null,
    chain: null,
    verify: null,
    landing,
  };

  await page.route(/\/api\/activity(\?.*)?$/, async (route) => {
    const board = (await (await route.fetch()).json()) as ActivityBoard;
    await route.fulfill({ json: { ...board, cards: [card, ...board.cards], columns: figuresWith(board.columns, [card]), products: [{ id: product.id, name: product.name, clientId: "", count: 1 }] } });
  });
  await page.route(/\/api\/landings\/e2e-landing-shards(\?.*)?$/, (route) => route.fulfill({ json: { landing: view } }));

  await page.goto(`/activity?todo=${todo.ref}&session=landing`);
  // One row for the check, opened on the shard whose output shows, a row for each shard under it.
  await expect(page.locator('[data-row="check:test"]')).toContainText("0 of 3 done", { timeout: 30_000 });
  for (const n of [1, 2, 3]) await expect(page.locator(`[data-row="check:test#${n}"]`)).toContainText(`${n} of 3`);
  await expect(page.getByText("checking: test").first()).toBeVisible();
  await testInfo.attach("shard-rows", { body: await page.screenshot(), contentType: "image/png" });
});
