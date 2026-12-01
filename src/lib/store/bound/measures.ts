import { makeMeasures } from "../measures";
import { connection } from "./connection";

/** `makeMeasures` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const measuresArea = makeMeasures(connection.db);

export const {
  doEndsSince,
  doEndsBetween,
  liveDoSessionIds,
  doEventsBetween,
  doEventsOfTodos,
  doEndsOfDay,
  doEventsOfDay,
  keptDayReads,
  firstDoAt,
  handEventsBetween,
  doneTodosBetween,
  filedTodosBetween,
  wontDoTodosBetween,
  firstDoAtFor,
  openTodoCount,
  projectionRecords,
  liveStretches,
  doWaitStretches,
  paceSpend,
  paceTotals,
  cadenceRuns,
  doStarts,
  planTodos,
} = measuresArea;
