/**
 * The still of AFK-5513, as AFK-12340 draws it: Releases at desk width with
 * the release in motion open in place, its todos and its gates, and the
 * next release closed; the same on a phone; and Releases at All clients,
 * with no Built column. Its setup is a product whose releases have reached
 * different places, one refused and one rolled back (`releases-board.ts`):
 * this board delivers nothing, so Releases' reads are answered here with
 * that board's releases.
 */
import { expect, test, type Page } from "@playwright/test";
import { OPENED, across, places, todosOf, versionsPayload } from "./releases-board";

// Its handlers fetch, so they come off before the page closes (AFK-4988).
test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

async function board(page: Page, productId: string) {
  await page.route(/\/api\/products\/[^/]+\/releases(\?.*)?$/, async (route) => {
    const q = new URL(route.request().url()).searchParams;
    if (q.get("todos")) return route.fulfill({ json: todosOf(q.get("todos")!) });
    if (q.get("versions")) return route.fulfill({ json: versionsPayload(productId) });
    return route.fulfill({ json: places(productId) });
  });
  await page.route(/\/api\/releases(\?.*)?$/, (route) => route.fulfill({ json: across() }));
}

test("Releases lists each release, the one in motion open in place with its todos and gates", async ({ page }, testInfo) => {
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: { id: string; slug: string }[] };
  const product = products[0];
  expect(product).toBeTruthy();
  await board(page, product.id);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/p/${product.slug}/releases`);
  const gates = page.getByRole("region", { name: "Gates for production" }).filter({ visible: true });
  await expect(gates.getByText("soak: 1 h 12 min of 2 h")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText("With it, production also takes the 3 todos of afk a3f9e10, which staging ran before it.").filter({ visible: true })).toBeVisible();
  await expect(page.getByText("Activity's Landing column draws cards in the lander's order").filter({ visible: true })).toBeVisible();
  // The next release leads, closed, and no Built column stands.
  await expect(page.getByRole("button", { name: /^Next release/, expanded: false }).filter({ visible: true })).toBeVisible();
  await expect(page.getByText("Built", { exact: true })).toHaveCount(0);
  await testInfo.attach("releases-desk", { body: await page.screenshot(), contentType: "image/png" });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/p/${product.slug}/releases`);
  await expect(page.getByText("Production waits on the gates").filter({ visible: true }).first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText("Staging refused it", { exact: false }).filter({ visible: true }).first()).toBeVisible();
  await testInfo.attach("releases-phone", { body: await page.screenshot(), contentType: "image/png" });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/releases");
  await expect(page.getByText("No releases: none of its delivery targets declares a place").filter({ visible: true }).first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("link", { name: /afk 7c21d4e/ }).filter({ visible: true }).first()).toHaveAttribute("href", `/p/afk/releases?v=${OPENED}`);
  await expect(page.getByText("Built", { exact: true })).toHaveCount(0);
  await testInfo.attach("releases-all-clients", { body: await page.screenshot(), contentType: "image/png" });
});
