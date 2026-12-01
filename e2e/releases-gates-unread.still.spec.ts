/**
 * The still of AFK-6197, as AFK-12340 draws it: Releases on a phone, the
 * release in motion open in place while its read of places has failed. Its
 * setup is `releases-board.ts`'s product, with the read of places answered
 * as the door cuts it, a 504 in plain text, so the open release's gates say
 * they couldn't be read and offer Try again under their heading.
 */
import { expect, test } from "@playwright/test";
import { todosOf, versionsPayload } from "./releases-board";

// Its handlers fetch, so they come off before the page closes (AFK-4988).
test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

test("An open release on a phone says its gates couldn't be read, with Try again, when the read of places fails", async ({ page }, testInfo) => {
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: { id: string; slug: string }[] };
  const product = products[0];
  expect(product).toBeTruthy();
  await page.route(/\/api\/products\/[^/]+\/releases(\?.*)?$/, async (route) => {
    const q = new URL(route.request().url()).searchParams;
    if (q.get("todos")) return route.fulfill({ json: todosOf(q.get("todos")!) });
    if (q.get("versions")) return route.fulfill({ json: versionsPayload(product.id) });
    return route.fulfill({ status: 504, contentType: "text/plain", body: "upstream request timeout" });
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/p/${product.slug}/releases`);
  const gates = page.getByRole("region", { name: "Gates for production" });
  await expect(gates.getByText(/^The gates couldn.t be read\. afk answered 504: upstream request timeout/)).toBeVisible({ timeout: 30_000 });
  await expect(gates.getByRole("button", { name: "Try again" })).toBeVisible();
  await gates.scrollIntoViewIfNeeded();
  await testInfo.attach("releases-gates-unread", { body: await page.screenshot(), contentType: "image/png" });
});
