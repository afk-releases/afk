import { listAccounts } from "./store/bound/accounts";
import { spendTotals } from "./store/bound/spend";
import { meteredExcess } from "./store/bound/gateway-log";
import { type AccountBudgetStatus, type BudgetPeriodStatus } from "./domain/chrome-status";
import { isPaidProvider, type Account } from "./domain/clients";
import { accountStopLine, type AccountStop } from "./account-stop";
import { BUDGET_PERIODS, allPeriodBounds, resetWords, type PeriodBounds } from "./budget-periods";
import { providerStopNow } from "./provider-stop";
import { resetWords as liftWords } from "./usage-limit";
import type { SpendRollup } from "./store";

/**
 * A paid account's money against its budgets (AFK-840).
 *
 * Spend in a period is the account's ledger rows inside London's day, week
 * or month, with what the gateway metered past them (AFK-5730), guessed-rate dollars included (counted, and named apart, as
 * AFK-825 settled). A budget is reached once spend is at or past it, so a
 * budget of $0 holds at once. Whichever is reached holds the account until
 * its period resets; where two are, the hold lasts until the later reset,
 * and that is the one named.
 */

const MONTH = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", month: "long" });

const LABEL: Record<PeriodBounds["period"], (b: PeriodBounds) => string> = {
  daily: () => "Today",
  weekly: () => "This week",
  monthly: (b) => MONTH.format(new Date(b.start)),
};

/** One paid account's three periods, in one statement: what its own reader needs, never every account's (AFK-1814). */
export async function accountBudgetStatus(account: Account, now: Date = new Date()): Promise<AccountBudgetStatus> {
  return (await budgetStatusesOf([account], now, true))[0];
}

/** Every paid account's three periods, every account's in one statement (AFK-2126). */
export async function accountBudgetStatuses(now: Date = new Date()): Promise<AccountBudgetStatus[]> {
  return await budgetStatusesOf(await listAccounts(), now);
}

/**
 * These accounts' budgets, the paid ones only (`any` takes them whatever
 * their provider): what the pool read needs of its members (AFK-2754).
 * Every account's three periods are summed in one statement (AFK-2126).
 */
export async function budgetStatusesOf(accounts: Account[], now: Date = new Date(), any = false): Promise<AccountBudgetStatus[]> {
  const paid = any ? accounts : accounts.filter((a) => isPaidProvider(a.provider));
  if (paid.length === 0) return [];
  const bounds = allPeriodBounds(now);
  const spans = paid.flatMap((a) => BUDGET_PERIODS.map((p) => ({ from: bounds[p].start, to: bounds[p].end, accountId: a.id })));
  const ledger = await spendTotals(spans);
  // And what the gateway metered past what the account's sessions' pods reported (AFK-5730).
  const excess = await meteredExcess(spans);
  const totals = ledger.map((t, i) => ({ ...t, costUsd: t.costUsd + (excess[i] ?? 0) }));
  return paid.map((a, i) => budgetStatusOf(a, bounds, totals.slice(i * BUDGET_PERIODS.length, (i + 1) * BUDGET_PERIODS.length), now));
}

function budgetStatusOf(
  account: Account,
  bounds: ReturnType<typeof allPeriodBounds>,
  totals: SpendRollup[],
  now: Date,
): AccountBudgetStatus {
  const periods: BudgetPeriodStatus[] = BUDGET_PERIODS.map((period, i) => {
    const b = bounds[period];
    const budgetUsd = account.budgets[period];
    const spentUsd = totals[i]?.costUsd ?? 0;
    return {
      period,
      budgetUsd,
      spentUsd,
      guessedUsd: totals[i]?.guessedUsd ?? 0,
      startsAt: b.start,
      resetsAt: b.end,
      resets: resetWords(b),
      label: LABEL[period](b),
      reached: budgetUsd !== null && spentUsd >= budgetUsd,
    };
  });
  const withBudget = periods.filter((p) => p.budgetUsd !== null);
  const share = (p: BudgetPeriodStatus) => (p.budgetUsd! > 0 ? p.spentUsd / p.budgetUsd! : Infinity);
  const nearest = withBudget.reduce<BudgetPeriodStatus | null>((a, p) => (!a || share(p) > share(a) ? p : a), null);
  const stop = stopOf(account, periods, now);
  return {
    accountId: account.id,
    accountName: account.name,
    provider: account.provider,
    isDefault: account.isDefault,
    periods,
    nearest,
    stopLine: stop ? accountStopLine(account.name, stop) : null,
  };
}

/** Why a paid account holds: its provider's stop while it stands (AFK-11829) first, else the reached budget that resets last. */
function stopOf(account: Account, periods: BudgetPeriodStatus[], now: Date): AccountStop | null {
  const provider = providerStopNow(account.providerStop, now.getTime());
  if (provider) return { kind: "provider", reason: provider.reason, ...(provider.until ? { lifts: liftWords(provider.until, now.getTime()) } : {}) };
  const reached = periods.filter((p) => p.reached).sort((a, b) => b.resetsAt.localeCompare(a.resetsAt))[0];
  return reached ? { kind: "budget", period: reached.period, resetsAt: reached.resetsAt, resets: reached.resets } : null;
}

/** The paid accounts that hold their clients' work now, with the line that says why. */
export async function paidAccountsAtLimit(now: Date = new Date()): Promise<Map<string, string>> {
  const held = new Map<string, string>();
  for (const s of await accountBudgetStatuses(now)) if (s.stopLine) held.set(s.accountId, s.stopLine);
  return held;
}
