import { describe, expect, it } from "vitest";
import {
  creditsCapped,
  KIRO_NO_CAP,
  accountWindows,
  currentStrideWindow,
  currentWindow,
  fillRates,
  gaugeTone,
  paceLine,
  weekPace,
  monthNow,
  monthsBetweenResets,
  monthsFrom,
  monthStart,
  ownWindowRate,
  pointsFor,
  windowsInRange,
  WEEK_MS,
  FIVE_HOUR_MS,
} from "./limit-share";

/**
 * The account's own window, and the share rule (AFK-316). The resetsAt
 * values below are the three seven-day windows this board has ever
 * observed, exactly a week apart: 2026-09-07, -14, -21T21:00Z.
 */
const RESETS_09_07 = "2026-09-07T21:00:00.000Z";
const RESETS_09_14 = "2026-09-14T21:00:00.000Z";
const RESETS_09_21 = "2026-09-21T21:00:00.000Z";
const OBSERVED = [RESETS_09_07, RESETS_09_14, RESETS_09_21];

describe("accountWindows", () => {
  it("finds the three windows this board has ever observed, each seven days wide", () => {
    // `to` is exactly the third window's own resetsAt — half-open, so it
    // excludes the fourth window that starts at that same instant.
    const windows = accountWindows("2026-09-06T00:00:00Z", RESETS_09_21, OBSERVED);
    expect(windows).toEqual([
      { startsAt: "2026-08-31T21:00:00.000Z", resetsAt: RESETS_09_07 },
      { startsAt: RESETS_09_07, resetsAt: RESETS_09_14 },
      { startsAt: RESETS_09_14, resetsAt: RESETS_09_21 },
    ]);
  });

  it("strides backward past the earliest observed reading rather than stopping there", () => {
    // A window three weeks before the earliest ever seen — nothing read it,
    // but the stride still generates its bounds. `to` stays short of that
    // window's own resetsAt (08-17T21:00), so the next one along is not
    // pulled in too.
    const windows = accountWindows("2026-08-17T00:00:00Z", "2026-08-17T20:00:00Z", OBSERVED);
    expect(windows).toEqual([
      { startsAt: "2026-08-10T21:00:00.000Z", resetsAt: "2026-08-17T21:00:00.000Z" },
    ]);
  });

  it("answers nothing with no reading ever stored", () => {
    expect(accountWindows("2026-09-01T00:00:00Z", "2026-09-08T00:00:00Z", [])).toEqual([]);
  });

  it("finds only the window a zero-width range falls in", () => {
    const windows = accountWindows(RESETS_09_14, RESETS_09_14, OBSERVED);
    expect(windows).toHaveLength(0); // half-open: resetsAt itself belongs to the *next* window
    const justInside = new Date(Date.parse(RESETS_09_14) - 1).toISOString();
    expect(accountWindows(justInside, justInside, OBSERVED)).toEqual([
      { startsAt: RESETS_09_07, resetsAt: RESETS_09_14 },
    ]);
  });
});

describe("currentWindow / currentStrideWindow", () => {
  it("finds the window containing now", () => {
    expect(currentWindow("2026-09-16T12:00:00Z", OBSERVED)).toEqual({
      startsAt: RESETS_09_14,
      resetsAt: RESETS_09_21,
    });
  });

  it("strides a five-hour window the same way, on its own cadence", () => {
    const resets = ["2026-09-19T02:30:00.000Z", "2026-09-19T07:30:00.000Z"];
    expect(currentStrideWindow("2026-09-19T08:00:00Z", resets, FIVE_HOUR_MS)).toEqual({
      startsAt: "2026-09-19T07:30:00.000Z",
      resetsAt: "2026-09-19T12:30:00.000Z",
    });
  });

  it("rolls forward past a stale resetsAt to find the window actually current now", () => {
    // The only reading ever taken named a window that reset days ago.
    const windows = windowsInRange(
      "2026-09-19T10:00:00Z",
      "2026-09-19T10:00:00Z",
      [RESETS_09_14],
      WEEK_MS,
    );
    expect(windows).toEqual([{ startsAt: RESETS_09_14, resetsAt: RESETS_09_21 }]);
  });
});

