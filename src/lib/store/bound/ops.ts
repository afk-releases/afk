import { makeOps } from "../ops";
import { connection } from "./connection";

/** `makeOps` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const opsArea = makeOps(connection.db);

export const {
  opsPolicyAcceptances,
  opsManagerNeedsYou,
  recordProductionActionStart,
  finishProductionActionRun,
  recentProductionActionRuns,
  recordOpsWake,
  lastOpsWake,
  opsWokenFor,
  opsWokenAmong,
  opsFirstWoken,
  recentOpsWakes,
  proposeDelivery,
  listDeliveryProposals,
  markProposalWoken,
  forgetOpsWake,
  forgetOpsWakeAt,
  unmarkProposalWoken,
  noteStgCommit,
  stgCommitFirstSeen,
  recordRehearsal,
  lastRehearsal,
  lastPassedRehearsal,
} = opsArea;
