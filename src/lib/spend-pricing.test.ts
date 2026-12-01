import { describe, expect, it } from "vitest";
import {
  ClosedRates,
  priceLines,
  priceWindow,
  rateBook,
  shareRollup,
  windowAt,
  type KnownWindow,
  type SpendLine,
} from "./spend-pricing";

/**
 * Pricing the ledger off a rate book (AFK-722). The rate rule itself is
 * `limit-share.ts`'s; this is the book a store builds once per account and
 * the sums every share is.
 */
const R1 = "2026-09-07T21:00:00.000Z";
const R2 = "2026-09-14T21:00:00.000Z";
const R3 = "2026-09-21T21:00:00.000Z";
const week = (resetsAt: string, usdPerPoint: number | null): KnownWindow => ({
  startsAt: new Date(Date.parse(resetsAt) - 7 * 864e5).toISOString(),
  resetsAt,
  own: usdPerPoint === null ? { usdPerPoint: null, source: "none" } : { usdPerPoint, source: "read" },
  utilization: 0.5,
});

let row = 0;
const line = (at: string, costUsd: number, more: Partial<SpendLine> = {}): SpendLine => ({
  rowId: ++row,
  at,
  day: at.slice(0, 10),
  kind: "todos",
  source: "session",
  label: null,
  productId: "p",
  todoId: "t",
  epicId: null,
  sessionId: "s1",
  job: null,
  accountId: "a",
  costUsd,
  guessedUsd: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  ...more,
});

describe("priceWindow", () => {
  it("prices a dry week between two rated ones on the earlier, whatever was asked", () => {
    const book = rateBook("a", [R1, R2, R3], [week(R3, 4), week(R2, null), week(R1, 2)]);
    expect(priceWindow(book, { startsAt: week(R2, null).startsAt, resetsAt: R2 })).toMatchObject({
      usdPerPoint: 2,
      rateSource: "nearest",
    });
  });

  it("prices a week nobody reported on the nearest that has a rate", () => {
    const book = rateBook("a", [R1, R2], [week(R1, 2), week(R2, 3)]);
    const later = "2026-09-28T21:00:00.000Z";
    expect(priceWindow(book, { startsAt: R3, resetsAt: later })).toMatchObject({ usdPerPoint: 3, rateSource: "nearest", utilization: null });
  });
});

describe("shareRollup", () => {
  const book = rateBook("a", [R1, R2], [week(R1, 2), week(R2, 4)]);

  it("divides each window's dollars by that window's rate, and counts a session once across them", () => {
    const lines = priceLines([line("2026-09-05T00:00:00.000Z", 10), line("2026-09-10T00:00:00.000Z", 20)], new Map([["a", book]]));
    const [total] = shareRollup(lines, []);
    expect(total.costUsd).toBeCloseTo(30);
    expect(total.points).toBeCloseTo(10); // $10 at $2, $20 at $4
    expect(total.sessions).toBe(1);
    expect(total.approx).toBe(false);
  });

  it("marks a row on an account with no readings approximate, and adds it no points", () => {
    const [total] = shareRollup(priceLines([line("2026-09-05T00:00:00.000Z", 10, { accountId: "b" })], new Map([["a", book]])), []);
    expect(total).toMatchObject({ costUsd: 10, points: 0, approx: true });
  });
});

describe("ClosedRates", () => {
  it("keeps only a window that has reset, and drops it for a row written inside it", () => {
    const kept = new ClosedRates();
    kept.keep("a", week(R1, 2), Date.parse(R2));
    kept.keep("a", week(R3, 2), Date.parse(R2));
    expect(kept.get("a", R1)).toBeDefined();
    expect(kept.get("a", R3)).toBeUndefined();
    kept.spentAt("2026-09-08T00:00:00.000Z");
    expect(kept.get("a", R1)).toBeDefined();
    kept.spentAt("2026-09-05T00:00:00.000Z");
    expect(kept.get("a", R1)).toBeUndefined();
  });

  it("drops a window when a reading for it arrives, however its reset is spelled", () => {
    const kept = new ClosedRates();
    kept.keep("a", week(R1, 2), Date.parse(R2));
    kept.readingFor("a", "2026-09-07T21:00:00Z");
    expect(kept.get("a", R1)).toBeUndefined();
  });
});

describe("a book of five-hour windows (AFK-12487)", () => {
  const F1 = "2026-11-30T05:00:00.000Z";
  const F2 = "2026-11-30T13:30:00.000Z";
  const fiveHours = (resetsAt: string, usdPerPoint: number | null): KnownWindow => ({
    startsAt: new Date(Date.parse(resetsAt) - 5 * 3_600_000).toISOString(),
    resetsAt,
    own: usdPerPoint === null ? { usdPerPoint: null, source: "none" } : { usdPerPoint, source: "read" },
    utilization: 0.5,
  });

  it("prices `at` on the reported five hours holding it, on no stride", () => {
    const book = rateBook("a", [F1, F2], [fiveHours(F1, 7), fiveHours(F2, 9)], "five_hour");
    // F2's five hours start 8.5 hours after F1's reset: no stride from F1 reaches them.
    expect(windowAt(book, "2026-11-30T10:00:00.000Z")).toMatchObject({ startsAt: "2026-11-30T08:30:00.000Z", resetsAt: F2, usdPerPoint: 9, rateSource: "read" });
  });

  it("prices a time no reported window holds as the five hours from it, on the nearest rated window", () => {
    const book = rateBook("a", [F1, F2], [fiveHours(F1, 7), fiveHours(F2, null)], "five_hour");
    expect(windowAt(book, "2026-11-30T14:00:00.000Z")).toMatchObject({ startsAt: "2026-11-30T14:00:00.000Z", resetsAt: "2026-11-30T19:00:00.000Z", usdPerPoint: 7, rateSource: "nearest" });
    expect(windowAt(rateBook("a", [], [], "five_hour"), F1)).toBeNull();
  });

  it("keeps a week and five hours ending at the same instant apart, and drops only the one a reading names", () => {
    const kept = new ClosedRates();
    kept.keep("a", week(R1, 2), Date.parse(R2));
    kept.keep("a", fiveHours(R1, 8), Date.parse(R2), "five_hour");
    expect(kept.get("a", R1)?.own.usdPerPoint).toBe(2);
    expect(kept.get("a", R1, "five_hour")?.own.usdPerPoint).toBe(8);
    kept.readingFor("a", R1, "five_hour");
    expect(kept.get("a", R1, "five_hour")).toBeUndefined();
    expect(kept.get("a", R1)).toBeDefined();
  });
});
