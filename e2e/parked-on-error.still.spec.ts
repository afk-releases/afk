/**
 * The still of AFK-6041: three parked Dos in the Inbox, each open in its
 * pane, at desk and phone widths. One whose runner died, one that stopped
 * on another error, and one with no rest, no wait and no question waiting,
 * which reads as it always has. This board has no parked Do, so the Inbox's
 * read is answered here, as the other stills answer theirs; the words are
 * drawn by afk's own components, and the todos are a neutral fixture's.
 */
import { expect, test, type Page } from "@playwright/test";
import { product } from "./queued-columns-board";

// Their handlers fetch, so they come off before the page closes (AFK-4988).
test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

const ago = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

function parked(n: number, title: string, lastSaid: string, minutes: number, stopped?: Record<string, unknown>) {
  const todoId = `e2e0todo${String(n).padStart(4, "0")}`;
  return {
    key: `stuck:${todoId}`,
    kind: "stuck",
    ref: `JRN-${n}`,
    title,
    product,
    from: { lead: `JRN-${n}`, trail: "Shop Do" },
    subject: "Parked, nothing will wake it",
    snippet: lastSaid,
    count: 1,
    at: ago(minutes),
    due: null,
    unblocks: [],
    behind: 0,
    unread: true,
    settled: null,
    tab: "you",
    place: "yours",
    why: `Waiting on you · you own JRN-${n}`,
    stuck: { why: "parked", sessionId: `e2e0session${n}`, todoId, live: false, href: null, lastSaid, line: null, ...(stopped ? { stopped } : {}) },
  };
}

const died = parked(61, "Receipts print the shop's VAT number", "Running the receipt tests.", 40, { message: "its runner died", runner: true });
const failed = parked(62, "Gift cards show their balance at checkout", "Pushing the branch.", 25, {
  message: "Claude.ai has been failing for 4h (8 attempts). Retrying stopped — send a message to pick it up.",
  runner: false,
});
const quiet = parked(63, "Coupons expire at midnight in the shop's zone", "Re-cloning the repo.", 12);

async function inbox(page: Page) {
  await page.route(/\/api\/inbox(\?.*)?$/, async (route) => {
    // Asked whole, never as a 304 the tab's copy would answer.
    const { "if-none-match": _, ...headers } = route.request().headers();
    const read = (await (await route.fetch({ headers })).json()) as { items: unknown[] };
    await route.fulfill({ json: { ...read, items: [died, failed, quiet, ...read.items] } });
  });
}

const OPEN: [ReturnType<typeof parked>, RegExp][] = [
  [died, /The runner died, and afk didn't bring the session back\./],
  [failed, /It stopped on an error, and nothing will wake it\./],
  [quiet, /Then the turn ended with nothing scheduled to bring it back\./],
];

test("Parked Dos say their runner died, or the error they stopped on, or that nothing will wake them", async ({ page }, testInfo) => {
  await inbox(page);
  const shots: { width: number; body: Buffer }[] = [];
  for (const [width, height] of [
    [1440, 900],
    [390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    for (const [item, line] of OPEN) {
      await page.goto(`/inbox?item=${encodeURIComponent(item.key)}`);
      await expect(page.getByText(line).first()).toBeVisible({ timeout: 30_000 });
      shots.push({ width, body: await page.screenshot() });
    }
  }
  const pane = (key: string) => `/inbox?item=${encodeURIComponent(key)}`;
  await page.goto(pane(died.key));
  await expect(page.getByText("the Do's runner died 40 minutes ago · afk didn't bring it back").first()).toBeVisible();
  await page.goto(pane(failed.key));
  await expect(page.getByText("the Do stopped on an error 25 minutes ago").first()).toBeVisible();

  // Desk's three in a row, the phone's three beneath.
  const src = (b: Buffer) => `data:image/png;base64,${b.toString("base64")}`;
  await page.setViewportSize({ width: 4400, height: 1744 });
  const row = (w: number) =>
    `<div style="display:flex;gap:24px;align-items:flex-start">${shots
      .filter((s) => s.width === w)
      .map((s) => `<img src="${src(s.body)}" width="${w}">`)
      .join("")}</div>`;
  await page.setContent(`<body style="margin:0;background:#888;display:flex;flex-direction:column;gap:24px">${row(1440)}${row(390)}</body>`);
  await page.waitForFunction(() => [...document.images].every((i) => i.complete));
  await testInfo.attach("parked-on-error", { body: await page.screenshot({ fullPage: true }), contentType: "image/png" });
});
