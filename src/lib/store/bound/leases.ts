import { makeLeases } from "../leases";
import { connection } from "./connection";

/** `makeLeases` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const leasesArea = makeLeases(connection.db);

export const {
  takeLease,
  releaseLease,
  notePod,
  standBy,
  sitDown,
  warmStandby,
  handLease,
  handoverLine,
  poolAnsweredAt,
  livePods,
  leaseOf,
  doClaimHolder,
  claimDo,
} = leasesArea;
