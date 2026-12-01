import { beforeEach, describe, expect, it, vi } from "vitest";

/** The store's prune, standing in: each call answers the next of `answers`, and the last for ever after. */
const prune = vi.hoisted(() => ({ answers: [] as { rows: number; meter: number }[], calls: 0 }));
vi.mock("../store/bound/gateway-log", () => ({
  pruneGatewayRequests: async () => prune.answers[Math.min(prune.calls++, prune.answers.length - 1)],
}));
vi.mock("../store/bound/settings", () => ({ getSetting: async () => null }));
vi.mock("../retention", () => ({ gatewayRetentionBefore: async () => null }));

const { gatewaySweepReading, PRUNE_BUDGET_MS, sweepGatewayLog } = await import("./sweep");

/** A clock that moves a minute each time it is read. */
const minutes = () => {
  let t = Date.parse("2026-11-24T10:00:00.000Z");
  return () => (t += 60_000);
};

describe("the gateway log's sweep (AFK-8998)", () => {
  beforeEach(() => {
    prune.calls = 0;
  });

  it("prunes until both tables come back short, meter rows past the requests' included", async () => {
    prune.answers = [{ rows: 5000, meter: 5000 }, { rows: 10, meter: 5000 }, { rows: 0, meter: 5000 }, { rows: 0, meter: 3 }];
    const sweep = await sweepGatewayLog(Date.now(), PRUNE_BUDGET_MS, () => 0);
    expect(prune.calls).toBe(4);
    expect(sweep).toMatchObject({ pruned: 20_013, behind: false, behindRuns: 0 });
    expect(gatewaySweepReading(sweep)).toMatchObject({ bad: false, label: expect.stringMatching(/^The gateway log's sweep pruned every row past its keep \(20013 at /) });
  });

  it("stops at its budget with rows still due, says so, and reads bad once two sweeps in a row did", async () => {
    prune.answers = [{ rows: 5000, meter: 0 }];
    const first = await sweepGatewayLog(Date.now(), 5 * 60_000, minutes());
    // One prune a minute: five in the budget.
    expect(prune.calls).toBe(5);
    expect(first).toMatchObject({ pruned: 25_000, behind: true, behindRuns: 1 });
    expect(gatewaySweepReading(first)?.bad).toBe(false);
    prune.calls = 0;
    const second = await sweepGatewayLog(Date.now(), 5 * 60_000, minutes());
    expect(second.behindRuns).toBe(2);
    expect(gatewaySweepReading(second)).toMatchObject({ bad: true, label: expect.stringMatching(/^The gateway log's sweep ran out of time 2 hours in a row with rows past their keep/) });
    // A sweep that finishes clears it.
    prune.answers = [{ rows: 1, meter: 0 }];
    expect(gatewaySweepReading(await sweepGatewayLog(Date.now(), 5 * 60_000, minutes()))?.bad).toBe(false);
  });
});
