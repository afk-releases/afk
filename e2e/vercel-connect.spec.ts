/**
 * afk connects to Vercel as an integration, never as a person (AFK-6275),
 * on a server whose Vercel is the tier's stand-in (`AFK_TIER=1` in
 * e2e/serve.sh, team acme with project acme-web from e2e/seed.mts). The
 * stand-in's install goes straight to afk's callback. An Admin of every
 * scope registers afk's integration on All clients › Settings › Apps and
 * integrations, connects client acme's team from acme's Connections
 * (+ Connection › Vercel, AFK-9817), reads the connected line, sees the
 * connection's row and the card's team, and the same link opened again is
 * refused as used, with nothing new kept.
 */
import { expect, test } from "@playwright/test";

test("an Admin connects a client's Vercel team through afk's integration", async ({ page, context, request }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.setViewportSize({ width: 1280, height: 1000 });

  await test.step("1. Register afk's integration on All clients › Settings", async () => {
    await page.goto("/settings#apps-and-integrations");
    const card = page.locator("section#apps-and-integrations");
    // A retry runs on the same board, where the first try may have registered it already: Add on Vercel writes over it.
    await expect(card.getByText("No Vercel integration yet").or(card.getByRole("link", { name: /afk-e2e/ }))).toBeVisible();
    if (await card.getByText("No Vercel integration yet").isVisible()) await card.getByRole("button", { name: "Add on Vercel" }).click();
    else return;
    const dialog = page.getByRole("dialog", { name: "Add afk's Vercel integration" });
    await expect(dialog.getByText(/\/api\/vercel\/callback$/)).toBeVisible();
    await dialog.getByRole("button", { name: "Copy Redirect URL" }).click();
    await expect(dialog.getByRole("button", { name: "Copied Redirect URL" })).toHaveText("Copied");
    await dialog.getByRole("textbox", { name: "URL slug" }).fill("afk-e2e");
    await dialog.getByRole("textbox", { name: "Client ID" }).fill("oac_e2e");
    await dialog.getByLabel("Client secret").fill("e2e-not-a-secret");
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog).toBeHidden();
    await expect(card.getByRole("link", { name: /afk-e2e/ })).toHaveAttribute("href", "https://vercel.com/integrations/afk-e2e");
    await expect(card.getByText("No Vercel team has installed it yet. A client's Settings connects one.")).toBeVisible();
    // The client id and secret are kept and never shown.
    await expect(card.getByText("oac_e2e")).toHaveCount(0);
  });

  // Made once: a retry on the same board finds it.
  const made = await request.post("/api/clients", { data: { name: "acme" } });
  type Client = { id: string; name: string; slug?: string | null };
  const acme =
    made.status() === 201
      ? ((await made.json()) as { client: Client }).client
      : ((await (await request.get("/api/clients")).json()) as { clients: Client[] }).clients.find((c) => c.name === "acme")!;
  expect(acme).toBeTruthy();
  let installUrl = "";

  await test.step("2. + Connection › Vercel › afk's Vercel integration on acme's Connections", async () => {
    await page.goto(`/c/${acme.slug ?? acme.id}/settings#connections`);
    await page.locator("section#connections").getByRole("button", { name: "+ Connection" }).click();
    const dialog = page.getByRole("dialog", { name: "Add a connection for acme" });
    await dialog.getByRole("radio", { name: "Vercel" }).click();
    const opened = context.waitForEvent("page");
    await dialog.getByRole("button", { name: /Install afk’s Vercel integration/ }).click();
    const tab = await opened;
    // The tab opens blank, and goes to the install page once afk has issued the state: here, straight to the callback.
    await tab.waitForURL(/\/api\/vercel\/callback\?/);
    installUrl = tab.url();
    await expect(tab.locator("body")).toHaveText("afk connected Vercel team acme for acme. Go back to afk, where it shows in Settings › Connections.");
    await tab.close();
  });

  await test.step("3. acme's Connections lists the team, Delivery secrets shows no Vercel, and the card lists team acme", async () => {
    await page.bringToFront();
    await page.reload();
    const connections = page.locator("section#connections");
    await expect(connections.getByText("acme on Vercel")).toBeVisible();
    await expect(connections.getByText(/afk-e2e, an integration · nothing to renew/)).toBeVisible();
    await expect(page.getByText("vercel-acme", { exact: true })).toHaveCount(0);
    await page.goto("/settings#apps-and-integrations");
    const card = page.locator("section#apps-and-integrations");
    // The team's row: its slug, then the client it serves (both acme here), with its project count at the right.
    const row = card.locator("div", { has: page.getByText("1 project", { exact: true }) }).last();
    await expect(row.getByText("acme", { exact: true })).toHaveCount(2);
    await expect(row.getByText("1 project", { exact: true })).toBeVisible();
  });

  await test.step("4. The same link opened again is refused as used, and nothing new is kept", async () => {
    const again = await request.get(installUrl);
    expect(again.status()).toBe(400);
    expect(await again.text()).toBe("This link didn't come from Connect Vercel in afk, it has been used, or it is more than an hour old. Start again from afk.\n");
    const listed = (await (await request.get(`/api/clients/${acme.id}/connections`)).json()) as { connections: { tool: string; reach: string }[] };
    expect(listed.connections.filter((c) => c.tool === "vercel").map((c) => c.reach)).toEqual(["acme"]);
  });
});
