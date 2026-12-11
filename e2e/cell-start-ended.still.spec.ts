/**
 * The still of AFK-4627: the Inbox's cell-start alert, raised by two starts
 * whose runners said hello and whose sessions then ended before their first
 * turn. This board starts its sessions on the Mac's own cell, never through
 * `dispatchToCell`, so the alert is raised here by afk's own start watch, fed
 * as `dispatchToCell` feeds it, and the Inbox is answered with the item the
 * watch makes, beside this board's own. The cell's name is a neutral fixture's.
 */
import { expect, test } from "@playwright/test";
import { cellStartAlerts, resetStartWatchForTests, startAsked, startHelloed, watchCellStarts, watchFirstTurn } from "../src/lib/cells/start-watch";

/** Two starts in one cell whose sessions end after their hello and before their first turn, as their links say. */
async function twoEnded(now: number) {
  resetStartWatchForTests(now - 3 * 60 * 60_000);
  for (const [session, ago] of [["e2e0start01", 9], ["e2e0start02", 4]] as const) {
    startAsked("e2e0cell01", "acme", session, now - ago * 60_000);
    startHelloed(session, now - (ago - 1) * 60_000);
    await watchFirstTurn("e2e0cell01", "acme", session, { firstTurn: new Promise(() => {}), over: Promise.resolve({ closed: false }) });
  }
  watchCellStarts([{ id: "e2e0cell01", name: "acme", pause: null }], now);
  const [item] = cellStartAlerts(now);
  return item;
}

// The handler fetches through the page, so it is taken off before the page closes: one left on runs after the test, and fails the run outside any test (AFK-4988).
test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

test("A cell's start alert raised by two sessions that ended before their first turn", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const item = await twoEnded(Date.now());
  expect(item.alert!.body[0]).toBe("Two starts failed there in the last 30 minutes: in each, the runner said hello but the session ended before a first turn.");
  await page.route(/\/api\/inbox(\?.*)?$/, async (route) => {
    // Asked whole, never as a 304 the tab's copy would answer, since that copy holds the item too.
    const { "if-none-match": _, ...headers } = route.request().headers();
    const inbox = (await (await route.fetch({ headers })).json()) as { items: unknown[] };
    await route.fulfill({ json: { ...inbox, items: [{ ...item, tab: "you", place: "yours", why: "Waiting on you · only an Admin of All clients can do it", unread: true }, ...inbox.items] } });
  });
  await page.goto(`/inbox?item=${encodeURIComponent(item.key)}`);
  await expect(page.getByText("in each, the runner said hello but the session ended before a first turn").first()).toBeVisible();
  await testInfo.attach("cell-start-ended", { body: await page.screenshot(), contentType: "image/png" });
});
