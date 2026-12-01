import { makeClickOpRuns } from "../click-op-runs";
import { connection } from "./connection";

/** `makeClickOpRuns` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const clickOpRunsArea = makeClickOpRuns(connection.db);

export const {
  startClickOpRun,
  setClickOpRunSession,
  getClickOpRun,
  clickOpRunOfSession,
  listClickOpRuns,
  listLiveClickOpRuns,
  listUnstoppedClickOpRuns,
  updateClickOpRun,
  addClickOpPress,
  setClickOpPressStill,
  clickOpOfDelivery,
} = clickOpRunsArea;
