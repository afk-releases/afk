// AFK-1815. A cell's agent says how big its gateway's ConfigMap rendered, and
// the hub reads it field by field, flagged at the agent's own figures.

import { describe, expect, it } from "vitest";
import { CONFIGMAP_LIMIT, CONFIGMAP_WARN, configSize } from "../../../cell-agent/gateway.mts";
import { GATEWAY_CONFIG_CLEAR, GATEWAY_CONFIG_LIMIT, GATEWAY_CONFIG_WARN, cellRegistries, gatewayConfigGroupKey, gatewayConfigLevel, gatewayConfigReadings, readCellGatewayConfig, takesAccountSlots, takesBedrockSlots, takesKiroResearch, takesKiroSlots } from "./gateway-config";
import { readCellRegistries } from "../gateway/base-list";
import type { Cell, CellGatewayConfig } from "./types";

const AT = "2026-10-26T07:00:00.000Z";

describe("a cell's gateway config size", () => {
  it("flags at the figures the agent logs at", () => {
    expect(GATEWAY_CONFIG_LIMIT).toBe(CONFIGMAP_LIMIT);
    expect(GATEWAY_CONFIG_WARN).toBe(CONFIGMAP_WARN);
    const at = (bytes: number) => gatewayConfigLevel({ bytes, largest: "a", largestBytes: 1, at: AT });
    expect(at(CONFIGMAP_WARN - 1)).toBe("ok");
    expect(at(CONFIGMAP_WARN)).toBe("near");
    expect(at(CONFIGMAP_LIMIT)).toBe("near");
    expect(at(CONFIGMAP_LIMIT + 1)).toBe("over");
  });

  it("reads what configSize measures, keeping unsaid apart from none", () => {
    const size = configSize({ "listener.yaml": "x".repeat(2000), "clusters.yaml": "y".repeat(100) });
    expect(size).toMatchObject({ bytes: 2000 + 13 + 100 + 13, largest: "listener.yaml", largestBytes: 2013 });
    const sent = { bytes: size.bytes, largest: size.largest, largestBytes: size.largestBytes, at: AT };
    expect(readCellGatewayConfig(JSON.parse(JSON.stringify(sent)))).toEqual(sent);
    expect(readCellGatewayConfig(undefined)).toBeUndefined();
    expect(readCellGatewayConfig(null)).toBeNull();
    // One it can't read keeps what was last said, so a gateway cell never reads as running none (AFK-2339).
    expect(readCellGatewayConfig({ ...sent, bytes: "big" })).toBeUndefined();
    expect(readCellGatewayConfig({ ...sent, bytes: -1 })).toBeUndefined();
    expect(readCellGatewayConfig({ ...sent, at: "yesterday" })).toBeUndefined();
    expect(readCellGatewayConfig("big")).toBeUndefined();
  });

  it("keeps an agent's word that its gateway routes by account (AFK-2758), and nothing else in its place", () => {
    const sent = { bytes: 1, largest: "lds.yaml", largestBytes: 1, at: AT };
    expect(readCellGatewayConfig({ ...sent, accountSlots: true })).toEqual({ ...sent, accountSlots: true });
    expect(readCellGatewayConfig({ ...sent, accountSlots: "yes" })).toEqual(sent);
    expect(takesAccountSlots({ gatewayConfig: { ...sent, accountSlots: true } })).toBe(true);
    expect(takesAccountSlots({ gatewayConfig: sent })).toBe(false);
    expect(takesAccountSlots(null)).toBe(false);
  });

  it("keeps an agent's word that its gateway signs Bedrock by account (AFK-3059), only beside routing by account", () => {
    const sent = { bytes: 1, largest: "lds.yaml", largestBytes: 1, at: AT };
    expect(readCellGatewayConfig({ ...sent, accountSlots: true, bedrockSlots: true })).toEqual({ ...sent, accountSlots: true, bedrockSlots: true });
    expect(readCellGatewayConfig({ ...sent, bedrockSlots: 1 })).toEqual(sent);
    expect(takesBedrockSlots({ gatewayConfig: { ...sent, accountSlots: true, bedrockSlots: true } })).toBe(true);
    expect(takesBedrockSlots({ gatewayConfig: { ...sent, bedrockSlots: true } })).toBe(false);
    expect(takesBedrockSlots({ gatewayConfig: { ...sent, accountSlots: true } })).toBe(false);
  });

  it("keeps an agent's word that its gateway puts a Kiro key in by account (AFK-6740), only beside routing by account", () => {
    const sent = { bytes: 1, largest: "lds.yaml", largestBytes: 1, at: AT };
    expect(readCellGatewayConfig({ ...sent, accountSlots: true, kiroSlots: true })).toEqual({ ...sent, accountSlots: true, kiroSlots: true });
    expect(readCellGatewayConfig({ ...sent, kiroSlots: "yes" })).toEqual(sent);
    expect(takesKiroSlots({ gatewayConfig: { ...sent, accountSlots: true, kiroSlots: true } })).toBe(true);
    expect(takesKiroSlots({ gatewayConfig: { ...sent, kiroSlots: true } })).toBe(false);
    expect(takesKiroSlots({ gatewayConfig: { ...sent, accountSlots: true } })).toBe(false);
  });

  it("keeps an agent's word that its gateway lets research through to a Kiro account's hosts (AFK-7049), only beside Kiro slots", () => {
    const sent = { bytes: 1, largest: "lds.yaml", largestBytes: 1, at: AT };
    const all = { ...sent, accountSlots: true, kiroSlots: true, kiroResearch: true } as const;
    expect(readCellGatewayConfig(all)).toEqual(all);
    expect(readCellGatewayConfig({ ...sent, kiroResearch: "yes" })).toEqual(sent);
    expect(takesKiroResearch({ gatewayConfig: all })).toBe(true);
    expect(takesKiroResearch({ gatewayConfig: { ...sent, kiroResearch: true } })).toBe(false);
    expect(takesKiroResearch({ gatewayConfig: { ...sent, accountSlots: true, kiroSlots: true } })).toBe(false);
  });
});

