/**
 * A command goes to the ops manager first (AFK-7220): a person watches the
 * Inbox while two Dos on the journeys' product each hand over a command in a
 * turn nobody started. The read-only one goes to the ops manager, which
 * answers it from a route it holds, so nothing reaches the Inbox and the
 * Do's transcript shows the command with the ops manager, then answered. The
 * one the Ops policy keeps for a person reaches the Inbox as one Command
 * item from the ops manager, the Do as its grey trail. Every session runs on
 * the seed's scripted account: each Do's script is its todo's body, and the
 * ops manager's is keyed by the question it is routed (`stories.ts`).
 *
 * It is no journey's test: it is the drive of AFK-7220's demo on a copy of its
 * branch (Laurence's ruling of 16 Nov 2026, AFK-7454), so it runs only where
 * E2E_BASE_URL names a copy, and the lander's e2e board leaves it out.
 */
import { expect, test, type Page } from "@playwright/test";
import { commandToOps as story } from "./stories";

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

test("a command goes to the ops manager first", async ({ page }) => {
  test.skip(!process.env.E2E_BASE_URL, "driven on a copy, never on the lander's e2e board");
  // Each Do and the ops manager start as sessions of their own, on a slim cell that runs two at once.
  test.setTimeout(25 * 60_000);
  const product = await journeysProduct(page);
  let read = { ref: "", session: "" };
  let act = { ref: "", session: "" };
  const placed = () => page.getByRole("link", { name: new RegExp(`^${product.name} ops manager for ${act.ref}: ${story.act.title}`) });

  await test.step("Switch the ops manager on", async () => {
    const on = await page.request.patch(`/api/products/${product.id}/roles`, { data: { role: "ops_manager", on: true } });
    expect(on.ok()).toBe(true);
  });

  try {
    await test.step("Watch the Inbox while a Do hands over a read-only command", async () => {
      await page.goto("/inbox");
      read = await startDo(page, product.id, story.read.todo, story.read.body);
    });

    await test.step("The read-only Do's transcript shows it with the ops manager, then answered", async () => {
      // The run-up is the sessions', so its waits are long.
      const transcript = await page.context().newPage();
      await transcript.goto(`/sessions/${read.session}`);
      await expect(transcript.getByText("a command sent to the ops manager first, not to your Inbox")).toBeVisible({ timeout: 10 * 60_000 });
      await expect(transcript.getByText("The ops manager answered it from a route it holds")).toBeVisible({ timeout: 10 * 60_000 });
      await expect(transcript.getByText(story.read.answered).first()).toBeVisible();
      await transcript.close();
    });

    await test.step("Nothing of the read-only command reaches the Inbox", async () => {
      await page.reload();
      await expect(page.getByRole("link", { name: new RegExp(story.read.title) })).toHaveCount(0);
      await expect(page.getByRole("link", { name: new RegExp(`^${read.ref} `) })).toHaveCount(0);
      // Its Do ended, so the slim cell has room for the next.
      await page.request.post(`/api/sessions/${read.session}/end`, { data: {} });
    });

    await test.step("A second Do hands over an act the policy keeps for a person", async () => {
      act = await startDo(page, product.id, story.act.todo, story.act.body);
    });

    await test.step("The ops manager places the act the policy keeps for a person", async () => {
      // One Command item from the ops manager, with the asking Do as its grey trail.
      await expect(placed()).toBeVisible({ timeout: 10 * 60_000 });
      await expect(placed()).toHaveCount(1);
    });

    await test.step("Open the placed command", async () => {
      await placed().click();
      const pane = page.getByRole("complementary");
      await expect(pane.locator("pre", { hasText: story.act.command })).toBeVisible();
      await expect(pane.getByText(`Why it's yours: ${story.act.why_yours}`)).toBeVisible();
    });
  } finally {
    // The slim cell's room back for whatever runs next: the Dos ended, and the ops manager switched off.
    for (const { session } of [act, read]) if (session) await page.request.post(`/api/sessions/${session}/end`, { data: {} });
    await page.request.patch(`/api/products/${product.id}/roles`, { data: { role: "ops_manager", on: false } });
  }
});
