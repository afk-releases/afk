import { describe, expect, it } from "vitest";
import type { PoolMember } from "./account-pick";
import { countedResets, onLastDay, readResets, resetsLine } from "./account-resets";
import type { Account, AccountResets } from "./domain/clients";
import { guardPool, meterClause, meterHold, METER_RESERVE_POINTS, METER_TAIL_POINTS, poolRate, RATE_WINDOW_MS, withoutResets, type WeekRow } from "./meter-rule";

/**
 * Claude resets in hand as the meter guard's room (AFK-10638), on the pool
 * afk's own work ran on at 06:44 UTC on 26 Nov 2026, when the guard held
 * every new Do while three resets sat unused. The weekly readings are the
 * board's own from that morning, under neutral names.
 */

const NOW = Date.parse("2026-11-26T06:44:00.000Z");

function account(id: string, over: Partial<Account> = {}): Account {
  return {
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
    createdAt: "2026-10-01T00:00:00.000Z",
    ...over,
  };
}

const held = (n: number, until = "2026-12-10"): AccountResets => ({ held: n, until, recordedAt: "2026-11-26T06:00:00.000Z", usedAt: null });

/** Each subscription's stored weekly rows around the window, raw (0–1), as `listPoolWeekRows` reads them. */
const ROWS: Record<string, [string, number][]> = {
  // Full, its week back at 08:00 on 27 Nov: the next one back.
  alpha: [["2026-11-22T13:06:56.498Z", 1]],
  // Past its 98% ceiling.
  bravo: [["2026-11-23T11:34:07.327Z", 0.99]],
  charlie: [["2026-11-25T23:45:01.673Z", 0.52]],
  delta: [
    ["2026-11-26T02:21:34.413Z", 0.25],
    ["2026-11-26T04:45:57.477Z", 0.26],
    ["2026-11-26T05:00:56.587Z", 0.27],
    ["2026-11-26T05:24:30.856Z", 0.28],
    ["2026-11-26T05:36:53.498Z", 0.29],
    ["2026-11-26T05:48:24.000Z", 0.3],
    ["2026-11-26T06:01:49.716Z", 0.31],
    ["2026-11-26T06:34:01.649Z", 0.32],
    ["2026-11-26T06:43:57.150Z", 0.33],
  ],
  echo: [
    ["2026-11-26T03:38:18.870Z", 0.2],
    ["2026-11-26T03:48:37.409Z", 0.21],
    ["2026-11-26T04:01:42.092Z", 0.22],
    ["2026-11-26T04:08:47.853Z", 0.23],
    ["2026-11-26T04:17:45.511Z", 0.24],
    ["2026-11-26T04:28:19.265Z", 0.25],
    ["2026-11-26T04:35:36.755Z", 0.26],
    ["2026-11-26T04:42:20.021Z", 0.27],
    ["2026-11-26T04:53:51.909Z", 0.28],
    ["2026-11-26T05:18:10.662Z", 0.29],
    ["2026-11-26T06:04:28.587Z", 0.3],
  ],
};
const RESETS_AT: Record<string, string> = {
  alpha: "2026-11-27T08:00:00.000Z",
  bravo: "2026-11-27T16:00:00.000Z",
  charlie: "2026-11-30T21:00:00.000Z",
  delta: "2026-11-28T21:00:00.000Z",
  echo: "2026-11-29T17:00:00.000Z",
};
const rows: WeekRow[] = Object.entries(ROWS).flatMap(([id, list]) => list.map(([at, utilization]) => ({ accountId: id, at, resetsAt: RESETS_AT[id], utilization })));

/** The pool at 06:44, every member at a ceiling of 98, with `resets` on whichever hold them. */
function nov26(resets: Record<string, AccountResets> = {}, over: Record<string, Partial<Account>> = {}): PoolMember[] {
  return Object.keys(ROWS).map((id) => ({
    account: account(id, { ...(resets[id] ? { resets: resets[id] } : {}), ...over[id] }),
    stopAt: 98,
    week: { utilization: ROWS[id].at(-1)![1], resetsAt: RESETS_AT[id] },
    budget: null,
  }));
}

