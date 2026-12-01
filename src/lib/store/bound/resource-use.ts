import { makeResourceUse } from "../resource-use";
import { connection } from "./connection";

/** `makeResourceUse` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const resourceUseArea = makeResourceUse(connection.db);

export const {
  recordResourceSamples,
  resourceRunsDue,
  resourceSamplesOf,
  resourceUseOf,
  saveResourceSummary,
  pruneResourceSamples,
  recordPodPeaks,
  recordOomKill,
  sessionCgroupPeak,
  sessionUseReading,
} = resourceUseArea;
