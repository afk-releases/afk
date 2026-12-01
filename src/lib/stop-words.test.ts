import { describe, expect, it } from "vitest";
import { stoppedTitle, stoppedWords } from "./stop-words";

describe("stoppedWords (AFK-1454, AFK-5674)", () => {
  it("names who stopped it, by first name, where a person was recorded", () => {
    expect(stoppedWords({ stoppedBy: { id: "p-ada", name: "Ada Okafor" } })).toBe("stopped by Ada");
  });

  it("stays neutral where nobody was recorded", () => {
    expect(stoppedWords({ stoppedBy: null })).toBe("stopped");
    expect(stoppedWords({ stoppedBy: { id: "p-x", name: "  " } })).toBe("stopped");
  });
});

describe("stoppedTitle (AFK-5674)", () => {
  it("says the whole sentence: who, and that a person lifts the stop or starts it", () => {
    expect(stoppedTitle("Ada Okafor")).toBe("Stopped by Ada: nothing starts it until a person lifts the stop or starts it");
    expect(stoppedTitle(null)).toBe("Stopped: nothing starts it until a person lifts the stop or starts it");
  });
});
