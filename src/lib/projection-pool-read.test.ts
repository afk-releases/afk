import { beforeEach, describe, expect, it } from "vitest";
import { createAccount } from "./store/bound/accounts";
import { recordLimitReadings } from "./store/bound/limit-readings";
import { createProduct } from "./store/bound/products";
import { createSession } from "./store/bound/sessions";
import { recordTurnSpend } from "./store/bound/spend";
import { createTodo } from "./store/bound/todo-writes";
import { BY_HUMAN } from "./domain/todos";
import { forgetFiveHourRates, forgetPoolRates, usdPerFiveHourPointOf, usdPerPointOf } from "./projection-pool-read";

/**
 * Each subscription's dollars a point (AFK-12487): its five hours' beside
 * its week's, each read off its own book, kept an hour.
 */
const run = Math.random().toString(36).slice(2, 8);
let made = 0;
const subscription = () => createAccount(`Rates ${run} ${++made}`, `/tmp/rates-${run}-${made}.key`);

beforeEach(() => {
  forgetPoolRates();
  forgetFiveHourRates();
});

describe("usdPerFiveHourPointOf", () => {
  it("reads each account's five hours now beside its week, and nothing for one that never reported five hours", async () => {
    const [sub, quiet] = [await subscription(), await subscription()];
    const product = await createProduct(`Rates ${run} ${++made}`);
    const todo = await createTodo(product.id, "Spend", BY_HUMAN);
    const session = await createSession("todo", todo.id, "Do");
    // Five hours read from 10 to 60 points over $385, $7.70 a point; the week over the same spend from 30 to 42.5, $30.80.
    await recordLimitReadings([
      { accountId: sub.id, at: "2026-11-30T08:05:00.000Z", window: "five_hour", resetsAt: "2026-11-30T13:00:00.000Z", utilization: 0.1 },
      { accountId: sub.id, at: "2026-11-30T12:00:00.000Z", window: "five_hour", resetsAt: "2026-11-30T13:00:00.000Z", utilization: 0.6 },
      { accountId: sub.id, at: "2026-11-30T08:05:00.000Z", window: "seven_day", resetsAt: "2026-12-03T21:00:00.000Z", utilization: 0.3 },
      { accountId: sub.id, at: "2026-11-30T12:00:00.000Z", window: "seven_day", resetsAt: "2026-12-03T21:00:00.000Z", utilization: 0.425 },
      { accountId: quiet.id, at: "2026-11-30T08:05:00.000Z", window: "seven_day", resetsAt: "2026-12-03T21:00:00.000Z", utilization: 0.1 },
    ]);
    await recordTurnSpend({ accountId: sub.id, sessionId: session.id, eventSeq: 1, at: "2026-11-30T10:00:00.000Z", cumUsd: 385, cliProcess: "p" });
    const now = Date.parse("2026-11-30T12:30:00.000Z");
    const fiveHours = await usdPerFiveHourPointOf([sub.id, quiet.id], now);
    expect(fiveHours.get(sub.id)).toBeCloseTo(7.7);
    expect(fiveHours.has(quiet.id)).toBe(false);
    expect((await usdPerPointOf([sub.id], now)).get(sub.id)).toBeCloseTo(30.8);

    // Kept for the hour: a later reading moves it only once the hour is up.
    await recordLimitReadings([{ accountId: sub.id, at: "2026-11-30T12:40:00.000Z", window: "five_hour", resetsAt: "2026-11-30T13:00:00.000Z", utilization: 0.71 }]);
    expect((await usdPerFiveHourPointOf([sub.id], now + 60_000)).get(sub.id)).toBeCloseTo(7.7);
    expect((await usdPerFiveHourPointOf([sub.id], now + 3_600_000)).get(sub.id)).toBeCloseTo(385 / 61);
  });
});
