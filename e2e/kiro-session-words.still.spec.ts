/**
 * The still of AFK-8599: on a board whose All clients' pool holds only a
 * Kiro seat, the session panel of an exploration that ended before it
 * started names Kiro, and its model picker reads the catalogue's unset
 * words; beside it, the seat's Check names the one job an alias the map
 * leaves out runs, with "runs". The seed (`e2e/seed.mts`) makes the seat,
 * "Open seat", with no map, and the exploration on "Kiro work". The test
 * puts the seat alone in All clients' pool for the panel and gives the pool
 * back before the Check, which reads the seat whatever the pool holds, so a
 * step that fails later can't leave the pool for the stills after it.
 */
import { expect, test, type Page } from "@playwright/test";

const SEAT = "Open seat";

type Pool = { members: { accountId: string; stopAt: number | null }[]; usable: { accountId: string; name: string }[] };

async function setAllPool(page: Page, members: { accountId: string; stopAt?: number | null }[]) {
  const res = await page.request.put("/api/pools?scope=all", { data: { members: members.map((m) => (m.stopAt == null ? { accountId: m.accountId } : m)) } });
  expect(res.ok(), await res.text()).toBe(true);
}

test("A Kiro session's panel names Kiro, and Check's line agrees with one job", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 900, height: 900 });
  const before = (await (await page.request.get("/api/pools?scope=all")).json()) as Pool;
  const seat = before.usable.find((a) => a.name === SEAT);
  expect(seat, "the seed's Open seat").toBeTruthy();
  let panel: Buffer = Buffer.alloc(0);
  await setAllPool(page, [{ accountId: seat!.accountId }]);
  try {
    await test.step("1. The exploration that ended before it started", async () => {
      const { products } = (await (await page.request.get("/api/products")).json()) as { products: { id: string; name: string }[] };
      const product = products.find((p) => p.name === "Kiro work")!;
      const { sessions } = (await (await page.request.get(`/api/explorations?product=${product.id}`)).json()) as { sessions: { id: string; title: string }[] };
      const session = sessions.find((s) => s.title === "Kiro exploration never started");
      expect(session, "the seed's exploration that never started").toBeTruthy();
      await page.goto(`/sessions/${session!.id}`);
      await expect(page.getByText("Kiro no longer has this conversation")).toBeVisible();
      await expect(page.getByText(/^Default( \(\w+\))?$/).first()).toBeVisible();
      await expect(page.getByText(/Claude Code/)).toHaveCount(0);
      panel = await page.screenshot();
      await testInfo.attach("kiro-session-panel", { body: panel, contentType: "image/png" });
    });
  } finally {
    await setAllPool(page, before.members);
  }

  let check: Buffer = Buffer.alloc(0);
  await test.step("2. The seat's Check, with an alias the map leaves out that one job runs", async () => {
    await page.goto("/settings#model-accounts");
    await page.locator("#model-accounts").getByRole("button", { name: `More for ${SEAT}` }).click();
    await page.getByRole("menuitem", { name: "Check" }).click();
    const dialog = page.getByRole("dialog", { name: `Check · ${SEAT}` });
    await expect(dialog.getByText(/isn't in the map, so [^,]+ runs the seat's newest/).first()).toBeVisible({ timeout: 30_000 });
    check = await page.screenshot();
    await testInfo.attach("kiro-check-runs", { body: check, contentType: "image/png" });
  });

  await test.step("3. The two side by side: the todo's still", async () => {
    await page.setViewportSize({ width: 1800, height: 900 });
    const src = (b: Buffer) => `data:image/png;base64,${b.toString("base64")}`;
    await page.setContent(`<body style="margin:0;display:flex;gap:0"><img src="${src(panel)}" width="900"><img src="${src(check)}" width="900"></body>`);
    await testInfo.attach("kiro-session-words", { body: await page.screenshot(), contentType: "image/png" });
  });
});
