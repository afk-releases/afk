/**
 * Packing by node (AFK-1292, P3 of AFK-1276's plan *Cells sized by pace*).
 *
 * A cell that reports its client pools reports, for each, the memory one of
 * its nodes holds for sessions and the most nodes it may have, the nodes it
 * has now, and each Sandbox's pool and node. Each node it has starts with
 * what the cell says runs on it, the rest start empty, and what isn't on a
 * node yet (a session starting, a warm pod) is packed first-fit-decreasing.
 * It is an estimate, which no longer admits a session (AFK-2631): the
 * scheduler places them. It says only whether a conversation's pod and the
 * warm pods fit the steady pool, so they are asked onto it rather than the
 * Dos' pool.
 */

/** A pool as the hub sees it at one moment. */
export interface PoolView {
  /** What one node holds for sessions. */
  nodeBytes: number;
  /** The most nodes it may have. */
  mostNodes: number;
  /** What runs on each node it has now, by node. */
  onNodes: Map<string, number>;
  /** What is in the pool but on no node yet, each item a pod's bytes. */
  unplaced: number[];
}

/** The free bytes on each node the pool has or can still make, once everything in it is packed; null where it doesn't pack. */
export function packed(pool: PoolView, extra: number[] = []): number[] | null {
  const live = [...pool.onNodes.values()].map((used) => pool.nodeBytes - used);
  const free = [...live, ...Array.from({ length: Math.max(0, pool.mostNodes - live.length) }, () => pool.nodeBytes)];
  for (const item of [...pool.unplaced, ...extra].sort((a, b) => b - a)) {
    const i = free.findIndex((f) => f >= item);
    if (i < 0) return null;
    free[i] -= item;
  }
  return free;
}

/** Whether these pods pack into the pool beside what is in it. */
export function packs(pool: PoolView, extra: number[]): boolean {
  return packed(pool, extra) !== null;
}

export interface CellPools {
  burst: PoolView;
  steady?: PoolView;
}
