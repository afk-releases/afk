import type { ClockSpec } from "../clock";
import type { DeliveryChain } from "../domain/delivery-chains";
import type { CheckGate } from "./release-check";
import { listDeliveryChains } from "../store/bound/chains";
import { unsearchedRedReleaseRuns, untoldRedReleaseRuns } from "../store/bound/release-runs";
import { listProducts } from "../store/bound/products";
import { log } from "../log";
import { refreshCheckLines } from "./deliver";
import { setCheckLinesFollower, setRedSearcher, settleSkips, tellUntold } from "./release-check-run";
import { startSearch } from "./release-check-search";

/**
 * The release gate's sweep (AFK-11878): what a release run's own end does,
 * done again where this server never saw that end. A restart takes every
 * run under way, which its takeover ends `interrupted`, so each evaluated
 * delivery still held by a `check` gate is read again, and a run the line
 * lost runs again, up to the gate's bound. A skip a restart left
 * undecided is read as lost (`settleSkips`), a red run whose incident a
 * restart cut off is told of now, and a told red run whose search for the
 * landing that broke it never ended searches again, reading back the probes
 * it already ran (AFK-11882). Only products whose chains name a `check`
 * gate are read.
 */

/** How often it reads: a lost run waits at most this long to run again, against a suite of about seven minutes. */
export const RELEASE_CHECK_SWEEP_MS = 5 * 60_000;

/** Each `check` gate a product's chains name, once each. */
export function gatesOf(chains: readonly Pick<DeliveryChain, "spec">[]): CheckGate[] {
  const out = new Map<string, CheckGate>();
  const gates = chains.flatMap((c) => c.spec.steps.flatMap((s) => s.gates));
  for (const g of gates) if (g.gate === "check") out.set(`${g.repo}/${g.check}`, { check: g.check, repo: g.repo });
  return [...out.values()];
}

export async function sweepReleaseChecks(): Promise<{ products: number }> {
  let read = 0;
  for (const product of await listProducts()) {
    const gates = gatesOf(await listDeliveryChains(product.id));
    if (!gates.length) continue;
    read++;
    try {
      for (const gate of gates) {
        await settleSkips(product, gate);
        await tellUntold(product, gate, await untoldRedReleaseRuns(product.id, gate.repo, gate.check));
        for (const red of await unsearchedRedReleaseRuns(product.id, gate.repo, gate.check)) startSearch(product, gate, red);
      }
      await refreshCheckLines(product.id);
    } catch (e) {
      log.error("release-gate", `the release gate's sweep of ${product.slug} failed`, e);
    }
  }
  return { products: read };
}

export const releaseCheckClock: ClockSpec = {
  name: "release gate sweep",
  everyMs: RELEASE_CHECK_SWEEP_MS,
  // A run's end reads the deliveries' lines again through the follower, wherever the run was started.
  onStart: () => {
    setCheckLinesFollower((productId) => refreshCheckLines(productId));
    // And searches for the landing that broke a red run through the searcher (AFK-11882).
    setRedSearcher(startSearch);
  },
  tick: () => sweepReleaseChecks(),
};
