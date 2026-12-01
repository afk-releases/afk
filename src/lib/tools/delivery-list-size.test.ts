import { describe, expect, it, vi } from "vitest";
import type { HarnessTool, TextTool } from "../harness-tool";
import type { ChangeItem, EvidenceItem } from "../domain/declared-tools";
import { changeText } from "../delivery/change-set";

/**
 * `list_deliveries` naming a target answers for that target alone and the
 * chains stepping through it, with each delivery's change set and evidence
 * summarised, and `delivery` reads one whole (AFK-10532).
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-list-size-"));
});

const db = { ...(await import("../store/bound/deliveries")), ...(await import("../store/bound/chains")), ...(await import("../store/bound/products")) };
const { deliveryTools } = await import("./delivery");

const run = async (productId: string, args: object) => {
  const tools: HarnessTool[] = deliveryTools({ productId, sessionId: "sess-ops", approve: async () => ({ approved: true }) });
  return (tools.find((t) => t.name === "list_deliveries") as TextTool).run(args as never);
};

const SPEC = { kind: "helm" as const, repo: "app", script: "deploy/install.sh", context: "fixture", credential: "unused", health: null };

/** About 10 KB of change set: 40 workloads, each with five lines of diff under it. */
const CHANGES: ChangeItem[] = Array.from({ length: 40 }, (_, i) => ({
  adapter: "workload",
  what: `deployment/fixture-${i}`,
  where: "fixture",
  from: "0.1",
  to: "0.2",
  detail: Array.from({ length: 5 }, (_, j) => `-   image: zot/fixture-${i}@sha256:${String(j).repeat(24)}`),
}));

/** About 6 KB of evidence: three gates, one with 40 commits under it. */
const EVIDENCE: EvidenceItem[] = [
  { key: "step", label: "stg is the chain's first step", met: true, overridable: false },
  { key: "verified", label: "every commit in the range was verified", met: true, overridable: true, detail: Array.from({ length: 40 }, (_, i) => `${String(i % 10).repeat(40)} The fixture changes (FIX-${i}): passed by its Verify`) },
  { key: "soak", label: "soaked 2h on stg (policy: 24h)", met: false, overridable: true, detail: ["since 2026-11-26 02:00 UTC"] },
];

describe("list_deliveries for a named target (AFK-10532)", () => {
  it("answers a named target's three deliveries under 20 KB on a product of 20 targets and 12 chains, and reads one whole by id", async () => {
    const p = await db.createProduct(`list size ${Math.random().toString(36).slice(2)}`);
    for (let i = 0; i < 20; i++) await db.putDeliveryTarget(p.id, `t${i}`, SPEC);
    // Twelve chains, three of which step through t0.
    for (let c = 0; c < 12; c++) {
      const steps = [{ target: `t${c + 1}`, gates: [] }, ...(c % 4 === 0 ? [{ target: "t0", gates: [{ gate: "verified" as const }] }] : [])];
      await db.putDeliveryChain(p.id, `chain-${c}`, { artefact: `artefact ${c}`, steps }, "app", "0".repeat(40));
    }
    const text = changeText(CHANGES);
    expect(text.length).toBeGreaterThan(10_000);
    const ids: string[] = [];
    for (const target of ["t0", "t0", "t0", "t0", "t1"]) {
      const d = await db.recordEvaluation({ productId: p.id, target, version: "a".repeat(40), changes: CHANGES, changeText: text, pins: {}, sessionId: "sess-ops", job: "ops_manager", evidence: EVIDENCE });
      await db.updateDelivery(d.id, { state: "failed", output: `${"x".repeat(4_000)}\nhelm: the fixture release failed`, finishedAt: new Date().toISOString() });
      ids.push(d.id);
    }

    const answer = await run(p.id, { target: "t0", limit: 3 });
    expect(answer.length).toBeLessThan(20_000);
    const got = JSON.parse(answer) as {
      targets: { name: string }[];
      chains: { name: string }[];
      deliveries: { delivery: string; target: string; change_set?: string; change_summary: string[]; change_set_sha256: string; evidence?: string[]; evidence_summary: string[]; output: string }[];
      more?: { before: string };
    };
    expect(got.targets.map((t) => t.name)).toEqual(["t0"]);
    expect(got.chains.map((c) => c.name).sort()).toEqual(["chain-0", "chain-4", "chain-8"]);
    expect(got.deliveries).toHaveLength(3);
    expect(got.more).toBeDefined();
    const [first] = got.deliveries;
    expect(first.target).toBe("t0");
    expect(first.change_set).toBeUndefined();
    expect(first.evidence).toBeUndefined();
    expect(first.change_summary).toHaveLength(13);
    expect(first.change_summary[0]).toBe("[workload] deployment/fixture-0 in fixture: 0.1 → 0.2");
    expect(first.change_summary[12]).toBe("…and 28 more");
    expect(first.evidence_summary).toEqual(["✓ stg is the chain's first step", "✓ every commit in the range was verified (40 lines under it)", "✗ soaked 2h on stg (policy: 24h) (1 line under it)"]);
    expect(first.output.length).toBe(1_001);
    expect(first.output.endsWith("helm: the fixture release failed")).toBe(true);

    // Named by id, a delivery comes alone and whole, its digest the one listed.
    const whole = JSON.parse(await run(p.id, { delivery: first.delivery })) as { targets?: unknown; delivery: { delivery: string; change_set: string; change_set_sha256: string; evidence: string[]; output: string; job: string } };
    expect(whole.targets).toBeUndefined();
    expect(whole.delivery).toMatchObject({ delivery: first.delivery, change_set: text, change_set_sha256: first.change_set_sha256, job: "ops_manager" });
    expect(whole.delivery.evidence[1].split("\n")).toHaveLength(41);
    expect(whole.delivery.output).toHaveLength(4_000 + "\nhelm: the fixture release failed".length);

    // Unnamed, every target and chain is listed.
    const all = JSON.parse(await run(p.id, { limit: 3 })) as typeof got;
    expect(all.targets).toHaveLength(20);
    expect(all.chains).toHaveLength(12);
  });

  it("refuses a delivery of another product, naming where the ids are listed", async () => {
    const mine = await db.createProduct(`list size mine ${Math.random().toString(36).slice(2)}`);
    const theirs = await db.createProduct(`list size theirs ${Math.random().toString(36).slice(2)}`);
    await db.putDeliveryTarget(theirs.id, "prd", SPEC);
    const d = await db.recordEvaluation({ productId: theirs.id, target: "prd", version: "b".repeat(40), changes: [], changeText: "", pins: {}, sessionId: null, job: null });
    await expect(run(mine.id, { delivery: d.id })).rejects.toThrow(`${mine.name} has no delivery ${d.id} — list_deliveries lists its deliveries by id`);
  });
});
