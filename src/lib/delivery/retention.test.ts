import { describe, expect, it } from "vitest";
import type { Delivery } from "../domain/declared-tools";
import type { Product } from "../domain/products";
import type { DeliveryTarget, KubernetesTargetSpec } from "../domain/releases";
import { digestsRunningIn, freeDeliveredCopies, keptByHistory, prunable, retentionPlan, type DeliveredManifest, type DeliveredRegistry, type RetentionWorld } from "./retention";

/**
 * What afk's Zot keeps of a target's delivered copies (AFK-1144): what it
 * runs and its chain's rollback depth of versions before, whatever another
 * target on the prefix or a workload names, and anything carrying a tag no
 * delivery wrote. Only afk's own Zot under delivered/ is ever pruned.
 */

const sha = (n: number) => n.toString(16).padStart(40, "0");
const dig = (n: number) => `sha256:${n.toString(16).padStart(64, "0")}`;

function delivery(n: number, state: Delivery["state"] = "delivered", digest = dig(n)): Delivery {
  return {
    id: `d${n}`,
    productId: "p",
    target: "stg",
    version: sha(n),
    state,
    changes: [],
    changeText: "",
    pins: { pointer: "", "image.web": `127.0.0.1:5050/products/p/env-web@${digest}` },
    sessionId: null,
    job: "do",
    what: null,
    judgement: null,
    output: null,
    evidence: [],
    createdAt: "",
    confirmedAt: null,
    acceptedAt: null,
    acceptedBy: null,
    madeOnItem: null,
    heldAt: null,
    confirmedBy: null,
    finishedAt: null,
  };
}

function target(name: string, registry: KubernetesTargetSpec["registry"]): DeliveryTarget {
  return { name, spec: { kind: "kubernetes", registry } as KubernetesTargetSpec } as DeliveryTarget;
}

const zot = (prefix: string) => ({ host: "127.0.0.1:5050", prefix, credential: null });

describe("keptByHistory", () => {
  it("keeps what the target runs and the depth of distinct versions before it", () => {
    // Newest first: 6 runs, 5 was delivered twice, 4 failed, then 3, 2, 1.
    const history = [delivery(6), delivery(5), delivery(5), delivery(4, "failed"), delivery(3), delivery(2), delivery(1)];
    expect([...keptByHistory(history, 2)].sort()).toEqual([dig(3), dig(5), dig(6)].sort());
    expect([...keptByHistory(history, 0)]).toEqual([dig(6)]);
  });

  it("keeps what a delivery in flight pins", () => {
    const history = [delivery(9, "evaluated"), delivery(8, "running"), delivery(7), delivery(6)];
    expect([...keptByHistory(history, 0)].sort()).toEqual([dig(7), dig(8), dig(9)].sort());
  });
});

describe("retentionPlan", () => {
  const m = (n: number, tags: string[]): DeliveredManifest => ({ repository: "delivered/x/web", digest: dig(n), tags });

  it("frees only commit-tagged copies nothing keeps", () => {
    const plan = retentionPlan(
      [m(1, [sha(1)]), m(2, [sha(2)]), m(3, [sha(3), "stg"]), m(4, ["latest"]), m(5, [sha(5)]), m(6, [sha(6)])],
      new Set([dig(2)]),
      new Set([dig(5)]),
      ["stg"],
    );
    expect(plan.remove.map((x) => x.digest)).toEqual([dig(1), dig(6)]);
  });
});

describe("digestsRunningIn", () => {
  it("passes over a Deployment's old ReplicaSets scaled to zero, and keeps every other workload", () => {
    const tpl = (n: number) => ({ template: { spec: { containers: [{ image: `127.0.0.1:5050/delivered/x/web@${dig(n)}` }] } } });
    const running = digestsRunningIn([
      { kind: "ReplicaSet", spec: { replicas: 0, ...tpl(1) } },
      { kind: "ReplicaSet", spec: { replicas: 1, ...tpl(2) } },
      { kind: "Pod", spec: { containers: [{ image: `127.0.0.1:5050/delivered/x/web@${dig(3)}` }] } as never },
      { kind: "Deployment", spec: { replicas: 0, ...tpl(4) } },
    ]);
    expect([...running].sort()).toEqual([dig(2), dig(3), dig(4)].sort());
  });
});

