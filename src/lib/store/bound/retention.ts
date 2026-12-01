import { makeRetention } from "../retention";
import { connection } from "./connection";

/** `makeRetention` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const retentionArea = makeRetention(connection.db);

export const {
  listEventMonths,
  dropEventMonth,
  revivableSessions,
  anyResumableSession,
  sessionsToCarry,
  keptTranscripts,
  blankClickOpOutputs,
} = retentionArea;