describe("a cell's own registries, as its agent says them (AFK-2149)", () => {
  const codeartifact = { domain: "afk-test-cell", owner: "444455556666", region: "eu-west-2", npm: "npm", pypi: "pypi", assets: "assets-111122223333-eu-west-2" };
  const sent = { bytes: 1, largest: "lds.yaml", largestBytes: 1, at: "2026-11-17T10:00:00.000Z" };

  it("keeps a whole CodeArtifact domain, held to the shapes AWS gives each part", () => {
    expect(cellRegistries({ gatewayConfig: readCellGatewayConfig({ ...sent, registries: { codeartifact } }) })).toEqual({ codeartifact });
    expect(cellRegistries({ gatewayConfig: readCellGatewayConfig(sent) })).toBeNull();
  });

  it.each([
    ["a domain with a dot", { domain: "evil.example.com" }],
    ["an owner that isn't an account", { owner: "4444" }],
    ["a region with a slash", { region: "eu-west-2/x" }],
    ["a bucket with a slash", { assets: "a/b" }],
    ["a bucket that isn't CodeArtifact's", { assets: "my-bucket" }],
    ["a bucket in another region", { assets: "assets-111122223333-us-east-1" }],
    ["a repository missing", { npm: undefined }],
  ])("drops %s, so the cell keeps afk's whole base list", (_, part) => {
    expect(readCellRegistries({ codeartifact: { ...codeartifact, ...part } })).toBeNull();
  });
});

const KB = 1024;
const cell = (id: string, gatewayConfig: CellGatewayConfig | null | undefined): Cell => ({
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
  joinedAt: AT,
  lastSeenAt: AT,
  forgottenAt: null,
  gatewayConfig,
});
const sized = (bytes: number, largest = "lds.yaml"): CellGatewayConfig => ({ bytes, largest, largestBytes: Math.round(bytes * 0.8), at: AT });
const never = (_key: string) => false;
const readOne = (bytes: number, wasBad = never) => gatewayConfigReadings([cell("a", sized(bytes))], wasBad)[0];

