/**
 * The still of AFK-4435: a repo's train of two landings, checked at once
 * as the checks pool has room, with one more queued behind them. The head's
 * card words it by what it checks, the second's by what it waits for, short,
 * and the queued card reads *next on* the repo, its place counting the queue
 * alone. The landing pane's Ahead of it and Behind it went with the pane
 * (AFK-4953). This board runs no train, so Activity's read is answered here
 * with what afk's routes answer for such a train (`landing-read.ts`, whose
 * own test reads the same from the store), each line made by
 * `landing-words.ts` as the routes make it. The figures are a neutral fixture's.
 */
import { expect, test, type Page } from "@playwright/test";
import { TRAIN_WAIT_STEP } from "../src/lib/landing-words";

const at = (min: number) => new Date(Date.now() + min * 60_000).toISOString();

const todoOf = (n: number, ref: string, title: string, landingId: string) => ({
  id: `e2e0train000${n}`,
  ref,
  productId: "e2e0prod0001",
  title,
  state: "open",
  outcome: null,
  creator: "human",
  kind: "feature",
  createdAt: at(-60),
  updatedAt: at(-60),
  rankedAt: at(-60),
  closedAt: null,
  onActivityAt: at(-30),
  waitOn: { kind: "landing", landingId },
  startFailures: 0,
  owner: null,
});

const head = todoOf(1, "SHOP-21", "The basket keeps its lines across a sign-in", "e2e0land0001");
const second = todoOf(2, "SHOP-22", "A refund names the card it goes back to", "e2e0land0002");
const queued = todoOf(3, "SHOP-23", "The receipt prints the shop's VAT number", "e2e0land0003");

const landingOf = (id: string, state: "running" | "queued", ahead: number, doing: string | null, since: string | null) => ({
  id,
  repo: "shop",
  state,
  ahead,
  startsInMs: state === "queued" ? 6 * 60_000 : null,
  doing,
  doingSince: since,
  landed: null,
  restart: null,
});

const headLanding = landingOf("e2e0land0001", "running", 0, "checking: suite", at(-6));
const secondLanding = landingOf("e2e0land0002", "running", 0, TRAIN_WAIT_STEP, at(-2));
const queuedLanding = landingOf("e2e0land0003", "queued", 1, null, null);

const cardOf = (todo: ReturnType<typeof todoOf>, landing: ReturnType<typeof landingOf>, entered: number) => ({
  kind: "todo",
  todo,
  product: { id: todo.productId, name: "Shop" },
  column: "landing",
  state: "parked",
  session: null,
  enteredAt: at(entered),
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
});

const board = {
  running: 0,
  cards: [cardOf(head, headLanding, -9), cardOf(second, secondLanding, -8), cardOf(queued, queuedLanding, -7)],
  products: [{ id: head.productId, name: "Shop", clientId: "e2e0client01", count: 3 }],
};

async function routes(page: Page): Promise<void> {
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.route(/\/api\/activity(\?.*)?$/, (route) => route.fulfill({ json: board }));
  await page.route(/\/api\/todos\/e2e0train000\d\/sessions(\?.*)?$/, (route) => route.fulfill({ json: { sessions: [], more: false, before: null } }));
}

test("A train of two landings checked at once, each worded by what it does, and the queued one next", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  // The column's cards: the head by what it checks, the second's line short, the queued one next on the repo.
  await routes(page);
  await page.goto("/activity");
  const card = (ref: string) => page.locator(`[title="Shop · ${ref}"]`);
  await expect(card(head.ref).getByText(/^checking: suite · 6 min$/)).toBeVisible({ timeout: 30_000 });
  const line = card(second.ref).getByText(/^waiting on those ahead · 2 min$/);
  await expect(line).toBeVisible({ timeout: 30_000 });
  // One line at the column's floor, the time beside the words.
  expect(await line.evaluate((el) => el.getBoundingClientRect().height <= 1.5 * parseFloat(getComputedStyle(el).lineHeight))).toBe(true);
  await expect(card(queued.ref).getByText(/^next on shop/)).toBeVisible();
  // The three cards, each as the column draws it, stacked as it stands them.
  const shots = [];
  for (const t of [head, second, queued]) {
    await card(t.ref).scrollIntoViewIfNeeded();
    shots.push(await card(t.ref).screenshot());
  }
  const img = (b: Buffer) => `<img src="data:image/png;base64,${b.toString("base64")}" style="display:block">`;
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.setContent(`<body style="margin:0;display:flex;gap:24px;padding:24px;background:#fff;align-items:flex-start"><div style="display:flex;flex-direction:column;gap:8px">${shots.map(img).join("")}</div></body>`);
  await page.waitForFunction(() => Array.from(document.images).every((i) => i.complete && i.naturalWidth > 0));
  await testInfo.attach("train-by-room", { body: await page.locator("body").screenshot(), contentType: "image/png" });
});
