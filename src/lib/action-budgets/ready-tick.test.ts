// First, so a module's own `promisify(execFile)` is of the counted one; then the home, before anything reads it.
import "../outside-count";
import "./home";
import { beforeAll, describe, expect, it } from "vitest";
import { markReadinessChecked } from "../store/bound/products";
import { placeRow } from "../store/bound/roadmap";
import { createTodo } from "../store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "../domain/todos";
import { todoKey } from "../order";
import { tick } from "../ready-sweep";
import { expectGrowth, measure, type Measure } from "../statement-budget";
import { forgetKept, grow, newBoard, quietDone, settle, type Board } from "./harness";

/**
 * The ready sweep's tick has a budget of its own (AFK-3676): paste, an
 * ask's close and a cell's raise each awaited one before they answered, and
 * their statements on the real board were the tick's (958 to 3,735 a
 * request in the week to 29 Oct 2026), not their own. The action budgets
 * hold the sweep out of their measures (`harness.ts`), so the tick is
 * measured here, on the same board at N, 2N and 3N, each step adding a
 * placed todo that needs nothing on each product, which the tick holds, as
 * a fresh store's local cell, at its ceiling of 0 (`DEFAULT_CEILING`), holds
 * every start.
 *
 * Its statements and subprocesses stay the same as the board grows, and it
 * makes at most `MOST` statements at N. No action awaits a tick before it
 * answers since AFK-3727, which nudges it instead (`nudgeTick`), so this is
 * the sweep's own cost, paid outside every request's note and count.
 */
const MOST = { statements: 87 };

/** A todo placed on each product and checked, needing nothing: the queue the tick reads. */
async function queueOn(b: Board) {
  for (const p of b.products) {
    const t = await createTodo(p.id, `Queued ${b.step++}`, BY_HUMAN);
    await markReadinessChecked([t.id]);
    await placeRow(BY_PLATFORM, p.id, todoKey(t.id));
  }
}

describe("the ready sweep's tick", () => {
  const sizes: Measure[] = [];

  beforeAll(async () => {
    const b = await newBoard();
    for (let i = 0; i < 3; i++) {
      await grow(b);
      await queueOn(b);
      // Once uncounted, as an action's warm call: what a process does once is not the tick's.
      await tick();
      await settle();
      forgetKept();
      sizes.push(await measure(() => tick()));
      await settle();
      if (process.env.AFK_BUDGET_DEBUG) process.stderr.write(`TICK ${sizes.at(-1)!.count} ${sizes.at(-1)!.spawned.length}\n`);
    }
    quietDone();
  }, 600_000);

  it("makes as many statements at 2N as at N, and at 3N as at 2N", () => {
    const [s, l, h] = sizes;
    expectGrowth("the ready tick", s, l, { growth: 0 });
    expectGrowth("the ready tick", l, h, { growth: 0 });
  });

  it("starts as many subprocesses at 2N as at N", () => {
    const [s, l] = sizes;
    expect(l.spawned.length, `the ready tick starts ${s.spawned.length} subprocesses at N and ${l.spawned.length} at 2N`).toBe(s.spawned.length);
  });

  it(`makes at most ${MOST.statements} statements at N`, () => {
    const at = sizes[0].count;
    expect(at, `the ready tick makes ${at} statements at N; its most is ${MOST.statements}${at < MOST.statements ? ": lower it" : ""}`).toBeLessThanOrEqual(MOST.statements);
  });
});
