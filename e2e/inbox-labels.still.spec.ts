/**
 * The still of AFK-7231: three surfaces that named an item in a person's
 * Inbox a card, read now by its label. Activity's line for a Do parked on a
 * question stored for you, the byline of a Stuck session item for a Do
 * parked with nothing to wake it, and Metrics' figure for questions to you.
 * This board has no such card and no parked Do, so Activity's and the
 * Inbox's reads are answered here, as the other stills answer theirs;
 * Metrics is the board's own. The words are drawn by afk's own components
 * and labels; the todos are a neutral fixture's. The three are shot one
 * beside the other, as one still.
 */
import { expect, test, type Page } from "@playwright/test";
import { figuresOf } from "./activity-figures";
import { card, product, todo } from "./queued-columns-board";

// Their handlers fetch, so they come off before the page closes (AFK-4988).
test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

const ago = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const CARD = /\bcards?\b/i;

// Activity: a Do parked on the question it stored for you.
const answer = todo(41, "Gift cards show their balance at checkout", { waitOn: { kind: "card" } });
const cards = [card(answer, { column: "needs_you" })];

async function activity(page: Page) {
  await page.route(/\/api\/activity(\?.*)?$/, async (route) => {
    const read = await (await route.fetch()).json();
    await route.fulfill({ json: { ...read, cards, columns: figuresOf(cards), products: [{ ...product, clientId: "e2e0client01", count: cards.length }] } });
  });
}

// The Inbox: a Do parked with no rest, no wait and no question for you.
const parked = {
  key: "stuck:e2e0todo0042",
  kind: "stuck",
  ref: "JRN-42",
  title: "Coupons expire at midnight in the shop's zone",
  product,
  from: { lead: "JRN-42", trail: "Shop Do" },
  subject: "Parked, nothing will wake it",
  snippet: "Re-cloning the repo.",
  count: 1,
  at: ago(12),
  due: null,
  unblocks: [],
  behind: 0,
  unread: true,
  settled: null,
  tab: "you",
  place: "yours",
  why: "Waiting on you · you own JRN-42",
  stuck: { why: "parked", sessionId: "e2e0session42", todoId: "e2e0todo0042", live: false, href: null, lastSaid: "Re-cloning the repo.", line: null },
};

async function inbox(page: Page) {
  await page.route(/\/api\/inbox(\?.*)?$/, async (route) => {
    // Asked whole, never as a 304 the tab's copy would answer.
    const { "if-none-match": _, ...headers } = route.request().headers();
    const read = (await (await route.fetch({ headers })).json()) as { items: unknown[] };
    await route.fulfill({ json: { ...read, items: [parked, ...read.items] } });
  });
}

test("Activity's wait, a Stuck session's byline and Metrics name an Inbox item by its label, never a card", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  await activity(page);
  await page.goto("/activity");
  const line = page.getByText("waiting on your answer in the Inbox").first();
  await expect(line).toBeVisible({ timeout: 30_000 });
  expect(await line.textContent()).not.toMatch(CARD);
  const activityShot = await page.screenshot();

  await inbox(page);
  await page.goto(`/inbox?item=${encodeURIComponent(parked.key)}`);
  const byline = page.getByText(/no rest, no wait, and no question for you/).first();
  await expect(byline).toBeVisible({ timeout: 30_000 });
  expect(await byline.textContent()).not.toMatch(CARD);
  const inboxShot = await page.screenshot();

  await page.goto("/metrics");
  const figure = page.getByRole("region", { name: "Questions to you" });
  await expect(figure).toBeVisible({ timeout: 30_000 });
  expect(await figure.textContent()).not.toMatch(CARD);
  const metricsShot = await page.screenshot();

  // The three, one beside the other.
  const src = (b: Buffer) => `data:image/png;base64,${b.toString("base64")}`;
  await page.setViewportSize({ width: 4320, height: 900 });
  await page.setContent(
    `<body style="margin:0;display:flex;background:#888;gap:0">${[activityShot, inboxShot, metricsShot].map((s) => `<img src="${src(s)}" width="1440">`).join("")}</body>`,
  );
  await page.waitForFunction(() => [...document.images].every((i) => i.complete));
  await testInfo.attach("inbox-labels", { body: await page.screenshot(), contentType: "image/png" });
});
