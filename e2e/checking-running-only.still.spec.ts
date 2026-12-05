/**
 * The still of AFK-4951: Activity's card for a landing whose checks suite-1
 * and types run while suite-2, suite-3 and suite-4 wait for room in their
 * cell. Its line names only the two running. This board has no landing to
 * run, so Activity's read is answered here with one card whose Do sleeps on
 * its landing, the line made by `doingOf` from those five check runs, as
 * afk's own route makes it. The todo is a neutral fixture's.
 */
import { expect, test } from "@playwright/test";
import { doingOf } from "../src/lib/landing-words";
import { figuresOf } from "./activity-figures";

const at = "2026-11-01T20:00:00.000Z";
// Its checks started four minutes before the shot, so the line's time reads the same whenever it is taken.
const since = new Date(Date.now() - 4 * 60_000).toISOString();
const names = ["suite-1", "suite-2", "suite-3", "suite-4", "types"];
const room = new Set(["suite-2", "suite-3", "suite-4"]);
const { doing } = doingOf(
  { state: "running", step: `checking: ${names.join(", ")}`, startedAt: since },
  names.map((name) => ({ name, state: "running" as const, startedAt: since, ...(room.has(name) ? { waitsFor: "room" as const, waitingSince: since } : {}) })),
);

const todo = {
  id: "e2e0todo0001",
  ref: "JRN-12",
  productId: "e2e0product01",
  title: "A shop's basket keeps its items across sign-in",
  body: "",
  state: "open",
  outcome: null,
  creator: "human",
  creatorSessionId: null,
  filerPart: null,
  kind: "feature",
  size: null,
  landsCode: null,
  kindAt: null,
  kindReason: null,
  kindModel: null,
  createdAt: at,
  updatedAt: at,
  rankedAt: at,
  closedAt: null,
  onActivityAt: at,
  restAt: null,
  restWhy: null,
  restFor: null,
  waitOn: { kind: "landing", landingId: "e2e0landing01", repo: "app", branch: "basket" },
  waitMetAt: null,
  parkSurfacedAt: null,
  surfacesOn: null,
  awaits: null,
  awaitSetAt: null,
  awaitRecheckOn: null,
  awaitLiftedAt: null,
  awaitLifted: null,
  icedAt: null,
  stoppedAt: null,
  stoppedBy: null,
  upkeepPosition: null,
  incident: null,
  incidentAt: null,
  milestoneAt: null,
  epicId: null,
  acceptance: null,
  hold: null,
  holdAction: null,
  holdCheck: null,
  issue: null,
  askWorking: null,
  askSteps: null,
  askDue: null,
  handedBackAt: null,
  handedBackBy: null,
  sentBackAt: null,
  sentBackReason: null,
  askRaisedAt: null,
  clickOp: null,
  readinessCheckedAt: null,
  readinessAskedAt: null,
  readinessWokenAt: null,
  startFailedAt: null,
  startFailedWhy: null,
  startFailures: 0,
  filer: null,
  owner: null,
};

const card = {
  kind: "todo",
  todo,
  product: { id: todo.productId, name: "Shop" },
  column: "landing",
  state: "parked",
  session: null,
  enteredAt: at,
  quietSince: null,
  unpushed: null,
  classifying: false,
  attachments: [],
  filedBy: null,
  epic: null,
  needs: { needs: [], neededBy: [] },
  placing: { row: null, queued: false, stopped: false, marks: [], blockedBy: [], stalled: false },
  queued: null,
  chain: null,
  verify: null,
  landing: { id: "e2e0landing01", repo: "app", state: "running", ahead: 0, startsInMs: null, doing, doingSince: since, landed: null, restart: null },
};

test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

test("A landing's card names only its running checks, never those waiting for room", async ({ page }, testInfo) => {
  expect(doing).toBe("checking: suite-1 and types");
  await page.route(/\/api\/activity(\?.*)?$/, async (route) => {
    const board = await (await route.fetch()).json();
    await route.fulfill({ json: { ...board, running: 0, cards: [card], columns: figuresOf([card]), products: [{ id: todo.productId, name: "Shop", clientId: "e2e0client01", count: 1 }] } });
  });
  await page.goto("/activity");
  const shown = page.locator(`[title="Shop · ${todo.ref}"]`);
  await expect(shown.getByText(/^checking: suite-1 and types · /)).toBeVisible({ timeout: 30_000 });
  await expect(shown.getByText(/suite-2|suite-3|suite-4/)).toHaveCount(0);
  await shown.scrollIntoViewIfNeeded();
  await testInfo.attach("checking-running-only", { body: await shown.screenshot(), contentType: "image/png" });
});
