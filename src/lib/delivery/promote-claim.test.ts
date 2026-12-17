import { describe, expect, it, vi } from "vitest";
import type { ReleaseBuild } from "../domain/delivery-chains";
import type { Product } from "../domain/products";
import type { Hold } from "../target-holds-types";

/**
 * afk's own prepare claims its build before it stamps its try (AFK-9441, the
 * Verify's F1 of round 1): every read of `afkPrepareFailed` between the stamp
 * and the prepare setting its step, as the ops wake sweep's tick could make
 * on its own clock, finds no failure, so no prepare wake goes for a build afk
 * is preparing. The store's stamps and the release train's prepare are
 * scripted; `proposed-deliveries.test.ts` proves the rest of what each reads.
 */
const stamps = new Set<string>();
/** What `afkPrepareFailed` read at each point between the stamp and the prepare's step. */
const reads: { at: string; failed: boolean }[] = [];
const build = { id: "b1", sha: "a".repeat(40), deliveryId: null } as unknown as ReleaseBuild;
const woken = async (subject: string) => stamps.has(subject);
/** Each stamp's row, as `recordOpsWake` returned its id. */
const rows = new Map<number, string>();
let nextRow = 0;

vi.mock("../store/bound/ops", async (original) => ({
  ...(await original<typeof import("../store/bound/ops")>()),
  recordOpsWake: async (_productId: string, _kind: string, subject: string) => {
    stamps.add(subject);
    const id = ++nextRow;
    rows.set(id, subject);
    const { afkPrepareFailed } = await import("../proposed-deliveries-prepare");
    reads.push({ at: `after stamping ${subject}`, failed: await afkPrepareFailed(build, woken) });
    return { id };
  },
  forgetOpsWake: async (id: number) => {
    stamps.delete(rows.get(id)!);
    rows.delete(id);
  },
}));

vi.mock("../release-train", async (original) => ({
  ...(await original<typeof import("../release-train")>()),
  // The prepare's own reads before it sets its step, then the step, as prepareRelease runs them.
  prepareRelease: async (id: string, _who: unknown, opts: { heldBack?: (hold: Hold) => Promise<void> } = {}) => {
    const [{ afkPrepareFailed }, { releasePrep }] = await Promise.all([import("../proposed-deliveries-prepare"), import("../release-target")]);
    reads.push({ at: `prepareRelease(${id}) before its step`, failed: await afkPrepareFailed(build, woken) });
    if (id === "refused") throw new Error("a release is already being prepared");
    releasePrep().step = "writing afk-deploy";
    // A hold met just before the evaluation: handed back while the step is still set, as prepareRelease's background does.
    if (id === "held") {
      await opts.heldBack!({ why: "delivery", target: "fence", says: "a delivery to fence is running" } as Hold);
      reads.push({ at: "after heldBack, before the step clears", failed: await afkPrepareFailed({ ...build, id }, woken) });
      releasePrep().step = null;
    }
  },
}));

// Three targets in the hub's cluster, as their specs name it, and one in another (`holdScope`).
vi.mock("../store/bound/deliveries", async (original) => ({
  ...(await original<typeof import("../store/bound/deliveries")>()),
  getDeliveryTarget: async (_productId: string, name: string) => {
    const context = { hub: "afk-acme", "acme-cell-fence": "afk-acme", "hub-bundle": "afk-acme", "globex-cell-fence": "afk-globex" }[name];
    return context ? { name, spec: { kind: "helm", context } } : null;
  },
}));

const { platformPromoteWorld } = await import("./promote");
const { afkPrepareFailed } = await import("../proposed-deliveries-prepare");
const { releasePrep } = await import("../release-target");

describe("afk's prepare claims its build before its stamp (AFK-9441)", () => {
  const product = { id: "p1", slug: "afk", name: "afk" } as Product;
  const due = { build, release: "hub", staging: "stg-hub", superseding: [{ ref: "AFK-1", repoName: "afk", sha: "f".repeat(40), by: "landed" as const }] };

  it("reads no failure at any point before the prepare's step, nor while it runs", async () => {
    const world = await platformPromoteWorld();
    await world.prepare(product, due);
    expect(reads.length).toBe(3);
    expect(reads.filter((r) => r.failed)).toEqual([]);
    expect(releasePrep().afkClaim).toBeNull();
    expect(await afkPrepareFailed(build, woken)).toBe(false);
    // The prepare ends with no delivery named: now it is a failed try, which the ops manager's wake takes.
    releasePrep().step = null;
    expect(await afkPrepareFailed(build, woken)).toBe(true);
  });

  it("releases its claim where the prepare refuses at once, so the try reads failed", async () => {
    stamps.clear();
    reads.length = 0;
    releasePrep().step = null;
    const refused = { ...build, id: "refused" } as ReleaseBuild;
    const world = await platformPromoteWorld();
    await expect(world.prepare(product, { ...due, build: refused, superseding: [] })).rejects.toThrow(/already being prepared/);
    expect(releasePrep().afkClaim).toBeNull();
    expect(await afkPrepareFailed(refused, woken)).toBe(true);
  });

  it("forgets exactly the rows of a try a hold refused before its evaluation, never a hand-back's, so the try isn't counted (AFK-9992)", async () => {
    stamps.clear();
    reads.length = 0;
    releasePrep().step = null;
    const held = { ...build, id: "held" } as ReleaseBuild;
    const handedBack = { ...build, id: "b-contracting" } as ReleaseBuild;
    const world = await platformPromoteWorld();
    await world.prepare(product, { ...due, build: held, handBack: { build: handedBack, step: "src/lib/store/pg-migrations/x.sql" } });
    // Before the stamp's own read, at each stamp, and once the try was handed back with its step still set: no failure read.
    expect(reads.filter((r) => r.failed)).toEqual([]);
    expect(reads.at(-1)!.at).toBe("after heldBack, before the step clears");
    // The build's stamp and the incident's supersede went; the hand-back's stays, which the ops manager's prepare wake takes.
    expect([...stamps]).toEqual(["afk:b-contracting"]);
    expect(await afkPrepareFailed(held, woken)).toBe(false);
    expect(releasePrep()).toMatchObject({ step: null, afkClaim: null });
  });

  it("reads a prepare under way, by its step or afk's claim alone, on the release target and its mates in its cluster only (AFK-9992)", async () => {
    process.env.AFK_RELEASE_TARGET = "afk/hub";
    try {
      const world = await platformPromoteWorld();
      const reads = async () => Object.fromEntries(await Promise.all(["hub", "acme-cell-fence", "hub-bundle", "globex-cell-fence", "stg-hub"].map(async (t) => [t, await world.preparing(product, t)] as const)));
      const inCluster = { hub: true, "acme-cell-fence": true, "hub-bundle": true, "globex-cell-fence": false, "stg-hub": false };
      releasePrep().step = null;
      releasePrep().afkClaim = null;
      expect(Object.values(await reads()).some(Boolean)).toBe(false);
      releasePrep().afkClaim = "b1";
      expect(await reads()).toEqual(inCluster);
      releasePrep().afkClaim = null;
      releasePrep().step = "landing afk-deploy";
      expect(await reads()).toEqual(inCluster);
      // Another product's tick reads nothing of this hub's prepare.
      expect(await world.preparing({ ...product, slug: "other" }, "hub")).toBe(false);
    } finally {
      releasePrep().step = null;
      delete process.env.AFK_RELEASE_TARGET;
    }
  });
});
