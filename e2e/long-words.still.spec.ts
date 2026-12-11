/**
 * The still of AFK-10684: four places a phone scrolled sideways on, drawn
 * with the words that pushed them. An epic's page whose creating
 * exploration has a name of 154 characters, at 390 and 320; and at 320, a
 * Still's item in the Inbox, an unmanaged product's *Asked of …* and a
 * design's page, each with a title opening on a 65-character path. The
 * epic, its todo and the design are `long-words-seed.ts`'s; the Still's
 * item and the asked row aren't on this board, so their reads are answered
 * here, as the other stills answer theirs. Each place is read by the
 * accessibility check's own page script (`overflow-320`) and for any box
 * that scrolls sideways, then the five are shot one beside the other.
 */
import { expect, test, type Page } from "@playwright/test";
import { pageScript } from "../src/lib/a11y-check";
import { LONG_PATH, LONG_PRODUCT, LONG_SESSION, LONG_TEAM, LONG_TITLE } from "./long-words-seed";

// Their handlers fetch, so they come off before the page closes (AFK-4988).
test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

type Product = { id: string; slug: string; name: string; clientId: string };

/** What the accessibility check's overflow read names, and every box that scrolls sideways. */
async function sideways(page: Page): Promise<string[]> {
  const read = JSON.parse(await page.evaluate(pageScript({ axe: false, targets: false, overflow: true }))) as { violations: { id: string; nodes: string[] }[] };
  const named = read.violations.filter((v) => v.id === "overflow-320").flatMap((v) => v.nodes);
  const scrollers = await page.evaluate(() =>
    [...document.querySelectorAll("*")]
      .filter((el) => /auto|scroll/.test(getComputedStyle(el).overflowX) && el.scrollWidth > el.clientWidth + 1)
      .map((el) => `${el.tagName.toLowerCase()} scrolls ${el.scrollWidth} in ${el.clientWidth}`),
  );
  return [...named, ...scrollers];
}

const ago = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

