import { describe, expect, it } from "vitest";
import type { PoolMember } from "./account-pick";
import type { Account } from "./domain/clients";
import { monthsFrom } from "./limit-share";
import {
  cappedSeat,
  FIRST_GUESS_USD_PER_POINT,
  guardPool,
  guardReadings,
  METER_GUARD_POINTS,
  METER_GUARD_SETTING,
  meterGuardPoints,
  METER_RESERVE_POINTS,
  METER_TAIL_POINTS,
  meterClause,
  meterHold,
  meterLine,
  pointsAhead,
  poolRate,
  poolRise,
  poolTail,
  RATE_WINDOW_MS,
  rowsSince,
  seatUsdPerPoint,
  START_SPEND_MS,
  startSpend,
  startsUnseen,
  type WeekReading,
  type WeekRow,
} from "./meter-rule";
import { readMeterGuardPoints, tierOneGate } from "./meter-guard";
import { deleteSetting, setSetting } from "./store/bound/settings";

// Half way through a week that resets in 3.5 days: an even week reads 50%.
const NOW = Date.parse("2026-10-25T12:00:00.000Z");
const RESETS = "2026-10-29T00:00:00.000Z";
const HOUR = 3_600_000;
const WEEK_MS = 7 * 24 * HOUR;
const reading = (accountId: string, percent: number, resetsAt = RESETS) => ({ accountId, percent, resetsAt });
// The fallback's input: readings with no rate to read, so room and the next back don't count.
const even = (readings: WeekReading[]) => ({ readings, room: 0, back: null });

describe("the meter guard's fallback, with no rate to read (AFK-1946)", () => {
  it("holds a client's new starts once its one subscription is more than 10 points ahead of its week", () => {
    expect(METER_GUARD_POINTS).toBe(10);
    expect(pointsAhead([reading("a", 60)], NOW)).toBe(10);
    expect(meterHold("Acme", even([reading("a", 60)]), null, NOW)).toBeNull();
    expect(meterHold("Acme", even([reading("a", 62)]), null, NOW)).toEqual({
      clientName: "Acme",
      accountIds: ["a"],
      why: { rule: "ahead", ahead: 12 },
      ahead: 12,
      line: "Acme's subscription is 12 points ahead of its week; new starts wait",
      clause: "Acme's subscription is 12 points ahead of its week",
    });
    // Behind its week, or with no reading, nothing holds.
    expect(meterHold("Acme", even([reading("a", 30)]), null, NOW)).toBeNull();
    expect(meterHold("Acme", even([]), null, NOW)).toBeNull();
  });

  it("holds at the points an installation sets in meter_guard_points, and at 10 where it set none (AFK-8998)", async () => {
    expect(meterHold("Acme", even([reading("a", 56)]), null, NOW, 5)?.ahead).toBe(6);
    expect(meterHold("Acme", even([reading("a", 55)]), null, NOW, 5)).toBeNull();
    expect([null, "", "x", "-1", "101", "7.5", "0"].map(meterGuardPoints)).toEqual([10, 10, 10, 10, 10, 7.5, 0]);
    try {
      await setSetting(METER_GUARD_SETTING, "4");
      expect(await readMeterGuardPoints()).toBe(4);
    } finally {
      await deleteSetting(METER_GUARD_SETTING);
    }
    expect(await readMeterGuardPoints()).toBe(METER_GUARD_POINTS);
  });

  it("averages a pool's subscriptions, so one drained ahead of the other holds only while both run ahead", () => {
    // 90% and 40% of even weeks at 50%: 40 points ahead and 10 behind, 15 together.
    const pool = [reading("a", 90), reading("b", 40)];
    expect(pointsAhead(pool, NOW)).toBe(15);
    expect(meterHold("Acme", even(pool), null, NOW)!.line).toBe("Acme's subscriptions are 15 points ahead of their weeks; new starts wait");
    // 21 points between two reads as 10.5, never as the 10 it is past.
    expect(meterHold("Acme", even([reading("a", 71), reading("b", 50)]), null, NOW)!.line).toBe(
      "Acme's subscriptions are 10.5 points ahead of their weeks; new starts wait",
    );
    expect(meterHold("Acme", even([reading("a", 70), reading("b", 50)]), null, NOW)).toBeNull();
  });

  it("leaves out a reading of a week already reset", () => {
    expect(pointsAhead([reading("a", 99, "2026-10-25T11:00:00.000Z")], NOW)).toBeNull();
    expect(pointsAhead([reading("a", 99, "2026-10-25T11:00:00.000Z"), reading("b", 62)], NOW)).toBe(12);
  });

  it("says one point in the singular", () => {
    expect(meterLine("Acme", 1, { rule: "ahead", ahead: 1 })).toBe("Acme's subscription is 1 point ahead of its week; new starts wait");
  });

  it("names and counts only the readings it averaged", () => {
    const hold = meterHold("Acme", even([reading("a", 99, "2026-10-25T11:00:00.000Z"), reading("b", 62)]), null, NOW)!;
    expect(hold.accountIds).toEqual(["b"]);
    expect(hold.line).toBe("Acme's subscription is 12 points ahead of its week; new starts wait");
  });
});

