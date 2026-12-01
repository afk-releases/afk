import { makeLimitReadings } from "../limit-readings";
import { connection } from "./connection";
import { spendArea } from "./spend";
import { accountsArea } from "./accounts";

/** `makeLimitReadings` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const limitReadingsArea = makeLimitReadings(connection.db, spendArea, accountsArea, connection.closedRates);

export const {
  recordLimitReading,
  recordLimitReadings,
  recordGatewayLimitReadings,
  refreshWeekReadings,
  latestReading,
  latestReadingsOf,
  lastReads,
  limitWindows,
  fiveHourWindowsAt,
  limitWindowBounds,
  reportedWeeks,
  rateBooksOf,
  sharedLedger,
  spendShare,
  limitGaugeStatus,
  limitGaugeStatuses,
  accountsWithReadings,
  creditsEnds,
  latestWeekReadings,
  backfillLimitReadings: backfillLimitReadingsFromLog,
} = limitReadingsArea;
