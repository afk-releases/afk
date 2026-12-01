import { afterEach, describe, expect, it, vi } from "vitest";
import type { MeterStretch } from "./store/meter-stretches";

/**
 * The stretch estimates are one per process (AFK-12488, Verification
 * standard 2.15). The leader's clock reads them in instrumentation's bundle,
 * and whatever reads them for a pick does so in its own: loading the module
 * twice under `vi.resetModules` makes those two copies, and the read one
 * keeps reaches the other. Its own file, because it resets the module
 * registry.
 */
afterEach(() => {
  vi.resetModules();
});

const T = Date.parse("2026-10-20T12:00:00.000Z");
const HOUR = 3_600_000;

describe("the stretch estimates, across bundles", () => {
  it("are read by one copy and kept for the other", async () => {
    vi.resetModules();
    const clock = await import("./stretch-costs");
    vi.resetModules();
    const pick = await import("./stretch-costs");
    expect(pick.readStretchCosts).not.toBe(clock.readStretchCosts);
    clock.forgetStretchCosts();
    const stretches: MeterStretch[] = Array.from({ length: 20 }, (_, k) => ({
      sessionId: `s${k}`, job: "verify", size: null, startAt: T - 3 * HOUR, endAt: T - 2 * HOUR, usd: 1.5,
    }));
    await clock.readStretchCosts(T, async () => stretches);
    expect(pick.keptStretchCosts()).toBe(clock.keptStretchCosts());
    expect(pick.stretchCostNow("verify")).toBe(1.5);
    pick.forgetStretchCosts();
    expect(clock.keptStretchCosts()).toBeNull();
  });
});