test("An epic's byline, a Still's heading, an asked row and a design's On line stay inside a phone's screen", async ({ page }, testInfo) => {
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: Product[] };
  const product = products.find((p) => p.name === LONG_PRODUCT)!;
  const team = products.find((p) => p.name === LONG_TEAM)!;
  expect(product && team).toBeTruthy();
  const listed = (await (await page.request.get(`/api/products/${product.id}/todos`)).json()) as { todos: { id: string; ref: string; title: string }[]; epics: { ref: string }[] };
  const todo = listed.todos.find((t) => t.title === LONG_TITLE)!;
  const epic = listed.epics[0];
  const { designs } = (await (await page.request.get(`/api/designs?todo=${encodeURIComponent(todo.ref)}`)).json()) as { designs: { id: string }[] };
  expect(designs).toHaveLength(1);

  const shots: Buffer[] = [];

  // 1-2. The epic's page, its byline cut at 15rem and starting with a capital.
  for (const [width, height] of [[390, 844], [320, 640]] as const) {
    await page.setViewportSize({ width, height });
    await page.goto(`/todos/${encodeURIComponent(epic.ref)}`);
    const byline = page.locator("p", { hasText: /^created by/i }).first();
    await expect(byline).toBeVisible({ timeout: 30_000 });
    const name = byline.locator(`[title*="${LONG_SESSION.slice(0, 40)}"]`).first();
    await expect(name).toBeVisible();
    expect((await name.boundingBox())!.width).toBeLessThanOrEqual(241);
    expect(await byline.evaluate((el) => getComputedStyle(el, "::first-letter").textTransform)).toBe("uppercase");
    expect(await sideways(page)).toEqual([]);
    // As far right as the page and its scrollers go, leaving a box that only clips, such as a truncated name, alone.
    await page.evaluate(() => {
      for (const el of [document.scrollingElement!, ...document.querySelectorAll("*")]) if (el === document.scrollingElement || /auto|scroll/.test(getComputedStyle(el).overflowX)) el.scrollLeft = el.scrollWidth;
    });
    shots.push(await page.screenshot());
  }

  await page.setViewportSize({ width: 320, height: 640 });

  // 3. A Still's item in the Inbox, its todo's title opening on the path.
  const stillId = "e2e0still10684";
  const item = {
    key: `still:${stillId}`,
    kind: "still",
    ref: todo.ref,
    title: LONG_TITLE,
    product: { id: product.id, name: product.name },
    client: null,
    from: { lead: `${product.name} still`, trail: null },
    subject: LONG_TITLE,
    snippet: `Taken after ${todo.ref} landed`,
    count: 1,
    at: ago(12),
    due: null,
    unblocks: [],
    behind: 0,
    unread: true,
    settled: null,
    tab: "you",
    why: "Waiting on you · you own it",
    still: { id: stillId, todoRef: todo.ref, line: "the forwarder's refusal, at a phone" },
  };
  const image = shots[1];
  await page.route(/\/api\/inbox(\?.*)?$/, async (route) => {
    // Asked whole, never as a 304 the tab's copy would answer.
    const { "if-none-match": _, ...headers } = route.request().headers();
    const read = (await (await route.fetch({ headers })).json()) as { items: unknown[] };
    await route.fulfill({ json: { ...read, items: [item, ...read.items] } });
  });
  await page.route(new RegExp(`/api/products/${product.id}/stills/${stillId}/image`), (route) => route.fulfill({ body: image, contentType: "image/png" }));
  await page.route(new RegExp(`/api/products/${product.id}/stills/${stillId}$`), (route) =>
    route.fulfill({
      json: {
        id: stillId,
        productName: product.name,
        todoRef: todo.ref,
        todoTitle: LONG_TITLE,
        line: item.still.line,
        sha: "1234567890abcdef1234567890abcdef12345678",
        takenAt: ago(12),
        image: `/api/products/${product.id}/stills/${stillId}/image`,
        answered: null,
        redirectTo: "do",
      },
    }),
  );
  await page.goto(`/inbox?item=${encodeURIComponent(item.key)}`);
  await expect(page.getByRole("heading", { name: LONG_TITLE })).toBeVisible({ timeout: 30_000 });
  expect(await sideways(page)).toEqual([]);
  shots.push(await page.screenshot());

  // 4. The unmanaged product's Overview at Asked of …, one row's title opening on the path.
  await page.route(new RegExp(`/api/products/${team.id}/asked$`), async (route) => {
    const read = (await (await route.fetch()).json()) as Record<string, unknown>;
    const row = { id: "e2e0asked10684", ref: "LWT-1", title: LONG_TITLE, key: "OPS-41", url: null, restricted: false, raw: "To Do", filedAt: ago(3 * 1440), silence: null, neededBy: [], filedBy: null };
    await route.fulfill({ json: { ...read, asked: [row] } });
  });
  await page.goto(`/p/${team.slug}#asked`);
  const asked = page.getByRole("list", { name: `Asked of ${LONG_TEAM}'s team` });
  await expect(asked.getByRole("link", { name: LONG_TITLE })).toBeVisible({ timeout: 30_000 });
  await asked.scrollIntoViewIfNeeded();
  expect(await sideways(page)).toEqual([]);
  shots.push(await page.screenshot());

  // 5. The design's page, its On line naming the todo.
  await page.goto(`/designs/${designs[0].id}`);
  const on = page.getByText(/^On\s/).first();
  await expect(on).toContainText(LONG_PATH, { timeout: 30_000 });
  expect(await sideways(page)).toEqual([]);
  shots.push(await page.screenshot());

  // The five, one beside the other.
  const src = (b: Buffer) => `data:image/png;base64,${b.toString("base64")}`;
  await page.setViewportSize({ width: 390 + 4 * 320 + 4 * 16, height: 844 });
  await page.setContent(
    `<body style="margin:0;display:flex;align-items:flex-start;gap:16px;background:#888">${shots.map((s, i) => `<img src="${src(s)}" width="${i === 0 ? 390 : 320}">`).join("")}</body>`,
  );
  await page.waitForFunction(() => [...document.images].every((i) => i.complete));
  await testInfo.attach("long-words", { body: await page.screenshot(), contentType: "image/png" });
});
