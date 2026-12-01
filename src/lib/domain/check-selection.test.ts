import { describe, expect, it } from "vitest";
import { selectionOf, wholeSince } from "./check-selection";

/* AFK-11880: what a check run said it ran. */

describe("a run's selection line", () => {
  it("reads the selected line's N of M, with thousands commas or none", () => {
    expect(selectionOf("[afk] setup:\n[afk] selected: 1,050 of 1,988 test files\n RUN v4")).toEqual({ selected: 1050, of: 1988 });
    expect(selectionOf("[afk] selected: 1 of 12 test file")).toEqual({ selected: 1, of: 12 });
    expect(selectionOf("[afk] selected: 0 of 1988 test files, none reaches the change")).toEqual({ selected: 0, of: 1988 });
  });

  it("reads the whole line's M, with no selected count, whatever its why", () => {
    expect(selectionOf("[afk] whole: 1,988 test files, since src/test-setup.ts")).toEqual({ selected: null, of: 1988 });
    expect(selectionOf("[afk] whole: 1988 test files, no list")).toEqual({ selected: null, of: 1988 });
  });

  it("takes the first line it finds, and none from output that printed neither or bent it", () => {
    expect(selectionOf("[afk] selected: 3 of 9 test files\n[afk] whole: 9 test files, no list")).toEqual({ selected: 3, of: 9 });
    expect(selectionOf(" Test Files  120 passed (120)")).toBeNull();
    expect(selectionOf("selected: 3 of 9 test files")).toBeNull();
    expect(selectionOf("[afk] selected: 3 of 9 tests")).toBeNull();
    expect(selectionOf(null)).toBeNull();
  });
});

describe("the path a whole line names (AFK-11886)", () => {
  it("is the path after `since`, or null where the line names none", () => {
    expect(wholeSince("x\n[afk] whole: 1,988 test files, since src/test-setup.ts (the test setup loads it)\n")).toBe("src/test-setup.ts");
    expect(wholeSince("[afk] whole: 1,988 test files, no list")).toBeNull();
    expect(wholeSince("[afk] selected: 3 of 9 test files")).toBeNull();
    expect(wholeSince(null)).toBeNull();
  });
});
