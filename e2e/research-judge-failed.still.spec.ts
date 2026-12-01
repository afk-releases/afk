/**
 * The still of AFK-9497: a scripted Do on Journeys asks research a plain
 * question, and afk's judge's one-turn call fails before it answers, since
 * the board's scripted account keys no answer for the research judge
 * (`scriptedAnswer`). The research output names that cause, where it read
 * "afk's judge gave no verdict, so the request was not sent" before.
 */
import { expect, test } from "@playwright/test";

test("A research request whose judge's call failed names the cause in its research output", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: { id: string; slug: string }[] };
  const product = products.find((p) => p.slug === "journeys")!;
  const steps = [
    { say: "Looking that up through research." },
    { tool: "research", input: { question: "What is the latest stable version of Python?" }, server: "harness" },
    { say: "Research refused it." },
  ];
  const made = await page.request.post(`/api/products/${product.id}/todos`, {
    data: { title: "Look up the latest Python", body: `\`\`\`afk-script\n${JSON.stringify(steps)}\n\`\`\`` },
  });
  expect(made.status()).toBe(201);
  const { todo } = (await made.json()) as { todo: { id: string } };
  const started = await page.request.post(`/api/todos/${todo.id}/sessions`, { data: {} });
  expect(started.status()).toBe(201);
  const session = ((await started.json()) as { id: string }).id;
  console.log(`research-judge-failed: session ${session}`);

  try {
    await page.goto(`/sessions/${session}`);
    const output = page.locator("[data-research-output]").first();
    await expect(output).toContainText("Research refused before it left");
    // The board's scripted account: "E2E scripted" on this suite's seed, another name on a copy's.
    await expect(output).toContainText(/afk's judge could not be asked \(.+ is a scripted account, and its seed keys no answer for research-judge\), so the request was not sent/);
    await expect(output).not.toContainText("gave no verdict");
    await output.scrollIntoViewIfNeeded();
    await testInfo.attach("research-judge-failed", { body: await page.screenshot(), contentType: "image/png" });
  } finally {
    await page.request.post(`/api/sessions/${session}/end`, { data: {} });
  }
});
