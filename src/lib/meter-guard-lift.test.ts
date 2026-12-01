import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAccount } from "@/lib/store/bound/accounts";
import { createClient } from "@/lib/store/bound/clients";
import { recordLimitReading } from "@/lib/store/bound/limit-readings";
import { setPool } from "@/lib/store/bound/pools";
import { createProduct, getTodo, setTodoOnActivity } from "@/lib/store/bound/products";
import { recordSweepStart, sweepStartsBetween } from "@/lib/store/bound/sweep-starts";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "./domain/todos";
import { setLocalCeiling } from "./capacity";
import { clearOrders, queue } from "./order-testing";
import { cellSchedules } from "./order-horizon";
import { readOrders } from "./order-read";
import { forgetReads } from "./read-memo";
import { setPace } from "@/lib/store/bound/roadmap";
import { sweep, type SweepWorld } from "./ready-sweep";
import { preparedBoard } from "./store/prepared-state";

/**
 * 26 Nov 2026's 13:55:46 lift of the meter guard, replayed (AFK-11620): the
 * tick that saw the guard lift started all 77 Dos waiting, since the guard
 * read its room once and a Do it admitted spent nothing it could see. The
 * pool is that one's: five subscriptions stopped at 97%, one at 99% and one
 * full until 18 hours on, the room 120 points on the other three, and the
 * last 3 hours' rise 14 points, so the room less the reserve and the tail
 * lasted 6 points past the rate until the full one was back. (The store's
 * rows read a 15-point rise, 0.35 points inside the hold: what the guard
 * read a point lower then isn't recoverable, so the replay stands where it
 * read the lift.) Over the 7 days before, the pool rose 370 points while
 * the sweep started 594 Dos on its products, 0.62 points a start, the
 * pool's own 473 points over 759 starts then. So 10 starts last the room.
 */
const HOUR = 3_600_000;
const T = Date.parse("2026-11-26T13:55:46.669Z");
const at = (hoursBefore: number) => new Date(T - hoursBefore * HOUR).toISOString();

let restore: () => Promise<void>;
beforeAll(async () => {
  restore = await preparedBoard();
});
beforeEach(async () => {
  await restore();
  // Room in the cell for every Do waiting: on a hub only each cell's room capped the tick.
  await setLocalCeiling(200);
});

async function thePool() {
  const n = Math.random();
  const client = await createClient(`Lift ${n}`);
  const product = await createProduct(`Lift ${n}`, { clientId: client.id });
  // Each week's reset, hours after the lift, and its readings: hours before it and the level then.
  const weeks: { resetsIn: number; rows: [number, number][] }[] = [
    { resetsIn: 103, rows: [[60, 0.1], [10, 0.52]] },
    { resetsIn: 75, rows: [[90, 0.05], [4, 0.48], [2, 0.49]] },
    { resetsIn: 55, rows: [[110, 0.05], [4, 0.57], [1 / 3, 0.7]] },
    // Past its 97% stop: held by its ceiling until its week resets.
    { resetsIn: 26, rows: [[140, 0.1], [30, 0.99]] },
    // Full: the next one back.
    { resetsIn: 18, rows: [[149, 0.01], [80, 1]] },
  ];
  const accounts: string[] = [];
  for (const [i, week] of weeks.entries()) {
    const account = await createAccount(`Lift ${n} ${i}`, `/tokens/lift-${n}-${i}.token`);
    accounts.push(account.id);
    const resetsAt = new Date(T + week.resetsIn * HOUR).toISOString();
    for (const [before, utilization] of week.rows) await recordLimitReading({ accountId: account.id, window: "seven_day", resetsAt, utilization, at: at(before) });
  }
  await setPool({ kind: "client", id: client.id }, accounts.map((accountId) => ({ accountId, stopAt: 97 })));
  // 594 starts over the 7 days, all before the hold began.
  for (let i = 0; i < 594; i++) {
    const todo = `lift-${n}-${i}`;
    await recordSweepStart({
      todoId: todo,
      ref: `LIFT-${i}`,
      productId: product.id,
      sessionId: null,
      at: at(4 + (i * 160) / 594),
      release: null,
      lane: "upkeep",
      item: { key: "upkeep", kind: "upkeep", ref: null, title: "Upkeep", place: null },
      pulledBy: null,
      place: 1,
      productPlace: 1,
      ahead: [],
      passed: [],
      upkeep: { share: 20, item: 0, upkeep: 0 },
      first: true,
      why: null,
    } as Parameters<typeof recordSweepStart>[0]);
  }
  const waiting = [];
  for (let i = 0; i < 77; i++) waiting.push(await createTodo(product.id, `waiting ${i}`, BY_HUMAN));
  await queue(waiting.map((t) => t.id));
  return { product, waiting };
}

function world() {
  const started: string[] = [];
  const w: SweepWorld = {
    startFailed: async () => [],
    retryAnswers: async () => false,
    liveSessions: () => [],
    startDo: async (todoId) => {
      await setTodoOnActivity(BY_PLATFORM, todoId, true);
      started.push((await getTodo(todoId))!.ref);
    },
    reviveRest: async () => null,
  };
  return { w, started };
}

describe("the meter guard's lift (AFK-11620)", () => {
  it("lets through only the starts the room lasts for, and counts them on the next tick", async () => {
    const { product } = await thePool();
    const first = world();
    await sweep(first.w, T);
    // Today's code started all 77.
    expect(first.started).toHaveLength(10);
    expect(await sweepStartsBetween(at(1), at(-1), product.id)).toHaveLength(10);

    // A minute on, the starts the store recorded still count, though the rate shows none of them yet.
    const next = world();
    await sweep(next.w, T + 60_000);
    expect(next.started).toEqual([]);
    await clearOrders();
  });

  it("has the schedule start what the sweep starts at the lift, and wait with it a minute on (AFK-11735)", async () => {
    const { product } = await thePool();
    // A pace that never holds, so only the pool does.
    await setPace(product.id, 10_000);
    const startingNow = async (now: number) => {
      forgetReads();
      const read = (await cellSchedules(await readOrders(), now)).get(product.id)!;
      return { refs: Object.values(read.projection.todos).filter((t) => !t.underWay && t.startH < 1e-6), hold: read.projection.poolHold };
    };
    // The schedule starts at the lift the 10 the room lasts for, as the sweep does, rather than all 77.
    const before = await startingNow(T);
    const first = world();
    await sweep(first.w, T);
    expect(first.started).toHaveLength(10);
    expect(before.refs).toHaveLength(first.started.length);

    // A minute on, the 10 the sweep started hold the schedule's first start, as they hold the sweep's.
    const next = world();
    await sweep(next.w, T + 60_000);
    expect(next.started).toEqual([]);
    const after = await startingNow(T + 60_000);
    expect(after.refs).toEqual([]);
    expect(after.hold?.kind).toBe("meter");
    await clearOrders();
  });
});
