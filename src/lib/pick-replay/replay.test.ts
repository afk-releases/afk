import { describe, expect, it } from "vitest";
import { pickFrom } from "../account-pick";
import { backtest } from "./backtest";
import { stretchesOf, waitsForAccount, type Bucket, type Dataset, type Reading, type SessionCalls, type WindowSpend } from "./data";
import { ReplayPool, type Ceilings } from "./pool";
import { Replay, rewriteUsd, todaysPick, type ReplayPick } from "./replay";
import { reportOf } from "./report";
import { monthAt, readWindows, segmentsFrom } from "./windows";

/**
 * The pool backtest (AFK-12489) on made-up stretches: two subscriptions, A
 * resetting first, each week priced at $10 a point by its readings.
 */
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const T = Date.parse("2026-10-20T12:00:00.000Z");

const A_RESET = T + 3 * DAY;
const B_RESET = T + 5 * DAY;

/** A week read twice before T, rising 10 points for $100 of the ledger: $10 a point. */
function week(id: string, resetsAt: number, now: number): { readings: Reading[]; spend: WindowSpend } {
  return {
    readings: [
      [id, "seven_day", T - 2 * DAY, resetsAt, now - 0.1],
      [id, "seven_day", T - HOUR, resetsAt, now],
    ],
    spend: [id, "seven_day", resetsAt, 100],
  };
}

/** A session's calls: a bucket every five minutes from `start`, each with a context of 100,000 tokens. */
function calls(sessionId: string, job: string, start: number, usd: number[]): SessionCalls {
  return { sessionId, job, buckets: usd.map((u, i): Bucket => [start + i * 5 * MIN, u, 100_000, "a", "opus-5-5"]) };
}

function dataset(over: Partial<Dataset> & { aWeek?: number; bWeek?: number; stopAt?: number | null }): Dataset {
  const a = week("a", A_RESET, over.aWeek ?? 0.5);
  const b = week("b", B_RESET, over.bWeek ?? 0.2);
  const stopAt = over.stopAt === undefined ? null : over.stopAt;
  return {
    accounts: [
      { id: "a", name: "A", provider: "subscription" },
      { id: "b", name: "B", provider: "subscription" },
    ],
    pool: [{ at: 0, members: [{ accountId: "a", stopAt }, { accountId: "b", stopAt }] }],
    sessions: {},
    calls: [],
    ...over,
    readings: [...a.readings, ...b.readings, ...(over.readings ?? [])],
    windowSpend: [a.spend, b.spend, ...(over.windowSpend ?? [])],
  };
}

function replay(data: Dataset, pick: ReplayPick = todaysPick, ceilings: Ceilings = "then") {
  const stretches = stretchesOf(data);
  const pool = new ReplayPool(data.accounts, data.pool, segmentsFrom(data, T, T + 7 * DAY), ceilings);
  const run = new Replay(pool, stretches, pick, []).run(T + DAY);
  const byId = new Map(run.outcomes.map((o) => [o.stretch.sessionId, o]));
  return { run, pool, byId, report: reportOf(run, pool, { from: T, until: T + DAY }) };
}

describe("the dataset's stretches", () => {
  it("cuts a session's calls where an hour or more passes between buckets", () => {
    const c = calls("s1", "do", T, [1, 1]);
    c.buckets.push([T + 5 * MIN + HOUR, 2, 1, "a", "opus-5-5"]);
    const s = stretchesOf({ calls: [c], sessions: { s1: { title: "Do AFK-1", size: "M" } } });
    expect(s.map((x) => [x.startAt, x.buckets.length, x.size, x.waits])).toEqual([
      [T, 2, "M", true],
      [T + 5 * MIN + HOUR, 1, "M", true],
    ]);
  });

  it("waits for a Do and a role's scheduled work, and starts everything else at once", () => {
    const cases: [string, string | null][] = [
      ["do", null],
      ["tech_lead", "Codebase pass · afk"],
      ["tech_lead", "Work review · afk"],
      ["ops_manager", "Promote · stg-hub"],
      ["ops_manager", "Candidate for staging · afk"],
      ["delivery_lead", "Events · afk"],
      ["tech_lead", "Questions from AFK-1"],
      ["delivery_lead", "Incident · afk"],
      ["verify", "Verify AFK-1"],
      ["research", null],
    ];
    expect(cases.map(([job, title]) => waitsForAccount(job, title))).toEqual([true, true, true, true, true, true, false, false, false, false]);
  });
});

