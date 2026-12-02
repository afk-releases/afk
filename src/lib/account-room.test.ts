import { describe, expect, it } from "vitest";
import { expectedCost, fits, PendingPicks, RESERVATION_MS, reservationOf, reservedByAccount, roomUsd, type Holder, type PendingPick } from "./account-room";

/** Room kept for running work (AFK-12490, its plan's Derived 2, 4, 5 and 6; AFK-12491's pending picks). */
const NOW = Date.parse("2026-12-01T12:00:00Z");
const MIN = 60_000;

function holder(over: Partial<Holder>): Holder {
  return { sessionId: "s1", accountId: "a", expected: 10, stretchUsd: 0, recentUsd: 0, lastCallAt: NOW - MIN, canRunAgain: true, ...over };
}

const pick = (key: string, accountId: string, usd: number, more: { at?: number; sessionId?: string | null } = {}): PendingPick => ({ key, sessionId: more.sessionId === undefined ? key : more.sessionId, accountId, usd, at: more.at ?? NOW });

describe("the estimate", () => {
  it("is the mean with the tuning's margin, and none without a mean", () => {
    expect(expectedCost(10, { margin: 0.2, recentMs: 15 * MIN })).toBeCloseTo(12);
    expect(expectedCost(null, { margin: 0.2, recentMs: 15 * MIN })).toBeNull();
  });
});

describe("a session's reservation", () => {
  it("holds its expected stretch less what the stretch has spent", () => {
    expect(reservationOf(10, 4, 1)).toBe(6);
  });

  it("holds what it spent in the recent floor once that is more, so a runaway never reads as finished", () => {
    expect(reservationOf(10, 30, 8)).toBe(8);
  });

  it("holds nothing with no estimate", () => {
    expect(reservationOf(null, 0, 8)).toBe(0);
  });
});

describe("what each account has reserved", () => {
  it("sums its holders and leaves out the asker's own", () => {
    const reserved = reservedByAccount([holder({}), holder({ sessionId: "s2", stretchUsd: 4 }), holder({ sessionId: "s3", accountId: "b" })], null, NOW, "s3");
    expect([...reserved]).toEqual([["a", 16]]);
  });

  it("drops a session an hour past its last call, or one that can't run again", () => {
    const reserved = reservedByAccount([holder({ lastCallAt: NOW - RESERVATION_MS }), holder({ sessionId: "s2", canRunAgain: false }), holder({ sessionId: "s3", lastCallAt: NOW - RESERVATION_MS + MIN })], null, NOW);
    expect([...reserved]).toEqual([["a", 10]]);
  });

  it("counts each pending pick, so a burst sees its own picks, and leaves out the asker's by key or session", () => {
    const pending = new PendingPicks();
    pending.add(pick("p1", "a", 5));
    pending.add(pick("todo-2", "b", 3, { sessionId: "p2" }));
    expect([...reservedByAccount([holder({})], pending, NOW, "p2")]).toEqual([["a", 15]]);
    expect([...reservedByAccount([holder({})], pending, NOW, "todo-2")]).toEqual([["a", 15]]);
  });

  it("sees a burst of 40 starts in one tick, each adding its estimate before the next reads the room", () => {
    const pending = new PendingPicks();
    for (let i = 0; i < 40; i++) pending.add(pick(`todo-${i}`, "a", 2.5, { sessionId: null }));
    expect(reservedByAccount([], pending, NOW).get("a")).toBe(100);
  });
});

