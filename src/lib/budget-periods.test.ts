import { describe, expect, it } from "vitest";
import { allPeriodBounds, monthBounds, periodBounds, resetWords, untilWords } from "./budget-periods";

/* AFK-840: a paid account's budgets run over London's calendar periods. */
describe("budget periods in London time", () => {
  it("runs today from London's midnight, in summer an hour before UTC's", () => {
    // 17 Oct 2026 is BST (UTC+1).
    const b = periodBounds("daily", new Date("2026-10-17T13:00:00Z"));
    expect(b).toEqual({ period: "daily", start: "2026-10-16T23:00:00.000Z", end: "2026-10-17T23:00:00.000Z" });
    expect(resetWords(b)).toBe("at 00:00");
    expect(untilWords(b)).toBe("00:00");
  });

  it("puts 23:30 UTC in summer in London's next day", () => {
    expect(periodBounds("daily", new Date("2026-10-17T23:30:00Z")).start).toBe("2026-10-17T23:00:00.000Z");
  });

  it("runs the week from Monday, across the clock change", () => {
    // Sunday 25 Oct 2026 the clocks go back: Monday 19th is BST, Monday 26th GMT.
    const b = periodBounds("weekly", new Date("2026-10-25T12:00:00Z"));
    expect(b).toEqual({ period: "weekly", start: "2026-10-18T23:00:00.000Z", end: "2026-10-26T00:00:00.000Z" });
    expect(resetWords(b)).toBe("Mon 26 Oct");
    // A Monday is its own week's first day, and its reset is seven days off, so it reads with its date (AFK-4754).
    const monday = periodBounds("weekly", new Date("2026-10-19T09:00:00Z"));
    expect(monday.start).toBe("2026-10-18T23:00:00.000Z");
    expect(resetWords(monday)).toBe("Mon 26 Oct");
    expect(untilWords(monday)).toBe("Mon 26 Oct");
  });

  it("runs the month from the 1st", () => {
    const b = periodBounds("monthly", new Date("2026-10-17T13:00:00Z"));
    expect(b).toEqual({ period: "monthly", start: "2026-09-30T23:00:00.000Z", end: "2026-11-01T00:00:00.000Z" });
    expect(resetWords(b)).toBe("1 Nov");
    expect(periodBounds("monthly", new Date("2026-12-31T23:59:00Z")).end).toBe("2027-01-01T00:00:00.000Z");
  });

  it("names a month by its key, and refuses anything else", () => {
    expect(monthBounds("2026-10")).toEqual(allPeriodBounds(new Date("2026-10-17T13:00:00Z")).monthly);
    expect(monthBounds("2026-13")).toBeNull();
    expect(monthBounds("October")).toBeNull();
  });
});
