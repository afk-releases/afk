import { describe, expect, it } from "vitest";
import { readsOnItsSide, targetWords } from "./target-words";

describe("a figure beside its target (AFK-5965)", () => {
  it.each([
    // shown, target, side, reads on its side
    [1200, 1000, 1, true],
    [1000, 1000, 1, false], // 1,011 ms shown as 1 s, beside a 1 s target
    [900, 1000, 1, false],
    [800, 1000, -1, true],
    [1000, 1000, -1, false], // 990 ms shown as 1 s
    [1100, 1000, -1, false],
    [1000, 1000, 0, true],
    [1100, 1000, 0, false],
  ] as const)("%d against %d on side %d: %s", (shown, target, side, holds) => {
    expect(readsOnItsSide(shown, target, side)).toBe(holds);
  });

  it("words a target as the register does", () => {
    expect([targetWords("Q2", 10_000), targetWords("Q1", 800), targetWords("Q5", 0.001)]).toEqual(["10 s", "800 ms", "0.1%"]);
  });
});
