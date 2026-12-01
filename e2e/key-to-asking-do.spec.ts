/**
 * A Do gets a key already on the Credentials card without asking a person
 * (AFK-7275): the Journeys product holds a key whose row names one todo, and
 * a Do on a second todo asks the ops manager for it, then waits on the
 * credential. The ops manager adds the Do's todo to the row with
 * credential_reach, the wait lifts, the Do's next spawn holds the key, and
 * nothing reaches the Inbox. Settings then shows the row naming both todos.
 * Every session runs on the seed's scripted account: the Do's script is its
 * todo's body, and the ops manager's is keyed by the question it is routed
 * (`stories.ts`).
 *
 * It is no journey's test: it is the drive of AFK-7275's demo on a copy of its
 * branch (Laurence's ruling of 16 Nov 2026, AFK-7454), so it runs only where
 * E2E_BASE_URL names a copy, and the lander's e2e board leaves it out.
 */
import { expect, test, type Page } from "@playwright/test";
import { keyToAskingDo as story } from "./stories";

/** The journeys' product, by name, as the seed made it. */
async function journeysProduct(page: Page): Promise<{ id: string; name: string; slug: string }> {
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: { id: string; name: string; slug: string }[] };
  const product = products.find((p) => p.name === "Journeys");
  expect(product, "the seed's Journeys product").toBeTruthy();
  return product!;
}

async function file(page: Page, productId: string, title: string, body: string): Promise<string> {
  const filed = await page.request.post(`/api/products/${productId}/todos`, { data: { title, body } });
  expect(filed.status()).toBe(201);
  return ((await filed.json()) as { todo: { ref: string } }).todo.ref;
}

test("a Do gets a key already on the card without asking a person", async ({ page }) => {
  test.skip(!process.env.E2E_BASE_URL, "driven on a copy, never on the lander's e2e board");
  test.setTimeout(25 * 60_000);
  const product = await journeysProduct(page);
  let first = "";
  let asking = "";
  let session = "";
  let credential = "";

  await test.step("Switch the ops manager on", async () => {
    const on = await page.request.patch(`/api/products/${product.id}/roles`, { data: { role: "ops_manager", on: true } });
    expect(on.ok()).toBe(true);
  });

  try {
    await test.step("Put a key on the card for one todo", async () => {
      first = await file(page, product.id, story.first.todo, story.first.body);
      const added = await page.request.post(`/api/products/${product.id}/credentials`, {
        data: { envVar: story.variable, jobs: ["do"], todos: [first], content: "journeys-fixture-bucket-key" },
      });
      expect(added.ok()).toBe(true);
      const { credentials } = (await (await page.request.get(`/api/products/${product.id}/credentials`)).json()) as { credentials: { id: string; envVar: string }[] };
      credential = credentials.find((c) => c.envVar === story.variable)!.id;
    });

    await test.step("Watch the Inbox while a Do on a second todo asks for the key", async () => {
      await page.goto("/inbox");
      asking = await file(page, product.id, story.asking.todo, story.asking.body);
      const started = await page.request.post(`/api/todos/${asking}/sessions`, { data: {} });
      expect(started.status()).toBe(201);
      session = ((await started.json()) as { id: string }).id;
    });

    await test.step("The Do's wait lifts and its next spawn holds the key", async () => {
      const transcript = await page.context().newPage();
      await transcript.goto(`/sessions/${session}`);
      await expect(transcript.getByText(story.held).first()).toBeVisible({ timeout: 15 * 60_000 });
      await transcript.close();
    });

    await test.step("The Do closes its todo, so nothing of it is left for a person", async () => {
      const state = async () => {
        const pane = (await (await page.request.get(`/api/todos/${asking}`)).json()) as { state?: string; todo?: { state?: string } };
        return pane.todo?.state ?? pane.state;
      };
      await expect.poll(state, { timeout: 5 * 60_000 }).toBe("closed");
    });

    await test.step("Nothing of the ask reaches the Inbox", async () => {
      // The whole Inbox as the page reads it, so an empty list still loading proves nothing.
      const { items } = (await (await page.request.get("/api/inbox")).json()) as { items: unknown[] };
      const mine = items.filter((item) => JSON.stringify(item).includes(asking) || JSON.stringify(item).includes(story.header));
      expect(mine, "Inbox items naming the asking todo or its question").toEqual([]);
      await page.reload();
      await page.waitForLoadState("networkidle");
      await page.screenshot({ path: "test-results/key-to-asking-do-inbox.png" });
      await expect(page.getByRole("link", { name: new RegExp(story.header) })).toHaveCount(0);
      await expect(page.getByRole("link", { name: new RegExp(`${asking}\\b`) })).toHaveCount(0);
    });

    await test.step("Settings › Credentials shows the row naming the Do's todo", async () => {
      await page.goto(`/p/${product.slug}/settings`);
      const row = page.getByText(`Do on ${first}, ${asking}`);
      await expect(row).toBeVisible();
      await row.scrollIntoViewIfNeeded();
      await page.screenshot({ path: "test-results/key-to-asking-do-credentials.png" });
    });
  } finally {
    if (session) await page.request.post(`/api/sessions/${session}/end`, { data: {} });
    if (credential) await page.request.delete(`/api/products/${product.id}/credentials/${credential}`);
    await page.request.patch(`/api/products/${product.id}/roles`, { data: { role: "ops_manager", on: false } });
  }
});
