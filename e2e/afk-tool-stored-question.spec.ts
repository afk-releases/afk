/**
 * A question asked through afk-tool waits as a stored one (AFK-7504): a
 * person watches a scripted Do on the journeys' product ask a question
 * through `afk-tool ask_questions` in a shell step. The call comes back at
 * once with the stored line, the panel's foot draws the stored question,
 * the person answers it there, and the Do's next turn shows the answer in
 * the person's bubble and carries on.
 *
 * It is no journey's test: it is the drive of AFK-7504's demo on a copy of
 * its branch (Laurence's ruling of 16 Nov 2026, AFK-7454), so it runs only
 * where E2E_BASE_URL names a copy, and the lander's e2e board leaves it out.
 */
import { expect, test, type Page } from "@playwright/test";
import { STORED_LINE } from "../src/lib/stored-line";

const QUESTION = "Keep the old export, or drop it?";
const ASK = { questions: [{ question: QUESTION, header: "Old export", options: [{ label: "Keep it", recommended: true }, { label: "Drop it" }] }], remaining_estimate: 0 };
const CARRY_ON = "Carrying on: keeping the old export.";
/** The shell step that asks through afk-tool. Sent twice: the first is handed back to check what the Inbox already holds, and the second stores it. */
const ASKING = { shell: `afk-tool ask_questions <<'JSON'\n${JSON.stringify(ASK)}\nJSON` };
const BODY = `A Do that asks through afk-tool.\n\n\`\`\`afk-script\n${JSON.stringify({ turns: [[ASKING, ASKING], [{ say: CARRY_ON }]] })}\n\`\`\`\n`;

/** The journeys' product, by name, as the seed made it. */
async function journeysProduct(page: Page): Promise<{ id: string; name: string }> {
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: { id: string; name: string }[] };
  const product = products.find((p) => p.name === "Journeys");
  expect(product, "the seed's Journeys product").toBeTruthy();
  return product!;
}

test("a question asked through afk-tool waits as a stored one", async ({ page }) => {
  test.skip(!process.env.E2E_BASE_URL, "driven on a copy, never on the lander's e2e board");
  test.setTimeout(20 * 60_000);
  const product = await journeysProduct(page);
  let session = "";
  try {
    await test.step("A scripted Do asks through afk-tool", async () => {
      const filed = await page.request.post(`/api/products/${product.id}/todos`, { data: { title: "Ask about the old export through afk-tool", body: BODY } });
      expect(filed.status()).toBe(201);
      const { todo } = (await filed.json()) as { todo: { ref: string } };
      const started = await page.request.post(`/api/todos/${todo.ref}/sessions`, { data: {} });
      expect(started.status()).toBe(201);
      session = ((await started.json()) as { id: string }).id;
      await page.goto(`/sessions/${session}`);
    });

    await test.step("The call comes back stored, and the panel's foot draws the question", async () => {
      await expect(page.getByText(STORED_LINE).first()).toBeVisible({ timeout: 10 * 60_000 });
      // The card's own options, which only the panel's foot draws.
      await expect(page.getByRole("radio", { name: /Keep it/ })).toBeVisible({ timeout: 60_000 });
      await expect(page.getByText(QUESTION, { exact: true }).first()).toBeVisible();
      await page.screenshot({ path: "test-results/afk-tool-stored-question.png", fullPage: false });
    });

    await test.step("The person answers it there", async () => {
      await page.getByRole("radio", { name: /Keep it/ }).click();
      await page.getByRole("button", { name: /^Answer — / }).click();
    });

    await test.step("The Do's next turn shows the answer in the person's bubble and carries on", async () => {
      await expect(page.locator(".bub-theirs", { hasText: "Keep it" }).first()).toBeVisible({ timeout: 10 * 60_000 });
      await expect(page.getByText(CARRY_ON)).toBeVisible({ timeout: 5 * 60_000 });
      await page.screenshot({ path: "test-results/afk-tool-answered.png", fullPage: false });
    });
  } finally {
    if (session) await page.request.post(`/api/sessions/${session}/end`, { data: {} });
  }
});
