import { makeAccounts } from "../accounts";
import { connection } from "./connection";

/** `makeAccounts` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const accountsArea = makeAccounts(connection.db);

export const {
  accountUses,
  markAccountRemoved,
  listAccountShares,
  setAccountShare,
  setAccountBudgets,
  setAccountToolsByCommand,
  setAccountResets,
  takeReset,
  markProviderStop,
  clearProviderStop,
  markUsageLimit,
  clearUsageLimit,
  markBudgetPushed,
  setAccountHolder,
  holdUnheldSubscriptions,
  setAccountTokenPath,
  listAccounts,
  getAccount,
  defaultAccount,
  accountOfSessionRecord,
  createAccount,
  setAccountShape,
  reshapeAccount,
  renameAccount,
  markTokenRefused,
  clearTokenRefused,
  markCredentialUnreadable,
  clearCredentialUnreadable,
} = accountsArea;
