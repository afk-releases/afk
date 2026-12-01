/**
 * A second ask on one platform asks for one administrator key (AFK-7278):
 * a person watches the Inbox while a Do on the journeys' product hands the
 * ops manager an act only Fixture Mail's dashboard does, which it files as
 * an ask. A second Do then needs an act there that Fixture Mail's API does
 * with a key only an administrator makes: file_ask hands the first ask back,
 * so the ops manager asks once for that key, and the Inbox holds that one
 * ask for the second act, never the dashboard act, its working naming the
 * platform and its why the API page read. Every session runs on the seed's
 * scripted account: each Do's script is its todo's body, and the ops
 * manager's is keyed by the question it is routed (`stories.ts`).
 *
 * It is no journey's test: it is the drive of AFK-7278's demo on a copy of its
 * branch (Laurence's ruling of 16 Nov 2026, AFK-7454), so it runs only where
 * E2E_BASE_URL names a copy, and the lander's e2e board leaves it out.
 */
import { expect, test, type Page } from "@playwright/test";
import { adminKeyAsk as story } from "./stories";

/** The journeys' product, by name, as the seed made it. */
async function journeysProduct(page: Page): Promise<{ id: string; name: string }> {
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: { id: string; name: string }[] };
  const product = products.find((p) => p.name === "Journeys");
  expect(product, "the seed's Journeys product").toBeTruthy();
  return product!;
}

/** A todo filed on the product with its script as its body, started as a Do: its ref and the Do's session. */
async function startDo(page: Page, productId: string, title: string, body: string): Promise<{ ref: string; session: string }> {
  const filed = await page.request.post(`/api/products/${productId}/todos`, { data: { title, body } });
  expect(filed.status()).toBe(201);
  const { todo } = (await filed.json()) as { todo: { ref: string } };
  const started = await page.request.post(`/api/todos/${todo.ref}/sessions`, { data: {} });
  expect(started.status()).toBe(201);
  const { id } = (await started.json()) as { id: string };
  return { ref: todo.ref, session: id };
}

test("a second ask on one platform asks for one administrator key", async ({ page }) => {
  // Each Do and the ops manager start as sessions of their own, on a slim cell that runs two at once.
  test.skip(!process.env.E2E_BASE_URL, "driven on a copy, never on the lander's e2e board");
  test.setTimeout(25 * 60_000);
  const product = await journeysProduct(page);
  let first = { ref: "", session: "" };
  let second = { ref: "", session: "" };
  const row = (title: string) => page.getByRole("link", { name: new RegExp(title) });

  await test.step("Switch the ops manager on", async () => {
    const on = await page.request.patch(`/api/products/${product.id}/roles`, { data: { role: "ops_manager", on: true } });
    expect(on.ok()).toBe(true);
  });

  try {
    await test.step("Watch the Inbox while a Do needs an act only Fixture Mail's dashboard does", async () => {
      await page.goto("/inbox");
      first = await startDo(page, product.id, story.first.todo, story.first.body);
    });

    await test.step("The ops manager files the dashboard act as an ask", async () => {
      await expect(row(story.first.ask)).toBeVisible({ timeout: 10 * 60_000 });
      // Its Do ended, so the slim cell has room for the next.
      await page.request.post(`/api/sessions/${first.session}/end`, { data: {} });
    });

    await test.step("A second Do needs an act Fixture Mail's API does with an administrator's key", async () => {
      second = await startDo(page, product.id, story.second.todo, story.second.body);
    });

    await test.step("The ops manager asks once for one administrator key", async () => {
      await expect(row(story.adminKey)).toBeVisible({ timeout: 10 * 60_000 });
      await expect(row(story.adminKey)).toHaveCount(1);
      await expect(row(story.dashboardAct)).toHaveCount(0);
    });

    await test.step("Open the key's ask", async () => {
      await row(story.adminKey).click();
      const pane = page.getByRole("complementary");
      await expect(pane.getByText("Ask · No machine access · Fixture Mail")).toBeVisible();
      await expect(pane.getByText(`${story.api}/domains`).first()).toBeVisible();
    });
  } finally {
    // The slim cell's room back for whatever runs next: the Dos ended, and the ops manager switched off.
    for (const { session } of [second, first]) if (session) await page.request.post(`/api/sessions/${session}/end`, { data: {} });
    await page.request.patch(`/api/products/${product.id}/roles`, { data: { role: "ops_manager", on: false } });
  }
});
