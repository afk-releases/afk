import { makeStills } from "../stills";
import { connection } from "./connection";

/** `makeStills` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const stillsArea = makeStills(connection.db);

export const {
  getStill,
  answerOf,
  nameStill,
  openStills,
  stillsOfTodos,
  landedLandingOf,
  startTakingStill,
  queueStill,
  startTakingQueued,
  requeueStill,
  endStill,
  setStillFix,
  stillNeverNamed,
  fixesWithoutCriteria,
  stillsWaiting,
  answerStill,
  stillAnswerStarted,
  dropStillAnswer,
} = stillsArea;
