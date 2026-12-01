/**
 * The still of AFK-10914: Activity with a Do parked on its own kind copy in
 * the sandbox, its card in Blocked reading what it waits on and the copy's
 * place in the sandbox's queue. The board is `copy-wait-seed.ts`'s product.
 */
import { expect, test } from "@playwright/test";
import { COPY_WAIT_TODO } from "./copy-wait-seed";

test("A Do parked on its kind copy reads its copy and the copy's place in the sandbox's queue on Activity", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/activity");
  const line = page.getByText("waiting on a kind copy, 2nd in the sandbox's queue");
  await expect(line).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(COPY_WAIT_TODO)).toBeVisible();
  await testInfo.attach("still", { body: await page.screenshot({ fullPage: true }), contentType: "image/png" });
});
