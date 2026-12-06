import { describe, expect, it } from "vitest";
import { addDays, dayKey } from "./board-calendar";
import { standingOf } from "./milestone-eta";
import { becameWords, movementLead, movementSince } from "./milestone-words";

/**
 * How the movement line reads (AFK-2905), for a milestone marked on Friday
 * 4 Dec 2026 with no needs, read on Sunday 6 Dec (AFK-13313): it names the
 * day it was marked, never *earlier today*.
 */
const ZONE = "Europe/London";
const NOW = Date.parse("2026-12-06T18:00:00Z");

describe("the movement line of a milestone marked days ago with no needs", () => {
  const s = standingOf({ milestoneId: "m", markedAt: "2026-12-04T08:06:00Z", edges: [], todos: new Map(), now: NOW, zone: ZONE });

  it("names the day it was marked", () => {
    expect(s.movement.became).toEqual({ day: dayKey(addDays(new Date(NOW), -2, ZONE), ZONE), daysAgo: 2 });
    expect(becameWords(s.movement.became!)).toBe("on Friday");
    expect(movementLead(s.left, s.movement)).toBe("Level at 0 since Friday, when it became a milestone");
    expect(movementSince(s.movement)).toBe("0 closed and 0 joined since then");
  });
});

describe("movementLead", () => {
  it("says a level line since a day without its on, and a move from it with it", () => {
    const became = { day: "2026-12-04", daysAgo: 2 };
    expect(movementLead(3, { became, was: 3 })).toBe("Level at 3 since Friday, when it became a milestone");
    expect(movementLead(2, { became, was: 3 })).toBe("Down from 3 on Friday, when it became a milestone");
    expect(movementLead(3, { became: { day: "2026-12-06", daysAgo: 0 }, was: 3 })).toBe("Level at 3 since earlier today, when it became a milestone");
    expect(movementLead(3, { became: null, was: 3 })).toBe("Level at 3 since a week ago");
  });
});

describe("becameWords", () => {
  it("says today, yesterday, then the weekday", () => {
    expect(becameWords({ day: "2026-12-06", daysAgo: 0 })).toBe("earlier today");
    expect(becameWords({ day: "2026-12-05", daysAgo: 1 })).toBe("yesterday");
    expect(becameWords({ day: "2026-12-04", daysAgo: 2 })).toBe("on Friday");
  });
});