describe("a cell's gateway config size, read for the alert poll (AFK-6374)", () => {
  it("reads good under the warning, bad at it, and too large to apply past the limit, as the card's level does", () => {
    expect(readOne(GATEWAY_CONFIG_WARN - 1)).toMatchObject({ groupKey: gatewayConfigGroupKey("a"), bad: false, label: "Cell a's gateway config at 768 KB of 1024 KB" });
    expect(readOne(GATEWAY_CONFIG_WARN)).toMatchObject({ bad: true, label: "Cell a's gateway config near its limit (768 KB of 1024 KB)" });
    expect(readOne(GATEWAY_CONFIG_LIMIT)).toMatchObject({ bad: true, label: "Cell a's gateway config near its limit (1024 KB of 1024 KB)" });
    expect(readOne(GATEWAY_CONFIG_LIMIT + 10 * KB)).toMatchObject({ bad: true, label: "Cell a's gateway config too large to apply (1034 KB of 1024 KB)" });
  });

  it("gives the bytes, the largest file, when the agent said it and the lines, with a runbook only while bad", () => {
    const good = readOne(500 * KB);
    expect(good.details).toEqual({ cell: "Cell a", bytes: 500 * KB, largest: "lds.yaml", largestBytes: 409_600, saidAt: AT, warnBytes: GATEWAY_CONFIG_WARN, limitBytes: GATEWAY_CONFIG_LIMIT, clearBytes: GATEWAY_CONFIG_CLEAR });
    const bad = gatewayConfigReadings([cell("a", sized(800 * KB, "revoked.txt"))], never)[0];
    expect(bad.details).toMatchObject({ largest: "revoked.txt", runbook: expect.stringContaining("afk-gateway-revoked") });
    expect(bad.details!.runbook).toContain("Only a `hub` install carrying a smaller render shrinks either");
  });

  it("reads good again only under the clear line, 64 KB under the warning, once its last reading was bad", () => {
    expect(GATEWAY_CONFIG_CLEAR).toBe(704 * KB);
    const wasBad = (key: string) => key === gatewayConfigGroupKey("a");
    expect(readOne(770 * KB).bad).toBe(true);
    expect(readOne(740 * KB, wasBad).bad).toBe(true);
    expect(readOne(740 * KB, wasBad).label).toBe("Cell a's gateway config near its limit (740 KB of 1024 KB)");
    expect(readOne(700 * KB, wasBad).bad).toBe(false);
    expect(readOne(740 * KB).bad).toBe(false);
  });

  it("reads bad while the agent says its revocations were cut, naming the cut and how many were dropped (AFK-8986)", () => {
    const revokedCut = { dropped: 9_812, before: "2026-11-20T14:00:00.000Z" };
    const said = readCellGatewayConfig({ ...sized(1000 * KB, "revoked.txt"), revokedCut });
    expect(said!.revokedCut).toEqual(revokedCut);
    // One that doesn't parse is left out, and the rest kept.
    expect(readCellGatewayConfig({ ...sized(100 * KB), revokedCut: { dropped: "many", before: "then" } })).toEqual(sized(100 * KB));
    const r = gatewayConfigReadings([cell("a", said)], never)[0];
    expect(r).toMatchObject({ bad: true, label: "Cell a's gateway refuses every token issued by 2026-11-20T14:00:00.000Z: its revocations outgrew their ConfigMap" });
    expect(r.details).toMatchObject({ revokedCut, runbook: expect.stringContaining("Revocations that would pass 1 MiB are cut instead") });
    // Under the warning, still bad while cut.
    expect(gatewayConfigReadings([cell("a", { ...sized(100 * KB), revokedCut })], never)[0].bad).toBe(true);
  });

  it("gives no reading for a cell whose agent has said no size, and one group per cell that has", () => {
    const readings = gatewayConfigReadings([cell("a", sized(800 * KB)), cell("b", null), cell("c", undefined), cell("d", sized(100 * KB))], never);
    expect(readings.map((r) => [r.groupKey, r.bad])).toEqual([
      [gatewayConfigGroupKey("a"), true],
      [gatewayConfigGroupKey("d"), false],
    ]);
  });
});
