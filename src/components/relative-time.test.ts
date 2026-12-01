import { describe, expect, it } from "vitest";
import { relativeTime } from "./relative-time";

/**
 * One vocabulary for every relative time in the app: date-fns strict
 * long-form, behind the same seam the hand ladder held (ADR 0001). What is
 * pinned is the shape — long words, no "about …" hedge, the just-now floor —
 * not date-fns's own arithmetic.
 */
describe("relativeTime", () => {
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const DAY = 86_400_000;

  it("floors anything under a minute at just now", () => {
    expect(relativeTime(ago(0))).toBe("just now");
    expect(relativeTime(ago(59_000))).toBe("just now");
  });

  it("speaks long-form words, days through months", () => {
    expect(relativeTime(ago(21 * DAY))).toBe("21 days ago");
    expect(relativeTime(ago(40 * DAY))).toBe("1 month ago");
  });

  it("never hedges — strict, so no `about`", () => {
    expect(relativeTime(ago(200 * DAY))).not.toMatch(/about/);
  });
});

