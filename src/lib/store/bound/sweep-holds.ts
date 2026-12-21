import { makeSweepHolds } from "../sweep-holds";
import { connection } from "./connection";

/** `makeSweepHolds` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const sweepHoldsArea = makeSweepHolds(connection.db);

export const {
  recordSweepHold,
  latestSweepHolds,
  latestSweepHoldOf,
  sweepHoldsBetween,
} = sweepHoldsArea;
