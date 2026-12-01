/**
 * The still of AFK-8557: on a hub's Settings › Model accounts, a
 * subscription with no holder that no pool holds shows no warning, since no
 * work can go to it whoever holds it, and its row still reads "In no pool
 * yet"; one with no holder that All clients' pool holds keeps "Nobody holds
 * this subscription yet…". The e2e board is no hub, and at boot its one
 * person holds every subscription nobody holds (`holdMacSubscriptions`), so
 * the page's reads are answered: `/api/accounts` with the two accounts added
 * to the board's own, and `/api/people?scope=all` as a hub's. What the server
 * answers for each account is held by `accounts.test.ts` and
 * `pool-read.test.ts`; how the line reads it, by `AccountHolder.test.tsx`.
 */
import { expect, test, type Route } from "@playwright/test";
import type { AccountWithClients } from "../src/lib/domain/clients";

// Named apart from the seeded Default on a copy of the tier (`seed-tier.mts`), so a drive there finds one row of each.
const UNPOOLED = "Unheld default";
const POOLED = "Unheld pooled subscription";
const WARNING = "Nobody holds this subscription yet, so work on it can't start. Name a holder.";

/** The page's own read, fetched whole: a conditional request's 304 has no body to add to. */
async function fetchWhole(route: Route) {
  const { "if-none-match": _etag, "if-modified-since": _since, ...headers } = route.request().headers();
  return await route.fetch({ headers });
}

test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

test("A subscription with no holder warns only where a pool holds it", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 1100 });

  await test.step("1. A hub whose unheld default sits in no pool and whose All clients' pool holds a subscription, neither held", async () => {
    await page.route(/\/api\/accounts$/, async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const res = await fetchWhole(route);
      const body = (await res.json()) as { accounts: AccountWithClients[] };
      const like = body.accounts[0];
      const subscription = (id: string, name: string, isDefault: boolean): AccountWithClients => ({
        ...like,
        id,
        name,
        provider: "subscription",
        providerSettings: {} as AccountWithClients["providerSettings"],
        modelMap: {},
        holder: null,
        isDefault,
        clients: [],
        products: [],
        inheriting: [],
        providerStop: null,
        usageLimit: null,
        credentialUnreadable: null,
        tokenRefusedAt: null,
      });
      await route.fulfill({ response: res, json: { ...body, accounts: [subscription("still-default", UNPOOLED, false), subscription("still-pooled", POOLED, true), ...body.accounts] } });
    });
    await page.route(/\/api\/people\?scope=all$/, async (route) => {
      const res = await fetchWhole(route);
      await route.fulfill({ response: res, json: { ...(await res.json()), hub: true } });
    });
    await page.goto("/settings#model-accounts");
  });

  const accounts = page.locator("#model-accounts");
  const row = (name: string) => accounts.locator("div").filter({ has: page.getByRole("button", { name: `More for ${name}`, exact: true }) }).filter({ hasText: /In (no pool yet|the pools? of)/ }).last();

  await test.step("2. Only the pooled one warns, and the unheld default still reads In no pool yet", async () => {
    await expect(row(POOLED).getByText(WARNING)).toBeVisible({ timeout: 30_000 });
    await expect(row(POOLED).getByText("In the pool of")).toBeVisible();
    await expect(row(UNPOOLED).getByText("In no pool yet")).toBeVisible();
    await expect(row(UNPOOLED).getByText(/Nobody holds/)).toHaveCount(0);
    await testInfo.attach("holder-in-no-pool", { body: await page.screenshot(), contentType: "image/png" });
  });

  await test.step("3. Change holder… stays in the unheld default's ⋯ menu", async () => {
    await accounts.getByRole("button", { name: `More for ${UNPOOLED}`, exact: true }).click();
    await expect(page.getByRole("menuitem", { name: "Change holder…" })).toBeVisible();
    await page.keyboard.press("Escape");
  });
});
