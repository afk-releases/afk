import { makeHistory } from "../history";
import { connection } from "./connection";

/** `makeHistory` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const historyArea = makeHistory(connection.db);

export const {
  recordHistoryQuery,
} = historyArea;
