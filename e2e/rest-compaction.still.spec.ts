/**
 * The still of AFK-5687: a Do with a large context compacting before a rest
 * two hours ahead, in the transcript and on its Activity card, in three
 * states: compacting, compacted, and couldn't compact. Each is a scripted
 * Do on the Journeys product whose script reports its context and then
 * rests (`runner/scripted-cli.mts`'s `context` step), so the compaction is
 * afk's own, sent at the rest's end. The third is a compaction scripted to
 * fail, whose row reads as one cut at the 3-minute cap does.
 */
import { expect, test, type Page } from "@playwright/test";

/** A todo on the Journeys product whose Do runs `steps`, started; its todo's ref and its Do's session. */
async function aRestingDo(page: Page, title: string, context: Record<string, unknown>): Promise<{ ref: string; session: string }> {
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: { id: string; slug: string }[] };
  const product = products.find((p) => p.slug === "journeys")!;
  const at = new Date(Date.now() + 2 * 3_600_000).toISOString();
  const steps = [{ context }, { say: "Pushed. Resting until the delivery." }, { tool: "rest_until", input: { at, why: "the delivery at the top of the hour", for: "blocked" } }];
  const body = `\`\`\`afk-script\n${JSON.stringify(steps)}\n\`\`\``;
  const made = await page.request.post(`/api/products/${product.id}/todos`, { data: { title, body } });
  expect(made.status()).toBe(201);
  const { todo } = (await made.json()) as { todo: { id: string; ref: string } };
  const started = await page.request.post(`/api/todos/${todo.id}/sessions`, { data: {} });
  expect(started.status()).toBe(201);
  const { id } = (await started.json()) as { id: string };
  return { ref: todo.ref, session: id };
}

test("A Do compacting before a long rest, compacted, and one that couldn't", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const running = await aRestingDo(page, "A rest that compacts slowly", { tokens: 250_000, compactHangs: true });
  const compacted = await aRestingDo(page, "A rest that compacts", { tokens: 412_000, compactTo: 68_000 });
  const failed = await aRestingDo(page, "A rest that can't compact", { tokens: 250_000, compactFails: true });

  await page.goto(`/sessions/${running.session}`);
  await expect(page.getByText("compacting before it rests")).toBeVisible();
  await testInfo.attach("rest-compacting", { body: await page.screenshot(), contentType: "image/png" });

  await page.goto(`/sessions/${compacted.session}`);
  await expect(page.getByText("compacted before it rests · 412k tokens to 68k")).toBeVisible();
  await testInfo.attach("rest-compacted", { body: await page.screenshot(), contentType: "image/png" });

  await page.goto(`/sessions/${failed.session}`);
  await expect(page.getByText("couldn't compact before it rests · it wakes with the whole conversation")).toBeVisible();
  await testInfo.attach("rest-compaction-failed", { body: await page.screenshot(), contentType: "image/png" });

  // On Activity: the one still compacting works in Building, the others rest in Blocked.
  await page.setViewportSize({ width: 2400, height: 1000 });
  await page.goto("/activity");
  await expect(page.getByText(running.ref).first()).toBeVisible();
  await expect(page.getByText("compacting", { exact: true }).first()).toBeVisible();
  await testInfo.attach("rest-compaction-activity", { body: await page.screenshot(), contentType: "image/png" });
});