describe("prunable", () => {
  it("is afk's own Zot under delivered/ alone", () => {
    expect(prunable(target("stg", zot("/delivered/x/")))).toEqual({ host: "127.0.0.1:5050", prefix: "delivered/x" });
    expect(prunable(target("stg", zot("products/x")))).toBeNull();
    expect(prunable(target("stg", { host: "acme.azurecr.io", prefix: "delivered/x", credential: "openbao:delivery/board/clients/c/acr" }))).toBeNull();
    expect(prunable(target("stg", null))).toBeNull();
  });
});

describe("freeDeliveredCopies", () => {
  const product = { id: "p", name: "Fixture" } as Product;

  function world(manifests: Record<string, DeliveredManifest[]>, over: Partial<RetentionWorld> = {}): { world: RetentionWorld; removed: string[] } {
    const removed: string[] = [];
    const registry: DeliveredRegistry = {
      repositories: async (prefix) => Object.keys(manifests).filter((r) => r.startsWith(`${prefix}/`)),
      manifests: async (r) => manifests[r] ?? [],
      remove: async (r, d) => {
        removed.push(`${r}@${d}`);
        return true;
      },
    };
    return {
      removed,
      world: {
        registry: async () => registry,
        inUse: async () => new Set(),
        targets: async () => [target("stg", zot("delivered/x-stg")), target("prd", zot("delivered/x-prd")), target("ext", { host: "acme.azurecr.io", prefix: "delivered/x-stg", credential: "c" })],
        history: async (_p, t) => (t === "stg" ? [delivery(5), delivery(4), delivery(3), delivery(2), delivery(1)] : []),
        depth: async () => 2,
        ...over,
      },
    };
  }

  it("frees the target's copies past its rollback depth, and nothing of another prefix", async () => {
    const copies = (prefix: string) => [1, 2, 3, 4, 5].map((n) => ({ repository: `${prefix}/web`, digest: dig(n), tags: n === 5 ? [sha(n), "stg"] : [sha(n)] }));
    const { world: w, removed } = world({ "delivered/x-stg/web": copies("delivered/x-stg"), "delivered/x-prd/web": copies("delivered/x-prd") });
    const lines: string[] = [];
    const r = await freeDeliveredCopies(product, target("stg", zot("delivered/x-stg")), (l) => lines.push(l), w);
    expect(removed).toEqual([`delivered/x-stg/web@${dig(1)}`, `delivered/x-stg/web@${dig(2)}`]);
    expect(r).toMatchObject({ kept: 3, failed: [] });
    expect(lines[0]).toMatch(/^retention: delivered\/x-stg keeps 3 copies \(what stg runs and the 2 versions before\), freed 2/);
  });

  it("never frees what another target on the prefix runs or would roll back to", async () => {
    const shared = zot("delivered/x");
    const { world: w, removed } = world(
      { "delivered/x/web": [1, 2, 3, 4, 5, 11].map((n) => ({ repository: "delivered/x/web", digest: dig(n), tags: [sha(n)] })) },
      {
        targets: async () => [target("stg", shared), target("qa", shared)],
        history: async (_p, t) => (t === "stg" ? [delivery(5), delivery(4)] : [delivery(11), delivery(1)]),
        depth: async (_p, t) => (t === "qa" ? 1 : 0),
      },
    );
    await freeDeliveredCopies(product, target("stg", shared), () => {}, w);
    expect(removed.sort()).toEqual([`delivered/x/web@${dig(2)}`, `delivered/x/web@${dig(3)}`, `delivered/x/web@${dig(4)}`]);
  });

  it("keeps what a workload in the cluster names", async () => {
    const { world: w, removed } = world(
      { "delivered/x-stg/web": [1, 5].map((n) => ({ repository: "delivered/x-stg/web", digest: dig(n), tags: [sha(n)] })) },
      { inUse: async () => new Set([dig(1)]) },
    );
    await freeDeliveredCopies(product, target("stg", zot("delivered/x-stg")), () => {}, w);
    expect(removed).toEqual([]);
  });

  it("frees nothing, and says so, without the deliver sign-in", async () => {
    const { world: w } = world({}, { registry: async () => null });
    const lines: string[] = [];
    expect(await freeDeliveredCopies(product, target("stg", zot("delivered/x-stg")), (l) => lines.push(l), w)).toMatchObject({ freed: [] });
    expect(lines).toEqual(["retention: frees nothing in delivered/x-stg, since Zot has no deliver sign-in yet"]);
  });

  it("leaves a client's registry alone", async () => {
    const { world: w } = world({});
    expect(await freeDeliveredCopies(product, target("ext", { host: "acme.azurecr.io", prefix: "delivered/x", credential: "c" }), () => {}, w)).toBeNull();
  });
});
