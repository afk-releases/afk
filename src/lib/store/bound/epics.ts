import { makeEpics } from "../epics";
import { connection } from "./connection";
import { identityArea } from "./identity";
import { needsArea } from "./needs";
import { productsArea } from "./products";

/** `makeEpics` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const epicsArea = makeEpics(connection.db, identityArea, productsArea, needsArea);

export const {
  getEpic,
  epicsByIds,
  epicsByRefs,
  createEpic,
  updateEpic,
  setEpicAcceptance,
  setTodoEpic,
  setEpicMilestone,
  milestoneOfEpic,
  listEpicsForProduct,
  epicsOnProduct,
  epicsForBriefing,
  liveEpicsOn,
  epicsCreatedBy,
  epicsMadeByRole,
  getEpicWithMembers,
} = epicsArea;