describe("pending picks", () => {
  it("replace a retried start's own, and end when the meter shows the session, its spawn fails or an hour passes", () => {
    const pending = new PendingPicks();
    pending.add(pick("p1", "a", 5));
    pending.add(pick("p1", "b", 5, { at: NOW + MIN }));
    pending.add(pick("p2", "a", 2));
    pending.add(pick("p3", "a", 2));
    pending.add(pick("p4", "a", 2, { at: NOW - RESERVATION_MS }));
    expect(pending.live(NOW + MIN).map((p) => [p.key, p.accountId])).toEqual([
      ["p1", "b"],
      ["p2", "a"],
      ["p3", "a"],
    ]);
    pending.seen(["p2"]);
    pending.end("p3");
    expect(pending.live(NOW + MIN).map((p) => p.key)).toEqual(["p1"]);
    expect(pending.live(NOW + MIN + RESERVATION_MS)).toEqual([]);
  });

  it("hold one entry for a todo whose start is retried three times, each retry a session of its own", () => {
    const pending = new PendingPicks();
    for (const [i, s] of ["s1", "s2", "s3", "s4"].entries()) pending.add(pick("todo-1", "a", 5, { at: NOW + i * MIN, sessionId: s }));
    expect(pending.live(NOW + 4 * MIN)).toEqual([pick("todo-1", "a", 5, { at: NOW + 3 * MIN, sessionId: "s4" })]);
    pending.seen(["s3"]);
    expect(pending.live(NOW + 4 * MIN)).toHaveLength(1);
    pending.seen(["s4"]);
    expect(pending.live(NOW + 4 * MIN)).toEqual([]);
  });

  it("keep the spawn's account where the spawn's pick landed before the sweep's add, and take the session the sweep names", () => {
    const pending = new PendingPicks();
    pending.add(pick("todo-1", "b", 5, { sessionId: null }));
    pending.add(pick("todo-1", "a", 5, { sessionId: "s1" }), { keepAccount: true });
    expect(pending.live(NOW)).toEqual([pick("todo-1", "b", 5, { sessionId: "s1" })]);
  });

  it("end by the session a failed spawn or an ended session names", () => {
    const pending = new PendingPicks();
    pending.add(pick("todo-1", "a", 5, { sessionId: "s1" }));
    pending.end("s1");
    expect(pending.live(NOW)).toEqual([]);
  });

  it("hold a pick the meter never shows for an hour, and no longer", () => {
    const pending = new PendingPicks();
    pending.add(pick("todo-1", "a", 5, { sessionId: "s1" }));
    expect(pending.live(NOW + RESERVATION_MS - 1)).toHaveLength(1);
    expect(pending.live(NOW + RESERVATION_MS)).toEqual([]);
  });
});

describe("a window's room", () => {
  it("is its points below its top at its own price", () => {
    expect(roomUsd({ kind: "seven_day", utilization: 0.9, top: 0.97, usdPerPoint: 30 })).toBeCloseTo(210);
  });

  it("is none at or past its top", () => {
    expect(roomUsd({ kind: "seven_day", utilization: 0.98, top: 0.97, usdPerPoint: 30 })).toBe(0);
  });

  it("is none for five hours reading 0.99, which the store records for a full window", () => {
    expect(roomUsd({ kind: "five_hour", utilization: 0.99, top: 1, usdPerPoint: 8 })).toBe(0);
    expect(roomUsd({ kind: "five_hour", utilization: 0.98, top: 1, usdPerPoint: 8 })).toBeCloseTo(16);
  });

  it("is unknown with no price, so it doesn't constrain", () => {
    expect(roomUsd({ kind: "monthly_credits", utilization: 0.5, top: 1, usdPerPoint: null })).toBeNull();
  });
});

describe("the fit", () => {
  const week = { kind: "seven_day" as const, utilization: 0.5, top: 1, usdPerPoint: 10 };
  const five = { kind: "five_hour" as const, utilization: 0.5, top: 1, usdPerPoint: 1 };

  it("needs every window to cover the work after what is reserved", () => {
    expect(fits([week, five], 20, 30)).toBe(true);
    expect(fits([week, five], 20, 31)).toBe(false);
    expect(fits([week], 490, 11)).toBe(false);
  });

  it("passes a window with no price", () => {
    expect(fits([{ ...five, usdPerPoint: null }], 1_000, 1_000)).toBe(true);
  });
});
