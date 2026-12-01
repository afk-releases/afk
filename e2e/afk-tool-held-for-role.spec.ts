/**
 * An exploration's question held for a role at once (AFK-7627): a scripted
 * exploration on the journeys' product asks the ops manager through
 * `afk-tool ask_questions` in a shell step. The call comes back held, with
 * the stored line, at once, and the ops manager's answer reaches the
 * exploration as a message in a turn of its own.
 *
 * It is no journey's test: it is the drive of AFK-7627's demo on a copy of
 * its branch, as AFK-7504's is, so it runs only where E2E_BASE_URL names a
 * copy, and the lander's e2e board leaves it out.
 */
import { expect, test, type Page } from "@playwright/test";
import { STORED_LINE } from "../src/lib/stored-line";
import { heldForRole as story } from "./stories";

/** The journeys' product, by name, as the seed made it. */
async function journeysProduct(page: Page): Promise<{ id: string; name: string }> {
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: { id: string; name: string }[] };
  const product = products.find((p) => p.name === "Journeys");
  expect(product, "the seed's Journeys product").toBeTruthy();
  return product!;
}

test("an exploration's question through afk-tool is held for the role at once", async ({ page }) => {
  test.skip(!process.env.E2E_BASE_URL, "driven on a copy, never on the lander's e2e board");
  test.setTimeout(20 * 60_000);
  const product = await journeysProduct(page);
  let session = "";
  try {
    await test.step("The ops manager is on", async () => {
      const on = await page.request.patch(`/api/products/${product.id}/roles`, { data: { role: "ops_manager", on: true } });
      expect(on.ok()).toBe(true);
    });

    await test.step("A scripted exploration asks the ops manager through afk-tool", async () => {
      const started = await page.request.post("/api/explorations", { data: { altitude: "product", attachId: product.id, prompt: story.prompt } });
      expect(started.ok()).toBe(true);
      session = ((await started.json()) as { id: string }).id;
      await page.goto(`/sessions/${session}`);
    });

    await test.step("The call comes back held at once", async () => {
      await expect(page.getByText(STORED_LINE).first()).toBeVisible({ timeout: 10 * 60_000 });
      await expect(page.getByText("Held for the ops manager; ending my turn.", { exact: true })).toBeVisible({ timeout: 60_000 });
      await expect(page.getByText("1 question held for the ops manager at once: a call through afk-tool can't wait on the answer")).toBeVisible();
      await page.screenshot({ path: "test-results/afk-tool-held-for-role.png", fullPage: false });
    });

    await test.step("The ops manager's answer reaches the exploration as a message", async () => {
      // Drawn as the role's own answer, its why beside it, as on MCP when an answer arrives in a later turn.
      await expect(page.getByText(story.why).first()).toBeVisible({ timeout: 10 * 60_000 });
      await page.screenshot({ path: "test-results/afk-tool-held-answered.png", fullPage: false });
    });
  } finally {
    if (session) await page.request.post(`/api/sessions/${session}/end`, { data: {} });
    await page.request.patch(`/api/products/${product.id}/roles`, { data: { role: "ops_manager", on: false } });
  }
});
