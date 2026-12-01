import { makeDeliveryLead } from "../delivery-lead";
import { connection } from "./connection";

/** `makeDeliveryLead` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const deliveryLeadArea = makeDeliveryLead(connection.db);

// Withheld, for the wrapper `todo-writes.ts` or the store alone: expireUpkeepTodo, holdScoredTodo. A binding reaches them on `deliveryLeadArea`.

export const {
  claimLikelihoodTell,
  claimAskedForTell,
  recordUpkeepScores,
  listUpkeepScores,
  tierOneUpkeep,
  dueUpkeepExpiries,
  dueScoredHolds,
  upkeepExpiredSince,
  getDeliveryLeadState,
  stampDeliveryLead,
  unstampDeliveryLead,
  deliveryLeadEvents,
  recordUpkeepOrder,
  listUpkeepOrders,
  recordIncidentCheck,
  listIncidentChecks,
  recordStaleAsks,
  listStaleAsks,
  openStaleAsk,
  stuckAskedSince,
  answerStaleAsk,
  pendingActs,
  markActed,
} = deliveryLeadArea;
