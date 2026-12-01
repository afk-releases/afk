import { makeRouteReadings } from "../route-readings";
import { connection } from "./connection";

/** `makeRouteReadings` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const routeReadingsArea = makeRouteReadings(connection.db);

export const {
  addRouteTallies,
  routeReadingsBetween,
  routeReadingsOf,
  addDoorTallies,
  addDoorCauses,
  doorCausesSince,
  doorReadingsSince,
  routeInstalls,
  firstRouteLookSince,
  firstRefetchInstall,
  pruneRouteReadings,
  noteRouteFlag,
  carryRouteFlag,
  openRouteFlags,
  clearRouteFlags,
  claimRouteFlags,
  unclaimRouteFlags,
  decideRouteFlag,
  routeHolds,
  liftRouteHold,
} = routeReadingsArea;