describe("each account's windows", () => {
  it("opens a window at a new reset and at a reset its holder used, and takes up the last reading before the replay", () => {
    const readings: Reading[] = [
      ["a", "seven_day", T - 2 * DAY, A_RESET, 0.7],
      ["a", "seven_day", T - DAY, A_RESET, 0.8],
      ["a", "seven_day", T + DAY, A_RESET, 0.1],
      ["a", "seven_day", A_RESET + HOUR, A_RESET + 7 * DAY, 0.02],
    ];
    const segments = segmentsFrom({ readings, windowSpend: [] }, T, A_RESET + 8 * DAY);
    expect(segments.map((s) => [s.from, s.endsAt, s.initial])).toEqual([
      [T, T + DAY, 0.8],
      [T + DAY, A_RESET, 0.1],
      [A_RESET, A_RESET + 7 * DAY, 0],
      [A_RESET + 7 * DAY, A_RESET + 8 * DAY, 0],
    ]);
  });

  it("reads five hours by their real resets, though they drift by minutes", () => {
    const readings: Reading[] = [
      ["a", "five_hour", T, T + 2 * HOUR, 0.1],
      ["a", "five_hour", T + 10 * MIN, T + 2 * HOUR - 20 * MIN, 0.2],
      ["a", "five_hour", T + 3 * HOUR, T + 7 * HOUR, 0.05],
    ];
    expect(readWindows(readings).map((w) => [w.from, w.resetsAt])).toEqual([
      [T + 2 * HOUR - 5 * HOUR, T + 2 * HOUR],
      [T + 2 * HOUR, T + 7 * HOUR],
    ]);
  });

  it("reads a Kiro seat's month of credits as its readings stand, and rolls it on at its reset", () => {
    const reset = Date.parse("2026-11-01T00:00:00.000Z");
    const [month] = segmentsFrom({ readings: [["k", "monthly_credits", T, reset, 0.4], ["k", "monthly_credits", T + DAY, reset, 0.6]], windowSpend: [] }, T, reset);
    expect([monthAt(month, T + 2 * DAY), monthAt(month, reset + DAY)]).toEqual([
      { utilization: 0.6, resetsAt: "2026-11-01T00:00:00.000Z" },
      { utilization: 0, resetsAt: "2026-12-01T00:00:00.000Z" },
    ]);
  });
});

describe("the replay through today's pick", () => {
  it("starts a stretch at its real time on the soonest reset, and moves it with a rewrite once that week fills", () => {
    const { byId, pool } = replay(dataset({ calls: [calls("s1", "do", T, [200, 200, 100, 100, 100])] }));
    const s1 = byId.get("s1")!;
    expect([s1.accountId, s1.waitedMs, s1.offFirst]).toEqual(["a", 0, false]);
    // A at 50 points takes $500 at $10 a point: full at the third bucket, after which the rest goes to B.
    expect(s1.moves).toEqual([{ at: T + 10 * MIN, from: "a", to: "b", filled: "seven_day", rewriteUsd: rewriteUsd("opus-5-5", 100_000) }]);
    expect(pool.windowAt("b", "seven_day", T + HOUR)!.points).toBeCloseTo(20);
  });

  it("prices a rewrite as a write to the hour's cache, less the read it would have been", () => {
    expect(rewriteUsd("opus-5-5", 100_000)).toBeCloseTo((100_000 * (8 - 0.2)) / 1e6);
  });

  it("passes over an account at its ceiling, and holds none where every ceiling is 100%", () => {
    const data = dataset({ stopAt: 50, calls: [calls("s1", "do", T, [10])] });
    expect([replay(data).byId.get("s1")!.accountId, replay(data, todaysPick, "none").byId.get("s1")!.accountId]).toEqual(["b", "a"]);
  });

  it("moves at a full five hours, and starts on that account again once they reset", () => {
    const five: Reading[] = [
      ["a", "five_hour", T - 2 * HOUR, T + HOUR, 0.4],
      ["a", "five_hour", T - 10 * MIN, T + HOUR, 0.9],
    ];
    const data = dataset({ readings: five, windowSpend: [["a", "five_hour", T + HOUR, 50]], calls: [calls("s1", "do", T, [5, 5, 5]), calls("s2", "do", T + 2 * HOUR, [1])] });
    const { byId } = replay(data);
    expect(byId.get("s1")!.moves.map((m) => [m.at, m.to, m.filled])).toEqual([[T + 5 * MIN, "b", "five_hour"]]);
    expect(byId.get("s2")!.accountId).toBe("a");
  });

  it("holds a Do back while every account is at its ceiling, and starts it once a reset its holder used frees one", () => {
    const data = dataset({ stopAt: 10, bWeek: 0.6, calls: [calls("s1", "do", T, [1])] });
    const { byId, report } = replay({ ...data, readings: [...data.readings, ["b", "seven_day", T + 2 * HOUR, B_RESET, 0]] });
    expect([byId.get("s1")!.accountId, byId.get("s1")!.waitedMs]).toEqual(["b", 2 * HOUR]);
    expect(report.waits.dos).toMatchObject({ stretches: 1, waited: 1, meanMin: 120 });
  });
});

