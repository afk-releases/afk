import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The gateway log's last sweep is kept once per process (AFK-8998,
 * Verification standard 2.15): the clock that sweeps and the alert poll
 * that reads it (`hub-server-collector.ts`) load `sweep.ts` in bundles of
 * their own. Loading it twice under `vi.resetModules` makes those two
 * copies, and the one that didn't sweep reads the other's sweep. Its own
 * file, because it resets the module registry.
 */
vi.mock("../store/bound/gateway-log", () => ({ pruneGatewayRequests: async () => ({ rows: 3, meter: 0 }) }));
vi.mock("../store/bound/settings", () => ({ getSetting: async () => null }));
vi.mock("../retention", () => ({ gatewayRetentionBefore: async () => null }));

afterEach(() => {
  vi.resetModules();
});

describe("the gateway log's last sweep, across two bundles (AFK-8998)", () => {
  it("is read by a copy of the module that didn't sweep", async () => {
    const clock = await import("./sweep");
    vi.resetModules();
    const poll = await import("./sweep");
    expect(poll).not.toBe(clock);
    await clock.sweepGatewayLog();
    expect(poll.lastGatewaySweep()).toMatchObject({ pruned: 3, behind: false });
  });
});