const at = (ms: number) => new Date(NOW + ms).toISOString();
function member(id: string, used: number, gone: number, stopAt: number | null = null, over: Partial<Account> = {}): PoolMember {
  return {
    account: {
      id,
      name: id,
      provider: "subscription",
      tokenPath: `/tokens/${id}`,
      providerSettings: {},
      modelMap: {},
      isDefault: false,
      tokenRefusedAt: null,
      holder: null,
      budgets: { daily: null, weekly: null, monthly: null },
      providerStop: null,
      usageLimit: null,
      credentialUnreadable: null,
      toolsByCommand: false,
      createdAt: at(-WEEK_MS),
      ...over,
    },
    stopAt,
    week: { utilization: used / 100, resetsAt: at((1 - gone / 100) * WEEK_MS) },
    budget: null,
  };
}

describe("the members the guard reads (AFK-3115)", () => {
  // A pool as All clients' stood on 27 Oct: initech 42 points ahead, but over its ceiling of 98.
  const pool = (ceiling: number) => [
    member("acme", 22, 12),
    member("globex", 40, 28),
    member("initech", 99, 57, ceiling),
    member("umbrella", 77, 62),
  ];

  it("leaves out a member past its ceiling, which can spend no more of its week", () => {
    const read = guardReadings(pool(98), NOW);
    expect(read.map((r) => r.accountId).sort()).toEqual(["acme", "globex", "umbrella"]);
    const hold = meterHold("Fixture", even(read), null, NOW)!;
    expect(hold.why.rule === "ahead" && hold.why.ahead).toBeCloseTo(37 / 3);
    expect(hold.accountIds.sort()).toEqual(["acme", "globex", "umbrella"]);
    expect(hold.line).toBe("Fixture's subscriptions are 12.3 points ahead of their weeks; new starts wait");
  });

  it("puts it back once its ceiling is lifted", () => {
    const read = guardReadings(pool(100), NOW);
    expect(read).toHaveLength(4);
    const hold = meterHold("Fixture", even(read), null, NOW)!;
    expect(hold.why.rule === "ahead" && hold.why.ahead).toBeCloseTo(79 / 4);
  });

  it("leaves out a member under a running usage-limit stamp", () => {
    const stamped = member("globex", 40, 28, null, { usageLimit: { at: at(-3_600_000), until: at(3_600_000) } });
    expect(guardReadings([member("acme", 22, 12), stamped], NOW).map((r) => r.accountId)).toEqual(["acme"]);
  });

  it("holds nothing where no member is usable: the pool's own line says so", () => {
    const read = guardReadings([member("initech", 99, 57, 98), member("Full", 100, 80)], NOW);
    expect(read).toEqual([]);
    expect(meterHold("Fixture", even(read), null, NOW)).toBeNull();
    expect(meterHold("Fixture", guardPool([member("initech", 99, 57, 98)], NOW), 5, NOW)).toBeNull();
  });
});

