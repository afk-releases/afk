import { makeJourneys } from "../journeys";
import { connection } from "./connection";
import { identityArea } from "./identity";
import { productsArea } from "./products";

/** `makeJourneys` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const journeysArea = makeJourneys(connection.db, identityArea, productsArea);

export const {
  getJourney,
  journeysByRefs,
  journeysOnProduct,
  productsWithCompleteJourneys,
  addJourney,
  updateJourney,
  retireJourney,
  addSlideJourneys,
  addPlaceNextJourneys,
  journeysAddedOnYes,
  journeysOfSlides,
  todosNamingJourneys,
  recordingFixTodos,
  replayFixTodos,
  repoRecordingFixTodo,
  recorderTodoByLine,
  recordingFixesUnmarked,
  onActivityNaming,
  criteriaOfTodos,
  carriedStamp,
  acceptancesOf,
  carriedAcceptancesOf,
} = journeysArea;
