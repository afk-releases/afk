import { describe, expect, it } from "vitest";
import { continuesRun, gapBetween, stampText } from "./bubbles";

describe("people's runs and stamps (AFK-1038)", () => {
  const at = (h: number, m: number, day = 16) => new Date(2026, 9, day, h, m).toISOString();

  it("runs one person's messages together, and breaks for another person or a gap", () => {
    expect(continuesRun({ personId: "a", at: at(10, 12) }, { personId: "a", at: at(10, 13) })).toBe(true);
    expect(continuesRun({ personId: "a", at: at(10, 12) }, { personId: "b", at: at(10, 13) })).toBe(false);
    expect(continuesRun({ personId: "a", at: at(10, 12) }, { personId: "a", at: at(10, 30) })).toBe(false);
  });

  it("stamps the first message, and one after a pause of ten minutes or more", () => {
    expect(gapBetween(null, { personId: "a", at: at(10, 12) })).toBe(true);
    expect(gapBetween({ personId: "a", at: at(10, 12) }, { personId: "b", at: at(10, 18) })).toBe(false);
    expect(gapBetween({ personId: "a", at: at(10, 12) }, { personId: "b", at: at(10, 22) })).toBe(true);
  });

  it("says the day once, then the time alone", () => {
    const now = new Date(2026, 9, 16, 12, 0);
    expect(stampText(at(10, 12), null, now)).toBe("Today 10:12");
    expect(stampText(at(10, 30), at(10, 12), now)).toBe("10:30");
    expect(stampText(at(16, 40, 15), null, now)).toBe("Yesterday 16:40");
    expect(stampText(at(9, 5, 13), null, now)).toBe("Tue 13 Oct 09:05");
  });
});
