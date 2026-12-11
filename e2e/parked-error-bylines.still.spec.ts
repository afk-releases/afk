/**
 * The still of AFK-8214: two parked Dos in the Inbox at desk width, each
 * open in its pane. One's revive stopped on a pod its cell refused, which
 * names a pod but is no runner death, so it reads "stopped on an error"; the
 * other's runner died, and reads so. This board has no parked Do, so the
 * Inbox's read is answered here with the `stopped` that `parkedError` gives
 * each error (the Inbox suite holds that reading); the bylines and panes are
 * afk's own components. The two are shot one beside the other, as one still.
 */
import { expect, test, type Page } from "@playwright/test";
import { product } from "./queued-columns-board";

// Their handlers fetch, so they come off before the page closes (AFK-4988).
test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

const ago = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const REFUSED = "its pod in Acme's cell was refused: Failed to create Pod: exceeded quota";

const parked = (n: number, title: string, stopped: { message: string; runner: boolean }) => ({
  key: `stuck:e2e0todo00${n}`,
  kind: "stuck",
  ref: `JRN-${n}`,
  title,
  product,
  from: { lead: `JRN-${n}`, trail: "Shop Do" },
  subject: "Parked, nothing will wake it",
  snippet: title,
  count: 1,
  at: ago(12),
  due: null,
  unblocks: [],
  behind: 0,
  unread: true,
  settled: null,
  tab: "you",
  place: "yours",
  why: `Waiting on you · you own JRN-${n}`,
  stuck: { why: "parked", sessionId: `e2e0session${n}`, todoId: `e2e0todo00${n}`, live: false, href: null, lastSaid: null, line: null, stopped },
});

const refused = parked(51, "Receipts print the shop's address", { message: REFUSED, runner: false });
const died = parked(52, "Coupons expire at midnight in the shop's zone", { message: "its runner died", runner: true });

async function inbox(page: Page) {
  await page.route(/\/api\/inbox(\?.*)?$/, async (route) => {
    // Asked whole, never as a 304 the tab's copy would answer.
    const { "if-none-match": _, ...headers } = route.request().headers();
    const read = (await (await route.fetch({ headers })).json()) as { items: unknown[] };
    await route.fulfill({ json: { ...read, items: [refused, died, ...read.items] } });
  });
}

test("a parked Do whose pod was refused reads stopped on an error, and one whose runner died reads so", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await inbox(page);

  await page.goto(`/inbox?item=${encodeURIComponent(refused.key)}`);
  await expect(page.getByText(/the Do stopped on an error/).first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(REFUSED).first()).toBeVisible();
  await expect(page.getByText(/the Do's runner died/)).toHaveCount(0);
  const refusedShot = await page.screenshot();

  await page.goto(`/inbox?item=${encodeURIComponent(died.key)}`);
  await expect(page.getByText(/the Do's runner died/).first()).toBeVisible({ timeout: 30_000 });
  const diedShot = await page.screenshot();

  // The two, one beside the other.
  const src = (b: Buffer) => `data:image/png;base64,${b.toString("base64")}`;
  await page.setViewportSize({ width: 2880, height: 900 });
  await page.setContent(`<body style="margin:0;display:flex;background:#888;gap:0">${[refusedShot, diedShot].map((s) => `<img src="${src(s)}" width="1440">`).join("")}</body>`);
  await page.waitForFunction(() => [...document.images].every((i) => i.complete));
  await testInfo.attach("parked-error-bylines", { body: await page.screenshot(), contentType: "image/png" });
});
