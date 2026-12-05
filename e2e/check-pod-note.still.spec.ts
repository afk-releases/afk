/**
 * The still of AFK-5810: a landing's suite shards before their pods print,
 * the selected shard's output pane saying what its pod does and for how
 * long, first while it waits for a node its cell's pool is adding, then
 * once it is placed and preparing. This board runs no cell, so the landing
 * is answered here as `GET /api/landings/<id>` answers for one whose runs'
 * outputs carry what `runPodCheck` writes (`podNote`), and Activity's region
 * draws it, as the landing's page does, from the same pane (`StepOutput`).
 * The two states are taken in turn and shown side by side in one still.
 * The figures are a neutral fixture's.
 */
import { expect, test } from "@playwright/test";
import type { LandingOnCard } from "../src/lib/domain/chrome-status";
import type { ActivityBoard, ActivityTodoCard } from "../src/lib/domain/route-contracts";
import type { Todo } from "../src/lib/domain/todos";
import { podNote } from "../src/lib/landing-words";
import { figuresWith } from "./activity-figures";
import { EVERY_PASSED, graphStep, landingViewOf } from "./landing-fixture";

// The handler fetches through the page, so it is taken off before the page closes (AFK-4988).
test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

test("A suite shard's output says its pod waits for a node, then that it prepares", async ({ page }, testInfo) => {
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: { id: string; name: string }[] };
  const product = products[0];
  const filed = await page.request.post(`/api/products/${product.id}/todos`, { data: { title: "Orders read their totals from one place" } });
  const { todo } = (await filed.json()) as { todo: Todo };
  const now = Date.now();
  const ago = (s: number) => new Date(now - s * 1000).toISOString();

  const landing: LandingOnCard = {
    id: "e2e-landing-pod-note",
    repo: "app",
    state: "running",
    ahead: 0,
    train: 0,
    startsInMs: null,
    doing: "checking: suite",
    doingSince: ago(160),
    landed: null,
    restart: null,
    pull: null,
  };
  const shard = (n: number) => graphStep(`check:suite#${n}`, { label: `suite ${n} of 2`, state: "running", startedAt: ago(160) });
  const steps = [graphStep("rebase", { ms: 9_000 }), ...EVERY_PASSED, graphStep("check:types", { state: "running", startedAt: ago(160) }), shard(1), shard(2), graphStep("fast-forward", { state: "pending" }), graphStep("push", { state: "pending" })];
  // What each shard's run holds as it is read: the first's pod waits for a node, the second's is placed and copies the kept files.
  const outputs = (at: number): Record<string, string> => ({
    "check:suite#1": podNote("node", null, new Date(at - 152_000).toISOString()),
    "check:suite#2": podNote("placed", { step: "keep", pulling: false }, new Date(at - 47_000).toISOString()),
  });
  const viewOf = (step: string) =>
    landingViewOf({
      id: landing.id,
      state: "running",
      repo: "app",
      ref: todo.ref,
      title: todo.title,
      branch: `s/${todo.ref}/order-totals`,
      headSha: "5c1e8d0aa4b7",
      createdAt: ago(200),
      startedAt: ago(170),
      steps,
      output: { step, text: outputs(Date.now())[step] ?? null, live: true },
    });
  const card: ActivityTodoCard = {
    kind: "todo",
    todo: { ...todo, onActivityAt: ago(900) },
    product: { id: product.id, name: product.name },
    column: "landing",
    state: "parked",
    session: null,
    enteredAt: ago(200),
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
  await page.route(/\/api\/landings\/e2e-landing-pod-note(\?.*)?$/, (route) => {
    const step = new URL(route.request().url()).searchParams.get("step") ?? "check:suite#1";
    return route.fulfill({ json: { landing: viewOf(step) } });
  });

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`/activity?todo=${todo.ref}&session=landing`);
  await page.locator('[data-row="check:suite#1"]').click();
  await expect(page.getByText(/the pod waits for a node, which the cell's pool is adding · 2m/)).toBeVisible({ timeout: 30_000 });
  const waiting = await page.screenshot();
  await page.locator('[data-row="check:suite#2"]').click();
  await expect(page.getByText(/the pod is on a node, preparing: copying the kept files · \d+s/)).toBeVisible({ timeout: 30_000 });
  const preparing = await page.screenshot();

  // The two states side by side, as one still.
  const src = (png: Buffer) => `data:image/png;base64,${png.toString("base64")}`;
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.setViewportSize({ width: 2560, height: 800 });
  await page.setContent(`<body style="margin:0;display:flex"><img src="${src(waiting)}" width="1280" height="800"><img src="${src(preparing)}" width="1280" height="800"></body>`);
  await testInfo.attach("still", { body: await page.screenshot(), contentType: "image/png" });
});
