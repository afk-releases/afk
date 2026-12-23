import { makePageWaits } from "../page-waits";
import { connection } from "./connection";

/** `makePageWaits` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const pageWaitsArea = makePageWaits(connection.db);

export const {
  recordPageWaits,
  pageWaitFigures,
  deletePageWaitsBefore,
} = pageWaitsArea;
