/**
 * The still of AFK-3902: Settings' Models card at All clients, with the
 * product manager's row and its caption, which names goals and the Plan
 * rather than the roadmap and the backlog.
 */
import { expect, test } from "@playwright/test";

test("The product manager's row on Settings' Models card", async ({ page }, testInfo) => {
  await page.goto("/settings#models");
  const card = page.locator("#models");
  const caption = card.getByText("A standing role, where a product has it on — product goals and the Plan.");
  await expect(caption).toBeVisible({ timeout: 30_000 });
  await expect(card.getByText(/backlog/i)).toHaveCount(0);
  await card.scrollIntoViewIfNeeded();
  await testInfo.attach("models-product-manager", { body: await card.screenshot(), contentType: "image/png" });
});
