/**
 * The still of AFK-7193: a Kiro seat with no cap, whose GetUsageLimits
 * answers Kiro's no-cap allowance (999999), read by the sweep from the
 * stand-in in `src/lib/kiro-stub.ts`. Settings › Model accounts and the
 * status bar gauge's card show the credits used this month and the reset,
 * as Kiro's own /usage does, never 0%. The seed (`e2e/seed.mts`) makes the
 * seat, "Open seat", in no pool, with 32.28 credits used.
 */
import { expect, test } from "@playwright/test";

const SEAT = "Open seat";

test("A Kiro seat with no cap shows its credits used this month and its reset, never 0%", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 1100 });
  await expect
    .poll(
      async () => {
        const status = (await (await page.request.get("/api/status")).json()) as { limits?: { accountName: string; week: { uncapped?: unknown } | null }[] };
        return !!(status.limits ?? []).find((l) => l.accountName === SEAT && l.week?.uncapped);
      },
      { timeout: 90_000, intervals: [2_000] },
    )
    .toBe(true);

  await page.goto("/settings#model-accounts");
  const usage = page.locator("#model-accounts").getByLabel(`${SEAT}'s usage`);
  await expect(usage).toContainText(/32\.3 credits used\s*this month · no cap · resets /);
  await expect(usage).not.toContainText("%");
  await usage.scrollIntoViewIfNeeded();

  const gauge = page.getByRole("button", { name: /Open seat\s*32\.3 credits used\s*, of Kiro credits, no cap/ });
  await expect(gauge).toBeVisible();
  await expect(gauge).not.toContainText("%");
  await gauge.click();
  const card = page.getByRole("dialog", { name: /usage limits$/ });
  await expect(card.getByText("Monthly credits", { exact: true })).toBeVisible();
  await expect(card.getByText("32.3 credits used", { exact: true })).toBeVisible();
  await expect(card.getByText("No cap on this seat’s credits")).toBeVisible();
  await expect(card.getByText(/^Resets /)).toBeVisible();
  await expect(card).not.toContainText("%");
  // The todo's still: the row and the gauge's card on one screen.
  await testInfo.attach("kiro-no-cap", { body: await page.screenshot(), contentType: "image/png" });
});
