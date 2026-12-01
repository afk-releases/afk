import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { addDays as fnsAddDays } from "date-fns/addDays";
import { addWeeks as fnsAddWeeks } from "date-fns/addWeeks";
import { format } from "date-fns/format";
import { startOfDay } from "date-fns/startOfDay";
import { startOfWeek } from "date-fns/startOfWeek";
import { addDays, addWeeks, boardDaysBetween, boardFormat, boardTimeZone, dayKey, dayOfKey, dayStart, midnightOn, sameBoardDay, weekStart, zoneProblem } from "./board-calendar";

/**
 * Where the board's days and weeks start (AFK-2761). Each test names the
 * clock it reads and the zone it cuts in, and the ones about the process's
 * own zone set `TZ` for themselves, so the suite reads alike on the M5
 * (London) and in the lander's container (UTC).
 */

const LONDON = "Europe/London";
const H = 60 * 60 * 1000;
const iso = (d: Date) => d.toISOString();

/** Runs `fn` with the process in `zone`, as a server whose clock is set there would be. */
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

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("the board's zone", () => {
  it("is London's where the installation names none", () => {
    expect(boardTimeZone({})).toBe(LONDON);
    expect(boardTimeZone({ AFK_TIME_ZONE: "" })).toBe(LONDON);
  });

  it("is the one the installation names, never the process's", () => {
    expect(boardTimeZone({ AFK_TIME_ZONE: "America/New_York" })).toBe("America/New_York");
    expect(inProcessZone("UTC", () => boardTimeZone({}))).toBe(LONDON);
  });

  it("counts in London's for a zone it can't read, and says so for the boot's log", () => {
    expect(boardTimeZone({ AFK_TIME_ZONE: "Mars/Olympus" })).toBe(LONDON);
    expect(zoneProblem({ AFK_TIME_ZONE: "Mars/Olympus" })).toContain("Mars/Olympus");
    expect(zoneProblem({ AFK_TIME_ZONE: "America/New_York" })).toBeNull();
    expect(zoneProblem({})).toBeNull();
  });

  it("is what the arithmetic cuts in by default", () => {
    vi.stubEnv("AFK_TIME_ZONE", "America/New_York");
    // 03:00 UTC on 14 Oct is still the 13th in New York (UTC−4).
    expect(iso(dayStart(new Date("2026-10-14T03:00:00Z")))).toBe("2026-10-13T04:00:00.000Z");
  });
});

describe("a day", () => {
  it("starts at 23:00 UTC the evening before in summer time", () => {
    expect(iso(dayStart(new Date("2026-10-14T12:00:00Z"), LONDON))).toBe("2026-10-13T23:00:00.000Z");
    // Just after London's midnight, still the 13th's evening in UTC.
    expect(iso(dayStart(new Date("2026-10-13T23:30:00Z"), LONDON))).toBe("2026-10-13T23:00:00.000Z");
    expect(dayKey(new Date("2026-10-13T23:30:00Z"), LONDON)).toBe("2026-10-14");
  });

  it("starts at 00:00 UTC in winter", () => {
    expect(iso(dayStart(new Date("2026-12-01T09:00:00Z"), LONDON))).toBe("2026-12-01T00:00:00.000Z");
  });

  it("is 25 hours on the day the clocks go back, and 23 on the day they go forward", () => {
    // 25 Oct 2026: midnight was still summer time, and the next is winter's.
    const back = dayStart(new Date("2026-10-25T12:00:00Z"), LONDON);
    expect(iso(back)).toBe("2026-10-24T23:00:00.000Z");
    expect(addDays(back, 1, LONDON).getTime() - back.getTime()).toBe(25 * H);
    // 29 Mar 2026: winter's midnight, then summer's.
    const forward = dayStart(new Date("2026-03-29T12:00:00Z"), LONDON);
    expect(iso(forward)).toBe("2026-03-29T00:00:00.000Z");
    expect(iso(addDays(forward, 1, LONDON))).toBe("2026-03-29T23:00:00.000Z");
  });

  it("reads a key back to its midnight, and nothing that names no day", () => {
    expect(iso(dayOfKey("2026-10-26", LONDON)!)).toBe("2026-10-26T00:00:00.000Z");
    expect(iso(dayOfKey("2026-10-19", LONDON)!)).toBe("2026-10-18T23:00:00.000Z");
    expect(dayOfKey("2026-02-30", LONDON)).toBeNull();
    expect(dayOfKey("next week", LONDON)).toBeNull();
    expect(dayOfKey(null, LONDON)).toBeNull();
  });
});

