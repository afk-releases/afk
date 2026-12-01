import { makeJourneyReplays } from "../journey-replays";
import { connection } from "./connection";

/** `makeJourneyReplays` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const journeyReplaysArea = makeJourneyReplays(connection.db);

export const {
  startJourneyReplay,
  endJourneyReplay,
  replaysOf,
  replaysAt,
  roundRows,
  stampRoundTold,
  unclaimRoundTold,
  lastSlowTell,
  claimRoundFix,
  unclaimRoundFix,
  replaysChanged,
  recordedJourneys,
  pendingRecordings,
  journeysNeverRecorded,
} = journeyReplaysArea;
