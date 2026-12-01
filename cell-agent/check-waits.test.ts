import { describe, expect, it } from "vitest";
import { CHECK_ROOM_GRACE_MS, CHECKS_POOL_WAIT_MS } from "./agent.mts";

/**
 * A check pod's two waits for a node (AFK-8996): the hub hears it waits for
 * room before it gives up on the checks pool, so its grace stays inside the
 * pool's wait.
 */
describe("a check pod's waits for a node", () => {
  it("hears of room before it leaves the checks pool", () => {
    expect(CHECK_ROOM_GRACE_MS).toBeLessThan(CHECKS_POOL_WAIT_MS);
  });
});
