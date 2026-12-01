import { beforeAll, describe, it } from "vitest";
import { macPerson } from "./people";
import { readOrders } from "./order-read";
import { invalidateProjection } from "./projection";
import { invalidatePaceSpend } from "./pace-read";
import { forgetReads } from "./read-memo";
import { addUnits, boardProduct, expectGrowth, measure, type BoardProduct, type Measure } from "./statement-budget";

/**
 * A cold read of the orders (AFK-2801): after an install, or at the hour
 * the projection's averages fall out of their cache, `readOrders` reads
 * every product's averages afresh. It must read them in the same statements
 * however many products there are, so the budget is taken with the cache
 * forgotten, at N, 2N and 3N products. Its own file, because it reads the
 * process's one store.
 */
const N = 2;
const UNITS = 2;

const cold = async (): Promise<Measure> => {
  invalidateProjection();
  invalidatePaceSpend();
  forgetReads();
  return measure(() => readOrders());
};

describe("statement budgets: a cold read of the orders", () => {
  const at: Measure[] = [];

  beforeAll(async () => {
    await macPerson();
    const board: BoardProduct[] = [];
    for (let step = 0; step < 3; step++) {
      for (let i = 0; i < N; i++) {
        const p = await boardProduct(`Cold ${board.length + 1}`);
        await addUnits(p, UNITS);
        board.push(p);
      }
      // Once warm, so what the read makes once a process is not counted.
      await readOrders();
      at.push(await cold());
    }
  }, 180_000);

  it("makes as many statements at 2N products as at N", () => {
    expectGrowth("a cold readOrders()", at[0], at[1], { growth: 0 });
  });

  it("makes as many statements at 3N products as at 2N", () => {
    expectGrowth("a cold readOrders()", at[1], at[2], { growth: 0 });
  });
});
