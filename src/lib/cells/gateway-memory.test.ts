import { afterEach, describe, expect, it } from "vitest";
import { forgetGatewayMemory, gatewayMemoryGroupKey, gatewayMemoryReadings, gatewayMemoryReported, OOM_HOLD_MS, UNREAD_GRACE_MS } from "./gateway-memory";
import type { Cell, GatewayReplicaMemory } from "./types";

const T0 = Date.parse("2026-11-11T18:36:00.000Z");
const MIN = 60_000;
const MI = 2 ** 20;

const cell = (id: string): Cell => ({
  id,
  name: `Cell ${id}`,
  provider: null,
  cluster: null,
  poolType: null,
  sessionBudget: 1,
  chartVersion: null,
  agentVersion: null,
  architectures: [],
  environments: null,
  registryDisk: null,
  kind: "hosted",
  pause: null,
  joinedAt: new Date(T0 - 60 * MIN).toISOString(),
  lastSeenAt: new Date(T0).toISOString(),
  forgottenAt: null,
});

const replica = (pod: string, mib: number | null, limitMib: number | null = 256, oomKilledAt: string | null = null): GatewayReplicaMemory => ({
  pod,
  workingSetBytes: mib === null ? null : mib * MI,
  limitBytes: limitMib === null ? null : limitMib * MI,
  oomKilledAt,
});

afterEach(() => forgetGatewayMemory());

describe("a cell's gateway memory, read for the alert poll (AFK-6687)", () => {
  it("reads bad past 80% of a replica's own limit, naming it, and good under it", () => {
    // Dev Squad's replicas on 11 Nov 2026: 211 and 204 MiB of 256.
    gatewayMemoryReported("c1", [replica("afk-gateway-a", 211), replica("afk-gateway-b", 204)], T0);
    const [bad] = gatewayMemoryReadings([cell("c1")], T0);
    expect(bad.groupKey).toBe(gatewayMemoryGroupKey("c1"));
    expect(bad.bad).toBe(true);
    expect(bad.label).toBe("Cell c1's gateway: afk-gateway-a at 82% of its 256 MiB");
    expect(bad.details?.runbook).toContain("gateway.memoryLimit");
    expect(bad.details?.runbook).toContain("cells/<cell>/values.yaml");
    expect(bad.details?.runbook).toContain("self-upgrade");

    // The same working sets under a cell's own 512Mi read good: the limit is the pod's, never the chart's default.
    gatewayMemoryReported("c1", [replica("afk-gateway-a", 211, 512), replica("afk-gateway-b", 204, 512)], T0 + MIN);
    const [good] = gatewayMemoryReadings([cell("c1")], T0 + MIN);
    expect(good.bad).toBe(false);
    expect(good.label).toBe("Cell c1's gateway at 41% of its memory limit at most");
    expect(good.details?.runbook).toBeUndefined();
  });

  it("reads bad for a day after an OOM kill, however low the working set since", () => {
    const killed = "2026-11-11T11:07:32Z";
    gatewayMemoryReported("c1", [replica("afk-gateway-a", 100, 512, killed), replica("afk-gateway-b", 90, 512)], T0);
    const [r] = gatewayMemoryReadings([cell("c1")], T0);
    expect(r.bad).toBe(true);
    expect(r.label).toBe("Cell c1's gateway: afk-gateway-a OOM killed at 11:07 UTC");
    const after = Date.parse(killed) + OOM_HOLD_MS;
    gatewayMemoryReported("c1", [replica("afk-gateway-a", 100, 512, killed), replica("afk-gateway-b", 90, 512)], after);
    expect(gatewayMemoryReadings([cell("c1")], after)[0].bad).toBe(false);
  });

  it("names both where a replica is past the line and one was killed", () => {
    gatewayMemoryReported("c1", [replica("afk-gateway-a", 250, 256, "2026-11-11T18:00:00Z"), replica("afk-gateway-b", 230)], T0);
    expect(gatewayMemoryReadings([cell("c1")], T0)[0].label).toBe("Cell c1's gateway: afk-gateway-a at 98% of its 256 MiB; afk-gateway-a OOM killed at 18:00 UTC");
  });

  it("never reads good with no working set: nothing within the grace, then bad, saying so", () => {
    // A cluster with no metrics API: the agent sends replicas with no working set.
    gatewayMemoryReported("c1", [replica("afk-gateway-a", null), replica("afk-gateway-b", null)], T0);
    expect(gatewayMemoryReadings([cell("c1")], T0)).toEqual([]);
    gatewayMemoryReported("c1", [replica("afk-gateway-a", null), replica("afk-gateway-b", null)], T0 + UNREAD_GRACE_MS);
    const [r] = gatewayMemoryReadings([cell("c1")], T0 + UNREAD_GRACE_MS);
    expect(r.bad).toBe(true);
    expect(r.label).toBe("Cell c1's gateway memory unread since 18:36 UTC");
    expect(r.details?.runbook).toContain("metrics.k8s.io");

    // An agent from before AFK-6687, which sends no replicas, reads the same.
    gatewayMemoryReported("c2", undefined, T0);
    gatewayMemoryReported("c2", undefined, T0 + UNREAD_GRACE_MS);
    expect(gatewayMemoryReadings([cell("c2")], T0 + UNREAD_GRACE_MS)[0].label).toBe("Cell c2's gateway memory unread since 18:36 UTC");

    // A reading starts the wait again.
    gatewayMemoryReported("c2", [replica("afk-gateway-a", 100)], T0 + UNREAD_GRACE_MS + MIN);
    gatewayMemoryReported("c2", undefined, T0 + UNREAD_GRACE_MS + 2 * MIN);
    expect(gatewayMemoryReadings([cell("c2")], T0 + UNREAD_GRACE_MS + 2 * MIN)).toEqual([]);
  });

  it("an OOM kill reads bad even with no working set", () => {
    gatewayMemoryReported("c1", [replica("afk-gateway-a", null, 256, "2026-11-11T18:30:00Z")], T0);
    expect(gatewayMemoryReadings([cell("c1")], T0)[0].bad).toBe(true);
  });

  it("gives no reading for a cell no agent reported, nor from a report gone stale", () => {
    gatewayMemoryReported("c1", [replica("afk-gateway-a", 250)], T0);
    expect(gatewayMemoryReadings([cell("c1"), cell("c2")], T0).map((r) => r.groupKey)).toEqual([gatewayMemoryGroupKey("c1")]);
    expect(gatewayMemoryReadings([cell("c1")], T0 + 11 * MIN)).toEqual([]);
  });
});