describe("the room rule: hold only where the room won't last until the next one is back (AFK-8265)", () => {
  // 18 Nov 2026 at 09:00 UTC: three subscriptions at their 98% ceiling, the soonest back in 45 hours;
  // one subscription at 84% and another at 0%, with their weeks resetting later.
  const nov18 = (more: PoolMember[] = []) => [
    member("first", 98, 100 - (45 / 168) * 100, 98),
    member("second", 98, 100 - (53 / 168) * 100, 98),
    member("third", 98, 100 - (84 / 168) * 100, 98),
    member("busy", 84, 100 - (104 / 168) * 100, 98),
    member("fresh", 0, 100 - (132 / 168) * 100, 98),
    ...more,
  ];

  it("reads the room on the usable subscriptions and the next back from any in the pool", () => {
    const pool = guardPool(nov18(), NOW);
    expect(pool.readings.map((r) => r.accountId).sort()).toEqual(["busy", "fresh"]);
    // 14 points on one and 98 on the other: 112.
    expect(pool.room).toBeCloseTo(112);
    expect(pool.back).toMatchObject({ accountId: "first", name: "first", resets: false });
    expect(Date.parse(pool.back!.at) - NOW).toBeCloseTo(45 * HOUR, -3);
  });

  it("holds 18 Nov's pool at a rate of 5 points an hour, and not at 1.5", () => {
    const pool = guardPool(nov18(), NOW);
    // 82 points past the reserve and the tail, against 225 at 5 an hour and 67.5 at 1.5.
    const held = meterHold("Acme", pool, 5, NOW)!;
    expect(held.why).toMatchObject({ rule: "room", room: 112, rate: 5 });
    expect(held.accountIds.sort()).toEqual(["busy", "fresh"]);
    expect(held.line).toBe("Acme's subscriptions would run low at the last 3 hours' rate before first is usable again; new starts wait");
    expect(held.clause).toBe("Acme's subscriptions would run low at the last 3 hours' rate before first is usable again");
    expect(meterHold("Acme", pool, 1.5, NOW)).toBeNull();
    // The old rule held that pool at 1.5 too, 11 points ahead: it no longer does.
    expect(meterHold("Acme", even(pool.readings), null, NOW)).not.toBeNull();
  });

  it("holds exactly where the room less the reserve and the tail is no more than the rate times the hours", () => {
    expect(METER_RESERVE_POINTS).toBe(10);
    expect(METER_TAIL_POINTS).toBe(20);
    // 60 points of room, a week resetting in 10 hours: 30 points to spend.
    const pool = { readings: [reading("a", 40, at(10 * HOUR))], room: 60, back: { accountId: "a", name: "a", at: at(10 * HOUR), resets: true } };
    expect(meterHold("Acme", pool, 3, NOW)).not.toBeNull();
    expect(meterHold("Acme", pool, 2.99, NOW)).toBeNull();
    // With no spend at all it holds only once the room is down to the reserve and the tail.
    expect(meterHold("Acme", { ...pool, room: 30 }, 0, NOW)).not.toBeNull();
    expect(meterHold("Acme", { ...pool, room: 31 }, 0, NOW)).toBeNull();
  });

  it("says a usable subscription's week resetting as Overview's account line does, and one subscription in the singular", () => {
    const pool = guardPool([member("acme@x", 90, 99, 98)], NOW);
    expect(pool.back).toMatchObject({ accountId: "acme@x", resets: true });
    const held = meterHold("Acme", pool, 5, NOW)!;
    expect(held.line).toBe("Acme's subscription would run low at the last 3 hours' rate before acme@x's week resets; new starts wait");
    expect(meterClause("Acme", 2, held.why)).toBe("Acme's subscriptions would run low at the last 3 hours' rate before acme@x's week resets");
  });

  it("takes a held subscription's usage-limit stamp as its return, and none from one held by its credential", () => {
    const stamped = member("stamped", 40, 10, null, { usageLimit: { at: at(-HOUR), until: at(2 * HOUR) } });
    const refused = member("refused", 10, 99, null, { tokenRefusedAt: at(-HOUR) });
    const pool = guardPool([member("acme", 50, 50), stamped, refused], NOW);
    expect(pool.back).toMatchObject({ accountId: "stamped", resets: false, at: at(2 * HOUR) });
    expect(guardPool([member("acme", 50, 50), refused], NOW).back).toMatchObject({ accountId: "acme", resets: true });
  });

  it("never reads a paid account or a Kiro seat", () => {
    const kiro = member("kiro", 10, 99, null, { provider: "kiro" });
    const pool = guardPool([member("acme", 50, 50), kiro], NOW);
    expect(pool.readings.map((r) => r.accountId)).toEqual(["acme"]);
    expect(pool.back!.accountId).toBe("acme");
  });
});

