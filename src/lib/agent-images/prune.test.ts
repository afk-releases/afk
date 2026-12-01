import { describe, expect, it, vi } from "vitest";
import type { AgentImage } from "../domain/delivery-chains";
import { applyPrune, digestsNamed, prunePlan, type Registry } from "./prune";

let n = 0;
const image = (over: Partial<AgentImage>): AgentImage => {
  n++;
  return {
    id: `i${n}`,
    kind: "runner",
    productId: null,
    repoName: null,
    name: "",
    inputs: `in${n}`,
    sha: `sha${n}`,
    repository: "afk/runner",
    digest: `sha256:${String(n).padStart(64, "0")}`,
    state: "built",
    detail: null,
    output: null,
    createdAt: new Date(2026, 9, 12, 0, 100 - n).toISOString(),
    endedAt: null,
    ...over,
  };
};

describe("what Zot keeps of afk's images (AFK-792)", () => {
  it("keeps the newest of each image, per kind, and removes the rest", () => {
    const runners = Array.from({ length: 7 }, () => image({}));
    const defaults = Array.from({ length: 4 }, () => image({ kind: "default", repository: "afk/default" }));
    const plan = prunePlan([...runners, ...defaults], new Set(), new Set());
    expect(plan.keep.map((i) => i.id)).toEqual([...runners.slice(0, 5), ...defaults.slice(0, 3)].map((i) => i.id));
    expect(plan.remove.map((i) => i.id)).toEqual([runners[5], runners[6], defaults[3]].map((i) => i.id));
    expect(plan.forget).toEqual([]);
  });

  it("counts each product's toolchain and each service apart", () => {
    const tool = (productId: string, name = "") =>
      image({ kind: name ? "service" : "toolchain", productId, repoName: "app", name, repository: `products/${productId}/${name || "toolchain"}` });
    const images = [tool("a"), tool("b"), tool("a", "keycloak"), tool("a"), tool("a"), tool("a")];
    const plan = prunePlan(images, new Set(), new Set());
    expect(plan.remove.map((i) => i.id)).toEqual([images[5].id]);
  });

  it("keeps the server's own runner and anything a workload names, however old", () => {
    const runners = Array.from({ length: 8 }, () => image({}));
    const plan = prunePlan(runners, new Set([runners[6].id]), new Set([runners[7].digest!]));
    expect(plan.keep.map((i) => i.id)).toEqual([...runners.slice(0, 5), runners[6], runners[7]].map((i) => i.id));
    expect(plan.remove.map((i) => i.id)).toEqual([runners[5].id]);
  });

  it("forgets an old build without deleting a digest a kept build shares", () => {
    const kept = image({});
    const old = Array.from({ length: 5 }, () => image({}));
    const twin = image({ digest: kept.digest });
    const plan = prunePlan([kept, ...old, twin], new Set(), new Set());
    expect(plan.forget.map((i) => i.id)).toEqual([twin.id]);
    expect(plan.remove.map((i) => i.id)).toEqual([old[4].id]);
  });

  it("deletes each removed manifest, forgets its row, and forgets a kept row whose manifest is already gone", async () => {
    const [keep1, keep2, gone] = [image({}), image({}), image({})];
    const failing = image({});
    const registry: Registry = {
      has: vi.fn(async (_repo, digest) => digest !== keep2.digest),
      remove: vi.fn(async (_repo, digest) => digest !== failing.digest),
    };
    const forget = vi.fn(async () => {});
    const result = await applyPrune({ keep: [keep1, keep2], remove: [gone, failing], forget: [] }, registry, forget);
    expect(registry.remove).toHaveBeenCalledWith("afk/runner", gone.digest);
    expect(forget).toHaveBeenCalledWith([gone.id, keep2.id]);
    expect(result).toEqual({ kept: 1, deleted: 1, forgotten: 1, failed: 1 });
  });

  it("reads the digests a workload pulls by, in any image field", () => {
    const d = "a".repeat(64);
    const json = JSON.stringify({ items: [{ spec: { containers: [{ image: `127.0.0.1:5050/afk/runner@sha256:${d}` }, { image: "busybox:1.37" }] } }] });
    expect([...digestsNamed(json)]).toEqual([`sha256:${d}`]);
  });
});