describe("ownWindowRate", () => {
  it("prices Δ$ over Δutilisation between the first and last reading", () => {
    const readings = [
      { at: "2026-09-14T22:00:00Z", utilization: 0 },
      { at: "2026-09-21T20:00:00Z", utilization: 0.98 },
    ];
    // 3174.24 / 98 points ≈ 32.39/point — the figure measured against the log.
    const rate = ownWindowRate(readings, 3174.24);
    expect(rate.source).toBe("read");
    expect(rate.usdPerPoint).toBeCloseTo(32.39, 1);
  });

  it("reads the delta out of order and off any two readings, not just the endpoints", () => {
    const readings = [
      { at: "2026-09-14T23:00:00Z", utilization: 0.1 },
      { at: "2026-09-14T22:00:00Z", utilization: 0 },
      { at: "2026-09-16T00:00:00Z", utilization: 0.5 },
    ];
    const rate = ownWindowRate(readings, 500);
    // first (22:00, 0) to last (16th, 0.5) = 50 points for $500 = $10/point.
    expect(rate.usdPerPoint).toBeCloseTo(10, 5);
  });

  it("refuses a single reading — nothing to take a delta against", () => {
    expect(ownWindowRate([{ at: "2026-09-14T22:00:00Z", utilization: 0.5 }], 100)).toEqual({
      usdPerPoint: null,
      source: "none",
    });
  });

  it("refuses readings the ledger saw no spend across — a $0 rate would make every borrowed dollar infinite", () => {
    const readings = [
      { at: "2026-09-14T22:00:00Z", utilization: 0 },
      { at: "2026-09-21T20:00:00Z", utilization: 0.5 },
    ];
    expect(ownWindowRate(readings, 0)).toEqual({ usdPerPoint: null, source: "none" });
  });

  it("counts the rises across a reset, and only the rises (AFK-852)", () => {
    const readings = [0.1, 0.97, 1, 0, 0.05].map((utilization, i) => ({
      at: `2026-09-15T0${i}:00:00Z`,
      utilization,
    }));
    // 0.10 → 1.00 rose 90 points and 0 → 0.05 rose 5; the drop counts nothing.
    expect(ownWindowRate(readings, 950).usdPerPoint).toBeCloseTo(10, 5);
  });

  it("refuses two readings that barely moved", () => {
    const readings = [
      { at: "2026-09-14T22:00:00Z", utilization: 0.3 },
      { at: "2026-09-14T23:00:00Z", utilization: 0.31 },
    ];
    expect(ownWindowRate(readings, 40).source).toBe("none");
  });

  it("is what the whole-window rule got wrong for the partially-covered window", () => {
    // The window resetting 2026-09-07: readings only start 5½ days in, at
    // 14%, and end at 33% with $919.63 recorded between them. The whole
    // window's $2,810.70 ÷ 33% prices a point at $85 — the delta prices it
    // at what the readings actually watched.
    const whole = 2810.7 / 33;
    const delta = ownWindowRate(
      [
        { at: "2026-09-06T11:21:29Z", utilization: 0.14 },
        { at: "2026-09-07T20:59:48Z", utilization: 0.33 },
      ],
      919.63,
    );
    expect(delta.usdPerPoint).toBeLessThan(whole);
    expect(delta.usdPerPoint).toBeCloseTo(48.4, 0);
  });
});

