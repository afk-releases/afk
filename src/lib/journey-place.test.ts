import { describe, expect, it } from "vitest";
import { placeOfStamp, placeStampOf } from "./journey-place";

// AFK-5607. Where a recording ran, as the stamp the recordings sweep
// compares: afk's install, then the cell or every Mac by its agent's version.

describe("a recording's place stamp", () => {
  it("names afk's install alone until the slow run's place is read", () => {
    expect(placeStampOf("1.4.0", null)).toBe("afk 1.4.0");
    expect(placeStampOf(null, null)).toBe("afk dev");
    expect(placeOfStamp("afk 1.4.0")).toBeNull();
  });

  it("names the cell by its agent's version, and reads back as a cell's", () => {
    const stamp = placeStampOf("1.4.0", { cell: { id: "c1", agentVersion: "0.2.237" } });
    expect(stamp).toBe("afk 1.4.0 · cell c1 0.2.237");
    expect(placeOfStamp(stamp)).toBe("cell");
    expect(placeStampOf("1.4.0", { cell: { id: "c1", agentVersion: "0.2.238" } })).not.toBe(stamp);
    expect(placeStampOf("1.4.0", { cell: null })).toBe("afk 1.4.0 · cell none");
  });

  it("names every Mac by name in one order, whichever order they are listed in", () => {
    const a = placeStampOf("1.4.0", { macs: [{ name: "studio", agentVersion: "2.1" }, { name: "mini", agentVersion: null }] });
    const b = placeStampOf("1.4.0", { macs: [{ name: "mini", agentVersion: null }, { name: "studio", agentVersion: "2.1" }] });
    expect(a).toBe("afk 1.4.0 · macs mini ?, studio 2.1");
    expect(b).toBe(a);
    expect(placeOfStamp(a)).toBe("mac");
  });
});
