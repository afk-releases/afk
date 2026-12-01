/**
 * The still of AFK-10678: Overview's Ready line and the status bar's Held
 * pill, its menu open, while the meter guard holds new starts because a
 * pooled Kiro seat's room won't last, at the last 3 hours' rate, until its
 * credits reset.
 *
 * As `meter-room.still.spec.ts` does for subscriptions, the pool is the
 * rule's own input, since the board's accounts are scripted and a pool held
 * here would hold every other test's status bar: one Kiro seat with a
 * 10,000-credit cap at $0.04 a credit, at 70% of its month with its credits
 * resetting in 10 days, its `monthly_credits` readings rising 3 points in
 * the last 3 hours. `meter-rule.ts`, the rule the sweep runs, reads them,
 * and the reads Overview and the status bar fetch are answered with what it
 * says, as the sweep's queue status carries it.
 */
import { expect, test } from "@playwright/test";
import type { PoolMember } from "../src/lib/account-pick";
import { guardPool, meterHold, poolRate, poolTail, type WeekRow } from "../src/lib/meter-rule";

// Their handlers fetch, so they come off before the page closes (AFK-4988).
test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

const HOUR = 3_600_000;
const NOW = Date.now();
const iso = (ms: number) => new Date(NOW + ms).toISOString();

const SEAT = "kiro@acme.test";
const RESETS = iso(10 * 24 * HOUR);
const member: PoolMember = {
  account: {
    id: SEAT,
    name: SEAT,
    provider: "kiro",
    tokenPath: `/tokens/${SEAT}`,
    providerSettings: { creditPrice: 0.04 },
    modelMap: {},
    isDefault: false,
    tokenRefusedAt: null,
    holder: null,
    budgets: { daily: null, weekly: null, monthly: null },
    providerStop: null,
    usageLimit: null,
    credentialUnreadable: null,
    toolsByCommand: false,
    createdAt: iso(-60 * 24 * HOUR),
  },
  stopAt: 98,
  week: { utilization: 0.7, resetsAt: RESETS, monthly: true, limit: 10_000 },
  budget: null,
};
const row = (ago: number, percent: number): WeekRow => ({ accountId: SEAT, at: iso(-ago * HOUR), resetsAt: RESETS, utilization: percent / 100, monthly: true });
// A reading each time its credits moved: 3 points in the last 3 hours.
const rows = [row(4, 66), row(3, 67), row(2, 68), row(1, 69), row(0, 70)];

test("Overview's Ready line and the Held pill while a Kiro seat's room won't last until its credits reset", async ({ page }, testInfo) => {
  const pool = { ...guardPool([member], NOW), tail: poolTail([member], rows, NOW)! };
  const hold = meterHold("Acme", pool, poolRate([member], rows, NOW), NOW);
  expect(hold?.why.rule, "the room rule holds").toBe("room");
  const line = hold!.line;
  expect(line).toBe(`Acme's Kiro seat would run low at the last 3 hours' rate before ${SEAT}'s credits reset; new starts wait`);
  const flag = { kind: "meter", client: "Acme", ahead: hold!.ahead, room: true, accounts: hold!.accountIds.length, seats: hold!.seats, when: hold!.when, line, refs: ["ACME-4", "ACME-5"] };

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.route(/\/api\/overview(\?.*)?$/, async (route) => {
    // Asked whole, never as a 304 the tab's copy would answer.
    const { "if-none-match": _, ...headers } = route.request().headers();
    const read = (await (await route.fetch({ headers })).json()) as { now: { ready: Record<string, unknown> } };
    await route.fulfill({ json: { ...read, now: { ...read.now, ready: { ...read.now.ready, count: 2, upNext: 2, held: [{ kind: "meter", count: 2, line }], next: null } } } });
  });
  await page.route(/\/api\/status\?release=chrome$/, async (route) => {
    const { "if-none-match": _, ...headers } = route.request().headers();
    const read = (await (await route.fetch({ headers })).json()) as { queue: Record<string, unknown> };
    await route.fulfill({ json: { ...read, queue: { ...read.queue, held: [flag] } } });
  });
  await page.goto("/");
  await expect(page.getByText(`2 held: ${line}.`)).toBeVisible({ timeout: 30_000 });
  const pill = page.getByTitle("What is holding work back");
  await expect(pill).toContainText("Acme's Kiro seat would run low", { timeout: 30_000 });
  await pill.click();
  await expect(page.getByText(`ACME-4 and ACME-5 wait until the spend slows or ${SEAT}'s credits reset.`)).toBeVisible();
  await testInfo.attach("meter-seat", { body: await page.screenshot(), contentType: "image/png" });
});
