import { makeNeeds } from "../needs";
import { connection } from "./connection";
import { productsArea } from "./products";

/** `makeNeeds` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const needsArea = makeNeeds(connection.db, productsArea);

// Withheld, for the wrapper `todo-writes.ts` or the store alone: fileHold, supersedeAsk, addNeedsWhereNoLoop. A binding reaches them on `needsArea`.

export const {
  waitLoopProblem,
  standingWaitLoops,
  waitChainEdges,
  addTodoNeed,
  addTodoNeeds,
  parkTodoNeed,
  needsSinceStart,
  removeTodoNeed,
  setTodoNeeds,
  needsForTodos,
  needsClosure,
  closureEdges,
  dependentsClosure,
  needsOf,
} = needsArea;
