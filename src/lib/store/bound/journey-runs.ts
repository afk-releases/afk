import { makeJourneyRuns } from "../journey-runs";
import { connection } from "./connection";

/** `makeJourneyRuns` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const journeyRunsArea = makeJourneyRuns(connection.db);

export const {
  recordJourneyRuns,
  journeyRunsOfLanding,
  journeysOnMain,
  journeyRunsOf,
  completeJourneys,
} = journeyRunsArea;