describe("the pool's rate (AFK-8265)", () => {
  const since = NOW - RATE_WINDOW_MS;
  const row = (accountId: string, atMs: number, percent: number, resetsAt = RESETS): WeekRow => ({
    accountId,
    at: new Date(atMs).toISOString(),
    resetsAt,
    utilization: percent / 100,
  });
  const members = [member("a", 0, 50), member("b", 0, 50)];

  it("is the pool's rise from each level at the window's start to now, over the window", () => {
    // a from 60 to 75 and b flat at 20 from before the window: 15 points in 3 hours.
    const rows = [row("a", since - HOUR, 60), row("a", since + HOUR, 68), row("a", NOW - 1, 75), row("b", since - 5 * HOUR, 20)];
    expect(poolRate(members, rows, NOW)).toBeCloseTo(5);
  });

  it("keeps the rise of a subscription that reached its ceiling inside the window", () => {
    const ceilinged = [member("a", 98, 50, 98), member("b", 3, 50, 98)];
    // a climbed from 89 to its ceiling, then b took the work from 0: the pool's burn stays 4 an hour.
    const rows = [row("a", since - HOUR, 89), row("a", since + 2 * HOUR, 98), row("b", since - HOUR, 0), row("b", NOW - 1, 3)];
    expect(guardPool(ceilinged, NOW).readings.map((r) => r.accountId)).toEqual(["b"]);
    expect(poolRate(ceilinged, rows, NOW)).toBeCloseTo(4);
  });

  it("counts a week that reset inside the window from 0, and no fall", () => {
    const reset = new Date(since + HOUR).toISOString();
    const rows = [
      row("a", since - HOUR, 95, reset),
      row("a", since + 30 * 60_000, 97, reset),
      row("a", since + 2 * HOUR, 6, new Date(since + HOUR + WEEK_MS).toISOString()),
      // b wobbles a point down and back, as the provider's readings do.
      row("b", since - HOUR, 40),
      row("b", since + HOUR, 39),
      row("b", NOW - 1, 40),
    ];
    // 2 points before a's reset and 6 after: 8 in 3 hours.
    expect(poolRate(members, rows, NOW)).toBeCloseTo(8 / 3);
  });

  it("can't be read where the readings reach back less than an hour, so the guard falls back", () => {
    expect(poolRate(members, [], NOW)).toBeNull();
    expect(poolRate(members, [row("a", NOW - 50 * 60_000, 10), row("a", NOW - 1, 20)], NOW)).toBeNull();
    // From its first row an hour and a half back: 10 points in 1.5 hours.
    expect(poolRate(members, [row("a", NOW - 1.5 * HOUR, 10), row("a", NOW - 1, 20)], NOW)).toBeCloseTo(10 / 1.5);
  });

  it("reads only the pool's subscriptions", () => {
    const rows = [row("a", since - HOUR, 10), row("a", NOW - 1, 13), row("other", since - HOUR, 0), row("other", NOW - 1, 90)];
    expect(poolRate(members, rows, NOW)).toBeCloseTo(1);
    expect(poolRate([member("a", 0, 50, null, { provider: "kiro" })], rows, NOW)).toBeNull();
  });
});

describe("where the rate's rows begin (AFK-8265)", () => {
  it("asks from the window's start floored to the minute, so reads in one request share it", () => {
    const now = Date.parse("2026-11-18T09:00:41.123Z");
    expect(rowsSince(now)).toBe("2026-11-18T06:00:00.000Z");
    expect(rowsSince(now + 15_000)).toBe(rowsSince(now));
  });

  it("still reaches the level at the window's start", () => {
    const now = Date.parse("2026-11-18T09:00:41.123Z");
    expect(Date.parse(rowsSince(now))).toBeLessThanOrEqual(now - RATE_WINDOW_MS);
  });
});

describe("the starts a lift lets through (AFK-11620)", () => {
  const row = (accountId: string, atMs: number, percent: number, resetsAt = RESETS): WeekRow => ({ accountId, at: new Date(atMs).toISOString(), resetsAt, utilization: percent / 100 });
  const members = [member("a", 0, 50), member("b", 0, 50)];
  // 60 points of room, a week resetting in 10 hours, 2 points an hour: 10 points past the rate, the reserve and the tail.
  const pool = { readings: [reading("a", 40, at(10 * HOUR))], room: 60, back: { accountId: "a", name: "a", at: at(10 * HOUR), resets: true } };

  it("prices a start at the pool's rise over 7 days, over the starts the sweep made in them, and at nothing with none", () => {
    expect(START_SPEND_MS).toBe(7 * 24 * HOUR);
    const week = [row("a", NOW - 8 * 24 * HOUR, 10), row("a", NOW - HOUR, 40), row("b", NOW - 2 * 24 * HOUR, 5), row("b", NOW - 1, 25)];
    const { rise } = poolRise(members, week, { now: NOW, ms: START_SPEND_MS });
    // 30 points on a from its level before the 7 days, and 25 on b from 0, its week beginning inside them: 55.
    expect(rise).toBeCloseTo(55);
    expect(startSpend(rise, 110)).toBeCloseTo(0.5);
    expect(startSpend(rise, 0)).toBeNull();
  });

  it("reads the rate's rise as the rate does, over its 3 hours", () => {
    const since = NOW - RATE_WINDOW_MS;
    const rows = [row("a", since - HOUR, 60), row("a", since + HOUR, 68), row("a", NOW - 1, 75), row("b", since - 5 * HOUR, 20)];
    expect(poolRise(members, rows, { now: NOW, ms: RATE_WINDOW_MS })).toEqual({ rise: expect.closeTo(15), hours: 3 });
    expect(poolRate(members, rows, NOW)).toBeCloseTo(15 / 3);
  });

  it("counts a start whole as it starts, less as the rate's window passes it, and not once it has", () => {
    expect(startsUnseen([NOW, NOW], NOW)).toBe(2);
    expect(startsUnseen([NOW - RATE_WINDOW_MS / 4], NOW)).toBeCloseTo(0.75);
    expect(startsUnseen([NOW - RATE_WINDOW_MS, NOW - 2 * RATE_WINDOW_MS], NOW)).toBe(0);
  });

  it("counts what the starts will spend against the room, so the guard holds once it is spent", () => {
    expect(meterHold("Acme", pool, 2, NOW)).toBeNull();
    expect(meterHold("Acme", { ...pool, unseen: 9.9 }, 2, NOW)).toBeNull();
    expect(meterHold("Acme", { ...pool, unseen: 10 }, 2, NOW)?.why).toMatchObject({ rule: "room", room: 50 });
    // With no rate to read the fallback holds as before: the starts have nothing to be counted against.
    expect(meterHold("Acme", { ...even([reading("a", 30)]), unseen: 1000 }, null, NOW)).toBeNull();
  });
});

