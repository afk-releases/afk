import { makeServerReadings } from "../server-readings";
import { connection } from "./connection";

/** `makeServerReadings` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const serverReadingsArea = makeServerReadings(connection.db);

export const {
  writeServerReading,
  newestServerReadings,
  uncleanServerEnds,
  uncleanServerBefore,
  lastServerReading,
  firstServerStart,
  pruneServerReadings,
  writeSpawnReading,
  spawnReadingsSince,
  storeSources,
} = serverReadingsArea;