describe("fillRates", () => {
  it("keeps a window's own rate where it has one", () => {
    const rated = fillRates([
      {
        bounds: { startsAt: "a", resetsAt: "b" },
        own: { usdPerPoint: 32, source: "read" },
      },
    ]);
    expect(rated[0]).toMatchObject({ usdPerPoint: 32, rateSource: "read" });
  });

  it("borrows the chronologically nearest window with a rate", () => {
    const rated = fillRates([
      // Known, one week before the gap.
      { bounds: { startsAt: RESETS_09_07, resetsAt: RESETS_09_14 }, own: { usdPerPoint: 42, source: "read" } },
      // The gap: no rate of its own.
      { bounds: { startsAt: RESETS_09_14, resetsAt: RESETS_09_21 }, own: { usdPerPoint: null, source: "none" } },
      // Known, five weeks after the gap — much further away.
      {
        bounds: { startsAt: "2026-10-19T21:00:00Z", resetsAt: "2026-10-26T21:00:00Z" },
        own: { usdPerPoint: 30, source: "read" },
      },
    ]);
    expect(rated[1].usdPerPoint).toBe(42);
    expect(rated[1].rateSource).toBe("nearest");
  });

  it("leaves every window unrated when nothing on the list has a rate", () => {
    const rated = fillRates([
      { bounds: { startsAt: "a", resetsAt: "b" }, own: { usdPerPoint: null, source: "none" } },
    ]);
    expect(rated[0]).toMatchObject({ usdPerPoint: null, rateSource: "none" });
  });
});

describe("pointsFor", () => {
  it("divides cost by the rate", () => {
    expect(pointsFor(64.78, 32.39)).toBeCloseTo(2, 5);
  });

  it("answers null with no rate to divide by", () => {
    expect(pointsFor(64.78, null)).toBeNull();
  });
});

describe("gaugeTone", () => {
  it("is neutral under 75, warning from 75, destructive from 95", () => {
    expect(gaugeTone(0)).toBe("neutral");
    expect(gaugeTone(74.9)).toBe("neutral");
    expect(gaugeTone(75)).toBe("warning");
    expect(gaugeTone(94.9)).toBe("warning");
    expect(gaugeTone(95)).toBe("destructive");
    expect(gaugeTone(100)).toBe("destructive");
  });
});

describe("weekPace", () => {
  // A week resetting 09-21T21:00Z started 09-14T21:00Z; half-way through is
  // 09-18T09:00Z, when pace is exactly 50%.
  const resetsAt = RESETS_09_21;
  const startsMs = Date.parse(RESETS_09_14);
  const at = (pacePercent: number) => startsMs + (pacePercent / 100) * WEEK_MS;
  const halfway = at(50);

  it("puts pace where an even spread through the window would stand", () => {
    expect(weekPace({ utilization: 0, resetsAt }, startsMs).pace).toBe(0);
    expect(weekPace({ utilization: 0, resetsAt }, halfway).pace).toBe(50);
    expect(weekPace({ utilization: 0, resetsAt }, Date.parse(resetsAt)).pace).toBe(100);
  });

  it("clamps pace to 0–100 outside the window", () => {
    expect(weekPace({ utilization: 0, resetsAt }, startsMs - WEEK_MS).pace).toBe(0);
    expect(weekPace({ utilization: 0, resetsAt }, Date.parse(resetsAt) + WEEK_MS).pace).toBe(100);
  });

  it("is neutral under pace", () => {
    expect(weekPace({ utilization: 30, resetsAt }, halfway)).toEqual({
      percent: 30,
      pace: 50,
      ahead: -20,
      tone: "neutral",
    });
  });

  it("is neutral exactly at pace", () => {
    expect(weekPace({ utilization: 50, resetsAt }, halfway).tone).toBe("neutral");
  });

  it("is amber over pace by up to 5 points", () => {
    expect(weekPace({ utilization: 51, resetsAt }, halfway).tone).toBe("warning");
    expect(weekPace({ utilization: 55, resetsAt }, halfway)).toMatchObject({ ahead: 5, tone: "warning" });
  });

  it("is red over pace by just more than 5 points", () => {
    expect(weekPace({ utilization: 56, resetsAt }, halfway)).toMatchObject({ ahead: 6, tone: "destructive" });
  });

  it("compares the rounded figures the meter shows, so its colour agrees with its words", () => {
    // 55.4% shows as 55, five points over a pace of 50: amber, not red.
    expect(weekPace({ utilization: 55.4, resetsAt }, halfway)).toMatchObject({ percent: 55, tone: "warning" });
  });

  it("is red at 100% or more while behind pace", () => {
    // Just before the reset pace is 100% too, and the gap rule alone would
    // leave a halted meter neutral.
    const late = at(99.9);
    expect(weekPace({ utilization: 100, resetsAt }, late)).toMatchObject({ ahead: 0, tone: "destructive" });
    expect(weekPace({ utilization: 104, resetsAt }, Date.parse(resetsAt) + 1).tone).toBe("destructive");
  });

  it("is not red under 100% merely because the week is nearly over", () => {
    expect(weekPace({ utilization: 99, resetsAt }, at(99.9)).tone).toBe("neutral");
  });

  it("follows the same rule for a stale meter, whose resetsAt is already the current window's", () => {
    // A stale reading's utilisation is the ledger's estimate; with none at all
    // the meter reads 0.
    expect(weekPace({ utilization: 62, resetsAt }, halfway)).toMatchObject({ ahead: 12, tone: "destructive" });
    expect(weekPace({ utilization: null, resetsAt }, halfway)).toMatchObject({ percent: 0, tone: "neutral" });
  });
});

