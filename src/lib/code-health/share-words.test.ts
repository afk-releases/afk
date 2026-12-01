import { describe, expect, it } from "vitest";
import { pointsWords, shareTenths, shareWords } from "./share-words";

/** Every share Metrics' Code health section shows reads on its own side of its target, and 100% only with no miss (AFK-11279, criterion 7). */
describe("shareWords", () => {
  const at98 = (missed = 1) => ({ target: 0.98, missed });

  it("never rounds a share onto its target from below", () => {
    expect(shareWords(0.9795, at98())).toBe("97.9%");
    expect(shareWords(0.9799, at98())).toBe("97.9%");
  });

  it("reads a share of exactly its target on it", () => {
    expect(shareWords(0.98, at98())).toBe("98.0%");
    expect(shareWords(4900 / 5000, at98(100))).toBe("98.0%");
  });

  it("never rounds a share onto its target from above", () => {
    expect(shareWords(0.9803, at98())).toBe("98.1%");
  });

  it("reads at most 99.9% while any function missed, and 100% only where none did", () => {
    expect(shareWords(0.9996, at98())).toBe("99.9%");
    expect(shareWords(1, at98(0))).toBe("100%");
  });

  it("rounds to a tenth, with the same cap, where there is no target", () => {
    expect(shareWords(0.9795, { target: null, missed: 1 })).toBe("98.0%");
    expect(shareWords(0.97, { target: null, missed: 3 })).toBe("97.0%");
    expect(shareWords(0.99999, { target: null, missed: 1 })).toBe("99.9%");
  });

  it("gives the tenths it words, which a week's move is taken between", () => {
    expect(shareTenths(0.9799, at98())).toBe(979);
    expect(shareTenths(1, at98(0))).toBe(1000);
  });
});

describe("pointsWords", () => {
  it("says a move in points as they read", () => {
    expect(pointsWords(1)).toBe("0.1 points");
    expect(pointsWords(-10)).toBe("1 point");
    expect(pointsWords(25)).toBe("2.5 points");
  });
});
