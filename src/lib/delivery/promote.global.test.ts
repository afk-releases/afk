import { afterEach, describe, expect, it, vi } from "vitest";
import type { Product } from "../domain/products";
import { parseOpsSchedule } from "../ops-schedule";
import type { OpsPolicyReading } from "../ops-wakes-types";
import type { DueProposal } from "../proposed-deliveries";
import type { Delivery } from "../domain/declared-tools";
import type { PromoteWorld } from "./promote";

/**
 * afk's evaluations running past their tick are one set per process
 * (AFK-13895, Verification standard 2.15). Next loads `promote.ts` once per
 * bundle; loading it twice under `vi.resetModules` makes two copies, and a
 * step one copy is evaluating is left alone by the other. Its own file,
 * because it resets the module registry.
 */
afterEach(() => {
  vi.resetModules();
});

const product = { id: "p1", slug: "acme", name: "Acme" } as Product;
const policy = { status: "accepted", schedule: parseOpsSchedule("```ops-schedule\ndeliver: ghcr by afk, ops_manager\n```\n")!.schedule } as unknown as OpsPolicyReading;
const proposal = { productId: "p1", target: "ghcr", commit: "c1", landedAt: "2026-11-23T10:00:00.000Z", wokenAt: null } as DueProposal;

/** A world whose ghcr evaluation never ends, recording each evaluation started. */
function world(started: string[]): PromoteWorld {
  const none = async () => [];
  return {
    policy: async () => policy,
    stopped: async () => null,
    proposalsDue: async () => [proposal],
    promotionsDue: none,
    restageDue: none,
    preparedStagingDue: async () => null,
    prepareDue: async () => null,
    ownEvaluations: none,
    failedTries: none,
    held: async () => null,
    offTick: async () => true,
    detach: (work) => void work(),
    evaluate: async (_p, target) => {
      started.push(target);
      return await new Promise<Delivery>(() => {});
    },
  } as Partial<PromoteWorld> as PromoteWorld;
}

describe("afk's evaluations past their tick, across bundles", () => {
  it("are one set, so a step one copy evaluates is left alone by the other", async () => {
    vi.resetModules();
    const clock = await import("./promote");
    vi.resetModules();
    const route = await import("./promote");
    expect(route.promoteProduct).not.toBe(clock.promoteProduct);
    clock.evaluationsOffTick().clear();
    const started: string[] = [];
    expect((await clock.promoteProduct(product, world(started))).map((a) => a.state)).toEqual(["evaluating"]);
    expect(await route.promoteProduct(product, world(started))).toEqual([]);
    expect(started).toEqual(["ghcr"]);
    expect(route.evaluationsOffTick()).toBe(clock.evaluationsOffTick());
    clock.evaluationsOffTick().clear();
  });
});
