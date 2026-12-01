import { makeJourneyReplayQueue } from "../journey-replay-queue";
import { connection } from "./connection";

/** `makeJourneyReplayQueue` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const journeyReplayQueueArea = makeJourneyReplayQueue(connection.db);

export const {
  replaysUnderWay,
  claimJourneyReplays,
  claimRoundReplay,
  replayedAt,
} = journeyReplayQueueArea;
