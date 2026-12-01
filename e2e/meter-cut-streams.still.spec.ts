/**
 * The still of AFK-7169: a subscription's week that held streams the
 * gateway cut, on Spend at All, with its dollars once the migration has
 * re-priced them at what each stream passed down rather than its 128,000
 * output tokens, and the pace popover on the product's Plan reading its
 * last seven days the same way. The seed (`e2e/meter-cut-seed.ts`) writes
 * the week as a hub held it from 9 Nov 2026 and runs the re-pricing.
 */
import { expect, test } from "@playwright/test";
import { CUT_ACCOUNT, CUT_PRODUCT, CUT_WEEK_USD } from "./meter-cut-seed";

test("A week that held cut streams reads its ledger and only what each cut stream passed down", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 1100 });
  const week = `$${Math.round(CUT_WEEK_USD)}`;

  await test.step("1. Spend at All, on the subscription's week", async () => {
    const { accounts } = (await (await page.request.get("/api/accounts")).json()) as { accounts: { id: string; name: string }[] };
    const account = accounts.find((a) => a.name === CUT_ACCOUNT)!;
    await page.goto(`/spend?account=${encodeURIComponent(account.id)}`);
    const card = page.getByRole("region", { name: "The week" });
    // $41, never the $92 the ceiling charges read.
    await expect(card.getByText(week, { exact: true }).first()).toBeVisible();
    await expect(card.getByText("$92", { exact: true })).toHaveCount(0);
    await testInfo.attach("meter-cut-streams-spend", { body: await page.screenshot(), contentType: "image/png" });
  });

  await test.step("2. The pace popover on the product's Plan", async () => {
    const { products } = (await (await page.request.get("/api/products")).json()) as { products: { name: string; slug: string }[] };
    const slug = products.find((p) => p.name === CUT_PRODUCT)!.slug;
    await page.goto(`/p/${slug}/plan`);
    await page.getByRole("button", { name: /a day|No pace yet/ }).first().click();
    const pace = page.getByRole("dialog", { name: "Pace" });
    await expect(pace.getByText("Last 7 days", { exact: true })).toBeVisible();
    await expect(pace.getByText(new RegExp(`\\$${CUT_WEEK_USD.toFixed(2)}|\\${week}\\b`)).first()).toBeVisible();
    await testInfo.attach("meter-cut-streams-pace", { body: await page.screenshot(), contentType: "image/png" });
  });
});
