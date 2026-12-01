import { makeTodoFilingBackfill } from "../todo-filing-backfill";
import { connection } from "./connection";

/** `makeTodoFilingBackfill` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const todoFilingBackfillArea = makeTodoFilingBackfill(connection.db);

export const {
  nextUnfiledFiler,
  unfiledTodosOf,
  filerEvents,
  recoverFiling,
  unfiledElsewhere,
  recoveredFilings,
} = todoFilingBackfillArea;
