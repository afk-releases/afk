import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * A cell's kept poll answers are one per process (AFK-5322, Verification
 * standard 2.15): the poll route's copy keeps a late gateway build, and the
 * kill switch's copy, in instrumentation, drops it. Its own file, because it
 * resets the module registry.
 */

afterEach(() => {
  vi.useRealTimers();
  vi.resetModules();
});

describe("a cell's kept poll answers, across bundles", () => {
  it("are kept for every copy, and dropped by any", async () => {
    vi.useFakeTimers();
    vi.resetModules();
    const route = await import("./poll-answer");
    vi.resetModules();
    const clocks = await import("./poll-answer");
    expect(clocks.answerBy).not.toBe(route.answerBy);
    let n = 0;
    // Each build's orders name it, the first taking 20 ms and every other none.
    const build = () => {
      const orders = { clients: [], build: ++n } as never;
      return n === 1 ? new Promise<never>((resolve) => setTimeout(() => resolve(orders), 20)) : Promise.resolve(orders);
    };
    const base = async () => ({ clients: [], chart: null, commands: [] });
    const answer = async (copy: typeof route) => {
      const a = copy.answerBy("cell-g", { base, gateway: build }, Date.now() + 10);
      await vi.advanceTimersByTimeAsync(10);
      return a;
    };
    expect((await answer(route)).left).toEqual(["its gateway orders"]);
    // The other copy carries the build the first kept.
    expect((await answer(clocks)).orders.gateway).toMatchObject({ build: 1 });
    await answer(route);
    expect((await answer(clocks)).orders.gateway).toMatchObject({ build: 3 });
    n = 0;
    expect((await answer(route)).left).toEqual(["its gateway orders"]);
    clocks.dropKeptOrders();
    expect((await answer(route)).orders.gateway).toMatchObject({ build: 2 });
    route.forgetPollAnswers("cell-g");
  });
});
