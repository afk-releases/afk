import { makeSpend } from "../spend";
import { connection } from "./connection";

/** `makeSpend` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const spendArea = makeSpend(connection.db, connection.closedRates);

export const {
  recordTurnSpend,
  backfillSessionSpend,
  recordSpend,
  importSpend,
  recordClassifierSpend,
  recordResearchSpend,
  rollupSpend,
  spendTotal,
  listSpend,
  firstSpendAt,
  firstSpendAtOf,
  accountsSpentAt,
  spendLines,
  spendTotals,
  accountSpendCosts,
  rollupSpendIn,
  backfillSpendFromLog,
} = spendArea;
