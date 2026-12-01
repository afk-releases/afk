import { afterEach, describe, expect, it, vi } from "vitest";
import type { Account } from "./domain/clients";
import { lateLine, pinModelChoices } from "./todo-model";

/*
 * A press's deadline is read by `Date.now()`, while its timer runs on the
 * loop's own clock (AFK-10915). Faked, the two are one clock, and setting
 * `Date` back after the arm parts them as a busy loop can.
 */

const seat = { name: "Seat" } as Account;
const hung = { listed: () => new Promise<never>(() => {}) };

async function pressLagged(lag: number) {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "performance"] });
  const deadline = Date.now() + 300;
  let answer: unknown;
  void pinModelChoices(seat, "product", deadline, hung).then((a) => (answer = a));
  vi.setSystemTime(Date.now() - lag);
  await vi.advanceTimersByTimeAsync(300);
  return { deadline, answer: () => answer };
}

describe("a press's deadline on a seat that never answers (AFK-10915)", () => {
  afterEach(() => void vi.useRealTimers());

  it("answers late only once Date.now() reaches the deadline, where the timer ends a little before it", async () => {
    const press = await pressLagged(2);
    expect(press.answer()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2);
    expect(press.answer()).toEqual({ error: lateLine(seat) });
    expect(Date.now()).toBeGreaterThanOrEqual(press.deadline);
  });

  it("answers late at the armed wait where the wall clock was set back further, and waits no longer", async () => {
    const press = await pressLagged(60);
    expect(press.answer()).toEqual({ error: lateLine(seat) });
  });
});