describe("resets in hand as the guard's room, on 26 Nov 2026 at 06:44 UTC (AFK-10638)", () => {
  it("held new starts with no reset in hand", () => {
    const members = nov26();
    const rate = poolRate(members, rows, NOW)!;
    // 8 points on one and 10 on another over the 3 hours: 6 an hour.
    expect(rate).toBeCloseTo(6);
    const pool = guardPool(members, NOW);
    // 65 + 68 + 46 points to the ceilings on the three with room.
    expect(pool.room).toBeCloseTo(179);
    expect(pool.back).toMatchObject({ accountId: "alpha", resets: false });
    expect(pool.heldResets).toBe(0);
    // 149 past the reserve and the tail, against about 152 until alpha is back.
    const hold = meterHold("Acme", pool, rate, NOW)!;
    expect(hold.why).toMatchObject({ rule: "room" });
    expect(hold.why.rule === "room" && hold.why.resets).toBeUndefined();
    expect(hold.clause).toBe("Acme's subscriptions would run low at the last 3 hours' rate before alpha is usable again");
  });

  it("starts them with three resets in hand, each a whole week to its ceiling", () => {
    const members = nov26({ alpha: held(1), bravo: held(1), charlie: held(1) });
    const pool = guardPool(members, NOW);
    expect(pool.heldResets).toBe(3);
    expect(pool.resetRoom).toBe(3 * 98);
    expect(meterHold("Acme", pool, poolRate(members, rows, NOW), NOW)).toBeNull();
    // The guard counting none, which is what asks for one, still holds.
    expect(meterHold("Acme", withoutResets(pool), poolRate(members, rows, NOW), NOW)).not.toBeNull();
  });

  it("names the resets it counted where it holds all the same, and keeps its reserve, tail and rate window", () => {
    expect(METER_RESERVE_POINTS).toBe(10);
    expect(METER_TAIL_POINTS).toBe(20);
    expect(RATE_WINDOW_MS).toBe(3 * 3_600_000);
    // One reset on a ceiling of 1: a point of room, which 6 an hour outruns.
    const members = nov26({ charlie: held(1) }).map((m) => (m.account.id === "charlie" ? { ...m, stopAt: 1 } : m));
    const hold = meterHold("Acme", guardPool(members, NOW), 6, NOW)!;
    expect(hold.why.rule === "room" && hold.why.resets).toBe(1);
    expect(hold.line).toBe("Acme's subscriptions would run low at the last 3 hours' rate before alpha is usable again, counting 1 reset in hand; new starts wait");
    const back = { accountId: "a", name: "alpha", at: RESETS_AT.alpha, resets: true };
    expect(meterClause("Acme", 2, { rule: "room", room: 1, rate: 6, back, resets: 3 })).toBe(
      "Acme's subscriptions would run low at the last 3 hours' rate before alpha's week resets, counting 3 resets in hand",
    );
    // The fallback, with no rate, is a pace a reset doesn't move.
    expect(meterClause("Acme", 2, { rule: "ahead", ahead: 12 })).toBe("Acme's subscriptions are 12 points ahead of their weeks");
  });

  it("counts none on a subscription held by its credential or its provider's stop", () => {
    const members = nov26(
      { alpha: held(1), bravo: held(1) },
      { alpha: { tokenRefusedAt: "2026-11-26T05:00:00.000Z" }, bravo: { providerStop: { at: "2026-11-26T05:00:00.000Z", reason: "billing" } } },
    );
    expect(guardPool(members, NOW).heldResets).toBe(0);
  });

  it("counts one on a subscription stamped out of usage, or at a full week", () => {
    const stamped = nov26({ charlie: held(2) }, { charlie: { usageLimit: { at: "2026-11-26T06:00:00.000Z", until: RESETS_AT.charlie } } });
    expect(guardPool(stamped, NOW)).toMatchObject({ heldResets: 2, resetRoom: 196 });
    expect(guardPool(nov26({ alpha: held(1) }), NOW)).toMatchObject({ heldResets: 1, resetRoom: 98 });
  });
});

