import { listAccounts, markBudgetPushed } from "./store/bound/accounts";
import type { Account } from "./domain/clients";
import { accountBudgetStatuses } from "./account-budgets";
import { untilWords } from "./budget-periods";
import { notifyBudgetSpent } from "./push";
import { readPools, type PoolWorld } from "./pool-read";

/*
 * A budget's crossing pushed (AFK-840), apart from the budgets themselves
 * (`account-budgets.ts`), since the push names the clients a spent budget
 * holds, which the pools read, and the pools read the budgets (AFK-5214).
 */

/**
 * Push once per crossing, per period (AFK-840): each reached budget whose
 * period has not been pushed for yet. Called by the sweep's tick, never by a
 * read. `account_budget_pushes` is what makes it once: a period already
 * noted is not pushed again, however many ticks see it reached.
 */
export async function pushBudgetCrossings(now: Date = new Date()): Promise<void> {
  const accounts = new Map((await listAccounts()).map((a) => [a.id, a]));
  let pools: PoolWorld | null = null;
  for (const s of await accountBudgetStatuses(now)) {
    for (const p of s.periods.filter((x) => x.reached)) {
      if (!(await markBudgetPushed(s.accountId, p.period, p.startsAt))) continue;
      const account = accounts.get(s.accountId);
      if (!account) continue;
      pools ??= await readPools(now.getTime());
      await notifyBudgetSpent(account, clientNamesOf(pools, account), p.period, untilWords({ period: p.period, start: p.startsAt, end: p.resetsAt }));
    }
  }
}

/**
 * The clients whose work this spent budget holds, by name (AFK-2754): those
 * whose pool holds the account and is wholly held now. A pool with another
 * account with room holds nothing, so the push says no work waits.
 */
function clientNamesOf(pools: PoolWorld, account: Account): string[] {
  return pools
    .clientsHolding(account.id)
    .filter((c) => pools.heldLine({ kind: "client", id: c.id }) !== null)
    .map((c) => c.name);
}
