import { describe, expect, it } from "vitest";
import { packed, packs, type PoolView } from "./packing";

/** Packing by node (AFK-1292): packing a pool's sessions onto the nodes it has or can still make. */

const GiB = 1024 ** 3;
const pool = (nodeGiB: number, mostNodes: number, onNodes: Record<string, number> = {}, unplaced: number[] = []): PoolView => ({
  nodeBytes: nodeGiB * GiB,
  mostNodes,
  onNodes: new Map(Object.entries(onNodes).map(([n, g]) => [n, g * GiB])),
  unplaced: unplaced.map((g) => g * GiB),
});

describe("packing a pool", () => {
  it("fills the nodes it has from what runs on each, then the ones it can still make", () => {
    // One node up holding a 6 GiB Do, room for a second node: a 6 GiB Do goes on the new one.
    expect(packs(pool(12, 2, { n1: 6 }), [6 * GiB])).toBe(true);
    expect(packs(pool(12, 2, { n1: 6 }), [6 * GiB, 6 * GiB])).toBe(true);
    expect(packs(pool(12, 2, { n1: 6 }), [6 * GiB, 6 * GiB, 7 * GiB])).toBe(false);
  });

  it("counts a pool at zero as every node still to be made", () => {
    expect(packed(pool(12, 1), [5 * GiB])).toEqual([7 * GiB]);
    expect(packs(pool(12, 0), [1 * GiB])).toBe(false);
  });

  it("never splits a pod across nodes, though the total would fit", () => {
    // 2 × 12 GiB with 7 GiB on each: 10 GiB free in all, but no node has 8.
    expect(packs(pool(12, 2, { n1: 7, n2: 7 }), [8 * GiB])).toBe(false);
  });

  it("packs what is on no node yet largest first", () => {
    // 5 + 7 then 7 + 5 fits two 12 GiB nodes; first-fit in arrival order (5, 5, 7, 7) would not.
    expect(packs(pool(12, 2, {}, [5, 5, 7]), [7 * GiB])).toBe(true);
  });
});
