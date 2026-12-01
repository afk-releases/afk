import { describe, expect, it } from "vitest";
import { createProduct } from "@/lib/store/bound/products";
import { appendSessionEvent, createSession, listSessionsFor, listSessionsInProduct } from "@/lib/store/bound/sessions";
import { recordSpend, recordTurnSpend } from "@/lib/store/bound/spend";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { withSessionSpend } from "@/lib/spend-figure";

/* AFK-318: the figure on each row of the history dropdown. */
describe("withSessionSpend", () => {
  async function charge(sessionId: string, cum: number) {
    const r = await appendSessionEvent(sessionId, "sdk", { type: "result", total_cost_usd: cum });
    await recordTurnSpend({
      accountId: "default",
      sessionId,
      eventSeq: r.seq,
      at: new Date().toISOString(),
      cumUsd: cum,
      cliProcess: `/tmp/cc-socks/${sessionId}.sock`,
    });
  }

  it("sets each session's own turns on it, and leaves one with none bare", async () => {
    const product = await createProduct("Rows");
    const todo = await createTodo(product.id, "Thing", BY_HUMAN);
    const paid = await createSession("todo", todo.id, "Do");
    const free = await createSession("todo", todo.id, "Chat");
    await charge(paid.id, 7.5);
    // An eval this session started counts in the todo's headline, not on its row.
    await recordSpend({ source: "eval", costUsd: 20, sessionId: paid.id, todoId: todo.id, productId: product.id });

    const rows = await withSessionSpend(await listSessionsFor("todo", todo.id), { todoId: todo.id });
    expect(rows.find((s) => s.id === paid.id)?.spendUsd).toBeCloseTo(7.5);
    expect(rows.find((s) => s.id === free.id)).not.toHaveProperty("spendUsd");
  });

  it("reads a whole product's list in one rollup", async () => {
    const product = await createProduct("Rows too");
    const a = await createTodo(product.id, "A", BY_HUMAN);
    const b = await createTodo(product.id, "B", BY_HUMAN);
    const sa = await createSession("todo", a.id, "Do");
    const sb = await createSession("todo", b.id, "Do");
    await charge(sa.id, 1);
    await charge(sb.id, 2);
    const rows = await withSessionSpend(await listSessionsInProduct(product.id), { productId: product.id });
    expect(Object.fromEntries(rows.map((s) => [s.id, s.spendUsd]))).toEqual({ [sa.id]: 1, [sb.id]: 2 });
  });
});
