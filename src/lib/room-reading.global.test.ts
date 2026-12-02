import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The reservations are one reading per process (AFK-12491, Verification
 * standard 2.15). The leader's clock reads them in instrumentation's bundle,
 * and the spawn, the sweep and the pool route read them in their own:
 * loading the module twice under `vi.resetModules` makes those two copies,
 * and the reading and the pending picks one keeps reach the other. Its own
 * file, because it resets the module registry.
 */
afterEach(() => {
  vi.resetModules();
});

const T = Date.parse("2026-12-01T12:00:00.000Z");

describe("the reservations, across bundles", () => {
  it("are read by one copy and kept for the other, pending picks too", async () => {
    vi.resetModules();
    const clock = await import("./room-reading");
    vi.resetModules();
    const pick = await import("./room-reading");
    expect(pick.readRoom).not.toBe(clock.readRoom);
    clock.forgetRoom();
    expect(pick.reservedNow(T)).toBeNull();
    // Every job's stretch at $10, so a holder's estimate is $13.
    const { readStretchCosts } = await import("./stretch-costs");
    await readStretchCosts(T, async () => [{ sessionId: "x", job: "verify", size: null, startAt: T - 3 * 3_600_000, endAt: T - 2 * 3_600_000, usd: 10 }]);
    await clock.readRoom(T, {
      holders: async () => [{ sessionId: "s1", job: "verify", size: null, todoId: null, accountId: "a", lastCallAt: T - 60_000, stretchUsd: 8, recentUsd: 1, canRunAgain: true }],
      ended: async () => new Set<string>(),
    });
    pick.pendPick({ key: "todo-1", sessionId: null, accountId: "b", usd: 3 }, T);
    expect([...pick.reservedNow(T)!]).toEqual([["a", 5], ["b", 3]]);
    expect([...clock.holdingNow(T)]).toEqual([["a", 1], ["b", 1]]);
    pick.forgetRoom();
    expect(clock.reservedNow(T)).toBeNull();
  });
});
