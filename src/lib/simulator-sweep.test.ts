import { describe, expect, it } from "vitest";
import { leaseSessionsGone } from "./simulator-sweep";

describe("a Mac's lease users (AFK-1005)", () => {
  it("are gone once their session can never come back: not live, and ended for good or unused a week", async () => {
    const now = Date.parse("2026-10-21T12:00:00Z");
    const world = {
      live: async (id: string) => id === "live",
      final: async (id: string) => id === "closed",
    };
    const gone = await leaseSessionsGone(
      [
        { sessionId: "live", usedAt: 0 },
        { sessionId: "closed", usedAt: now },
        { sessionId: "resting", usedAt: now - 60_000 },
        { sessionId: "stale", usedAt: now - 8 * 24 * 3_600_000 },
      ],
      world,
      now,
    );
    expect(gone).toEqual(["closed", "stale"]);
  });
});
