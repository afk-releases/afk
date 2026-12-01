import { describe, expect, it } from "vitest";
import { createProduct, getTodo } from "@/lib/store/bound/products";
import { createTodo, fileHold } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { closeDone } from "./ask-close";

/** The ready sweep's latch (`ready-sweep.ts`): `ticking` while a tick runs. */
const latch = globalThis as unknown as { __afkReadyTicking?: { ticking: boolean; again: boolean } };

async function tickEnded(): Promise<void> {
  while (latch.__afkReadyTicking?.ticking) await new Promise((r) => setTimeout(r, 10));
}

async function ask(answered: boolean) {
  const product = await createProduct(`Ask close ${Math.random()}`);
  const work = await createTodo(product.id, "work", BY_HUMAN);
  const { hold } = await fileHold({
    productId: product.id,
    hold: "ask",
    title: "A value",
    body: "",
    action: null,
    check: null,
    ...(answered ? { steps: [{ text: "Read the region.", fields: [{ kind: "text" as const, name: "REGION", label: "The region" }] }] } : {}),
    filedBy: { creator: "agent" },
    forTodos: [work.ref],
  });
  return hold;
}

/**
 * An ask's close answers once its own write lands, and nudges the ready
 * sweep rather than awaiting its tick (AFK-3727): the tick the close set
 * off is still running when the answer comes back.
 */
describe("closing an ask", () => {
  it("answers on Done before the tick it nudged has ended", async () => {
    await tickEnded();
    const hold = await ask(false);
    const closed = await closeDone(hold.ref, { by: "user" });
    expect(closed.closed).toBe(true);
    expect(latch.__afkReadyTicking?.ticking).toBe(true);
    await tickEnded();
    expect((await getTodo(hold.id))!.state).toBe("closed");
  });

  it("answers a Done that sends answers before the tick it nudged has ended", async () => {
    await tickEnded();
    const hold = await ask(true);
    const closed = await closeDone(hold.ref, { by: "user", answers: { 1: { REGION: "eu-west-2" } } });
    expect(closed.closed).toBe(true);
    expect(latch.__afkReadyTicking?.ticking).toBe(true);
    await tickEnded();
    expect((await getTodo(hold.id))!.state).toBe("closed");
  });
});
