/**
 * The still of AFK-9602: Settings' Apps and integrations card (AFK-9812) on a
 * hub that leases a proof's steps, with the fixture writer App's row in its
 * no-App state, below the reader App's. This board has no staging place, so the section's
 * read is answered here as a hub with one answers it before any App is made,
 * and the card's own read as it answers once the landing App is made. The
 * names are a neutral fixture's.
 */
import { expect, test } from "@playwright/test";

test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

test("the fixture writer App's section, no App yet, below the reader App's", async ({ page }, testInfo) => {
  await page.route(/\/api\/git-of-record(\?.*)?$/, (route) =>
    route.fulfill({
      json: {
        app: { name: "afk-fixture", slug: "afk-fixture", htmlUrl: "https://github.com/apps/afk-fixture" },
        installUrl: "https://github.com/apps/afk-fixture/installations/new",
        owners: [],
        repos: [],
        published: [],
        error: null,
        readAt: new Date().toISOString(),
      },
    }),
  );
  await page.route(/\/api\/git-of-record\/github-reader(\?.*)?$/, (route) => route.fulfill({ json: { app: null } }));
  await page.route(/\/api\/git-of-record\/github-fixture-writer(\?.*)?$/, (route) => route.fulfill({ json: { leases: true, app: null } }));
  await page.goto("/settings#apps-and-integrations");
  const card = page.locator("#apps-and-integrations");
  await expect(card.getByText("No reader App yet")).toBeVisible({ timeout: 30_000 });
  await expect(card.getByText("No fixture writer App yet")).toBeVisible();
  await expect(card.getByText(/holds fixtures alone and is no client/)).toBeVisible();
  await card.getByRole("button", { name: "Create…" }).click();
  await expect(page.getByRole("dialog").getByText("GitHub organization")).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  await card.scrollIntoViewIfNeeded();
  await testInfo.attach("fixture-writer-no-app", { body: await card.screenshot(), contentType: "image/png" });
});
