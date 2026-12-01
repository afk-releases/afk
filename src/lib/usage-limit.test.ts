import { describe, expect, it } from "vitest";
import { limitReset, limitRestLine, limitSubject, resetWords, UNKNOWN_RESET_MS, waitingWords } from "./usage-limit";

/* AFK-1230: when a subscription's used-up window resets, from what its readings say. */
describe("limitReset", () => {
  const now = Date.parse("2026-10-19T12:00:00.000Z");
  const s = (iso: string) => Date.parse(iso) / 1000;

  it("takes the latest of the windows at or past full", () => {
    const seen = {
      status: "rejected",
      resetsAt: s("2026-10-19T14:00:00.000Z"),
      windows: {
        five_hour: { utilization: 1, resetsAt: s("2026-10-19T14:00:00.000Z") },
        seven_day: { utilization: 1.02, resetsAt: s("2026-10-21T09:00:00.000Z") },
      },
    };
    expect(limitReset(seen, [], now)).toBe("2026-10-21T09:00:00.000Z");
  });

  it("falls back to the refusal's own reset, then the stored readings, then an hour", () => {
    const refused = { status: "rejected", resetsAt: s("2026-10-19T14:00:00.000Z"), windows: { five_hour: { utilization: 0.5, resetsAt: s("2026-10-19T13:00:00.000Z") } } };
    expect(limitReset(refused, [], now)).toBe("2026-10-19T14:00:00.000Z");
    const stored = [{ resetsAt: "2026-10-20T08:00:00.000Z", utilization: 1 }, { resetsAt: "2026-10-19T15:00:00.000Z", utilization: 0.3 }];
    expect(limitReset(null, stored, now)).toBe("2026-10-20T08:00:00.000Z");
    // A reset already past says nothing about this one.
    expect(limitReset(null, [{ resetsAt: "2026-10-19T11:00:00.000Z", utilization: 1 }], now)).toBe(new Date(now + UNKNOWN_RESET_MS).toISOString());
  });

  it("counts the sessions waiting in words", () => {
    expect([0, 1, 2].map(waitingWords)).toEqual(["no sessions waiting", "1 session waiting", "2 sessions waiting"]);
  });
});

/* AFK-6742: a Kiro seat's window is its month of credits, and says so. The
 * words read the board's zone, London's, whose November clock is UTC's, so the
 * instants are UTC literals whatever zone the run is in (AFK-8754). */
describe("a Kiro seat's words", () => {
  const now = Date.parse("2026-11-12T12:00:00.000Z");
  it("rests on the account's credits, and the Inbox says they're used up until the reset", () => {
    expect(limitRestLine("Dev Seat", "2026-12-01T00:00:00.000Z", now, true)).toBe("waits on Dev Seat's credits, until Tue 1 Dec 00:00");
    expect(limitSubject("Dev Seat", "2026-12-01T00:00:00.000Z", now, true)).toBe("Dev Seat's credits are used up until Tue 1 Dec 00:00");
    expect(limitRestLine("Max", "2026-11-12T14:00:00.000Z", now)).toBe("waits on Max's usage window, until 14:00");
  });
});

/* AFK-8754: a reset is worded in the board's zone, never the process's, which is UTC in a hub's container. */
describe("a reset's words under British Summer Time", () => {
  function inProcessZone<T>(zone: string, fn: () => T): T {
    const was = process.env.TZ;
    process.env.TZ = zone;
    try {
      return fn();
    } finally {
      if (was === undefined) delete process.env.TZ;
      else process.env.TZ = was;
    }
  }
  // 23:30 UTC on Mon 14 Jun 2027 is 00:30 on Tue 15 Jun in London.
  const reset = "2027-06-14T23:30:00.000Z";

  it("names London's hour and day with the process in UTC", () => {
    inProcessZone("UTC", () => {
      expect(resetWords(reset, Date.parse("2027-06-14T20:00:00.000Z"), "Europe/London")).toBe("Tue 15 Jun 00:30");
      expect(resetWords(reset, Date.parse("2027-06-14T23:10:00.000Z"), "Europe/London")).toBe("00:30");
      expect(resetWords(reset, Date.parse("2027-06-14T20:00:00.000Z"), "UTC")).toBe("23:30");
    });
  });
});
