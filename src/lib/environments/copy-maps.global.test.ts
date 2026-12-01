import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The install maps' claims are one map per process (AFK-11706, Verification
 * standard 2.15): a copy's install packs and claims in the tool's bundle, and
 * the clock's bundle sweeps, so claims a bundle apart would let the sweep
 * delete a map a copy has just reused. Loading `copy-maps.ts` twice under
 * `vi.resetModules` makes two such copies, which read one map of claims and
 * take one turn. Its own file, because it resets the module registry.
 */
afterEach(() => {
  vi.resetModules();
});

describe("an install map's claim, across bundles (AFK-11706)", () => {
  it("is one map of claims every copy of the module reads, on globalThis", async () => {
    vi.resetModules();
    const first = await import("./copy-maps");
    vi.resetModules();
    const second = await import("./copy-maps");
    const { mapsNs } = await import("./copy-maps.fixture");
    expect(second.claimCopyMap).not.toBe(first.claimCopyMap);
    const ns = mapsNs();
    ns.maps.set("copy-src-a", { labels: { "afk.dev/copy-install": "source" }, binaryData: { "tree.tgz": "dHJlZQ==" } });
    await first.claimCopyMap("copy-src-a");
    try {
      expect(await second.sweepMapsIn(ns.k, "afk-sandbox")).toMatchObject({ deleted: 0, claimed: 1 });
    } finally {
      first.forgetCopyMapClaims();
    }
    expect(await second.sweepMapsIn(ns.k, "afk-sandbox")).toMatchObject({ deleted: 1, claimed: 0 });
  });
});
