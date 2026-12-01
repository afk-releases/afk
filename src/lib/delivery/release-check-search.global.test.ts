import { afterEach, describe, expect, it, vi } from "vitest";
import type { CheckRun } from "../domain/chrome-status";
import type { Product } from "../domain/products";

/**
 * The searches under way are one set per process (AFK-11882, Verification
 * standard 2.15). Next loads `release-check-search.ts` once per bundle: the
 * clocks' in instrumentation, whose sweep resumes a search, and a route's,
 * whose evaluation's red run starts one. Loading it twice under
 * `vi.resetModules` makes those two copies: a search one copy runs holds the
 * other's search of the same red run. Its own file, because it resets the
 * module registry.
 */
afterEach(() => {
  vi.resetModules();
});

describe("the release gate's searches, across bundles", () => {
  it("search a red run once whichever copy asks", async () => {
    const db = await import("../store/bound/products");
    const p = await db.createProduct(`search copies ${Math.random().toString(36).slice(2)}`);
    const product = (await db.getProduct(p.id))!;
    // A red run whose incident ref names no todo, so a search that gets past the set ends at its first read.
    const red = { id: "red-1", sha: "a".repeat(40), incident: "NONE-1", searchedAt: null, startedAt: "2026-11-30T00:00:00.000Z", failedFiles: ["a"] } as CheckRun;

    vi.resetModules();
    const clocks = await import("./release-check-search");
    vi.resetModules();
    const route = await import("./release-check-search");
    expect(route.searchRed).not.toBe(clocks.searchRed);

    let probes = 0;
    const world = { probe: async () => (probes++, "passes" as const) };
    // The route's copy holds the set from its first, synchronous step; the clocks' copy asks meanwhile, and returns at once.
    const first = route.searchRed(product as Product, { repo: "app", check: "suite" }, red, world);
    const g = globalThis as unknown as { __afkReleaseSearches?: Set<string> };
    expect(g.__afkReleaseSearches?.has("red-1")).toBe(true);
    await clocks.searchRed(product as Product, { repo: "app", check: "suite" }, red, world);
    expect(g.__afkReleaseSearches?.has("red-1")).toBe(true);
    await first;
    expect({ probes, left: g.__afkReleaseSearches?.has("red-1") }).toEqual({ probes: 0, left: false });
  });
});
