import { makeBrowserErrors } from "../browser-errors";
import { connection } from "./connection";

/** `makeBrowserErrors` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const browserErrorsArea = makeBrowserErrors(connection.db);

export const {
  recordBrowserError,
  browserErrorGroups,
  deleteBrowserErrorsBefore,
  peoplePageBreaks,
  browserErrorCounts,
} = browserErrorsArea;