describe("paceLine", () => {
  it("names pace alone at or under it, and the gap when ahead", () => {
    expect(paceLine({ percent: 40, pace: 54, ahead: -14, tone: "neutral" })).toBe("Pace 54%");
    expect(paceLine({ percent: 54, pace: 54, ahead: 0, tone: "neutral" })).toBe("Pace 54%");
    expect(paceLine({ percent: 55, pace: 54, ahead: 1, tone: "warning" })).toBe("Pace 54% · 1 point ahead");
    expect(paceLine({ percent: 62, pace: 54, ahead: 8, tone: "destructive" })).toBe("Pace 54% · 8 points ahead");
  });
});

/* AFK-6742: a Kiro seat's month of credits runs a calendar month, and its pace runs through it. */
describe("a month of credits", () => {
  it("steps a calendar month in UTC, clamping a day past a shorter month's end", () => {
    expect(monthsFrom("2026-12-01T00:00:00.000Z", -1)).toBe("2026-11-01T00:00:00.000Z");
    expect(monthsFrom("2026-03-31T09:00:00.000Z", -1)).toBe("2026-02-28T09:00:00.000Z");
    expect(monthsFrom("2026-12-15T00:00:00.000Z", 1)).toBe("2027-01-15T00:00:00.000Z");
    expect(monthStart("2026-12-01T00:00:00.000Z")).toBe("2026-11-01T00:00:00.000Z");
  });

  it("finds the month holding now from a reset already past, and the months back to a start", () => {
    const now = Date.parse("2026-11-12T12:00:00.000Z");
    expect(monthNow("2026-09-01T00:00:00.000Z", now)).toEqual({ startsAt: "2026-11-01T00:00:00.000Z", resetsAt: "2026-12-01T00:00:00.000Z" });
    expect(monthsBetweenResets("2026-10-20T00:00:00.000Z", "2026-11-12T12:00:00.000Z", "2026-12-01T00:00:00.000Z")).toEqual([
      { startsAt: "2026-10-01T00:00:00.000Z", resetsAt: "2026-11-01T00:00:00.000Z" },
      { startsAt: "2026-11-01T00:00:00.000Z", resetsAt: "2026-12-01T00:00:00.000Z" },
    ]);
  });

  it("paces a window that names its start through that window, not a week", () => {
    const w = { utilization: 50, resetsAt: "2026-12-01T00:00:00.000Z", startsAt: "2026-11-01T00:00:00.000Z" };
    expect(weekPace(w, Date.parse("2026-11-16T00:00:00.000Z")).pace).toBe(50);
    expect(weekPace(w, Date.parse("2026-11-16T00:00:00.000Z")).tone).toBe("neutral");
  });
});

describe("creditsCapped (AFK-10873)", () => {
  it("reads a seat as capped only on an allowance above 0 and below KIRO_NO_CAP", () => {
    expect(creditsCapped(10_000)).toBe(true);
    expect(creditsCapped(KIRO_NO_CAP - 1)).toBe(true);
    for (const limit of [null, undefined, 0, KIRO_NO_CAP, 2_000_000]) expect(creditsCapped(limit)).toBe(false);
  });
});

