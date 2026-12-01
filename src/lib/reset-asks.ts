import { poolOrder, weekNow, type PoolMember } from "./account-pick";
import { countedResets, onLastDay } from "./account-resets";
import type { Account, PoolLevel } from "./domain/clients";
import type { Actor } from "./domain/jobs";
import { guardInputs, meterHold, METER_GUARD_POINTS, withoutResets, type WeekRow } from "./meter-rule";

/**
 * When afk asks a subscription's holder to use a Claude reset (AFK-10638),
 * read once a sweep tick and kept for the Inbox (`inbox/resets.ts`) and the
 * reading refresh, which reads an asked-for subscription every 15 minutes
 * whatever holds it (`reading-refresh.ts`). afk never presses one: the press
 * is on claude.ai, under the account's own sign-in.
 *
 * - **Use one now** (Decided 6): a subscription with a reset in hand that
 *   the guard counts has reached its ceiling, a full week or a usage-limit
 *   stamp, and its pool's meter guard, counting no resets, would hold. Of
 *   several in one pool, the one whose own week resets furthest away. It
 *   says whether the guard holds even counting resets (`holds`), which is
 *   when work waits.
 * - **Use it today** (Decided 7): the resets' last usable day, London time,
 *   on which the guard counts them no more.
 *
 * Each leaves once its conditions stop holding: the reset read used, the
 * subscription's own week reset, the guard counting none no longer holding,
 * or the last day over.
 */

export interface ResetAsk {
  accountId: string;
  accountName: string;
  /** Who can sign in to claude.ai as it (AFK-1053), or null where nobody holds it: the Admins hear instead. */
  holder: Actor | null;
  when: "now" | "today";
  /** When the subscription is back on its own: its week's reset, where a reading says, else its usage-limit stamp's end. */
  weekResetsAt: string | null;
  /** Its week used now, in whole points rounded down, as the meters round. */
  percent: number;
  held: number;
  /** The last usable day, `YYYY-MM-DD`. */
  until: string | null;
  /** Use now: whether the guard holds even counting resets, so new work waits. */
  holds: boolean;
  /** The pools it was asked for in, by the level that owns each. */
  levels: PoolLevel[];
}

/** One pool the ask reads: the level that owns it, its members, and the prices the guard reads it at (`poolPrices`). */
export interface AskPool {
  level: PoolLevel;
  members: PoolMember[];
  price?: (accountId: string) => number | undefined;
  /** What its lately started Dos will spend before its rate shows it, as the guard counts it (`unseenReader`, AFK-11620); none where absent. */
  unseen?: number;
}

/** What a press on claude.ai would make usable again: the kinds `meter-rule.ts` counts a reset on, less the usable. */
const FULL = new Set(["ceiling", "week", "usage"]);

const percentOf = (m: PoolMember, now: number) => Math.floor((weekNow(m.week, now)?.utilization ?? 0) * 100);

/**
 * The asks for these pools at `now`, from the pools' weekly rows since
 * `rowsSince` (`listPoolWeekRows`), one per account: a use-now ask where
 * any of its pools asks it, else a last-day ask.
 */
export function resetAsks(pools: AskPool[], rows: readonly WeekRow[], now: number, guardPoints = METER_GUARD_POINTS): ResetAsk[] {
  const asks = new Map<string, ResetAsk>();
  const ask = (m: PoolMember, when: ResetAsk["when"], holds: boolean, level: PoolLevel) => {
    const a = m.account;
    const had = asks.get(a.id);
    if (had && had.when === "now" && when === "today") return;
    if (had && had.when === when) {
      had.holds ||= holds;
      had.levels.push(level);
      return;
    }
    asks.set(a.id, {
      accountId: a.id,
      accountName: a.name,
      holder: a.holder,
      when,
      weekResetsAt: weekNow(m.week, now)?.resetsAt ?? a.usageLimit?.until ?? null,
      percent: percentOf(m, now),
      held: a.resets?.held ?? 0,
      until: a.resets?.until ?? null,
      holds,
      levels: [level],
    });
  };
  for (const pool of pools) {
    for (const m of pool.members) if (onLastDay(m.account, now)) ask(m, "today", false, pool.level);
    // Read as the guard reads it (`readMeterGuard`): the same prices, rate, tail and starts not yet in the rate.
    const read = guardInputs(pool.members, rows, now, pool.price);
    const guard = { ...read.pool, unseen: pool.unseen ?? 0 };
    const rate = read.rate;
    if (!meterHold("", withoutResets(guard), rate, now, guardPoints)) continue;
    const { passed } = poolOrder(pool.members, { now });
    const full = new Set(passed.filter((p) => FULL.has(p.kind)).map((p) => p.accountId));
    const back = (m: PoolMember) => Date.parse(weekNow(m.week, now)?.resetsAt ?? m.account.usageLimit?.until ?? "") || 0;
    const chosen = pool.members
      .filter((m) => m.account.provider === "subscription" && full.has(m.account.id) && countedResets(m.account, now) > 0)
      .sort((x, y) => back(y) - back(x) || x.account.name.localeCompare(y.account.name))[0];
    if (chosen) ask(chosen, "now", meterHold("", guard, rate, now, guardPoints) !== null, pool.level);
  }
  return [...asks.values()];
}

/** The accounts whose resets an ask could read: subscriptions holding any. */
export function holdingResets(accounts: Iterable<Account>): Account[] {
  return [...accounts].filter((a) => a.provider === "subscription" && (a.resets?.held ?? 0) > 0);
}
