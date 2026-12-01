/**
 * The still of AFK-5156: Settings' Cells card with a cell paused since it
 * joined two days earlier and a Do rested on it, so each moment reads with
 * its date rather than a bare time. `/api/cells` is answered with that cell,
 * as AFK-3927's proof answered it, since a copy's driver can't read the route.
 */
import { expect, test } from "@playwright/test";

test("Settings' Cells card with a cell paused two days ago", async ({ page }, testInfo) => {
  const now = new Date();
  const at = (h: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - 2, h, 0).toISOString();
  const cell = {
    id: "cell-1",
    kind: "hosted",
    name: "Fixture cell",
    provider: "Azure AKS",
    cluster: "fixture · UK South",
    poolType: null,
    sessionBudget: 2,
    chartVersion: "0.1.67",
    agentVersion: "0.1.67",
    architectures: [],
    environments: null,
    pause: { strength: "turn", at: at(8), by: null, sinceJoin: true },
    joinedAt: at(8),
    lastSeenAt: now.toISOString(),
    forgottenAt: null,
    state: "connected",
    shares: [],
    running: ["AFK-5156"],
    waiting: [],
    rested: [{ ref: "AFK-5156", at: at(9) }],
    clients: [],
    sessionsRunning: 0,
    current: true,
    refused: null,
    fenceShort: [],
    gatewayBehind: null,
    clusterLine: null,
  };
  await page.route("**/api/cells", (route) =>
    route.request().method() === "GET" ? route.fulfill({ json: { hub: true, chart: null, cells: [cell], fullCopies: [] } }) : route.fallback(),
  );
  await page.goto("/settings#cells");
  const card = page.locator("#cells");
  await expect(card.getByText(/Paused since it joined at \d{1,2} \w{3}(?: \d{4})?, \d\d:\d\d/).first()).toBeVisible({ timeout: 30_000 });
  await expect(card.getByText(/rested at \d{1,2} \w{3}(?: \d{4})?, \d\d:\d\d/).first()).toBeVisible();
  await card.scrollIntoViewIfNeeded();
  await testInfo.attach("paused-cell-dates", { body: await card.screenshot(), contentType: "image/png" });
});
