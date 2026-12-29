import { listAccounts } from "./store/bound/accounts";
import { limitGaugeStatuses } from "./store/bound/limit-readings";
import { accountStopLine, credentialStop } from "./account-stop";
import { paidAccountsAtLimit } from "./account-budgets";
import type { Account } from "./domain/clients";
import type { PoolWorld } from "./pool-read";
import { pickForSession, unlessScopeUnread } from "./session-pick";
import { tradeFaultOf } from "./cells/gateway-trades";

/**
 * The Claude accounts held now, each with the line that says why: a subscription whose own seven-day window is at or past
 * 100% (AFK-342's global stop, per account since AFK-429), and since
 * AFK-840 a paid account whose daily, weekly or monthly budget is spent or
 * whose provider stopped it on money. It is "the platform's
 * and no role's": unlike a product's own ceiling, it is not an Ops policy entry
 * any role owns, so it is read directly here rather than from a `limits`
 * row. Since AFK-2754 a level's work waits only where every account in its
 * pool is held (`pool-read.ts`), so this is each account's own state: what
 * the Inbox and the meters say of one account. It reads
 * the same figure the status-bar gauges show, so the two can never disagree
 * about whether it has fired.
 */
export async function accountsAtLimit(now = Date.now()): Promise<Map<string, string>> {
  const held = new Map<string, string>(
    (await limitGaugeStatuses())
      .filter(({ week }) => week !== null && week.utilization !== null && week.utilization >= 1)
      .map((a) => [a.accountId, accountStopLine(a.accountName, { kind: "window" })]),
  );
  // A subscription a turn found out of usage (AFK-1230), whichever window
  // ran out, until the reset its stamp names: the five-hour window holds
  // too, where the gauge above reads only the week.
  const accounts = await listAccounts();
  for (const a of accounts) {
    if (a.usageLimit && Date.parse(a.usageLimit.until) > now && !held.has(a.id)) {
      held.set(a.id, a.usageLimit.reason ?? accountStopLine(a.name, { kind: "window" }));
    }
  }
  // A paid account has no window (AFK-840): it holds where a budget for a
  // period is spent, until that period resets, or where its provider
  // refused on money, until a Check or a good turn clears it.
  for (const [id, line] of await paidAccountsAtLimit()) held.set(id, line);
  // An account whose own credential can't be read, or was refused
  // (AFK-1983): every start on it would fail, so its work waits rather than
  // each todo failing once in turn. Said over any other stop, since it is
  // what the user has to fix first. A Roles Anywhere trade failing in a
  // cell (AFK-15210) is said as the earliest cell's.
  for (const a of accounts) {
    const stop = credentialStop(a, tradeFaultOf(a.id));
    if (stop) held.set(a.id, accountStopLine(a.name, stop));
  }
  return held;
}

/**
 * Whether a usage-window mark (AFK-1230) still holds its session, read
 * against the pick for its next spawn (AFK-2754): its level's pool, with
 * the warm rule, its owner left to the spawn's own hold. Where the pick gives another account, the
 * mark holds no longer (`moved`), so a session whose account met its limit
 * is woken on the next tick and revived on the pool's next account. Where
 * it gives the account it was marked on, the mark holds until its reset, as
 * it always did. Where the whole pool is held, it holds, and `backAt` is the
 * earliest time an account in it comes back, for the caller to wake on.
 * `accountNow` is the pick's account, or null with the pool wholly held.
 */
export async function markHolds(
  mark: { id: string; limitedUntil: string; limitedAccountId: string },
  pools: PoolWorld,
  now: number,
): Promise<{ holds: boolean; moved: boolean; accountNow: Account | null; backAt: string | null }> {
  // A session whose scope can't be read keeps its mark: nothing picks for it (AFK-13269).
  const pick = await unlessScopeUnread(pickForSession(mark.id, { pools, now, holder: false, room: {} }));
  if (!pick) return { holds: true, moved: false, accountNow: null, backAt: null };
  if (!pick.account) return { holds: true, moved: false, accountNow: null, backAt: pick.backAt };
  const moved = pick.account.id !== mark.limitedAccountId;
  return { holds: !moved && Date.parse(mark.limitedUntil) > now, moved, accountNow: pick.account, backAt: null };
}
