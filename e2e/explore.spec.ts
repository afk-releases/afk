/**
 * afk's first journey, an idea explored and filed as a todo (AFK-1859, on
 * AFK-1848's spike): a person starts an exploration from a prompt, answers
 * the question it asks, says to file the todo, and finds it among upkeep's
 * todos on Plan, since an exploration's lone todo is upkeep (AFK-3591) and
 * Plan's upkeep row lists them (AFK-3593). Its
 * named steps are the journey's steps. The exploration runs on the seed's
 * scripted account, whose script the seed keyed by the prompt (`stories.ts`),
 * so the prompt is a person's words: no model, no key, no network.
 *
 * Staging's board keeps what each round leaves, and its cell has room for
 * only a few conversations, so the test leaves the board as it found it
 * (AFK-7471): before it starts, it ends the story's explorations and closes
 * the story's todos that an earlier run left, and after it, whether it passed
 * or not, those it made. Neither is a named step, which a replay times.
 */
import { expect, test, type Page } from "@playwright/test";
import { exploreAndFile as story } from "./stories";

/** Words as a pattern that matches only themselves. */
const escaped = (words: string) => words.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The seed's Journeys product, where the journey explores. */
async function journeysProduct(page: Page): Promise<string> {
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: { id: string; name: string }[] };
  const product = products.find((p) => p.name === "Journeys");
  expect(product, "the seed's Journeys product").toBeTruthy();
  return product!.id;
}

/** The story's explorations on the product that haven't ended, live or waiting for room. */
async function storyExplorations(page: Page, productId: string): Promise<{ id: string; status: string }[]> {
  const res = await page.request.get(`/api/explorations?product=${productId}`);
  expect(res.ok(), "the product's explorations").toBe(true);
  const { sessions } = (await res.json()) as { sessions: { id: string; title: string; status: string }[] };
  return sessions.filter((s) => s.title === story.prompt && s.status !== "ended");
}

/** The story's open todos on the product. */
async function storyTodos(page: Page, productId: string): Promise<string[]> {
  const res = await page.request.get(`/api/products/${productId}/todos`);
  expect(res.ok(), "the product's todos").toBe(true);
  const { todos } = (await res.json()) as { todos: { ref: string; title: string; state: string }[] };
  return todos.filter((t) => t.title === story.title && t.state === "open").map((t) => t.ref);
}

/** Why a story's todo is closed: nobody is to do it. */
const CLOSED_WHY = "a run of journey AFK-3530 filed it";

/** End the story's explorations and close its todos, as a person's End and Won't do would. */
async function clearStory(page: Page, productId: string): Promise<void> {
  for (const { id } of await storyExplorations(page, productId)) {
    const ended = await page.request.post(`/api/sessions/${id}/end`, { data: {} });
    expect(ended.ok(), `ending exploration ${id}`).toBe(true);
  }
  for (const ref of await storyTodos(page, productId)) {
    const closed = await page.request.patch(`/api/todos/${ref}`, { data: { state: "closed", outcome: "wont_do", reason: CLOSED_WHY } });
    expect(closed.ok(), `closing ${ref}`).toBe(true);
  }
}

/** The exploration and the todo this run made, as it read them, for its afterEach. */
const made = { session: "", ref: "" };

test.beforeEach(async ({ page }) => {
  // The clear below and step 2's run-up can take longer together than the config's 120 s.
  test.setTimeout(5 * 60_000);
  made.session = "";
  made.ref = "";
  const productId = await journeysProduct(page);
  await clearStory(page, productId);
  // Nothing an earlier run left still holds the cell's room, or Plan's upkeep row.
  await expect
    .poll(async () => [...(await storyExplorations(page, productId)).map((s) => `exploration ${s.id} (${s.status})`), ...(await storyTodos(page, productId)).map((ref) => `todo ${ref}`)], {
      message: "what an earlier run of the story left",
      timeout: 30_000,
    })
    .toEqual([]);
});

test.afterEach(async ({ page }) => {
  // By what the run read, and no more: a replay times the last step to the test's end, so a
  // listing or a poll here would land in it. What a failed run never read, the next run clears.
  if (made.session) await page.request.post(`/api/sessions/${made.session}/end`, { data: {} });
  if (made.ref) await page.request.patch(`/api/todos/${made.ref}`, { data: { state: "closed", outcome: "wont_do", reason: CLOSED_WHY } });
});

