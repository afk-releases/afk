/**
 * The still of AFK-14973: Send for review on an artefact holding a diagram,
 * read and ready to send, at desk. The artefact is
 * `artefact-review-seed.ts`'s. The title stays *Send for review* from first
 * draw, the description names the version once read, *Create link* is the
 * dialog's one filled press, and the footer opens with a ghost *Done* and
 * ends with an outline *Print for review*.
 */
import { expect, test } from "@playwright/test";
import { REVIEW_ARTEFACT, REVIEW_PRODUCT } from "./artefact-review-seed";

test("Send for review on an artefact holding a diagram, read and ready to send, at desk", async ({ page }, testInfo) => {
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: { name: string; slug: string }[] };
  const product = products.find((p) => p.name === REVIEW_PRODUCT);
  expect(product).toBeTruthy();

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/p/${product!.slug}/docs`);
  await page.getByRole("button", { name: new RegExp(REVIEW_ARTEFACT) }).click();
  await expect(page.locator(".mermaid-diagram svg")).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Send for review" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Send for review" })).toBeVisible();
  await expect(dialog.getByText(/Anyone with the link reads version 1, the newest,/)).toBeVisible({ timeout: 30_000 });
  await expect(dialog.getByText("None.")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Create link" })).not.toHaveAttribute("aria-disabled", "true");
  const footer = dialog.locator('[data-slot="dialog-footer"] button');
  await expect(footer).toHaveText(["Done", "Print for review"]);
  await testInfo.attach("still", { body: await page.screenshot(), contentType: "image/png" });
});
