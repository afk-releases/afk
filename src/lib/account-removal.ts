import type { Account, AccountWithClients } from "./domain/clients";
import { holdsSignIn } from "./domain/clients";
import { accountHelperDir, discardToken } from "./account-token";
import { accountUses, getAccount, markAccountRemoved } from "./store/bound/accounts";
import { clearWritten, writtenCredentials } from "./gateway/written";
import { dropAccountSignIn } from "./kiro-signin";
import { removalRefusal } from "./account-removal-words";
import { log } from "./log";
import { tradeFaultOf } from "./cells/gateway-trades";
import { removeTree } from "./remove-tree";
import { DEFAULT_ACCOUNT_TOKEN_PATH, isRealBoard } from "./repo-path";

/**
 * Settings' list (AFK-8556): each account with what uses it, empty where
 * nothing does, so its ⋯ menu offers Remove or names what keeps it, and
 * since AFK-15210 the trade failing in a cell where one holds its work.
 * Every route whose answer Settings renders as the list answers with this.
 */
export async function withUses(accounts: AccountWithClients[]): Promise<AccountWithClients[]> {
  const uses = await accountUses();
  return accounts.map((a) => ({ ...a, uses: uses.get(a.id) ?? {}, gatewayTrade: tradeFaultOf(a.id) }));
}

/**
 * Remove an account (AFK-8556): its row stays, stamped removed, for the
 * pools' past, the meter, the spend ledger, pinned todos and the sessions
 * that ran on it, which name it by id, and every list that offers an
 * account for new work leaves it out (`listAccounts`). Refused, naming what
 * uses it, while a pool holds it, an open todo is pinned to it, a share
 * grants it to a client or a session not yet ended was spawned on it: the
 * stamp checks the same in its own statement, so a use written since the
 * look keeps it too.
 *
 * Then its credential leaves for good, wherever afk holds it
 * (`clearRemovedCredential`). Where that fails part way, the account stays
 * removed and `left` says what afk couldn't delete; asked for again, the
 * removal clears again.
 */
export async function removeAccount(
  account: Account,
  now = new Date(),
): Promise<{ removed: Account; left?: string } | { refused: string; status: number }> {
  if (!account.removedAt) {
    const refused = removalRefusal(account.name, (await accountUses()).get(account.id));
    if (refused) return { refused, status: 409 };
    if (!(await markAccountRemoved(account.id, now.toISOString()))) {
      const since = removalRefusal(account.name, (await accountUses()).get(account.id));
      return { refused: since ?? `${account.name} changed while it was being removed: try again.`, status: 409 };
    }
  }
  const removed = (await getAccount(account.id)) ?? account;
  try {
    await clearRemovedCredential(account);
  } catch (e) {
    log.error("accounts", `${account.name} was removed, but its credential wasn't all deleted`, e);
    return { removed, left: `${account.name} was removed, but afk couldn't delete all of its credential: ${(e as Error).message}` };
  }
  return { removed };
}

/**
 * Every copy of a removed account's credential, gone (AFK-8556): each
 * gateway slot written for it, in every client's orders, written empty and
 * forgotten, so the orders name it no more and a mount that keeps one
 * version (AFK-2974) keeps none of the key; a Kiro sign-in's tokens in hub
 * memory and its entry on the Expiry register (`dropAccountSignIn`); the
 * helper files a Check left beside afk's secrets; and the secret itself,
 * every version of it in OpenBao (`discardToken` deletes its metadata) or
 * its token file on a Mac, the seeded default's only on the real board. The slots are read before the sign-in is
 * dropped, which writes empty and forgets a Kiro slot's record.
 */
export async function clearRemovedCredential(account: Account): Promise<void> {
  const slots = Object.entries(await writtenCredentials()).filter(([, w]) => w.account === account.id);
  if (holdsSignIn(account)) await dropAccountSignIn(account);
  // A Kiro slot dropAccountSignIn has already written empty and forgotten is passed over.
  await clearWritten(slots, `removed account ${account.name}'s slots`);
  await removeTree(accountHelperDir(account));
  // The seeded default's token file is pinned to the real home whatever the store (`DEFAULT_ACCOUNT_TOKEN_PATH`):
  // only the real board's own removal deletes it, never a scratch server's or a test copy's beside it.
  if (account.tokenPath === DEFAULT_ACCOUNT_TOKEN_PATH && !isRealBoard()) return;
  await discardToken(account.tokenPath);
}
