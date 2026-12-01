/**
 * Every kind of work a server keeps in flight in memory (AFK-2013), and how
 * the server that comes up after it takes each over: a queue on `globalThis`
 * beside a record in the store that says the work is under way. A restart
 * drops the queue and leaves the record, so a new server reads each record
 * once and either resumes the work, puts it back on its queue, or says it was
 * `interrupted`, the one word every such record uses for work a restart cut
 * off.
 *
 * Each kind is a spec beside its queue, listed here as `clocks.ts` lists the
 * clocks. `takeOverInFlight` runs every kind this kind of server keeps, once,
 * at boot, before anything here can start work of its own: before the
 * session boot sweep and the clocks, and on a hub before the leader points
 * the door at itself (`leader.ts`). So a new server never marks or queues
 * again work it started itself. Each kind keeps its own policy; only where
 * it is taken over, and how "lost" is said, is shared.
 *
 * The kinds that only mark come first and those that start work again last,
 * so work a resumed landing orders (a release build, an image) is never
 * marked lost by a kind after it.
 */
import { onHub } from "./hub";
import { log } from "./log";
import type { InFlightKind } from "./takeover-types";
export type { InFlightKind } from "./takeover-types";

export const IN_FLIGHT: ReadonlyArray<{ from: string; load: () => Promise<InFlightKind> }> = [
  { from: "card-claims", load: async () => (await import("./card-claims")).cardClaimsInFlight },
  { from: "session-tells", load: async () => (await import("./session-tells")).todoEditsInFlight },
  { from: "declared-tools", load: async () => (await import("./declared-tools")).toolCallsInFlight },
  { from: "click-op-run-ends", load: async () => (await import("./click-op-run-ends")).deviceRunsInFlight },
  { from: "environments/deploy", load: async () => (await import("./environments/deploy")).environmentDeploysInFlight },
  { from: "cells/toolchains", load: async () => (await import("./cells/toolchains")).cellToolchainsInFlight },
  { from: "cells/release", load: async () => (await import("./cells/release")).releaseBuildsInFlight },
  { from: "delivery/soak-runs", load: async () => (await import("./delivery/soak-runs")).soakEventsInFlight },
  { from: "lander-sweep", load: async () => (await import("./lander-sweep")).landingsInFlight },
  { from: "delivery/deliver", load: async () => (await import("./delivery/deliver")).deliveriesInFlight },
];

/** Whether this kind of server keeps a kind in flight. */
export function keptHere(kind: Pick<InFlightKind, "on">, hub = onHub()): boolean {
  return kind.on === "both" || (kind.on === "hub") === hub;
}

export interface TakenOver {
  name: string;
  resumed: number;
  lost: number;
  error?: string;
}

/**
 * Take over every kind this server keeps, one after another in the list's
 * order. A kind that fails to load or to take over is logged and passed, so
 * one never stops the rest. What each did comes back, and is logged.
 */
export async function takeOverInFlight(
  kinds: ReadonlyArray<{ from: string; load: () => Promise<InFlightKind> }> = IN_FLIGHT,
  hub = onHub(),
): Promise<TakenOver[]> {
  const out: TakenOver[] = [];
  for (const { from, load } of kinds) {
    let kind: InFlightKind;
    try {
      kind = await load();
    } catch (e) {
      log.error("takeover", `✗ the work in flight in ${from} did not load, so none of it was taken over`, e);
      out.push({ name: from, resumed: 0, lost: 0, error: (e as Error).message });
      continue;
    }
    if (!keptHere(kind, hub)) continue;
    try {
      const { resumed, lost } = await kind.takeOver();
      out.push({ name: kind.name, resumed, lost });
      if (resumed + lost > 0) log.info("takeover", `${kind.name}: ${resumed + lost} in flight when afk stopped, ${resumed} taken up again and ${lost} marked interrupted`);
    } catch (e) {
      log.error("takeover", `✗ ${kind.name} in flight could not be taken over`, e);
      out.push({ name: kind.name, resumed: 0, lost: 0, error: (e as Error).message });
    }
  }
  return out;
}
