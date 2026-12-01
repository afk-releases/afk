import { describe, expect, it } from "vitest";
import { clipTime } from "./ClipPlayer";
import { stepAt } from "./Stage";

describe("a clip's steps as chapters (AFK-520)", () => {
  const marks = [
    { step: 2, offsetMs: 8100 },
    { step: 1, offsetMs: 500 },
    { step: 3, offsetMs: 11_300 },
  ];

  it("reads as the plan before the first mark", () => {
    expect(stepAt(marks, 0)).toBeNull();
    expect(stepAt([], 5000)).toBeNull();
  });

  it("highlights the last step whose mark the playhead has reached", () => {
    expect(stepAt(marks, 500)).toBe(1);
    expect(stepAt(marks, 8099)).toBe(1);
    expect(stepAt(marks, 8100)).toBe(2);
    expect(stepAt(marks, 60_000)).toBe(3);
  });

  it("writes the clip's clock as m:ss", () => {
    expect(clipTime(0)).toBe("0:00");
    expect(clipTime(8100)).toBe("0:08");
    expect(clipTime(98_999)).toBe("1:38");
  });
});
