/**
 * The still of AFK-11833: the Todos pane of an ops manager trust todo on a
 * product afk doesn't manage, whose kind mark and waiting line name the
 * Working agreement. The board is `trust-words-seed.ts`'s Trust words API.
 */
import { expect, test } from "@playwright/test";
import { AGREEMENT_TRUST_TODO } from "./trust-words-seed";

test("An unmanaged product's ops manager trust todo reads Working agreement on its pane", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/p/trust-words-api/todos/TWA-1");
  await expect(page.getByText(AGREEMENT_TRUST_TODO).first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("img", { name: "Working agreement amendment" })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText("Trust · waiting on a Working agreement amendment")).toBeVisible();
  await testInfo.attach("still", { body: await page.screenshot(), contentType: "image/png" });
});
