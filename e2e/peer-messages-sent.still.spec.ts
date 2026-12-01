/**
 * The still of AFK-3994: a Do's transcript with three `SendMessage` rows, as
 * a transcript recorded before that change carries them. afk's hook denies
 * every message it delivers or saves itself, so the CLI recorded each as a
 * failed result (`is_error: true`) whose words are the deny's reason. One
 * afk's relay delivered to a live session in another pod and one it saved
 * for a parked Do draw with the success dot; one to a name no session has
 * keeps the failure dot.
 *
 * No session here runs in a pod, so the relay delivers nothing on this
 * board: the stream of a real scripted Do is answered with those events,
 * shaped as the hub recorded them, and the page folds and draws them as it
 * would any transcript.
 */
import { expect, test, type Page } from "@playwright/test";
import { relayDeliveredReason, relayNoPeerReason } from "../src/lib/peer-relay";
import { peerSavedReason } from "../src/lib/rest";

/** A Do on the Journeys product that says one line, started; its session. */
async function aDo(page: Page): Promise<string> {
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: { id: string; slug: string }[] };
  const product = products.find((p) => p.slug === "journeys")!;
  const body = `\`\`\`afk-script\n${JSON.stringify([{ say: "Telling the others." }])}\n\`\`\``;
  const made = await page.request.post(`/api/products/${product.id}/todos`, { data: { title: "Tell the other sessions", body } });
  expect(made.status()).toBe(201);
  const { todo } = (await made.json()) as { todo: { id: string } };
  const started = await page.request.post(`/api/todos/${todo.id}/sessions`, { data: {} });
  expect(started.status()).toBe(201);
  return ((await started.json()) as { id: string }).id;
}

/** Three sends and their results, as the CLI recorded them. */
function recorded(sessionId: string) {
  const sends = [
    { to: "afk/do/AFK-6274", message: "Landing the relay change now.", result: relayDeliveredReason("afk/do/AFK-6274") },
    { to: "afk/do/AFK-6267", message: "Your branch meets mine in transcript.ts.", result: peerSavedReason("afk/do/AFK-6267", true) },
    { to: "afk/do/AFK-0000", message: "Are you still on this?", result: relayNoPeerReason("afk/do/AFK-0000") },
  ];
  let seq = 0;
  const at = new Date().toISOString();
  return sends.flatMap((s, i) => {
    const id = `toolu_still_${i}`;
    return [
      { seq: ++seq, sessionId, type: "sdk", createdAt: at, payload: { type: "assistant", message: { content: [{ type: "tool_use", id, name: "SendMessage", input: { to: s.to, message: s.message } }] } } },
      { seq: ++seq, sessionId, type: "sdk", createdAt: at, payload: { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: s.result, is_error: true }] } } },
    ];
  });
}

test("SendMessage rows afk delivered or saved show as sent, and one not delivered as failed", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const session = await aDo(page);
  const events = recorded(session);
  await page.route(`**/api/sessions/${session}/stream**`, (route) =>
    route.fulfill({
      status: 200,
      headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
      body: `id: ${events.length}\nevent: state\ndata: ${JSON.stringify({ kind: "delta", seq: events.length, events })}\n\n`,
    }),
  );
  await page.goto(`/sessions/${session}`);

  const row = (to: string) => page.locator(".cc-row").filter({ hasText: to }).first();
  await expect(row("afk/do/AFK-6274")).toHaveClass(/cc-dot-success/);
  await expect(row("afk/do/AFK-6267")).toHaveClass(/cc-dot-success/);
  await expect(row("afk/do/AFK-0000")).toHaveClass(/cc-dot-failure/);
  await testInfo.attach("peer-messages-sent", { body: await page.screenshot(), contentType: "image/png" });
});
