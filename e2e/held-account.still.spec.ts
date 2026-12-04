/**
 * The still of AFK-10677: the status bar's Held pill with its menu open,
 * and Settings' pool card, for a pool of one Kiro seat with a stop at 98%,
 * first at that ceiling and then out of credits.
 *
 * The board's own accounts are scripted, and a pool held here would hold
 * every other test's status bar, so the pool is the pick's own input: one
 * seat whose month of credits reads 98%, then the same seat with its
 * usage-limit stamp set. `account-pick.ts`, the pick the sweep runs, reads
 * it, and the reads the status bar and the pool card fetch are answered
 * with the flag and the member the sweep and the pool route build from it:
 * the member's `passed` from `passedShown`, the pool route's own builder,
 * so it carries `credits` where the pick sets it (AFK-10848, AFK-11326).
 */
import { expect, test, type Page } from "@playwright/test";
import { heldLimit, passedShown, pickFrom, type PoolMember } from "../src/lib/account-pick";

// Their handlers fetch, so they come off before the page closes (AFK-4988).
test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

const DAY = 24 * 3_600_000;
const NOW = Date.now();
const iso = (ms: number) => new Date(NOW + ms).toISOString();

const SEAT = "Shop seat";
const RESETS = iso(9 * DAY);

function seat(usageLimit: { at: string; until: string } | null): PoolMember {
  return {
    account: {
      id: "a-seat",
      name: SEAT,
      provider: "kiro",
      tokenPath: "/nowhere/seat",
      providerSettings: {},
      modelMap: {},
      isDefault: false,
      tokenRefusedAt: null,
      holder: null,
      budgets: { daily: null, weekly: null, monthly: null },
      providerStop: null,
      usageLimit,
      credentialUnreadable: null,
      toolsByCommand: false,
      createdAt: iso(-30 * DAY),
    },
    stopAt: 98,
    week: { utilization: 0.98, resetsAt: RESETS, monthly: true },
    budget: null,
  };
}

/** The pool of one as the sweep flags it and the pool route serves it, its passed from the route's own `passedShown`. */
function held(member: PoolMember) {
  const pick = pickFrom([member], { now: NOW });
  if (pick.account) throw new Error("the seat should hold the pool");
  const first = pick.passed[0];
  const limit = heldLimit(first, first.why);
  expect(limit, "a window holds it, never a stop").not.toBeNull();
  const flag = { kind: "account", account: SEAT, stop: null, ...(limit !== "week" ? { limit } : {}), resetsAt: first.until, refs: ["ACME-4"] };
  const payload = {
    own: true,
    inEffect: true,
    whyNot: null,
    fromName: "All clients",
    members: [
      {
        accountId: member.account.id,
        name: SEAT,
        provider: "kiro",
        stopAt: 98,
        week: { percent: 98, resetsAt: RESETS, startsAt: iso(-21 * DAY) },
        passed: passedShown(first),
      },
    ],
    pick: { accountId: null, name: null, backAt: pick.backAt },
    usable: [{ accountId: member.account.id, name: SEAT, provider: "kiro" }],
  };
  return { flag, payload };
}

async function answer(page: Page, member: PoolMember) {
  const { flag, payload } = held(member);
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.route(/\/api\/status\?release=chrome$/, async (route) => {
    // Asked whole, never as a 304 the tab's copy would answer.
    const { "if-none-match": _, ...headers } = route.request().headers();
    const read = (await (await route.fetch({ headers })).json()) as { queue: Record<string, unknown> };
    await route.fulfill({ json: { ...read, queue: { ...read.queue, held: [flag] } } });
  });
  await page.route(/\/api\/pools\?scope=all$/, (route) => (route.request().method() === "GET" ? route.fulfill({ json: payload }) : route.continue()));
}

test("The Held pill and the pool card name a Kiro seat at its ceiling, and out of credits", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 1000 });

  await test.step("1. At its 98% ceiling", async () => {
    await answer(page, seat(null));
    await page.goto("/settings#default-pool");
    await expect(page.getByText(/^At ceiling until /)).toBeVisible({ timeout: 30_000 });
    const pill = page.getByTitle("What is holding work back");
    await expect(pill).toContainText(`${SEAT} at its ceiling`, { timeout: 30_000 });
    await pill.click();
    await expect(page.getByText(`${SEAT} is at its ceiling`, { exact: true })).toBeVisible();
    await expect(page.getByText(/^ACME-4 waits for this model account to reset on /)).toBeVisible();
    await testInfo.attach("held-account-ceiling", { body: await page.screenshot({ animations: "disabled" }), contentType: "image/png" });
    await page.keyboard.press("Escape");
  });

  await test.step("2. Out of credits", async () => {
    await answer(page, seat({ at: iso(-DAY), until: RESETS }));
    // The same address again only moves to its hash, so the page is loaded afresh.
    await page.reload();
    await expect(page.getByText(/^Out of credits until /)).toBeVisible({ timeout: 30_000 });
    const pill = page.getByTitle("What is holding work back");
    await expect(pill).toContainText(`${SEAT} out of credits`, { timeout: 30_000 });
    await pill.click();
    await expect(page.getByText(`${SEAT} is out of credits`, { exact: true })).toBeVisible();
    await expect(page.getByText(/^ACME-4 waits for its credits to reset on /)).toBeVisible();
    await testInfo.attach("held-account-credits", { body: await page.screenshot({ animations: "disabled" }), contentType: "image/png" });
  });
});
