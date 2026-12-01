import type { ClockSpec } from "./clock";
import { sweepContracts } from "./contract-watch";
import { log } from "./log";

/**
 * The contract sweep (AFK-2660): every five minutes, as often as the mirror
 * sweep fetches, each relationship naming a release ref is read against
 * its provider's mirror (`contract-watch.ts`), and a release past the
 * consumer's pin tells that consumer's architect once.
 */
export const CONTRACT_SWEEP_MS = 5 * 60_000;

export const contractClock: ClockSpec = {
  name: "contract sweep",
  everyMs: CONTRACT_SWEEP_MS,
  tick: async (now) => {
    const woke = await sweepContracts(now);
    if (woke) log.info("contract-sweep", `told ${woke} consumer architect${woke === 1 ? "" : "s"} of a release past their pin`);
  },
};
