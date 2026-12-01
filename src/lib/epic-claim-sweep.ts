import { filerReach } from "./filer-reach";
import { BY_PLATFORM } from "./domain/todos";
import { epicClaimsSilentSince, epicClaimsToTell, markEpicClaimTold, settleEpicClaim, unmarkEpicClaimTold } from "./store/bound/epic-claims";
import type { EpicClaim } from "./store/epic-claims";
import type { ClockSpec } from "./clock";
import { log } from "./log";
import { startErrorWords } from "./start-error";

/**
 * The claim wake (AFK-2929, Decided 8 and D3 of AFK-2908's plan): the found
 * work Dos and roles filed into epics before AFK-2929 is offered once to each
 * epic's creator, which keeps what the epic would be undelivered without and
 * releases the rest to upkeep.
 *
 * The offer itself was written once, on the first boot carrying it, by the
 * migration's seed (`offerFoundWork`): every epic on a product whose Delivery
 * lead is on, with its unstarted found work. This sweep carries each offer
 * through, as the review of finished work carries its groups:
 *
 *  - an offer not yet told is stamped, then its creator reached through
 *    `reach`, as `reviewWork` does. A held or quiet reach counts as told, and
 *    the reach's `key` keeps a held one from telling it twice. The 24-hour
 *    clock starts at the stamp.
 *  - only a start that failed takes the stamp back (AFK-548), so the next
 *    tick tries again; nothing is released on it. So does a reach that threw.
 *  - a creator that can never be woken — none recorded, no row, no handle —
 *    is taken as claiming nothing, and the epic's listed todos are released.
 *  - an offer told 24 hours ago and still unsettled is taken as claiming
 *    nothing too: its creator was reached and stayed silent.
 *
 * The creator's own answer is `claim_found_work`, which settles its epic at
 * once. Every settled offer is stamped, so none is ever made twice.
 */

/** How often the sweep looks: the review's five minutes. Nobody waits on it, and a tick that finds work revives a session. */
export const EPIC_CLAIM_SWEEP_MS = 5 * 60 * 1000;

/** How long a creator told has to claim before what it was offered goes to upkeep. */
export const EPIC_CLAIM_SILENCE_MS = 24 * 60 * 60 * 1000;

/** What a tick needs of the world beyond the store — the suite scripts it. */
export interface ClaimWorld {
  /** Reach the epic's creator with its offer; false where it can never be woken. `onNotStarted` runs where a revived one never comes up. */
  offer: (claim: EpicClaim, onNotStarted: (why: string) => void | Promise<void>) => Promise<boolean>;
}

const managerWorld: ClaimWorld = {
  offer: async (claim, onNotStarted) => {
    return await filerReach.offerFoundWork(claim, onNotStarted);
  },
};

/** What one tick did, by epic ref: told, released as unreachable, released as silent. */
export interface ClaimTick {
  told: string[];
  unreachable: string[];
  silent: string[];
}

/** One tick: tell every offer not yet told, and release what silence and unreachable creators leave. */
export async function sweepEpicClaims(world: ClaimWorld = managerWorld, now: Date = new Date()): Promise<ClaimTick> {
  // One at a time (AFK-654): an overlapping tick would read the same offers before the first stamped them.
  if (sweeping) return { told: [], unreachable: [], silent: [] };
  sweeping = true;
  try {
    return await sweepOnce(world, now);
  } finally {
    sweeping = false;
  }
}

let sweeping = false;

async function sweepOnce(world: ClaimWorld, now: Date): Promise<ClaimTick> {
  const tick: ClaimTick = { told: [], unreachable: [], silent: [] };
  for (const claim of await epicClaimsToTell()) {
    if (!(await markEpicClaimTold(claim.epicId))) continue;
    const unstamp = async (why: string) => {
      log.error("epic-claim-sweep", `the found-work offer could not wake ${claim.epicRef}'s creator: ${await startErrorWords(why)}`);
      await unmarkEpicClaimTold(claim.epicId);
    };
    let reached: boolean;
    try {
      reached = await world.offer(claim, unstamp);
    } catch (e) {
      await unstamp(e instanceof Error ? e.message : String(e));
      continue;
    }
    if (reached) {
      tick.told.push(claim.epicRef);
      continue;
    }
    log.warn("epic-claim-sweep", `${claim.epicRef}'s creator can never be woken: its found work goes to upkeep`);
    if (await settleEpicClaim(BY_PLATFORM, claim.epicId, "unreachable", [], null)) tick.unreachable.push(claim.epicRef);
  }
  const before = new Date(now.getTime() - EPIC_CLAIM_SILENCE_MS).toISOString();
  for (const claim of await epicClaimsSilentSince(before)) {
    if (await settleEpicClaim(BY_PLATFORM, claim.epicId, "silent", [], null)) tick.silent.push(claim.epicRef);
  }
  return tick;
}

/** The sweep's clock, started from `instrumentation.ts`: its first tick runs within seconds of the boot that wrote the offers. */
export const epicClaimClock: ClockSpec = {
  name: "found-work offer sweep",
  everyMs: EPIC_CLAIM_SWEEP_MS,
  tick: () => sweepEpicClaims(),
};