test("an idea explored and filed as a todo", async ({ page }) => {
  // The ref the exploration's todo gets: read from its yield, since a retry runs on the same board.
  let ref = "";

  await test.step("Start an exploration from a prompt", async () => {
    await page.goto("/explorations");
    await page.getByRole("textbox", { name: /^Explore an idea/ }).fill(story.prompt);
    await page.getByRole("combobox", { name: "Where this exploration belongs" }).click();
    await page.getByRole("option", { name: "Journeys", exact: true }).click();
    const started = page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/api/explorations");
    await page.getByRole("button", { name: "Start session" }).click();
    made.session = ((await (await started).json()) as { id?: string }).id ?? "";
    // The start is answered once the prompt shows, said by whoever is signed in: `You:` for a
    // person, a copy's driver's name or `Someone:` for a pinned copy's driver (AFK-5498).
    await expect(page.getByText(new RegExp(`^[^:]+: ${escaped(story.prompt)}$`))).toBeVisible();
  });

  await test.step("The exploration asks a question", async () => {
    // Started, it runs until it needs the person: the page settles there. The run-up is the
    // session's, so it is timed here, in a step .afk/journeys.yaml names under `waiting:` (AFK-6039).
    // On a hub it includes a cold boot of the session's pod in a cell, 20 to 33 s on a copy and
    // staging (AFK-7471), where expect's 30 s held only while the session ran in the server's own
    // pod. So 120 s is where this journey calls the start broken: a bound, not a target.
    await expect(page.getByRole("button", { name: new RegExp(`^awaiting input ${escaped(story.prompt)}`) })).toBeVisible({ timeout: 120_000 });
    await expect(page.getByText(story.question)).toBeVisible();
    await expect(page.getByRole("radio", { name: new RegExp(story.answer) })).toBeVisible();
  });

  await test.step("Answer on the card", async () => {
    await page.getByRole("radio", { name: new RegExp(story.answer) }).click();
    await page.getByRole("button", { name: /^Answer/ }).click();
    await expect(page.getByRole("radio", { name: new RegExp(story.answer) })).toBeHidden();
  });

  await test.step("The exploration asks whether to file it", async () => {
    await expect(page.getByText(story.fileQuestion)).toBeVisible();
    await expect(page.getByRole("radio", { name: new RegExp(story.fileAnswer) })).toBeVisible();
    // Nothing is filed before the person says so.
    await expect(page.locator('a[href^="/todos/"]', { hasText: story.title })).toHaveCount(0);
  });

  await test.step("Say to file it", async () => {
    await page.getByRole("radio", { name: new RegExp(story.fileAnswer) }).click();
    await page.getByRole("button", { name: /^Answer/ }).click();
    await expect(page.getByRole("radio", { name: new RegExp(story.fileAnswer) })).toBeHidden();
  });

  await test.step("The exploration files a todo", async () => {
    // Its yield, in the session's details, lists the todo once it is filed.
    const filed = page.locator('a[href^="/todos/"]', { hasText: story.title });
    await expect(filed).toBeVisible();
    await expect(page.getByText(story.said)).toBeVisible();
    await expect(page.getByRole("button", { name: new RegExp(`^idle ${story.prompt}`) })).toBeVisible();
    ref = /[A-Z][A-Z0-9]*-\d+$/.exec((await filed.getAttribute("href")) ?? "")?.[0] ?? "";
    expect(ref).not.toBe("");
    made.ref = ref;
  });

  await test.step("Find the todo among upkeep's todos on Plan", async () => {
    // A todo in no item is upkeep, whoever filed it (AFK-3591): Plan's upkeep row, unfolded, lists it
    // until upkeep's share starts it, and then it is on Activity (AFK-3593, where Backlog listed it).
    // Read as it loads, so look again until either holds.
    await expect(async () => {
      const pane = (await (await page.request.get(`/api/todos/${ref}`)).json()) as { todo?: { productId: string; onActivityAt: string | null } };
      if (pane.todo?.onActivityAt) return;
      const { products } = (await (await page.request.get("/api/products")).json()) as { products: { id: string; slug: string }[] };
      const slug = products.find((p) => p.id === pane.todo?.productId)?.slug;
      expect(slug).toBeTruthy();
      // No exploration holds it in a row of its own, placed or in Not placed yet (AFK-5668).
      const plan = (await (await page.request.get(`/api/products/${pane.todo!.productId}/plan`)).json()) as { rows: { kind: string }[] };
      expect(plan.rows.filter((r) => r.kind === "exploration")).toEqual([]);
      await page.goto(`/p/${slug}/plan`);
      await page.getByRole("button", { name: "Unfold upkeep" }).click();
      await expect(page.getByRole("list", { name: "Todos", exact: true }).getByRole("link", { name: story.title, exact: true })).toBeVisible({ timeout: 2_000 });
    }).toPass();
  });
});
