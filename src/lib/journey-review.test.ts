import { describe, expect, it } from "vitest";
import { stepMarks } from "./journey-review";

describe("stepMarks", () => {
  it("marks nothing where nothing was accepted yet", () => {
    expect(stepMarks(["a", "b"], null)).toEqual([null, null]);
  });

  it("marks nothing where the steps are as they were", () => {
    expect(stepMarks(["a", "b", "c"], ["a", "b", "c"])).toEqual([null, null, null]);
  });

  it("marks a step standing where an old one went as changed, and one beyond the old ones as added", () => {
    // The board's own case: step 4 reworded, 5 and 6 new, 7 as it was.
    const accepted = ["one", "two", "three", "four", "seven"];
    const now = ["one", "two", "three", "four, reworded", "five", "six", "seven"];
    expect(stepMarks(now, accepted)).toEqual([null, null, null, "changed", "added", "added", null]);
  });

  it("marks steps added at the end as added", () => {
    expect(stepMarks(["a", "b", "c"], ["a", "b"])).toEqual([null, null, "added"]);
  });

  it("marks nothing for a step taken away", () => {
    expect(stepMarks(["a", "c"], ["a", "b", "c"])).toEqual([null, null]);
  });

  it("marks a wholly new run as changed as far as the old one went", () => {
    expect(stepMarks(["x", "y", "z"], ["a", "b"])).toEqual(["changed", "changed", "added"]);
  });
});
