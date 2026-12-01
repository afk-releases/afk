import { describe, expect, it } from "vitest";
import { installWaitOf } from "./agent.mts";

/**
 * How long an install's chart waits for its pods (AFK-7861): the wait the
 * hub hands it from the environment's declaration, and the 10 minutes every
 * install had before where the hub hands none, as a hub from before then
 * doesn't. One out of range refuses the install in words (AFK-8996).
 */
describe("an install's wait", () => {
  it("is the hub's, where it is whole minutes from 1 to 60", () => {
    expect(installWaitOf({ wait: 25 })).toBe(25);
    expect(installWaitOf({ wait: 1 })).toBe(1);
    expect(installWaitOf({ wait: 60 })).toBe(60);
  });

  it("is 10 minutes where the hub names none", () => {
    expect(installWaitOf({})).toBe(10);
  });

  it("refuses the install, naming the range and the wait asked, where it is out of range", () => {
    for (const wait of [0, 61, 2.5, Number.NaN, "25" as never]) {
      expect(() => installWaitOf({ wait }), String(wait)).toThrow(/whole minutes from 1 to 60, and the hub asked for/);
    }
    expect(() => installWaitOf({ wait: 61 })).toThrow("the hub asked for 61");
  });
});
