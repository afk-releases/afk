/**
 * The still of AFK-14975: a client's Teams page at desk, one team held by
 * someone, drawn with their avatar, and one held by nobody yet, every cell
 * at the row's one size and a next conversation two days past read with its
 * day. The board's one person holds no role at a client that could hold a
 * team, so the page's read of the client's teams is answered here, for
 * the board's own Journeys client; the names are a neutral fixture's.
 */
import { expect, test } from "@playwright/test";
import type { Team, TeamsPayload } from "../src/lib/domain/teams";

// Their handlers fetch, so they come off before the page closes (AFK-4988).
test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

test("A client's Teams page draws a holder with an avatar and nobody yet in one size", async ({ page }, testInfo) => {
  const { clients } = (await (await page.request.get("/api/clients")).json()) as { clients: { id: string; slug: string; name: string }[] };
  const client = clients.find((c) => c.name === "Journeys client");
  expect(client).toBeTruthy();
  const past = new Date(Date.now() - 2 * 86_400_000);
  past.setHours(10, 0, 0, 0);
  const team = (over: Partial<Team>): Team => ({ id: "", clientId: client!.id, name: "", people: [], holder: null, products: [], nextConversationAt: null, createdAt: past.toISOString(), ...over });
  const payload: TeamsPayload = {
    client: { id: client!.id, slug: client!.slug, name: client!.name },
    teams: [
      team({ id: "e2e0team14975a", name: "Payments platform", holder: { id: "e2e0jo", name: "Jo Bell" }, people: [{ name: "Dev Patel", role: "Tech lead" }, { name: "Hannah Webb", role: "Product owner" }], nextConversationAt: past.toISOString() }),
      team({ id: "e2e0team14975b", name: "Identity and access" }),
    ],
    apart: false,
    steers: true,
    admin: true,
  };
  await page.route(`**/api/clients/${client!.id}/teams`, (route) => route.fulfill({ json: payload }));

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/c/${client!.slug}/teams`);
  const table = page.getByRole("table", { name: "Teams" });
  await expect(table.getByRole("link", { name: "Payments platform" })).toBeVisible({ timeout: 30_000 });
  await expect(table.getByText("Nobody yet")).toBeVisible();
  await expect(table.getByText("None yet")).toHaveCount(2);
  await expect(page.getByRole("button", { name: "Add a team…" })).toBeVisible();
  await testInfo.attach("teams-page", { body: await page.screenshot(), contentType: "image/png" });
});
