import { makeReach } from "../reach";
import { connection } from "./connection";

/** `makeReach` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const reachArea = makeReach(connection.db);

export const {
  callerInputs,
  assetOwnerOf,
  reachInputs,
  giveGrant,
  getGrant,
  revokeGrant,
  grantsOfClient,
  recordAfkRead,
  recordAfkReadsElsewhere,
  afkReadsOf,
} = reachArea;
