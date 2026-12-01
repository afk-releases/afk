import { makeSpendCeilings } from "../spend-ceilings";
import { connection } from "./connection";

/** `makeSpendCeilings` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const spendCeilingsArea = makeSpendCeilings(connection.db);

export const {
  getSpendCeiling,
  listSpendCeilings,
  spendCeilingsReached,
  setSpendCeilingCap,
  setSpendCeilingReading,
  recordCeilingFired,
  ceilingWasOver,
  setCeilingOver,
} = spendCeilingsArea;
