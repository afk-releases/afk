// AFK-1814. Activity, pace and the panes share one reading of the orders:
// read once for every nudge's read until a table it read is written, at one
// instant, so the cells' schedule is worked out once too.

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as activity } from "@/app/api/activity/route";
import { GET as pace } from "@/app/api/products/[id]/pace/route";
import { addTodoNeed } from "./store/bound/needs";
import { createProduct } from "./store/bound/products";
import { createTodo } from "./store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "./domain/todos";
import { macPerson } from "./people";
import { ORDERS_KEEP_MS, sharedOrders } from "./order-read";
import { queue } from "./order-testing";
import { forgetReads } from "./read-memo";
import { countStatements } from "./store/connection";
import { freshenSchedule, keptSchedule } from "./schedule-kept";

/** The orders' read of the open work (`listOpenWork`), which nothing else on these routes makes. */
const readsOpenWork = (sql: string) => /FROM todos t JOIN products p ON p\.id = t\.product_id\s+WHERE t\.state = 'open' AND p\.status = 'active'/.test(sql);

beforeAll(async () => {
  await macPerson();
});

beforeEach(() => {
  forgetReads();
});

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * The clock held at the start of the next bucket: the shared orders stand
 * only until a bucket's end, so reads either side of an edge read twice with
 * nothing written, which a slow run meets often (AFK-2882).
 */
function holdTheClock(): void {
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now - (now % ORDERS_KEEP_MS) + ORDERS_KEEP_MS);
}

describe("the shared orders", () => {
  it("are one reading for Activity and pace, which the kept schedule reads off their looks, read again once something is written (AFK-5094)", async () => {
    const product = await createProduct("Shared orders");
    await createTodo(product.id, "Some work", BY_HUMAN);
    holdTheClock();
    const nudge = () =>
      Promise.all([
        // With a request, as Next calls it, so the read memo answers.
        (activity as unknown as (req: Request) => Promise<Response>)(new Request("http://x/api/activity")).then((r) => r.text()),
        pace(new Request(`http://x/api/products/${product.id}/pace`), { params: Promise.resolve({ id: product.id }) }).then((r) => r.text()),
      ]);
    // Counted warm, as a request after a nudge is: neither look reads the orders itself.
    const first = await countStatements(async () => {
      await nudge();
      await nudge();
    }, { warm: true });
    expect(first.statements.filter(readsOpenWork)).toHaveLength(0);
    const kept = (await keptSchedule()).orders;
    await nudge();
    expect((await keptSchedule()).orders).toBe(kept);

    await createTodo(product.id, "More work", BY_HUMAN);
    const after = await countStatements(() => nudge(), { warm: true });
    expect(after.statements.filter(readsOpenWork)).toHaveLength(0);
    await freshenSchedule();
    expect((await keptSchedule()).orders).not.toBe(kept);
  });

  it("come back as the same reading, with its instant, until a write", async () => {
    const product = await createProduct("Same reading");
    holdTheClock();
    const a = await sharedOrders();
    expect(await sharedOrders()).toBe(a);
    expect(a.at).toBeLessThanOrEqual(Date.now());
    await createTodo(product.id, "A write", BY_HUMAN);
    expect(await sharedOrders()).not.toBe(a);
  });

  it("read a need placed on another product as placed, not waiting", async () => {
    const [mine, theirs] = [await createProduct("Mine"), await createProduct("Theirs")];
    const need = await createTodo(theirs.id, "Their placed work", BY_HUMAN);
    const todo = await createTodo(mine.id, "Mine, needing theirs", BY_HUMAN);
    await addTodoNeed(BY_PLATFORM, todo.id, need.id);
    await queue([need.id, todo.id]);
    const orders = await sharedOrders();
    expect(orders.byProduct.get(theirs.id)!.inOrder.has(need.id)).toBe(true);
    expect(orders.byProduct.get(mine.id)!.waiting.has(todo.id)).toBe(false);
  });
});
