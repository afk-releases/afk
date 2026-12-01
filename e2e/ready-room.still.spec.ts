/**
 * The still of AFK-4037: Overview's Up next tile while a cell placed by
 * Kubernetes holds new Dos for room, behind the work already in it. The
 * board's own cells admit by afk's arithmetic, so the reading Overview
 * fetches is answered with two Ready todos held in a cell named "Local
 * cell", three of its sessions waiting for room ahead of them.
 */
import { expect, test } from "@playwright/test";

const ROOM = { kind: "room", count: 2, cell: "Local cell", ahead: 3 };

// The handler fetches through the page, so it is taken off before the page closes (AFK-4988).
test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

for (const [name, size] of [
  ["desk", { width: 1440, height: 900 }],
  ["phone", { width: 320, height: 720 }],
] as const) {
  test(`Overview's Up next tile holding new Dos for room in a Kubernetes-placed cell, at ${name} size`, async ({ page }, testInfo) => {
    await page.setViewportSize(size);
    await page.route(/\/api\/overview(\?.*)?$/, async (route) => {
      // Asked whole, never as a 304 the tab's copy would answer.
      const { "if-none-match": _, ...headers } = route.request().headers();
      const read = (await (await route.fetch({ headers })).json()) as { now: { ready: Record<string, unknown> } };
      await route.fulfill({ json: { ...read, now: { ...read.now, ready: { ...read.now.ready, count: 2, upNext: 2, held: [ROOM], next: null } } } });
    });
    await page.goto("/");
    const tile = page.getByText("2 held: waiting for room in Local cell, 3 ahead.");
    await expect(tile).toBeVisible({ timeout: 30_000 });
    // At desk the Now band, with the tile among its neighbours; on a phone the tile alone, scrolled clear of the tab bar.
    const shot = name === "desk" ? page.locator("section[aria-labelledby='h-now']") : page.getByRole("region", { name: "Up next" });
    await shot.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await testInfo.attach(`ready-room-${name}`, { body: await shot.screenshot(), contentType: "image/png" });
  });
}
