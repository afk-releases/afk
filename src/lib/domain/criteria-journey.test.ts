import { describe, expect, it } from "vitest";
import { acceptanceJourneyGap } from "./criteria-journey";

describe("acceptanceJourneyGap", () => {
  it("passes criteria that name a Journey:, Still: or No journey: line, and empty text", () => {
    expect(acceptanceJourneyGap("1. It pays\nJourney: Sam pays on the till.")).toBeNull();
    expect(acceptanceJourneyGap("1. It reads Built by\nStill: the footer, on any digest")).toBeNull();
    expect(acceptanceJourneyGap("1. It builds\nNo journey: a build change.")).toBeNull();
    expect(acceptanceJourneyGap("  ")).toBeNull();
  });

  /* AFK-11227: a still is for how a screen looks or reads, never a behaviour. */
  it("names Still: for a change to how a screen looks or reads, and a behaviour a Journey: line", () => {
    const gap = acceptanceJourneyGap("1. It pays")!;
    expect(gap).toContain("for a deliberate change to how a screen looks or reads (its styling, layout or wording, a rewording included), `Still: <the surface, and the state it is seen in>`");
    expect(gap).toContain("never for a new or changed behaviour, which takes `Journey:` even where nothing moves");
    expect(gap).not.toContain("or, where nothing moves, `Still:");
  });
});
