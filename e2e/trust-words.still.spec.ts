/**
 * The still of AFK-11181: the hover card on a Security standard trust todo's
 * ref, whose icon and first line name the Security standard, beside the Ops
 * policy trust todo's ref in the same prose. The board is
 * `trust-words-seed.ts`'s product.
 */
import { expect, test } from "@playwright/test";
import { TRUST_WORDS_TODO } from "./trust-words-seed";

test("A Security standard trust todo's ref reads Security standard amendment on its hover card", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/todos/TRW-3");
  await expect(page.getByText(TRUST_WORDS_TODO).first()).toBeVisible({ timeout: 30_000 });
  const body = page.locator("p", { hasText: "The cut-over waits on" });
  await expect(body.getByRole("img", { name: "Ops policy amendment" })).toBeVisible();
  await body.locator('a[href="/todos/TRW-2"]').hover();
  const card = page.getByText("· Security standard amendment");
  await expect(card).toBeVisible({ timeout: 10_000 });
  await testInfo.attach("still", { body: await page.screenshot(), contentType: "image/png" });
});
