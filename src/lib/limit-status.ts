import { limitGaugeStatus, limitGaugeStatuses } from "@/lib/store/bound/limit-readings";
import { type LimitGaugeStatus, type LimitGaugeWindow } from "@/lib/store/limit-readings";
import type { AccountLimitStatus, LimitStatus, LimitWindowStatus } from "@/lib/domain/chrome-status";
import { readMeterGuard } from "@/lib/meter-guard";
import { readPools, type PoolWorld } from "@/lib/pool-read";
import { timePart } from "@/lib/request-note";

/**
 * The status-bar gauge's read, shaped for `/api/status` (AFK-316).
 *
 * The store's `limitGaugeStatus` works in fractions (0–1, as the SDK
 * reports utilisation) and in "points", which are the same unit as a
 * percentage by construction (`usdPerPoint` is dollars per percentage
 * point). This is the one place either gets multiplied into the 0–100
 * numbers `StatusBar.tsx` and the page header actually show.
 */
export async function limitStatus(accountId?: string): Promise<LimitStatus> {
  return toDomain(await limitGaugeStatus(undefined, accountId));
}

/**
 * Every account's gauge, All clients' pool first (AFK-429; `isDefault` is
 * that pool's, AFK-2754). What `/api/status` carries. Each says whether the
 * meter guard holds new starts on it (AFK-1946): where it is one of the
 * accounts the guard read (`readMeterGuard`'s `accountIds`) for a product
 * whose pool, own or used, holds it and whose starts the guard holds
 * (AFK-3120). So the gauge says what the guard does: a pool's mean over the
 * subscriptions the pick can still use, never this account's lead alone.
 */
export async function limitStatuses(now: number = Date.now(), given?: PoolWorld): Promise<AccountLimitStatus[]> {
  // Each read a part of its own (AFK-11001), so a status look's parts say which of them set its time.
  const [gauges, pools] = await Promise.all([
    timePart("gauges", () => limitGaugeStatuses()),
    given ?? timePart("pools", () => readPools(now)),
  ]);
  const guard = await timePart("guard", () => readMeterGuard(now, pools));
  const products = new Set(
    [...pools.accounts.keys()].flatMap((id) => pools.levelsHolding(id).flatMap((l) => (l.kind === "product" ? [l.id] : []))),
  );
  const held = new Set((await timePart("holds", () => Promise.all([...products].map(guard)))).flatMap((hold) => hold?.accountIds ?? []));
  return gauges.map(({ accountId, accountName, provider, isDefault, ...status }) => ({
    accountId,
    accountName,
    provider,
    isDefault,
    ...toDomain(status),
    startsWait: held.has(accountId),
  }));
}

function toDomain(status: LimitGaugeStatus): LimitStatus {
  const week = toWindowStatus(status.week);
  // Stale: the account has nothing live to report, but the ledger still
  // knows what ran since the window reset — show that estimate rather than
  // a blank meter (AFK-312: "98% shown into a fresh week is worse than
  // nothing", so a dash is worse still).
  if (week?.stale && status.weekPoints !== null) week.utilization = status.weekPoints;
  return {
    week,
    fiveHour: toWindowStatus(status.fiveHour),
    todayUsd: status.todayUsd,
    todayPercent: status.todayPoints,
    weekUsd: status.weekUsd,
    approx: status.rateApprox,
  };
}

function toWindowStatus(window: LimitGaugeWindow | null): LimitWindowStatus | null {
  if (!window) return null;
  return {
    utilization: window.utilization === null ? null : window.utilization * 100,
    resetsAt: window.resetsAt,
    ...(window.startsAt ? { startsAt: window.startsAt } : {}),
    stale: window.stale,
    readAt: window.readAt,
    ...(window.uncapped ? { uncapped: window.uncapped } : {}),
    ...(window.seat ? { seat: window.seat } : {}),
  };
}
