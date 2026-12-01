import { afterEach, describe, expect, it, vi } from "vitest";
import {
  scheduleBlock,
  formatDay,
  isScheduled,
  surfacedTitle,
  surfacesOnProblem,
  untilDay,
} from "./scheduled";

/**
 * The rules a scheduled todo is read by (AFK-153), shared by the browser and
 * the server — so they are pinned here rather than through either.
 */

describe("surfacesOnProblem", () => {
  const today = "2026-09-14";

  it("takes a real day after today", () => {
    expect(surfacesOnProblem("2026-09-15", today)).toBeNull();
    expect(surfacesOnProblem("2027-08-11", today)).toBeNull();
  });

  /* A todo that is work today is simply open; scheduling it for today would
     only hide it until the next sweep. */
  it("refuses today and every day before it", () => {
    expect(surfacesOnProblem("2026-09-14", today)).toMatch(/not after today/);
    expect(surfacesOnProblem("2026-01-01", today)).toMatch(/not after today/);
  });

  it("refuses what is not a day, and says how to write one", () => {
    for (const value of ["11/08/2027", "2027-8-11", "2027-02-30", "2027-13-01", "", "2027-08-11T00:00"]) {
      expect(surfacesOnProblem(value, today)).toMatch(/not a day — write it YYYY-MM-DD/);
    }
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("how a day is written", () => {
  it("reads as the design draws it", () => {
    expect(formatDay("2027-08-11")).toBe("11 Aug 2027");
    expect(formatDay("2027-08-11", true)).toBe("Wed 11 Aug 2027");
    // Not "Sept": the board and the push must write the same day the same way.
    expect(formatDay("2027-09-01", true)).toBe("Wed 1 Sep 2027");
  });

  // The board's calendar, London's here (summer time, UTC+1), whatever zone this process runs in.
  it("says how far off it is in the app's one relative vocabulary", () => {
    expect(untilDay("2027-08-11", new Date("2026-09-14T11:00:00Z"))).toBe("in 11 months");
    expect(untilDay("2026-09-16", new Date("2026-09-13T23:00:00Z"))).toBe("in 2 days");
    // Calendar days, so the mark turns at the board's midnight rather than at noon (AFK-785).
    expect(untilDay("2026-09-16", new Date("2026-09-14T22:59:00Z"))).toBe("in 2 days");
    expect(untilDay("2026-09-16", new Date("2026-09-14T23:01:00Z"))).toBe("in 1 day");
    expect(untilDay("2026-09-16", new Date("2026-09-15T22:59:00Z"))).toBe("in 1 day");
    expect(untilDay("2026-09-14", new Date("2026-09-16T08:00:00Z"))).toBe("2 days ago");
  });

  it("counts on the installation's calendar, not the process's (AFK-2778)", () => {
    vi.stubEnv("AFK_TIME_ZONE", "America/New_York");
    // 20:00 in New York on the 14th: the 15th in UTC and in London, still the 14th on the board.
    expect(untilDay("2026-09-15", new Date("2026-09-15T00:00:00Z"))).toBe("in 1 day");
    expect(untilDay("2026-09-16", new Date("2026-09-15T00:00:00Z"))).toBe("in 2 days");
    // On the day itself, the hours since the board's own midnight (04:00 UTC).
    expect(untilDay("2026-09-14", new Date("2026-09-15T00:00:00Z"))).toBe("20 hours ago");
  });

  /* The platform may have been down on the day, and the push should not
     pretend it is still today. */
  it("headlines the push as due today, or as late when the day has gone by", () => {
    expect(surfacedTitle("ACME-97", "2027-08-11", "2027-08-11")).toBe("ACME-97 is due today");
    expect(surfacedTitle("ACME-97", "2027-08-11", "2027-08-13")).toBe(
      "ACME-97 was due on 11 Aug 2027",
    );
  });
});

describe("isScheduled", () => {
  it("is an open todo with a day, and nothing else", () => {
    expect(isScheduled({ state: "open", surfacesOn: "2027-08-11" })).toBe(true);
    expect(isScheduled({ state: "open", surfacesOn: null })).toBe(false);
    // The store never writes this combination; the reading still refuses it.
    expect(isScheduled({ state: "closed", surfacesOn: "2027-08-11" })).toBe(false);
  });
});

describe("scheduleBlock (AFK-417)", () => {
  const todo = { id: "t1", ref: "AFK-1", restAt: null, waitOn: null };

  it("lets a todo nobody is on be scheduled, a parked card included", () => {
    expect(scheduleBlock(todo, new Set())).toBeNull();
    expect(scheduleBlock(todo, new Set(["t2"]))).toBeNull();
  });

  it("refuses a todo with a live session on it", () => {
    expect(scheduleBlock(todo, new Set(["t1"]))).toMatch(/AFK-1 has a live session on it/);
  });

  it("refuses a todo whose Do is resting, since the rest would revive it beside the schedule", () => {
    expect(scheduleBlock({ ...todo, restAt: "2026-09-27T09:00:00.000Z" }, new Set())).toMatch(
      /resting on the clock until 2026-09-27T09:00:00.000Z/,
    );
  });

  it("refuses a todo whose Do is waiting on an event, since the wait would revive it beside the schedule (AFK-575)", () => {
    expect(
      scheduleBlock({ ...todo, waitOn: { kind: "todo", todoId: "t9", ref: "AFK-9" } }, new Set()),
    ).toMatch(/AFK-1's Do is waiting on an event \(todo\)/);
  });
});
