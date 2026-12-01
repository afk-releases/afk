import { describe, expect, it } from "vitest";
import { createAccount } from "./store/bound/accounts";
import { createClient } from "./store/bound/clients";
import { recordLimitReading } from "./store/bound/limit-readings";
import { setPool } from "./store/bound/pools";
import { createProduct } from "./store/bound/products";
import { limitStatuses } from "./limit-status";

// A week that resets in three days is four sevenths through: an even week reads 57%.
const inThreeDays = () => new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();

describe("the gauges' read (AFK-1946)", () => {
  it("says new starts wait on exactly the accounts the meter guard holds a product's starts on (AFK-3120)", async () => {
    const n = Math.random();
    const account = (name: string) => createAccount(`${name} ${n}`, `/tokens/${name.toLowerCase()}-${n}.token`);
    const week = (accountId: string, utilization: number) =>
      recordLimitReading({ accountId, window: "seven_day", resetsAt: inThreeDays(), utilization });
    // A client whose pool holds these members, with a product whose starts run on it unless `bare`.
    const pool = async (name: string, members: { accountId: string; stopAt?: number }[], bare = false) => {
      const client = await createClient(`${name} ${n}`);
      await setPool({ kind: "client", id: client.id }, members);
      if (!bare) await createProduct(`${name} ${n}`, { clientId: client.id });
    };
    const [used, idle, calm, unread, drained, lagging, leading, behind, ceiling, below] = await Promise.all(
      ["Used", "Idle", "Calm", "Unread", "Drained", "Lagging", "Leading", "Behind", "Ceiling", "Below"].map(account),
    );
    // Even is 57%: 80% is 23 ahead, 60% 3 ahead, 50% 7 behind, 90% 33 ahead.
    await pool("A", [{ accountId: used.id }]);
    await pool("C", [{ accountId: calm.id }]);
    // Ahead, but in a client's pool with no product: nothing's starts read it.
    await pool("U", [{ accountId: unread.id }], true);
    // 23 ahead and 7 behind: 8 together, so the guard holds nothing, though one's own lead is past 10.
    await pool("M", [{ accountId: drained.id }, { accountId: lagging.id }]);
    // 33 ahead and 3 ahead: 18 together, so both wait, though one's own lead is under 10.
    await pool("H", [{ accountId: leading.id }, { accountId: behind.id }]);
    // Past its ceiling the pick can't use it, so the guard reads only the one under its week.
    await pool("S", [{ accountId: ceiling.id, stopAt: 85 }, { accountId: below.id }]);
    for (const [a, u] of [[used, 0.8], [idle, 0.8], [calm, 0.6], [unread, 0.8], [drained, 0.8], [lagging, 0.5], [leading, 0.9], [behind, 0.6], [ceiling, 0.9], [below, 0.5]] as const) {
      await week(a.id, u);
    }
    const gauges = new Map((await limitStatuses()).map((g) => [g.accountId, g.startsWait]));
    expect(gauges.get(used.id)).toBe(true);
    expect(gauges.get(idle.id)).toBe(false);
    expect(gauges.get(calm.id)).toBe(false);
    expect(gauges.get(unread.id)).toBe(false);
    expect(gauges.get(drained.id)).toBe(false);
    expect(gauges.get(lagging.id)).toBe(false);
    expect(gauges.get(leading.id)).toBe(true);
    expect(gauges.get(behind.id)).toBe(true);
    expect(gauges.get(ceiling.id)).toBe(false);
    expect(gauges.get(below.id)).toBe(false);
  });

  it("carries when each window was last read, for the meters to say its age (AFK-2692)", async () => {
    const n = Math.random();
    const a = await createAccount(`Aged ${n}`, `/tokens/aged-${n}.token`);
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
    const fiveHourReset = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    await recordLimitReading({ accountId: a.id, at: twoDaysAgo, window: "seven_day", resetsAt: inThreeDays(), utilization: 0.84 });
    await recordLimitReading({ accountId: a.id, at: twoDaysAgo, window: "five_hour", resetsAt: fiveHourReset, utilization: 0.1 });
    const gauge = (await limitStatuses()).find((g) => g.accountId === a.id)!;
    expect(gauge.week).toMatchObject({ utilization: 84, readAt: twoDaysAgo });
    expect(gauge.fiveHour).toMatchObject({ readAt: twoDaysAgo });
  });
});