describe("another pick in the same model", () => {
  // A pick that gives an account only to work of $50 or less until T+30m, then to anything.
  const fitsSmall: ReplayPick = (ask) => {
    const usd = ask.work.stretch.buckets.reduce((s, b) => s + b[1], 0);
    return usd <= 50 || ask.now >= T + 30 * MIN ? pickFrom(ask.members, { now: ask.now }) : { account: null, passed: [], backAt: null };
  };

  it("keeps a held Do's place while a smaller one that fits starts", () => {
    const data = dataset({ calls: [calls("big1", "do", T, [60]), calls("small", "do", T + 5 * MIN, [10]), calls("big2", "do", T + 10 * MIN, [60])] });
    const { byId } = replay(data, fitsSmall);
    expect(["big1", "small", "big2"].map((s) => byId.get(s)!.waitedMs)).toEqual([30 * MIN, 0, 20 * MIN]);
  });

  it("starts work that doesn't wait wherever the pick gives an account, while a Do waits", () => {
    const doesntWait: ReplayPick = (ask) => (ask.work.stretch.waits ? { account: null, passed: [], backAt: null } : pickFrom(ask.members, { now: ask.now }));
    const data = dataset({ calls: [calls("d", "do", T, [1]), calls("v", "verify", T, [1])] });
    const { byId } = replay(data, doesntWait);
    expect([byId.get("d")!.accountId, byId.get("v")!.accountId]).toEqual([null, "a"]);
  });

  it("is told what runs on each account, and reports work given an account other than the first", () => {
    const seen: number[] = [];
    const second: ReplayPick = (ask) => {
      seen.push(ask.running.length);
      return { account: ask.members[1].account, passed: [] };
    };
    const { byId, report } = replay(dataset({ calls: [calls("s1", "do", T, [1, 1, 1]), calls("s2", "do", T + 5 * MIN, [2])] }), second);
    expect([byId.get("s1")!.accountId, byId.get("s1")!.offFirst, seen]).toEqual(["b", true, [0, 1]]);
    expect(report.offFirst).toEqual({ stretches: 2, usd: 5 });
  });
});

describe("the report", () => {
  it("gives each week's points unspent at its reset and past its ceiling", () => {
    // B at 20 points with a ceiling of 25: $50 takes it to 25, and the $60 after it, already running, to 31.
    const data = dataset({ aWeek: 1, stopAt: 25, calls: [calls("s1", "do", T, [50, 60])] });
    const { report } = replay(data);
    expect(report.weeks.find((w) => w.accountId === "b")).toMatchObject({ read: 31, pastCeiling: 6, unspent: 69 });
  });

  it("runs end to end over a dataset, under the ceilings then and with none", () => {
    const data = dataset({ stopAt: 60, calls: [calls("s1", "do", T, [200, 200, 100, 100]), calls("s2", "verify", T + 5 * MIN, [1])] });
    const then = backtest(data, { ceilings: "then" });
    const none = backtest(data, { ceilings: "none" });
    expect([then.stretches, then.usd, then.rewrites.moves, none.rewrites.moves]).toEqual([2, 601, 1, 1]);
    expect([then.waits.atOnce.waited, then.offFirst.stretches]).toEqual([0, 0]);
  });
});
