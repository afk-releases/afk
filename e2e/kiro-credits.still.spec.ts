/**
 * The still of AFK-6742: a Kiro seat's month of credits, read from Kiro's
 * GetUsageLimits by the sweep (the board is a tier, so the stand-in in
 * `src/lib/kiro-stub.ts` answers), shown where a subscription's week is,
 * and its sessions' dollars on Spend with the credits beside them. The seed
 * (`e2e/seed.mts`) makes the seat, "Studio seat", in a pool of its own
 * product's, with two turns of afk's scripted ACP agent in its ledger.
 */
import { expect, test, type Page } from "@playwright/test";

const SEAT = "Studio seat";

/** The seat's gauge, once the sweep has read its credits. */
async function seatReading(page: Page): Promise<{ accountId: string; named: boolean }> {
  let found: { accountId: string; named: boolean } | null = null;
  await expect
    .poll(
      async () => {
        const status = (await (await page.request.get("/api/status")).json()) as { limits?: { accountId: string; accountName: string; provider?: string; week: unknown }[]; budgets?: unknown[] };
        const limits = (status.limits ?? []).filter((l) => l.week);
        const seat = limits.find((l) => l.accountName === SEAT && l.provider === "kiro");
        found = seat ? { accountId: seat.accountId, named: limits.length + (status.budgets?.length ?? 0) > 1 } : null;
        return !!seat;
      },
      { timeout: 90_000, intervals: [2_000] },
    )
    .toBe(true);
  return found!;
}

test("A Kiro seat's credits show as its window, and Spend shows its dollars with the credits beside them", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 1100 });
  const { accountId } = await seatReading(page);

  await test.step("1. Its row on Settings › Model accounts, and the status bar's gauge and its card", async () => {
    await page.goto("/settings#model-accounts");
    const accounts = page.locator("#model-accounts");
    const usage = accounts.getByLabel(`${SEAT}'s usage`);
    await expect(usage).toContainText(/\d+%\s*of the month's credits · resets /);
    await expect(usage.locator("xpath=..").getByText("Kiro", { exact: true })).toBeVisible();
    await usage.scrollIntoViewIfNeeded();
    await testInfo.attach("kiro-credits-account-row", { body: await page.screenshot(), contentType: "image/png" });
    const gauge = page.getByRole("button", { name: /of the month's Kiro credits used, pace \d+ percent/ }).filter({ hasText: /Studio seat|Credits/ });
    await expect(gauge.first()).toBeVisible();
    await gauge.first().click();
    const card = page.getByRole("dialog", { name: /usage limits$/ });
    await expect(card.getByText("Monthly credits", { exact: true })).toBeVisible();
    await expect(card.getByText(/5-hour/)).toHaveCount(0);
    // The todo's still: the row and the gauge's card on one screen.
    await testInfo.attach("kiro-credits", { body: await page.screenshot(), contentType: "image/png" });
    await page.keyboard.press("Escape");
  });

  await test.step("2. Its pool card, on the product it serves", async () => {
    const { products } = (await (await page.request.get("/api/products")).json()) as { products: { name: string; slug: string }[] };
    const slug = products.find((p) => p.name === "Kiro work")!.slug;
    await page.goto(`/p/${slug}/settings`);
    const member = page.getByText(/of the month's credits · pace \d+% · resets /).first();
    await expect(member).toBeVisible();
    await member.scrollIntoViewIfNeeded();
    await testInfo.attach("kiro-credits-pool", { body: await page.screenshot(), contentType: "image/png" });
  });

  await test.step("3. Spend's month card: dollars, with the credits at the seat's price", async () => {
    await page.goto(`/spend?account=${encodeURIComponent(accountId)}`);
    const month = page.getByRole("region", { name: "The month" });
    await expect(month.getByText("Kiro · 20 credits at $0.04 a credit", { exact: false })).toBeVisible();
    // The month's figure; Explorations' beside it reads the same, since only the seed's explorations spent.
    await expect(month.getByText("$0.80", { exact: true }).first()).toBeVisible();
    await testInfo.attach("kiro-credits-spend", { body: await page.screenshot(), contentType: "image/png" });
  });
});
