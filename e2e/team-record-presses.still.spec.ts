/**
 * The still of AFK-15002: a team's page at desk, two people named, one of
 * them holding a Guest seat, and more notes than one page shows, so each row
 * of Their people draws its press as a link and How they work draws Show
 * older as an outline press. The board's Payments platform is found by its
 * Team in the Inbox, and the page's read of it is answered here with the
 * seat, the notes and an Admin's presses, as the board's own person holds
 * no Admin role at its client; the names are a neutral fixture's.
 */
import { expect, test } from "@playwright/test";
import { TEAM_NOTES_SHOWN, type TeamPayload } from "../src/lib/domain/teams";

// Their handlers fetch, so they come off before the page closes (AFK-4988).
test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

test("A team's page draws its row presses as links and Show older as an outline press", async ({ page }, testInfo) => {
  const read = (await (await page.request.get("/api/inbox")).json()) as { items: { key: string; kind: string; title: string }[] };
  const item = read.items.find((i) => i.kind === "team" && i.title === "Payments platform");
  expect(item).toBeTruthy();
  const id = item!.key.replace(/^team:/, "");
  const real = (await (await page.request.get(`/api/teams/${encodeURIComponent(id)}`)).json()) as TeamPayload;
  const day = 86_400_000;
  const notes = Array.from({ length: TEAM_NOTES_SHOWN }, (_, k) => ({
    id: `e2e0note15002${k}`,
    text: `Note ${k + 6}: answers about refunds go through Hannah first.`,
    by: null,
    at: new Date(Date.now() - (TEAM_NOTES_SHOWN - k) * day).toISOString(),
  }));
  const payload: TeamPayload = {
    ...real,
    steers: true,
    admin: true,
    edits: true,
    team: {
      ...real.team,
      people: [{ name: "Dev Patel", role: "Tech lead" }, { name: "Hannah Webb", role: "Product owner" }],
      seats: [{ name: "Hannah Webb", rowName: "Hannah Webb", personId: "e2e0hannah", pendingId: null, asHolder: false }],
      notes,
      notesOlder: 5,
    },
  };
  await page.route(`**/api/teams/${encodeURIComponent(id)}`, (route) => route.fulfill({ json: payload }));

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/c/${real.client.slug}/teams/${encodeURIComponent(id)}`);
  await expect(page.getByRole("button", { name: "Take the seat back" })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("button", { name: "Give a Guest seat…" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Show older (5)" })).toBeVisible();
  await testInfo.attach("team-record-presses", { body: await page.screenshot({ fullPage: true }), contentType: "image/png" });
});
