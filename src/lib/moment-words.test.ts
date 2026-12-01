import { describe, expect, it } from "vitest";
import { aheadWords, momentDayWords, momentNearWords, momentWords, sinceWords } from "./moment-words";

describe("a moment in afk's words (AFK-1991)", () => {
  it("reads one way whatever the browser's locale", () => {
    const at = new Date(2026, 9, 21, 10, 11, 55);
    expect(momentWords(at)).toBe("21 Oct 2026, 10:11");
    expect(momentWords(at.toISOString())).toBe("21 Oct 2026, 10:11");
    expect(momentDayWords(at)).toBe("21 Oct 2026");
  });
});

describe("a moment near now (AFK-4754)", () => {
  // Thursday 12 Nov 2026, 22:00: a weekly reset at 21:00 has just passed.
  const now = new Date(2026, 10, 12, 22, 0);

  it("reads a moment ahead as its time today, a weekday within six days and a date at seven", () => {
    expect(aheadWords(new Date(2026, 10, 12, 23, 0), now)).toBe("23:00");
    expect(aheadWords(new Date(2026, 10, 18, 21, 0), now)).toBe("Wed 21:00");
    expect(aheadWords(new Date(2026, 10, 19, 21, 0), now)).toBe("Thu 19 Nov, 21:00");
  });

  it("reads a moment back as its time today, a weekday within six days and a date at seven", () => {
    expect(sinceWords(new Date(2026, 10, 12, 9, 46), now)).toBe("09:46");
    expect(sinceWords(new Date(2026, 10, 6, 17, 20), now)).toBe("Fri 17:20");
    expect(sinceWords(new Date(2026, 10, 5, 17, 20), now)).toBe("Thu 5 Nov");
  });
});

describe("a moment that can be days old (AFK-5156)", () => {
  const now = new Date(2026, 10, 17, 12, 0);
  it("reads a bare time today, and its date on any other day", () => {
    expect(momentNearWords(new Date(2026, 10, 17, 8, 5), now)).toBe("08:05");
    expect(momentNearWords(new Date(2026, 10, 16, 23, 59), now)).toBe("16 Nov, 23:59");
    expect(momentNearWords(new Date(2026, 10, 15, 8, 0).toISOString(), now)).toBe("15 Nov, 08:00");
    expect(momentNearWords(new Date(2025, 9, 21, 10, 11), now)).toBe("21 Oct 2025, 10:11");
  });
});
