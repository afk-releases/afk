import { makePlaceReadings } from "../place-readings";
import { connection } from "./connection";

/** `makePlaceReadings` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const placeReadingsArea = makePlaceReadings(connection.db);

export const {
  addPlaceTallies,
  placeReadingsBetween,
  placeProbesSince,
  notePlaceProbes,
  listPlaceProbes,
  prunePlaceReadings,
} = placeReadingsArea;