describe("tier-1 upkeep past the guard (AFK-3084)", () => {
  const row = (todoId: string, clientId: string, resting = false) => ({ todoId, ref: todoId.toUpperCase(), productId: `p-${clientId}`, clientId, resting });

  it("lets one tier-1 todo of each client past at a time, and nothing scored lower", () => {
    const gate = tierOneGate([row("a1", "a"), row("a2", "a"), row("b1", "b")], []);
    expect(gate.past("t3")).toBe(false);
    expect(gate.past("a1")).toBe(true);
    gate.started("a1");
    expect(gate.past("a2")).toBe(false);
    expect(gate.past("b1")).toBe(true);
    expect(gate.inFlight("p-a")).toEqual(["A1"]);
  });

  it("counts a live or resting tier-1 Do of the client as one in flight", () => {
    expect(tierOneGate([row("a1", "a"), row("a2", "a")], ["a1"]).past("a2")).toBe(false);
    const resting = tierOneGate([row("a1", "a", true), row("a2", "a")], []);
    expect(resting.past("a2")).toBe(false);
    expect(resting.inFlight("p-a")).toEqual(["A1"]);
  });
});

describe("a pooled Kiro seat with a cap, read on its month (AFK-10678)", () => {
  // The seat's month began on 1 Oct and resets on 1 Nov: at NOW, 24.5 of its 31 days are gone, an even month 79%.
  const MONTH_RESETS = "2026-11-01T00:00:00.000Z";
  const HOURS_LEFT = (Date.parse(MONTH_RESETS) - NOW) / HOUR;
  function seat(id: string, used: number, limit: number | null = 10_000, stopAt: number | null = null, over: Partial<Account> = {}, resetsAt = MONTH_RESETS): PoolMember {
    const m = member(id, used, 0, stopAt, { provider: "kiro", providerSettings: { creditPrice: 0.04 }, ...over });
    return { ...m, week: { utilization: used / 100, resetsAt, monthly: true, limit } };
  }
  const monthRow = (accountId: string, atMs: number, percent: number, resetsAt = MONTH_RESETS): WeekRow => ({
    accountId,
    at: new Date(atMs).toISOString(),
    resetsAt,
    utilization: percent / 100,
    monthly: true,
  });
  const weekRow = (accountId: string, atMs: number, percent: number, resetsAt = RESETS): WeekRow => ({ accountId, at: new Date(atMs).toISOString(), resetsAt, utilization: percent / 100 });

  it("reads a capped seat's room to its own ceiling in dollars, at its allowance times its price, and its credits resetting as the next back", () => {
    const s = seat("kiro@acme.test", 70, 10_000, 98);
    expect(cappedSeat(s)).toBe(true);
    // 10,000 credits at $0.04: $4 a point.
    expect(seatUsdPerPoint(s)).toBeCloseTo(4);
    const pool = guardPool([s], NOW);
    expect(pool.unit).toBe("usd");
    expect(pool.readings).toEqual([{ accountId: "kiro@acme.test", percent: 70, resetsAt: MONTH_RESETS, startsAt: "2026-10-01T00:00:00.000Z" }]);
    // 28 points to its ceiling of 98, at $4.
    expect(pool.room).toBeCloseTo(112);
    expect(pool.back).toEqual({ accountId: "kiro@acme.test", name: "kiro@acme.test", at: MONTH_RESETS, resets: true, seat: true });
    // Credits left at its own reset are lost, so it keeps no reserve.
    expect(pool.reserve).toBe(0);
    expect(pool.seats).toBe(1);
  });

  it("never reads a seat with no cap, whatever Kiro wrote for its allowance", () => {
    for (const limit of [null, 999_999, 0]) {
      const s = seat("kiro", 0, limit);
      expect(cappedSeat(s)).toBe(false);
      expect(guardPool([s], NOW)).toEqual({ readings: [], room: 0, back: null, heldResets: 0, resetRoom: 0 });
    }
    // Beside a subscription, the pool stays one of subscriptions alone, in points.
    const pool = guardPool([member("acme", 50, 50), seat("kiro", 0, null)], NOW);
    expect(pool.unit).toBeUndefined();
    expect(pool.readings.map((r) => r.accountId)).toEqual(["acme"]);
  });

  it("holds on the fallback at its lead on an even month, as its gauge reads it", () => {
    const pool = guardPool([seat("kiro", 91)], NOW);
    expect(pointsAhead(pool.readings, NOW)).toBe(12);
    const held = meterHold("Acme", { ...pool, room: 0, back: null }, null, NOW)!;
    expect(held.why).toEqual({ rule: "ahead", ahead: 12 });
    expect(held.line).toBe("Acme's Kiro seat is 12 points ahead of its month; new starts wait");
    expect(held.seats).toBe(1);
    // Read as a week, 91% at a week's pace would be 41 points ahead or behind, never 12.
    expect(meterHold("Acme", { ...pool, room: 0, back: null }, null, NOW, 12)).toBeNull();
    const two = guardPool([seat("k1", 91), seat("k2", 92)], NOW);
    expect(meterHold("Acme", { ...two, room: 0, back: null }, null, NOW)!.line).toBe("Acme's Kiro seats are 12.5 points ahead of their months; new starts wait");
    const mixed = guardPool([seat("k1", 91), member("acme", 63, 50)], NOW);
    expect(meterHold("Acme", { ...mixed, room: 0, back: null }, null, NOW)!.line).toBe(
      "Acme's model accounts are 12.5 points ahead of their weeks and months; new starts wait",
    );
  });

  it("holds under the room rule where its room less the tail won't last until its credits reset", () => {
    const pool = { ...guardPool([seat("kiro@acme.test", 70, 10_000, 98)], NOW), tail: 20 };
    // $112 less no reserve and a $20 tail: $92 against the rate over the hours to 1 Nov.
    const holds = 92 / HOURS_LEFT;
    expect(meterHold("Acme", pool, holds + 0.001, NOW)).toMatchObject({
      why: { rule: "room", room: 112 },
      line: "Acme's Kiro seat would run low at the last 3 hours' rate before kiro@acme.test's credits reset; new starts wait",
      clause: "Acme's Kiro seat would run low at the last 3 hours' rate before kiro@acme.test's credits reset",
      when: "kiro@acme.test's credits reset",
      seats: 1,
    });
    expect(meterHold("Acme", pool, holds - 0.001, NOW)).toBeNull();
  });

  it("takes a held seat's usage-limit stamp as its return, with no reserve", () => {
    const stamped = seat("stamped", 40, 10_000, null, { usageLimit: { at: at(-HOUR), until: at(2 * HOUR) } });
    const pool = guardPool([seat("kiro", 50), stamped], NOW);
    expect(pool.back).toEqual({ accountId: "stamped", name: "stamped", at: at(2 * HOUR), resets: false, seat: true });
    expect(pool.reserve).toBe(0);
    expect(meterHold("Acme", { ...pool, tail: 0 }, 1_000, NOW)!.line).toBe(
      "Acme's Kiro seat would run low at the last 3 hours' rate before stamped is usable again; new starts wait",
    );
  });

  it("keeps a subscription's 10 points as the reserve where it is next back, at its dollars a point", () => {
    // The subscription's week resets in about 3.5 days, before the seat's month.
    const pool = guardPool([seat("kiro", 50), member("acme", 50, 50, 98)], NOW, (id) => (id === "acme" ? 25 : undefined));
    expect(pool.back).toMatchObject({ accountId: "acme", resets: true });
    expect(pool.back!.seat).toBeUndefined();
    expect(pool.reserve).toBeCloseTo(METER_RESERVE_POINTS * 25);
    // 50 points at $4 and 48 at $25.
    expect(pool.room).toBeCloseTo(50 * 4 + 48 * 25);
    // A subscription the forecast has no rate for takes its first guess.
    expect(guardPool([seat("kiro", 50), member("acme", 50, 50, 98)], NOW).reserve).toBeCloseTo(METER_RESERVE_POINTS * FIRST_GUESS_USD_PER_POINT);
  });

  it("counts a subscription's resets in hand at its dollars a point beside a seat, under the pool's own noun (AFK-10638)", () => {
    const resets = { held: 1, until: "2099-12-10", recordedAt: null, usedAt: null };
    const members = [seat("kiro@acme.test", 90, 10_000, 98), member("acme", 90, 50, 98, { resets })];
    const pool = guardPool(members, NOW, (id) => (id === "acme" ? 25 : undefined));
    // One reset is one more ceiling of the subscription's, 98 points at $25.
    expect(pool).toMatchObject({ unit: "usd", heldResets: 1, resetRoom: 98 * 25 });
    const held = meterHold("Acme", { ...pool, tail: 0 }, 1_000_000, NOW)!;
    expect(held.clause).toBe("Acme's model accounts would run low at the last 3 hours' rate before acme's week resets, counting 1 reset in hand");
  });

  it("reads seats and subscriptions in dollars, so a point of a month never counts as a point of a week", () => {
    // A subscription at 50% of its week and a seat at 80% of its month, its ceiling 98 and its credits resetting in 10 hours.
    const soon = new Date(NOW + 10 * HOUR).toISOString();
    const members = [member("acme", 50, 50, 98), seat("kiro", 80, 10_000, 98, {}, soon)];
    const since = NOW - RATE_WINDOW_MS;
    // The seat climbs 12 points in the last 3 hours; the subscription sits still.
    const rows = [monthRow("kiro", since - HOUR, 68, soon), monthRow("kiro", NOW - 1, 80, soon), weekRow("acme", since - HOUR, 50)];
    const usd = (id: string) => (id === "acme" ? 30 : undefined);
    const pool = { ...guardPool(members, NOW, usd), tail: poolTail(members, rows, NOW, usd)! };
    const rate = poolRate(members, rows, NOW, usd)!;
    // 12 points at $4 in 3 hours.
    expect(rate).toBeCloseTo(16);
    // Its rows show those 12 points over the 4 hours between them, so its busiest 3 hours hold 9: $36.
    expect(pool.tail).toBeCloseTo(36);
    // $1,440 and $72 of room, less the tail, against $160 at that rate until the seat's reset: no hold.
    expect(pool.room).toBeCloseTo(48 * 30 + 18 * 4);
    expect(meterHold("Acme", pool, rate, NOW)).toBeNull();
    // Summed as points, 66 of room less 30 against 4 points an hour for 10 hours, it would hold.
    expect(meterHold("Acme", { readings: pool.readings, room: 66, back: pool.back }, 4, NOW)).not.toBeNull();
  });

  it("reads a seat's rate from its month's rows, counting from 0 at the start of a month that began inside the window", () => {
    // A month that began an hour ago, read at 2% half an hour ago: 2 points over the hour since it began.
    const began = NOW - HOUR;
    const resets = monthsFrom(new Date(began).toISOString(), 1);
    const members = [seat("kiro", 2, 10_000, null, {}, resets)];
    expect(poolRate(members, [monthRow("kiro", NOW - HOUR / 2, 2, resets)], NOW)).toBeCloseTo(2 * 4);
    // A reset inside the window counts the new month from 0, and the old month's rise before it.
    const since = NOW - RATE_WINDOW_MS;
    const old = new Date(since + HOUR).toISOString();
    const rows = [monthRow("kiro", since - HOUR, 95, old), monthRow("kiro", since + HOUR / 2, 97, old), monthRow("kiro", NOW - 1, 4, resets)];
    expect(poolRate(members, rows, NOW)).toBeCloseTo(((2 + 4) * 4) / 3);
  });

  it("reads the tail as the busiest 3 hours of the pool's own last 7 days, and none for subscriptions alone", () => {
    const members = [seat("kiro", 60)];
    const rows = [
      // 8 days back, outside the lookback: its 40 points never count.
      monthRow("kiro", NOW - 8 * 24 * HOUR, 0),
      monthRow("kiro", NOW - 8 * 24 * HOUR + HOUR, 40),
      // 3 days back, 5 points in 2 hours, with a wobble down in its share that its credits used, which it reads, never show.
      { ...monthRow("kiro", NOW - 73 * HOUR, 40), credits: 4_000 },
      { ...monthRow("kiro", NOW - 72 * HOUR, 42), credits: 4_200 },
      { ...monthRow("kiro", NOW - 71.5 * HOUR, 41), credits: 4_200 },
      { ...monthRow("kiro", NOW - 71 * HOUR, 45), credits: 4_500 },
      // Yesterday, 4 points over 4 hours, then 11 over the 21 hours since.
      monthRow("kiro", NOW - 25 * HOUR, 45),
      monthRow("kiro", NOW - 21 * HOUR, 49),
      monthRow("kiro", NOW - 1, 60),
    ];
    // The 5 points at $4.
    expect(poolTail(members, rows, NOW)).toBeCloseTo(20);
    // A gap in the readings never reads as a burst: 20 points over 5 days is half a point in any 3 hours.
    expect(poolTail(members, [monthRow("kiro", NOW - 121 * HOUR, 20), monthRow("kiro", NOW - HOUR, 40)], NOW)).toBeCloseTo(0.5 * 4);
    expect(poolTail(members, [], NOW)).toBe(0);
    expect(poolTail([member("acme", 50, 50)], [weekRow("acme", NOW - HOUR, 10), weekRow("acme", NOW - 1, 20)], NOW)).toBeNull();
  });

  it("takes the tail over only the hours left before a seat's own reset, so its last credits are spent", () => {
    // 96% of a 98% ceiling: $8 of room, nothing spending, a $27 tail.
    const hold = (hoursLeft: number, over: Partial<Account> = {}) => {
      const resets = new Date(NOW + hoursLeft * HOUR).toISOString();
      const pool = { ...guardPool([seat("kiro@acme.test", 96, 10_000, 98, over, resets)], NOW), tail: 27 };
      return meterHold("Acme", pool, 0, NOW);
    };
    // 3 hours or more away, the whole tail: $8 less $27 holds.
    expect(hold(5)).not.toBeNull();
    expect(hold(3)).not.toBeNull();
    // An hour away, a third of it, $9: still more than the room.
    expect(hold(1)).not.toBeNull();
    // Half an hour away, $4.50 of tail: what starts now spends past the reset, into the next month.
    expect(hold(0.5)).toBeNull();
    // A held seat's return is no reset: its tail stays whole.
    const stamped = seat("stamped", 40, 10_000, null, { usageLimit: { at: at(-HOUR), until: at(HOUR / 2) } });
    const pool = { ...guardPool([seat("kiro", 96, 10_000, 98), stamped], NOW), tail: 27 };
    expect(pool.back).toMatchObject({ accountId: "stamped", resets: false });
    expect(meterHold("Acme", pool, 0, NOW)).not.toBeNull();
    // Nor is a subscription's week resetting: a pool of subscriptions alone holds as it did.
    const subs = guardPool([member("acme", 90, 100 * (1 - HOUR / 2 / WEEK_MS), 98)], NOW);
    expect(subs.back).toMatchObject({ accountId: "acme", resets: true });
    expect(meterHold("Acme", subs, 0, NOW)).not.toBeNull();
  });

  it("reads a seat's rise from its credits used, so an allowance raised mid-month reads as no fall", () => {
    // As on 21 Nov: 830.7 of 1,000 credits, then the allowance raised to 10,000, then 133 credits more.
    const members = [seat("kiro", 9.637)];
    const since = NOW - RATE_WINDOW_MS;
    const credits = (atMs: number, used: number, limit: number): WeekRow => ({ ...monthRow("kiro", atMs, (used / limit) * 100), credits: used });
    const rows = [credits(since - HOUR, 830.7, 1_000), credits(since + HOUR, 830.7, 10_000), credits(NOW - 1, 963.7, 10_000)];
    // 133 credits at $0.04 over 3 hours.
    expect(poolRate(members, rows, NOW)).toBeCloseTo((133 * 0.04) / 3);
    // The 133 credits over the 2 hours between their readings: all of it inside the busiest 3 hours.
    expect(poolTail(members, rows, NOW)).toBeCloseTo(133 * 0.04);
    const bare = rows.map(({ credits: _, ...r }) => r);
    // A row with no credits stored starts its rise again from where it fell.
    expect(poolRate(members, bare, NOW)).toBeCloseTo(((9.637 - 8.307) * 4) / 3);
    expect(poolTail(members, bare, NOW)).toBeCloseTo((9.637 - 8.307) * 4);
  });
});
