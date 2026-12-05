/**
 * The still of AFK-4708: four places, each while its first read is held, at
 * desk width, as one still. The Switcher with text typed before
 * `/api/status` answers, which says Loading… rather than Nothing matches.;
 * Plan's pace button before the pace answers, which reads Loading… rather
 * than No pace yet; a landed todo's journey line before
 * `/journey/released` answers, whose Released step reads Loading… rather
 * than not reached; and an Activity card in Needs you before `/api/inbox`
 * answers, which names nobody it waits on. The board's reads answer, so
 * each is held here by a route that never answers. A todo made for the
 * still is landed by answering its journey's read with a landing, and put in
 * Needs you by answering Activity's read with its card there.
 */
import { expect, test, type Page } from "@playwright/test";
import { figuresWith } from "./activity-figures";

/** A read held unanswered until the page closes. */
const hold = (page: Page, url: RegExp) => page.route(url, () => new Promise<void>(() => {}));

// Its handlers fetch or wait, so they come off before the page closes (AFK-4988).
test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

test("four places say Loading… while their first read is held", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1280, height: 720 });
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: { id: string; slug: string }[] };
  const made = await page.request.post(`/api/products/${products[0].id}/todos`, { data: { title: "The basket keeps its lines across a sign-in" } });
  expect(made.status()).toBe(201);
  const { todo } = (await made.json()) as { todo: { id: string; ref: string; productId: string } };
  const shots: Buffer[] = [];

  // 1. The Switcher, typed into before the status answers.
  await hold(page, /\/api\/status(\?.*)?$/);
  await page.goto("/activity");
  await page.getByRole("button", { name: /^Everything All clients$/ }).first().click();
  const switcher = page.getByRole("dialog", { name: "Switch client or product" });
  await switcher.getByRole("searchbox", { name: "Find a client or product" }).fill("Fixture");
  await expect(switcher.getByText("Loading…")).toBeVisible({ timeout: 30_000 });
  await expect(switcher.getByText("Nothing matches.")).toHaveCount(0);
  shots.push(await page.screenshot());
  await page.unrouteAll({ behavior: "ignoreErrors" });

  // 2. Plan's pace button before the pace answers.
  await hold(page, /\/api\/products\/[^/]+\/pace(\?.*)?$/);
  await page.goto(`/p/${products[0].slug}/plan`);
  await expect(page.getByRole("button", { name: "Loading…" }).first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText("No pace yet")).toHaveCount(0);
  shots.push(await page.screenshot());
  await page.unrouteAll({ behavior: "ignoreErrors" });

  // 3. A landed todo's journey line before /journey/released answers: its journey's read answered with a landing.
  await page.route(/\/api\/todos\/[^/]+\/journey(\?.*)?$/, async (route) => {
    const read = await (await route.fetch()).json();
    await route.fulfill({ json: { ...read, landings: [{ id: "l-still", repo: "afk", sha: "abc1234def", at: new Date(Date.now() - 3_600_000).toISOString(), sessionId: null }] } });
  });
  await hold(page, /\/api\/todos\/[^/]+\/journey\/released(\?.*)?$/);
  await page.goto(`/todos/${encodeURIComponent(todo.ref)}`);
  const line = page.getByRole("navigation", { name: `Where ${todo.ref} is` }).first();
  await expect(line.getByText("Loading…")).toBeVisible({ timeout: 30_000 });
  shots.push(await page.screenshot());
  await page.unrouteAll({ behavior: "ignoreErrors" });

  // 4. A card in Needs you before the Inbox answers: Activity's read answered with the todo's card there, owned by another person.
  const now = new Date().toISOString();
  await page.route(/\/api\/activity(\?.*)?$/, async (route) => {
    const read = await (await route.fetch()).json();
    const card = {
      kind: "todo",
      todo: { ...todo, onActivityAt: now, owner: { id: "e2e0person02", name: "Jo" } },
      product: { id: todo.productId, name: "Fixture" },
      column: "needs_you",
      state: "parked",
      session: null,
      enteredAt: now,
      quietSince: null,
      unpushed: null,
      classifying: false,
      attachments: [],
      filedBy: null,
      epic: null,
      needs: { needs: [], neededBy: [] },
      placing: { row: null, queued: false, stopped: false, blockedBy: [], stalled: false },
      queued: null,
      chain: null,
      verify: null,
    };
    await route.fulfill({ json: { ...read, cards: [card, ...read.cards], columns: figuresWith(read.columns, [card]) } });
  });
  await hold(page, /\/api\/inbox(\?.*)?$/);
  await page.goto("/activity");
  const card = page.locator(`a[href="/todos/${encodeURIComponent(todo.ref)}"]`).first().locator("..");
  await expect(card).toBeVisible({ timeout: 30_000 });
  await expect(card).not.toContainText(/Waiting on|Needs you|Unowned/);
  shots.push(await page.screenshot());
  await page.unrouteAll({ behavior: "ignoreErrors" });

  // The four, two by two, as one still.
  const img = (png: Buffer) => `<img style="width:640px" src="data:image/png;base64,${png.toString("base64")}">`;
  await page.setViewportSize({ width: 1290, height: 730 });
  await page.setContent(`<body style="margin:0;display:grid;grid-template-columns:640px 640px;gap:10px;background:#888">${shots.map(img).join("")}</body>`);
  await testInfo.attach("loading-states", { body: await page.screenshot(), contentType: "image/png" });
});
