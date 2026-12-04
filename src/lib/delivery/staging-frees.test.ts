import { describe, expect, it } from "vitest";
import type { Delivery } from "../domain/declared-tools";
import type { Product } from "../domain/products";
import { FREES_BACK, freedSubject, stagingFrees, type StagingFreesWorld } from "./staging-frees";
import type { StagingStep } from "./staging";

const product = { id: "p1", slug: "fixture", name: "Fixture" } as Product;
const STEP = { chain: { name: "hub", repo: "afk", spec: { artefact: "hub", steps: [] } }, staging: { name: "stg-hub" }, next: "hub" } as unknown as StagingStep;
const NOW = new Date("2026-12-02T12:00:00.000Z");

/** Deliveries to stg-hub, newest first, each an hour after the one before it. */
const deliveries = (versions: string[]): Delivery[] =>
  versions
    .map((version, i) => ({ id: `d${i}`, target: "stg-hub", version, state: "delivered", job: null, createdAt: new Date(NOW.getTime() - (versions.length - i) * 3_600_000).toISOString(), finishedAt: null }) as unknown as Delivery)
    .reverse();

function world(staged: Delivery[], o: { taken?: string[]; told?: string[] } = {}): StagingFreesWorld & { reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    steps: async () => [STEP],
    deliveries: async (_p, _t, limit) => staged.slice(0, limit),
    lastTaken: async () => null,
    taken: async (_p, _s, version) => (o.taken ?? []).includes(version),
    soakFree: async (q) => {
      reads.push(q.candidate.version);
      return { free: `${q.candidate.version} rose`, soak: null, line: { key: "soak:memory", detail: [] } };
    },
    told: async (_p, subject) => (o.told ?? []).includes(subject),
  };
}

describe("the candidates a staging step freed on a soak reading (AFK-12803)", () => {
  it("reads back no further than FREES_BACK versions, and says so", async () => {
    const versions = Array.from({ length: FREES_BACK + 2 }, (_, i) => `v${String(i).padStart(2, "0")}`);
    const w = world(deliveries(versions));
    const [step] = await stagingFrees(product, NOW, w);
    expect(step.capped).toBe(true);
    expect(w.reads).toHaveLength(FREES_BACK);
    expect(step.frees.map((f) => f.version)).toEqual(versions.slice(2).reverse());
  });

  it("stops at the candidate the step after staging took, and keeps one already told by its stamp without reading it", async () => {
    const w = world(deliveries(["a", "b", "c", "d"]), { taken: ["b"], told: [freedSubject({ staging: "stg-hub", version: "c", line: "soak:crashes" })] });
    const [step] = await stagingFrees(product, NOW, w);
    expect(step.capped).toBe(false);
    expect(w.reads).toEqual(["d"]);
    expect(step.frees.map((f) => [f.version, f.line, f.why])).toEqual([
      ["d", "soak:memory", "d rose"],
      ["c", "soak:crashes", null],
    ]);
  });
});
