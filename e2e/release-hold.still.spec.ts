/**
 * The still of AFK-5884: the version pop-out opened from the status bar at
 * 1280×800 while the ops manager holds new releases back until a named todo
 * lands, with a release prepared and a newer build the ops manager hasn't
 * prepared, the hold's line under that build's sentence, since no person
 * prepares (AFK-5520). Then the same tallest state (a
 * prepared release, a newer build and Unblocks) measured from
 * the status bar at 1280×800 and from the sidebar at 800×768, so nothing in
 * the pop-out is cut off: where it is taller than the room above its trigger,
 * its body scrolls. This board is no hub and holds no release train, so
 * the chrome's and `/api/release`'s answers are rewritten here to that state.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";

test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

const RUNNING = "c964c59";
const PREPARED = "49b4c69" + "a".repeat(33);
const NEWER = "e70d02a" + "b".repeat(33);
const DEPLOY = "d24c01f" + "c".repeat(33);
const NEWER_LINE = `${NEWER.slice(0, 7)} has built since: the ops manager prepares it and puts it on staging.`;
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const LINE = /^The ops manager is holding new releases back until AFK-6039 lands, \w{3} \d{1,2} \w{3} at the latest\. Every replay reads step 1 of AFK-3530 over its target until that fix is on main\.$/;

const summary = () => ({
  running: RUNNING,
  main: NEWER.slice(0, 7),
  checkedAt: ago(1),
  checkError: null,
  phase: "available",
  commits: [
    { sha: NEWER.slice(0, 7), subject: "docs/store re-exported from the store" },
    { sha: "2f0ac2b", subject: "docs/store re-exported from the store" },
    { sha: PREPARED.slice(0, 7), subject: "A slow replay step reads its own target (AFK-6040)" },
  ],
  install: null,
  failure: null,
  backOff: null,
});

const hub = () => ({
  waiting: [
    { todoId: "t1", ref: "AFK-6123", title: "Check the Plan rows on the hub" },
    { todoId: "t2", ref: "AFK-4560", title: "Prove the landing order on the hub" },
    { todoId: "t3", ref: "AFK-6216", title: "Read the hub's door after the install" },
  ],
  target: "afk/hub",
  latest: { id: "b-newer", sha: NEWER, state: "built", createdAt: ago(20), endedAt: ago(5), output: null },
  built: { id: "b-newer", sha: NEWER, createdAt: ago(20), chart: "0.2.266" },
  building: null,
  prepared: {
    buildId: "b-prepared",
    sha: PREPARED,
    deployCommit: DEPLOY,
    deliveryId: "3e9199d7",
    state: "evaluated",
    changeText: ["~ release afk-hub: image afk/hub:49b4c69", "~ release afk-hub: image afk/runner:49b4c69", "~ release afk-hub: chart afk-cell 0.2.263 → 0.2.266"].join("\n"),
    judgement: null,
    output: null,
    stale: true,
    by: "ops_manager",
  },
  step: null,
  error: null,
  pressed: null,
  hold: {
    until: { kind: "lands", ref: "AFK-6039" },
    why: "Every replay reads step 1 of AFK-3530 over its target until that fix is on main.",
    setAt: ago(30),
    setBy: "s-ops",
  },
});

async function board(page: Page) {
  await page.route(/\/api\/status(\?.*)?$/, async (route) => {
    // Asked afresh, never as a 304 the browser would answer from its own unrewritten copy.
    const { "if-none-match": _etag, "if-modified-since": _since, ...headers } = route.request().headers();
    const res = await route.fetch({ headers });
    const json = await res.json().catch(() => ({}));
    return route.fulfill({ status: 200, json: { ...json, release: summary() } });
  });
  await page.route(/\/api\/release$/, (route) =>
    route.request().method() === "GET" ? route.fulfill({ json: { release: { ...summary(), hub: hub() }, gate: null, evidence: null, waits: null } }) : route.fallback(),
  );
}

/** The open pop-out, once it has stopped moving, with the hold's line under the newer build's sentence. */
async function opened(page: Page, trigger: Locator): Promise<Locator> {
  await trigger.click();
  const pop = page.locator("[data-slot='popover-content']").filter({ hasText: "Version" });
  await expect(pop.getByText(NEWER_LINE)).toBeVisible({ timeout: 30_000 });
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== "running"));
  return pop;
}

/**
 * Nothing in the pop-out is cut off: it sits inside the viewport, its own box
 * holds its header and body whole, and the line and the newer build's
 * sentence each come into its box, scrolled to where its body scrolls.
 */
async function whole(page: Page, pop: Locator) {
  const box = (await pop.boundingBox())!;
  const view = page.viewportSize()!;
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(view.height);
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(view.width);
  expect(await pop.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
  for (const inside of [pop.getByText(LINE), pop.getByText(NEWER_LINE)]) {
    await inside.scrollIntoViewIfNeeded();
    const b = (await inside.boundingBox())!;
    expect(b.y).toBeGreaterThanOrEqual(box.y);
    expect(b.y + b.height).toBeLessThanOrEqual(box.y + box.height + 0.5);
  }
}

test("the version pop-out says the ops manager's hold under the newer build it hasn't prepared, whole at both sizes", async ({ page }, testInfo) => {
  await board(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  const pop = await opened(page, page.locator("footer").getByRole("button", { name: /c964c59/ }));
  const line = pop.getByText(LINE);
  await expect(line).toBeVisible();
  // Under the newer build's sentence, and never under Install now; no person prepares (AFK-5520).
  await expect(pop.getByText(/holding new releases back/)).toHaveCount(1);
  const newer = (await pop.getByText(NEWER_LINE).boundingBox())!;
  expect((await line.boundingBox())!.y).toBeGreaterThan(newer.y);
  await expect(pop.getByRole("button", { name: /Prepare/ })).toHaveCount(0);
  await expect(pop.getByText("The ops manager prepared this release.", { exact: false })).toBeVisible();
  await whole(page, pop);
  await testInfo.attach("release-hold-status-bar", { body: await page.screenshot(), contentType: "image/png" });

  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 800, height: 768 });
  await page.goto("/");
  const side = await opened(page, page.getByRole("button", { name: /newer build/ }).filter({ visible: true }).first());
  await whole(page, side);
  await testInfo.attach("release-hold-sidebar", { body: await page.screenshot(), contentType: "image/png" });
});
