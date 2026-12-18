/**
 * The Inbox's desk tab row fits its list column (AFK-14437). At 1024 with
 * the sidebar open and an item open, the pane keeps its 481px and the list
 * column sits at its floor, about 288px, which "Yours · 245 | Unclaimed · 0
 * | Others' · 0 | History" outgrows: the row takes a second line between
 * tabs, so every tab shows inside the column, and no tab sits on the
 * picked one's underline. At 1440 the row is one line, as before. The
 * items are a neutral fixture's, answered in place of the board's.
 */
import { expect, test, type Page } from "@playwright/test";

test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

const ago = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

/** A Stuck session item of yours, the nth. */
const item = (n: number) => ({
  key: `stuck:e2e0tabs${String(n).padStart(4, "0")}`,
  kind: "stuck",
  ref: `JRN-${n}`,
  title: `Fixture item ${n}`,
  product: { id: "e2e0product01", name: "Fixture", slug: "fixture" },
  from: { lead: `JRN-${n}`, trail: "Fixture Do" },
  subject: "Parked, nothing will wake it",
  snippet: "Waiting.",
  count: 1,
  at: ago(n),
  due: null,
  unblocks: [],
  behind: 0,
  unread: false,
  settled: null,
  tab: "you",
  place: "yours",
  why: `Waiting on you · you own JRN-${n}`,
  stuck: { why: "parked", sessionId: `e2e0tabs${n}`, todoId: `e2e0tabs${n}`, live: false, href: null, lastSaid: "Waiting.", line: null },
});
const items = Array.from({ length: 245 }, (_, i) => item(i + 1));

async function inbox(page: Page) {
  // The column at its floor, whatever width a drag stored (AFK-4643).
  await page.addInitScript(() => localStorage.removeItem("afk.inboxListWidth"));
  await page.route(/\/api\/inbox(\?.*)?$/, async (route) => {
    // Asked whole, never as a 304 the tab's copy would answer.
    const { "if-none-match": _, ...headers } = route.request().headers();
    const read = await (await route.fetch({ headers })).json();
    await route.fulfill({ json: { ...read, items } });
  });
}

type Box = { x: number; y: number; width: number; height: number };

async function tabRow(page: Page) {
  await page.goto(`/inbox?item=${encodeURIComponent(items[0].key)}`);
  const column = page.getByRole("region", { name: "Inbox items" });
  const list = column.getByRole("tablist", { name: "Inbox" });
  await expect(list.getByRole("tab", { name: /^Yours · 245/ })).toBeVisible({ timeout: 30_000 });
  const tabs = await list.getByRole("tab").all();
  expect(tabs).toHaveLength(4);
  const boxes = (await Promise.all(tabs.map((t) => t.boundingBox()))) as Box[];
  const picked = await list.getByRole("tab", { selected: true }).boundingBox();
  return { column: (await column.boundingBox())!, list: (await list.boundingBox())!, boxes, picked: picked! };
}

/** Whether a box meets the picked tab's underline, a 2px line 3px to 5px below its box. */
function onUnderline(b: Box, picked: Box): boolean {
  const top = picked.y + picked.height + 3;
  const bottom = picked.y + picked.height + 5;
  return b.x < picked.x + picked.width && b.x + b.width > picked.x && b.y < bottom && b.y + b.height > top;
}

/** The tabs by line, top to bottom, each line's left to right. */
function linesOf(boxes: Box[]): Box[][] {
  const lines = new Map<number, Box[]>();
  for (const b of boxes) lines.set(Math.round(b.y), [...(lines.get(Math.round(b.y)) ?? []), b]);
  return [...lines.values()];
}

test("At 1024 with the sidebar and an item open, every Inbox tab shows inside the list column", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await inbox(page);
  const { column, list, boxes, picked } = await tabRow(page);
  // Inside the column, and inside the row's own box, above the border under it.
  expect(boxes.filter((b) => b.x < column.x || b.x + b.width > column.x + column.width + 0.5)).toEqual([]);
  expect(boxes.filter((b) => b.y + b.height > list.y + list.height)).toEqual([]);
  expect(boxes.filter((b) => onUnderline(b, picked))).toEqual([]);
  // Every line starts at the row's left, with tabs of their own width.
  const lines = linesOf(boxes);
  expect(lines.length).toBeGreaterThan(1);
  expect(lines.map((l) => Math.round(l[0].x))).toEqual(lines.map(() => Math.round(boxes[0].x)));
  await page.setViewportSize({ width: 1440, height: 900 });
  const wide = (await Promise.all((await page.getByRole("tablist", { name: "Inbox" }).getByRole("tab").all()).map((t) => t.boundingBox()))) as Box[];
  expect(boxes.map((b) => Math.round(b.width))).toEqual(wide.map((b) => Math.round(b.width)));
});

test("At 1440 the Inbox's tab row stays one line at its height", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await inbox(page);
  const { list, boxes } = await tabRow(page);
  expect(new Set(boxes.map((b) => Math.round(b.y))).size).toBe(1);
  expect(Math.round(list.height)).toBe(32);
});
