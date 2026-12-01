import { makeJourneyAnswers } from "../journey-answers";
import { connection } from "./connection";

/** `makeJourneyAnswers` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const journeyAnswersArea = makeJourneyAnswers(connection.db);

export const {
  redirectsOf,
  journeysWaiting,
  todoJourneysWaiting,
  acceptancesOfRecordings,
  acceptJourneyRecording,
  redirectJourneyRecording,
  redirectStarted,
  dropJourneyRedirect,
  letThroughsOf,
  getLetThrough,
  askLetThrough,
  answerLetThrough,
  letThroughsWaiting,
} = journeyAnswersArea;
