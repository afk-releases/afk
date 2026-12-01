/**
 * The still of AFK-8265: Overview's Ready line and the status bar's Held
 * pill while the meter guard holds new starts because the pool's room
 * won't last, at the last 3 hours' rate, until the next subscription is
 * usable again.
 *
 * The board's own accounts are scripted, and a pool held here would hold
 * every other test's status bar, so the pool is the rule's own input: three
 * subscriptions, one rising about 5 points an hour to 88% (90% of its 98%
 * ceiling), one at 0%, and one at its ceiling whose week resets 30 hours on.
 * `meter-rule.ts`, the rule the sweep runs, reads them, and the reads
 * Overview and the status bar fetch are answered with what it says, as the
 * sweep's queue status carries it.
 */
import { expect, test } from "@playwright/test";
import type { PoolMember } from "../src/lib/account-pick";
import { guardPool, meterHold, poolRate, type WeekRow } from "../src/lib/meter-rule";

// Their handlers fetch, so they come off before the page closes (AFK-4988).
test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

const HOUR = 3_600_000;
const NOW = Date.now();
const iso = (ms: number) => new Date(NOW + ms).toISOString();

function member(id: string, percent: number, resetsIn: number): PoolMember {
  return {
    account: {
      id,
      name: id,
      provider: "subscription",
      tokenPath: `/tokens/${id}`,
      providerSettings: {},
      modelMap: {},
      isDefault: false,
      tokenRefusedAt: null,
      holder: null,
      budgets: { daily: null, weekly: null, monthly: null },
      providerStop: null,
      usageLimit: null,
      credentialUnreadable: null,
      toolsByCommand: false,
      createdAt: iso(-30 * 24 * HOUR),
    },
    stopAt: 98,
    week: { utilization: percent / 100, resetsAt: iso(resetsIn * HOUR) },
    budget: null,
  };
}

const RISING = "ops@acme.test";
const FRESH = "dev@acme.test";
const FULL = "lead@acme.test";
const members = [member(RISING, 88, 90), member(FRESH, 0, 150), member(FULL, 98, 30)];
const row = (accountId: string, ago: number, percent: number, resetsIn: number): WeekRow => ({
  accountId,
  at: iso(-ago * HOUR),
  resetsAt: iso(resetsIn * HOUR),
  utilization: percent / 100,
});
// The rising one's readings, a row each time it moved, and the others' last.
const rows = [
  row(RISING, 4, 68, 90),
  row(RISING, 2, 78, 90),
  row(RISING, 0.5, 86, 90),
  row(RISING, 0, 88, 90),
  row(FRESH, 10, 0, 150),
  row(FULL, 6, 98, 30),
];

test("Overview's Ready line and the Held pill while the pool's room won't last until the next subscription is back", async ({ page }, testInfo) => {
  const pool = guardPool(members, NOW);
  const hold = meterHold("Acme", pool, poolRate(members, rows, NOW), NOW);
  expect(hold?.why.rule, "the room rule holds").toBe("room");
  const line = hold!.line;
  expect(line).toBe(`Acme's subscriptions would run low at the last 3 hours' rate before ${FULL} is usable again; new starts wait`);
  const flag = { kind: "meter", client: "Acme", ahead: hold!.ahead, room: true, accounts: hold!.accountIds.length, line, refs: ["ACME-4", "ACME-5"] };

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
  await expect(pill).toContainText("Acme's subscriptions would run low", { timeout: 30_000 });
  await pill.click();
  await expect(page.getByText("ACME-4 and ACME-5 wait until the spend slows or another subscription is usable again.")).toBeVisible();
  await testInfo.attach("meter-room", { body: await page.screenshot(), contentType: "image/png" });
});
