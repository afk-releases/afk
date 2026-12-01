import type { ClockSpec } from "./clock";
import { replaysUnderWay } from "./store/bound/journey-replay-queue";
import { askWaitingReplays } from "./delivery/replay-waits";
import { advanceStagingRounds } from "./delivery/staging-rounds";
import { runNext } from "./journey-replay";
import { log } from "./log";

/*
 * The replays' sweep (AFK-4477), above both `journey-replay.ts`, which runs
 * a replay, and `delivery/replay-waits.ts`, which asks for the replays a
 * waiting delivery needs and loads the runner to do it (AFK-5214).
 */

/**
 * Every product with a replay under way is run: after a restart, and for
 * anything a nudge missed. Before that, each evaluated delivery still waiting
 * on journeys replayed against its build is asked for them, and a replay no
 * evaluated delivery waits on any more is ended (AFK-4477); then each
 * staging place's candidate is asked its next attempt of a round (AFK-5510).
 */
export async function sweepReplays(): Promise<number> {
  await askWaitingReplays().catch((e) => log.warn("journeys", "the replays waiting deliveries need weren't asked for", e));
  await advanceStagingRounds();
  const products = [...new Set((await replaysUnderWay()).map((r) => r.productId))];
  for (const id of products) void runNext(id);
  return products.length;
}

/** The replays' clock: a restart's rows run again within a minute. */
export const replaysClock: ClockSpec = {
  name: "journey replays sweep",
  everyMs: 60_000,
  first: 30_000,
  tick: () => sweepReplays(),
};
