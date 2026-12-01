/**
 * An ask's command is one fenced block, and one-line views flatten it
 * (AFK-10865): a person watches the Inbox while a Do on the journeys'
 * product hands the ops manager an act only the user's terminal does. The
 * ops manager files it with a two-line command fenced in its first step;
 * the pane draws the command as a block on lines of its own, the Inbox
 * row's snippet gives its first line with " …" and no fence marks, and
 * once the person sends the ask as work, the line the hand-back writes
 * into the todo's body gives the same first line. Every session runs on
 * the seed's scripted account: the Do's script is its todo's body, and the
 * ops manager's is keyed by the question it is routed (`stories.ts`).
 *
 * It is no journey's test: it is the drive of AFK-10865's demo on a copy of
 * its branch, so it runs only where E2E_BASE_URL names a copy, and the
 * lander's e2e board leaves it out.
 */
import { expect, test, type Page } from "@playwright/test";
import { fencedCommandAsk as story } from "./stories";

/** The journeys' product, by name, as the seed made it. */
async function journeysProduct(page: Page): Promise<{ id: string; name: string }> {
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: { id: string; name: string }[] };
  const product = products.find((p) => p.name === "Journeys");
  expect(product, "the seed's Journeys product").toBeTruthy();
  return product!;
}

test("an ask's command is drawn as a block, and its row and hand-back give its first line", async ({ page }) => {
  test.skip(!process.env.E2E_BASE_URL, "driven on a copy, never on the lander's e2e board");
  test.setTimeout(20 * 60_000);
  const product = await journeysProduct(page);
  let session = "";
  const row = page.getByRole("link", { name: new RegExp(story.ask) });
  // The row's words sit beside its press, in the list item that holds both.
  const item = page.locator("li", { has: row });

  await test.step("Switch the ops manager on", async () => {
    const on = await page.request.patch(`/api/products/${product.id}/roles`, { data: { role: "ops_manager", on: true } });
    expect(on.ok()).toBe(true);
  });

  try {
    await test.step("Watch the Inbox while a Do needs an act only the user's terminal does", async () => {
      await page.goto("/inbox");
      const filed = await page.request.post(`/api/products/${product.id}/todos`, { data: story.todo });
      expect(filed.status()).toBe(201);
      const { todo } = (await filed.json()) as { todo: { ref: string } };
      const started = await page.request.post(`/api/todos/${todo.ref}/sessions`, { data: {} });
      expect(started.status()).toBe(201);
      session = ((await started.json()) as { id: string }).id;
    });

    await test.step("The ops manager files it, and the row's snippet gives the command's first line", async () => {
      await expect(row).toBeVisible({ timeout: 10 * 60_000 });
      await expect(item).toContainText(story.firstLine);
      await expect(item).not.toContainText("```");
      await expect(item).not.toContainText("bash");
      await page.screenshot({ path: "test-results/fenced-ask-row.png" });
    });

    await test.step("Open the ask: the command is a block on lines of its own", async () => {
      await row.click();
      const pane = page.getByRole("complementary");
      const block = pane.locator("pre").first();
      await expect(block).toBeVisible();
      expect((await block.innerText()).trim().split("\n")).toEqual(story.lines);
      await page.screenshot({ path: "test-results/fenced-ask-pane.png" });
    });

    await test.step("Send it as work: the hand-back line gives the command's first line", async () => {
      const pane = page.getByRole("complementary");
      const href = await row.getAttribute("href");
      await pane.getByRole("button", { name: "Send as work…" }).click();
      await pane.getByRole("textbox", { name: "Send as work" }).fill("a session can run this sign-in itself");
      await pane.getByRole("button", { name: "Send as work", exact: true }).click();
      await expect(pane.getByRole("button", { name: "Send as work…" })).toHaveCount(0, { timeout: 60_000 });
      await page.goto(href!);
      const line = page.locator("p", { hasText: "Handed back as work" });
      await expect(line).toContainText(`It was an ask (An identity check, Fixture Cloud): 1. Run this in your own terminal, and finish the sign-in it opens: ${story.firstLine} 2. Come back here and press Done.`);
      await expect(line.locator("code")).toHaveText(story.lines[0]);
      await expect(page.getByRole("main").locator("pre")).toHaveCount(0);
      await page.screenshot({ path: "test-results/fenced-ask-handed-back.png", fullPage: true });
    });
  } finally {
    if (session) await page.request.post(`/api/sessions/${session}/end`, { data: {} });
    await page.request.patch(`/api/products/${product.id}/roles`, { data: { role: "ops_manager", on: false } });
  }
});
