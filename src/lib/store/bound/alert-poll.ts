import { makeAlertPoll } from "../alert-poll";
import { connection } from "./connection";

/** `makeAlertPoll` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const alertPollArea = makeAlertPoll(connection.db);

export const {
  listAlertSources,
  getAlertSource,
  upsertAlertSource,
  renameAlertSource,
  deleteAlertSource,
  listAlertGroupStates,
  recordAlertReading,
  markAlertGroupWoken,
  markAlertsRead,
} = alertPollArea;
