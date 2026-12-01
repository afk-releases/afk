import { describe, expect, it } from "vitest";
import { slowReplayLine, stepLines, targetWords, timeBeside } from "./replay-step-words";

/** A replay's step times beside the Q2 target (AFK-4637), each on its own side of it. */
describe("a replay's step times in words (AFK-4637)", () => {
  it("words a step in seconds where that keeps it on its side of the target, else in ms", () => {
    expect(timeBeside(2600, 2000, true)).toBe("2.6 s");
    expect(timeBeside(2049, 2000, true)).toBe("2,049 ms");
    expect(timeBeside(2050, 2000, true)).toBe("2,050 ms");
    expect(timeBeside(1990, 2000, false)).toBe("1,990 ms");
    expect(timeBeside(2000, 2000, false)).toBe("2,000 ms");
    expect(timeBeside(1900, 2000, false)).toBe("1.9 s");
    expect(timeBeside(10_400, 10_000, true)).toBe("10,400 ms");
    expect(timeBeside(12_000, 10_000, true)).toBe("12 s");
  });

  it("words the target exactly", () => {
    expect(targetWords(2000)).toBe("2 s");
    expect(targetWords(1500)).toBe("1.5 s");
    expect(targetWords(1234)).toBe("1,234 ms");
  });

  it("marks over the steps the gate names, and words each just either side of the target on its own side", () => {
    const steps = [
      { title: "Opens the bill", ms: 1990, waiting: false },
      { title: "Pays", ms: 2049, waiting: false },
      { title: "Prints", ms: 900, waiting: false },
    ];
    expect(stepLines(steps, 2000, [2])).toEqual([
      { step: "2. Pays", time: "2,049 ms, over the 2 s target", over: true },
      { step: "1. Opens the bill", time: "1,990 ms of 2 s", over: false },
      { step: "3. Prints", time: "0.9 s of 2 s", over: false },
    ]);
    expect(slowReplayLine("AFK-3530", { n: 2, title: "Pays", ms: 2049 }, 0, "stg", "abc1234", 2000)).toBe("AFK-3530's step 2. Pays took 2,049 ms on stg against abc1234, over the 2 s Q2 target");
    expect(stepLines([{ title: "Answers", ms: 10_400, waiting: false }], 10_000, [1])[0].time).toBe("10,400 ms, over the 10 s target");
  });
});
