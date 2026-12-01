import { makeEpicClaims } from "../epic-claims";
import { connection } from "./connection";

/** `makeEpicClaims` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const epicClaimsArea = makeEpicClaims(connection.db);

export const {
  offerFoundWorkNow,
  getEpicClaim,
  epicClaimsToTell,
  epicClaimsSilentSince,
  listEpicClaims,
  markEpicClaimTold,
  unmarkEpicClaimTold,
  settleEpicClaim,
} = epicClaimsArea;
