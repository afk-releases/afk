import { makeCodeHealthReadings } from "../code-health-readings";
import { connection } from "./connection";

/** `makeCodeHealthReadings` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const codeHealthReadingsArea = makeCodeHealthReadings(connection.db);

export const {
  startMainReading,
  keepMainReading,
  failMainReading,
  latestMainReadings,
  mainReadings,
  mainReadingsBetween,
  mainReadingsStandingAt,
  codeHealthBegan,
  codeHealthLandedBetween,
} = codeHealthReadingsArea;