describe("when a reset counts (AFK-10638)", () => {
  const sub = (resets: AccountResets) => account("a", { resets });

  it("stops counting from the start of its last usable day, London time", () => {
    // Winter: London is UTC, so 10 Dec starts at midnight UTC.
    expect(countedResets(sub(held(2)), Date.parse("2026-12-09T23:59:59.000Z"))).toBe(2);
    expect(countedResets(sub(held(2)), Date.parse("2026-12-10T00:00:00.000Z"))).toBe(0);
    // Summer: 10 Jun starts at 23:00 UTC on the 9th.
    expect(countedResets(sub(held(1, "2027-06-10")), Date.parse("2027-06-09T22:59:59.000Z"))).toBe(1);
    expect(countedResets(sub(held(1, "2027-06-10")), Date.parse("2027-06-09T23:00:00.000Z"))).toBe(0);
  });

  it("is on its last day through that London day, and no longer after", () => {
    expect(onLastDay(sub(held(1)), Date.parse("2026-12-09T23:59:59.000Z"))).toBe(false);
    expect(onLastDay(sub(held(1)), Date.parse("2026-12-10T12:00:00.000Z"))).toBe(true);
    expect(onLastDay(sub(held(1)), Date.parse("2026-12-11T00:00:00.000Z"))).toBe(false);
    expect(onLastDay(sub(held(0)), Date.parse("2026-12-10T12:00:00.000Z"))).toBe(false);
  });

  it("counts none on any provider but a subscription", () => {
    expect(countedResets(account("k", { provider: "kiro", resets: held(1) }), NOW)).toBe(0);
  });
});

describe("what the Resets dialog sends (AFK-10638)", () => {
  it("takes a whole count from 0, and a last day while one or more is held", () => {
    expect(readResets({ held: "3", until: "2026-12-10" })).toEqual({ held: 3, until: "2026-12-10" });
    expect(readResets({ held: "", until: "" })).toEqual({ held: 0, until: null });
    expect(readResets({ held: 0, until: "2026-12-10" })).toEqual({ held: 0, until: null });
    expect(readResets({ held: 1, until: "" })).toEqual({ error: "Give the last day the resets can be used." });
    expect(readResets({ held: 1, until: "2026-02-30" })).toEqual({ error: "Give the last day the resets can be used." });
    expect(readResets({ held: 1.5, until: "2026-12-10" })).toEqual({ error: "Resets held must be a whole number from 0." });
    expect(readResets({ held: -1, until: "2026-12-10" })).toEqual({ error: "Resets held must be a whole number from 0." });
  });
});

describe("the row's line (AFK-10638)", () => {
  const week = "2026-11-30T21:00:00.000Z";
  const line = (resets: AccountResets, now = NOW) => resetsLine(account("a", { resets }), week, now);

  it("says each state as the Words table gives it", () => {
    expect(line(held(0))).toBeNull();
    expect(line(held(1))).toBe("1 reset in hand, usable until Thu 10 Dec");
    expect(line(held(3))).toBe("3 resets in hand, usable until Thu 10 Dec");
    expect(line(held(1), Date.parse("2026-12-10T09:00:00.000Z"))).toBe("1 reset in hand, usable today only");
    const used = { ...held(2), usedAt: "2026-11-26T09:41:00.000Z" };
    expect(line(used, Date.parse("2026-11-26T10:00:00.000Z"))).toBe("Reset used at 09:41, Thu 26 Nov · 2 in hand, usable until Thu 10 Dec");
    const last = { held: 0, until: null, recordedAt: null, usedAt: "2026-11-26T09:41:00.000Z" };
    expect(line(last, Date.parse("2026-11-26T10:00:00.000Z"))).toBe("Reset used at 09:41, Thu 26 Nov");
  });

  it("drops the use once the subscription's own week next resets, and says nothing of resets past their last day", () => {
    const last = { held: 0, until: null, recordedAt: null, usedAt: "2026-11-23T09:41:00.000Z" };
    // Used in the week before the one resetting on 30 Nov.
    expect(line(last, Date.parse("2026-11-26T10:00:00.000Z"))).toBeNull();
    expect(line(held(1), Date.parse("2026-12-11T09:00:00.000Z"))).toBeNull();
    expect(resetsLine(account("k", { provider: "anthropic", resets: held(1) }), null, NOW)).toBeNull();
  });
});
