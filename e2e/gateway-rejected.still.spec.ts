/**
 * The still of AFK-10349: Settings' Cells card with a cell whose gateway
 * serves its newest orders while Envoy rejected a listener of them on one
 * replica, so the card shows the gateway behind, naming the replica, the
 * listener and Envoy's reason with its regex cut out. `/api/cells` is
 * answered with that cell, as AFK-5156's still answered it, since a copy's
 * driver can't read the route and its slim cell's agent reports what its
 * own gateway holds.
 */
import { expect, test } from "@playwright/test";

test("Settings' Cells card with a gateway listener Envoy rejected", async ({ page }, testInfo) => {
  const now = new Date();
  const since = new Date(now.getTime() - 12 * 60_000).toISOString();
  const cell = {
    id: "cell-1",
    kind: "hosted",
    name: "Fixture cell",
    provider: "Azure AKS",
    cluster: "fixture · UK South",
    poolType: null,
    sessionBudget: 2,
    chartVersion: "0.2.300",
    agentVersion: "0.2.300",
    architectures: [],
    environments: null,
    pause: null,
    joinedAt: new Date(now.getTime() - 86_400_000).toISOString(),
    lastSeenAt: now.toISOString(),
    forgottenAt: null,
    state: "connected",
    shares: [],
    running: [],
    waiting: [],
    rested: [],
    clients: [],
    sessionsRunning: 0,
    current: true,
    refused: null,
    fenceShort: [],
    gatewayBehind: {
      since,
      error: null,
      rejected: [
        {
          replica: "afk-gateway-6f9c7d5b8-x2k4q",
          listener: "read-api.example.com",
          reason: "a regex's RE2 program size of 611 > max program size of 100 set for the error level threshold. Increase configured max program size if necessary.",
        },
      ],
    },
    gatewayUnsynced: null,
    clusterLine: null,
  };
  await page.route("**/api/cells", (route) =>
    route.request().method() === "GET" ? route.fulfill({ json: { hub: true, chart: null, cells: [cell], fullCopies: [] } }) : route.fallback(),
  );
  await page.goto("/settings#cells");
  const card = page.locator("#cells");
  await expect(card.getByText(/Gateway behind since/).first()).toBeVisible({ timeout: 30_000 });
  await expect(card.getByText("Envoy rejected listener read-api.example.com on afk-gateway-6f9c7d5b8-x2k4q: a regex's RE2 program size of 611", { exact: false })).toBeVisible();
  await card.scrollIntoViewIfNeeded();
  await testInfo.attach("gateway-rejected", { body: await card.screenshot(), contentType: "image/png" });
});