describe("a week", () => {
  it("starts at Monday's midnight, and the one across the clock change is an hour longer", () => {
    // Sunday 25 Oct 2026, the day the clocks went back, is in the week of Monday 19 Oct.
    const monday = weekStart(new Date("2026-10-25T22:00:00Z"), LONDON);
    expect(iso(monday)).toBe("2026-10-18T23:00:00.000Z");
    const next = addWeeks(monday, 1, LONDON);
    expect(iso(next)).toBe("2026-10-26T00:00:00.000Z");
    expect(next.getTime() - monday.getTime()).toBe(7 * 24 * H + H);
    // A moment in the week's last hour is still in it.
    expect(iso(weekStart(new Date("2026-10-25T23:59:00Z"), LONDON))).toBe(iso(monday));
    expect(iso(weekStart(new Date("2026-10-26T00:00:00Z"), LONDON))).toBe(iso(next));
  });

  it("starts at London's Monday on a server whose zone is UTC", () => {
    const monday = inProcessZone("UTC", () => {
      // The process really is in UTC: 23:30 UTC reads as 23 on its clock.
      expect(new Date("2026-10-18T23:30:00Z").getHours()).toBe(23);
      return weekStart(new Date("2026-10-18T23:30:00Z"), LONDON);
    });
    expect(iso(monday)).toBe("2026-10-18T23:00:00.000Z");
  });
});

describe("on a London server, the days and weeks date-fns cut", () => {
  // The M5's figures don't change (AFK-2761): over every day of a year that
  // spans both clock changes, the helper cuts exactly where date-fns cut in
  // the process's own zone when that zone was London's.
  it("are the helper's, day for day, across both clock changes", () => {
    inProcessZone(LONDON, () => {
      for (let t = Date.UTC(2026, 0, 1, 11); t < Date.UTC(2027, 0, 1); t += 24 * H) {
        for (const at of [new Date(t), new Date(t + 12 * H + 30 * 60 * 1000)]) {
          const day = startOfDay(at);
          const week = startOfWeek(at, { weekStartsOn: 1 });
          expect(iso(dayStart(at, LONDON))).toBe(iso(day));
          expect(iso(weekStart(at, LONDON))).toBe(iso(week));
          expect(iso(addDays(day, 1, LONDON))).toBe(iso(fnsAddDays(day, 1)));
          expect(iso(addWeeks(week, -5, LONDON))).toBe(iso(fnsAddWeeks(week, -5)));
          expect(dayKey(at, LONDON)).toBe(format(at, "yyyy-MM-dd"));
        }
      }
    });
  });
});

describe("midnightOn", () => {
  it("lets the month and day overflow, as Date.UTC does", () => {
    expect(iso(midnightOn(2026, 13, 1, LONDON))).toBe("2027-01-01T00:00:00.000Z");
    expect(iso(midnightOn(2026, 10, 32, LONDON))).toBe("2026-11-01T00:00:00.000Z");
  });
});

/**
 * Overview's and Metrics' reads cut no day or week of their own (2.8): each
 * reads this module, and none calls the process-zone helpers it replaced.
 */
describe("the readers that count a day", () => {
  const READERS = [
    "src/lib/overview-read.ts",
    "src/lib/overview-minute.ts",
    "src/lib/metrics-screen.ts",
    "src/lib/metrics-speed.ts",
    "src/lib/metrics-kept.ts",
    "src/app/api/metrics/route.ts",
    "src/app/api/overview/route.ts",
  ];
  const FORBIDDEN = /\b(startOfWeek|startOfDay|londonMidnight)\b|date-fns\/(addDays|addWeeks|format|startOf\w+)/;

  it.each(READERS)("%s cuts none of its own", (path) => {
    const text = readFileSync(path, "utf8");
    expect(text.split("\n").filter((l) => FORBIDDEN.test(l))).toEqual([]);
  });
});

describe("a moment worded in the board's zone (AFK-8754)", () => {
  // 23:30 UTC on Tue 14 Sep 2027, under British Summer Time: 00:30 on Wed 15 Sep in London.
  const late = "2027-09-14T23:30:00.000Z";

  it("says London's hour and day with the process in UTC", () => {
    inProcessZone("UTC", () => {
      expect(boardFormat(late, "EEE d MMM HH:mm", LONDON)).toBe("Wed 15 Sep 00:30");
      expect(boardFormat(late, "EEEE d MMMM yyyy", LONDON)).toBe("Wednesday 15 September 2027");
      expect(format(new Date(late), "EEE d MMM HH:mm")).toBe("Tue 14 Sep 23:30");
    });
  });

  it("reads the same whatever the process's zone", () => {
    const words = (zone: string) => inProcessZone(zone, () => boardFormat(late, "dd/MM HH:mm", LONDON));
    expect(words("Pacific/Chatham")).toBe("15/09 00:30");
    expect(words("America/Los_Angeles")).toBe("15/09 00:30");
  });

  it("keeps quoted words as they stand, and spells September as date-fns does", () => {
    expect(boardFormat(late, "HH:mm 'on' d MMM", LONDON)).toBe("00:30 on 15 Sep");
    expect(boardFormat(late, "d MMM", "UTC")).toBe("14 Sep");
  });

  it("cuts today and the days between at the zone's midnight", () => {
    const evening = "2027-09-14T22:00:00.000Z"; // 23:00 in London
    expect(sameBoardDay(late, evening, LONDON)).toBe(false);
    expect(sameBoardDay(late, evening, "UTC")).toBe(true);
    expect(boardDaysBetween(late, evening, LONDON)).toBe(1);
    expect(boardDaysBetween(late, evening, "UTC")).toBe(0);
    expect(boardDaysBetween("2027-03-29T12:00:00Z", "2027-03-27T12:00:00Z", LONDON)).toBe(2);
  });
});
