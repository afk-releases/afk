import { makeAudit } from "../audit";
import { connection } from "./connection";

export type { DecisionFilter } from "../audit";

/** `makeAudit` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const auditArea = makeAudit(connection.db);

export const {
  recordDecision,
  listDecisions,
  countDecisions,
  decidersOf,
  decisionsOn,
  policyStampsOf,
  gateVotes,
  gatesVotes,
  askHeldSetting,
  getHeldSetting,
  openHeldSettings,
  settleHeldSetting,
} = auditArea;
