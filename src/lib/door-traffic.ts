/**
 * What the door sends this process (AFK-8527): when a request last reached
 * it, on any port the door reaches (the board's, the side port's upgrades,
 * the designs origin), and how many it is serving now. A leader stopping
 * reads it to drain (`leader.ts`): it hands the lease on only once the door
 * has stopped sending here and nothing is in flight but streams and long
 * polls, whose clients reopen them at the next leader. On `globalThis`, as
 * the route timings are, since both bundles load this module.
 */

interface Traffic {
  lastArrivalAt: number;
  open: Set<{ held: () => boolean }>;
}

const g = globalThis as unknown as { __afkDoorTraffic?: Traffic };
const traffic = (): Traffic => (g.__afkDoorTraffic ??= { lastArrivalAt: 0, open: new Set() });

/**
 * A request reached this process, at `at`: call what comes back once it has
 * been answered. `held` says, when the drain asks, whether it is held open
 * by design (a stream, a long poll, an upgraded socket), which the drain
 * doesn't wait for.
 */
export function arrived(held: () => boolean, at = Date.now()): () => void {
  const t = traffic();
  t.lastArrivalAt = Math.max(t.lastArrivalAt, at);
  const entry = { held };
  t.open.add(entry);
  return () => void t.open.delete(entry);
}

/** When a request last reached this process, and how many it serves now that aren't held open. */
export function doorTraffic(): { lastArrivalAt: number; inFlight: number } {
  const t = traffic();
  let inFlight = 0;
  for (const e of t.open) if (!e.held()) inFlight++;
  return { lastArrivalAt: t.lastArrivalAt, inFlight };
}
