/**
 * The still of AFK-5520: the version pop-out on a hub after afk's promotion
 * from staging, opened from the status bar at 1280×800. The ops manager has
 * prepared a release and staging has run it, so Install now stands as a
 * Production approver's own press, and a newer build waits on the ops
 * manager, which prepares it and puts it on staging: no person prepares, so
 * the pop-out offers no Prepare. This board is no hub and holds no release
 * train, so the chrome's and `/api/release`'s answers are rewritten here to
 * that state. The versions are a neutral fixture's.
 */
import { expect, test, type Page } from "@playwright/test";

test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

const RUNNING = "c964c59";
const HELD_HEADER = "x-e2e-held";
const PREPARED = "49b4c69" + "a".repeat(33);
const NEWER = "e70d02a" + "b".repeat(33);
const DEPLOY = "d24c01f" + "c".repeat(33);
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

const summary = () => ({
  running: RUNNING,
  main: NEWER.slice(0, 7),
  checkedAt: ago(1),
  checkError: null,
  phase: "available",
  commits: [
    { sha: NEWER.slice(0, 7), subject: "The board's filter keeps its place on a reload" },
    { sha: PREPARED.slice(0, 7), subject: "A slow replay step reads its own target" },
  ],
  install: null,
  failure: null,
  backOff: null,
});

const hub = () => ({
  waiting: [],
  proof: { state: "passed", commit: PREPARED, todo: null, why: null, startedAt: ago(50), endedAt: ago(44) },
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
    changeText: ["~ release afk-hub: image afk/hub:49b4c69", "~ release afk-hub: image afk/runner:49b4c69"].join("\n"),
    judgement: null,
    output: null,
    stale: true,
    by: "ops_manager",
  },
  step: null,
  error: null,
  pressed: null,
  hold: null,
});

const HOLD = {
  until: { kind: "lands", ref: "AFK-6039" },
  why: "Every replay reads step 1 of AFK-3530 over its target until that fix is on main.",
  setAt: ago(30),
  setBy: "s-ops",
};

/** A refetch the test holds open in its route until it lets it go, as the chrome's own clock can leave one at a look's end. */
type Held = { started: () => void; hold: Promise<void> };

async function board(page: Page, over: Record<string, unknown> = {}, held?: Held) {
  await page.route(/\/api\/status(\?.*)?$/, async (route) => {
    if (held && route.request().headers()[HELD_HEADER]) {
      held.started();
      await held.hold;
    }
    // Asked afresh, never as a 304 the browser would answer from its own unrewritten copy.
    const { "if-none-match": _etag, "if-modified-since": _since, ...headers } = route.request().headers();
    const res = await route.fetch({ headers });
    const json = await res.json().catch(() => ({}));
    return route.fulfill({ status: 200, json: { ...json, release: summary() } });
  });
  // Staging has run the prepared commit, so the chain step's lines are met and nothing waits under Install now.
  await page.route(/\/api\/release$/, (route) =>
    route.request().method() === "GET" ? route.fulfill({ json: { release: { ...summary(), hub: { ...hub(), ...over } }, gate: null, evidence: null, waits: [], waitGates: [] } }) : route.fallback(),
  );
}

test("the version pop-out on a hub offers Install now and no Prepare", async ({ page }, testInfo) => {
  await board(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await page.locator("footer").getByRole("button", { name: /c964c59/ }).click();
  const pop = page.locator("[data-slot='popover-content']").filter({ hasText: "Version" });
  await expect(pop.getByRole("button", { name: "Install now" })).toBeVisible({ timeout: 30_000 });
  await expect(pop.getByRole("button", { name: /Prepare/ })).toHaveCount(0);
  await expect(pop.getByText(`${NEWER.slice(0, 7)} has built since: the ops manager prepares it and puts it on staging.`)).toBeVisible();
  await expect(pop.getByText(/The ops manager prepared this release\. The hub delivery would change this\. The ops manager’s promotion delivers exactly it once the gates pass, or a Production approver’s Install now does/)).toBeVisible();
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== "running"));
  await testInfo.attach("install-now-no-prepare", { body: await page.screenshot(), contentType: "image/png" });
});

// Below md the same panel is Settings' Version card (AFK-5520's Verify, F2): at 390 and 320 wide, with a prepared release
// beside a newer build, and with nothing prepared while the ops manager's hold stands, nothing runs past the screen.
test("Settings' Version card on a hub at phone widths, prepared and not, with no Prepare and nothing overflowing", async ({ browser }, testInfo) => {
  const states = [
    { name: "prepared", over: {}, shows: `${NEWER.slice(0, 7)} has built since: the ops manager prepares it and puts it on staging.` },
    { name: "unprepared-held", over: { prepared: null, hold: HOLD }, shows: "The ops manager prepares this release and puts it on staging; Install now appears once it is prepared." },
  ];
  for (const width of [390, 320]) {
    for (const st of states) {
      // A context of its own for each state, so nothing the last look kept answers this one.
      const context = await browser.newContext({ ...testInfo.project.use, viewport: { width, height: 844 } });
      const page = await context.newPage();
      let started!: () => void;
      let release!: () => void;
      const inRoute = new Promise<void>((resolve) => (started = resolve));
      await board(page, st.over, { started, hold: new Promise<void>((resolve) => (release = resolve)) });
      await page.goto("/settings#version");
      const card = page.locator("#version");
      await expect(card.getByText(st.shows)).toBeVisible({ timeout: 30_000 });
      await expect(card.getByRole("button", { name: /Prepare/ })).toHaveCount(0);
      if (st.name === "prepared") {
        const install = card.getByRole("button", { name: "Install now" });
        await expect(install).toBeVisible();
        // Q8: a control below lg is at least 44pt tall.
        expect((await install.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      } else {
        await expect(card.getByText(/^The ops manager is holding new releases back until AFK-6039 lands/)).toBeVisible();
        await expect(card.getByRole("button", { name: "Install now" })).toHaveCount(0);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
      const cardBox = (await card.boundingBox())!;
      expect(cardBox.x + cardBox.width).toBeLessThanOrEqual(width + 0.5);
      await card.scrollIntoViewIfNeeded();
      await testInfo.attach(`version-card-${st.name}-${width}`, { body: await page.screenshot(), contentType: "image/png" });
      // The chrome refetches /api/status on its own clock, so a route can still be fetching as the look ends: let it finish
      // before its context closes, or its route.fetch throws into the next state's newContext (AFK-12919). A refetch held
      // in its route until the close has begun forces that race on every run.
      void page.evaluate((header) => fetch("/api/status", { headers: { [header]: "1" } }).catch(() => undefined), HELD_HEADER).catch(() => undefined);
      await inRoute;
      setTimeout(release, 250);
      await page.unrouteAll({ behavior: "wait" });
      await context.close();
    }
  }
});
