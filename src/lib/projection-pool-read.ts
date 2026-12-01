import { fiveHourWindowsAt, limitWindows } from "./store/bound/limit-readings";
import { listPoolWeekRows } from "./store/bound/pools";
import { METER_GUARD_SETTING, meterGuardPoints, poolRate, poolTail, rowsSince, type PoolStarts } from "./meter-rule";
import type { PoolMember } from "./account-pick";
import { getSetting } from "./store/bound/settings";
import type { PoolLevel } from "./domain/clients";
import type { PoolWorld } from "./pool-read";
import type { SchedulePool } from "./projection-pool";
import { resetWords } from "./usage-limit";

/**
 * The pools the schedule runs (AFK-3144), from the one read of every pool
 * the guard reads (`readPools`): each product's pool as it runs, keyed by
 * the level it is from, so products sharing one share it in the schedule.
 */

const HOUR = 3_600_000;

const keyOf = (l: PoolLevel) => (l.kind === "all" ? "all" : `${l.kind}:${l.id}`);

/** The key of the pool a product runs on, as `SchedulePool.id`. */
export function poolKeyOf(pools: PoolWorld, productId: string): string {
  return keyOf(pools.poolOf({ kind: "product", id: productId }).from);
}

/**
 * On `globalThis` (Verification standard 2.15), as the averages are: a
 * subscription's dollars a point barely moves in an hour, and each is read
 * from its own book.
 */
const kept = globalThis as unknown as { __afkPoolRatesV1?: Map<string, { at: number; rate: Promise<number | null> }> };
const rates = (kept.__afkPoolRatesV1 ??= new Map());

/** Forget every subscription's rate, so the next read takes it from the book again. */
export function forgetPoolRates(): void {
  rates.clear();
}

/**
 * Each subscription's dollars a point now: its current week's rate as Spend
 * prices it, its own or the nearest window's (`fillRates`); null with none
 * anywhere. Read at most hourly per account.
 */
export async function usdPerPointOf(accountIds: readonly string[], now: number): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  await Promise.all(
    [...new Set(accountIds)].map(async (id) => {
      let hit = rates.get(id);
      if (!hit || now - hit.at >= HOUR) {
        const rate = limitWindows({ accountId: id, to: new Date(now).toISOString() }).then((w) => w[0]?.usdPerPoint ?? null);
        rate.catch(() => rates.get(id) === hit && rates.delete(id));
        rates.set(id, (hit = { at: now, rate }));
      }
      const rate = await hit.rate.catch(() => null);
      if (rate !== null && rate > 0) out.set(id, rate);
    }),
  );
  return out;
}

/** On `globalThis` as the week's are: each subscription's five-hour dollars a point (AFK-12487). */
const fiveHourKept = globalThis as unknown as { __afkFiveHourRatesV1?: Map<string, { at: number; rate: Promise<number | null> }> };
const fiveHourRates = (fiveHourKept.__afkFiveHourRatesV1 ??= new Map());

/** Forget every subscription's five-hour rate, so the next read takes it from the book again. */
export function forgetFiveHourRates(): void {
  fiveHourRates.clear();
}

/**
 * Each subscription's dollars a point of its five-hour window now
 * (AFK-12487), beside `usdPerPointOf`'s week: the window holding `now`
 * priced by the share rule over its own five-hour windows, its own rate or
 * the nearest window's; absent for an account with none anywhere. Read at
 * most hourly per account, every stale account's in one read of the books.
 */
export async function usdPerFiveHourPointOf(accountIds: readonly string[], now: number): Promise<Map<string, number>> {
  const ids = [...new Set(accountIds)];
  const stale = ids.filter((id) => {
    const hit = fiveHourRates.get(id);
    return !hit || now - hit.at >= HOUR;
  });
  if (stale.length > 0) {
    const read = fiveHourWindowsAt(stale, new Date(now).toISOString()).then((w) => new Map([...w].map(([id, win]) => [id, win?.usdPerPoint ?? null])));
    for (const id of stale) {
      const rate = read.then((w) => w.get(id) ?? null);
      const hit = { at: now, rate };
      rate.catch(() => fiveHourRates.get(id) === hit && fiveHourRates.delete(id));
      fiveHourRates.set(id, hit);
    }
  }
  const out = new Map<string, number>();
  await Promise.all(
    ids.map(async (id) => {
      const rate = await fiveHourRates.get(id)!.rate.catch(() => null);
      if (rate !== null && rate > 0) out.set(id, rate);
    }),
  );
  return out;
}

/** What reads the Dos the sweep started lately on a pool, at the guard's prices (`startsReader`, AFK-11735). */
export type PoolStartsRead = (members: readonly PoolMember[], price: (accountId: string) => number | undefined) => Promise<PoolStarts | null>;

/**
 * The pools a cell's products draw on, each with its subscriptions' rates,
 * the pool's rate now as the meter guard reads it (`poolRate`, AFK-8265),
 * its tail where it holds a capped Kiro seat (`poolTail`, AFK-10678), and what the products on it that other cells schedule spend an hour, at
 * their last seven days' average (decision 9). `others` is every product's
 * daily average, by product. `starts` reads the Dos the sweep started on a
 * pool lately as the guard reads them (`startsReader`, AFK-11735), handed
 * in by the caller; none are counted where it is absent.
 */
export async function schedulePools(
  pools: PoolWorld,
  mine: readonly string[],
  now: number,
  given: {
    others: ReadonlyMap<string, number>;
    starts?: PoolStartsRead;
  },
): Promise<SchedulePool[]> {
  const { others, starts } = given;
  const ids = new Set(mine);
  const byKey = new Map<string, SchedulePool>();
  for (const productId of mine) {
    const view = pools.poolOf({ kind: "product", id: productId });
    const id = keyOf(view.from);
    if (byKey.has(id) || view.members.length === 0) continue;
    byKey.set(id, { id, name: pools.nameOf(view.from), members: view.members, clock: (iso) => resetWords(iso, now) });
  }
  const subs = [...byKey.values()].flatMap((p) => p.members.filter((m) => m.account.provider === "subscription").map((m) => m.account.id));
  const usdPerPoint = await usdPerPointOf(subs, now);
  const othersByKey = new Map<string, number>();
  for (const [productId, perDay] of others) {
    if (ids.has(productId) || !(perDay > 0)) continue;
    const key = poolKeyOf(pools, productId);
    if (byKey.has(key)) othersByKey.set(key, (othersByKey.get(key) ?? 0) + perDay / 24);
  }
  const rows = byKey.size > 0 ? await listPoolWeekRows(rowsSince(now)) : [];
  const guardPoints = byKey.size > 0 ? meterGuardPoints(await getSetting(METER_GUARD_SETTING)) : undefined;
  const price = (id: string) => usdPerPoint.get(id);
  return await Promise.all(
    [...byKey.values()].map(async (p) => {
      const tail = poolTail(p.members, rows, now, price);
      const recent = starts ? await starts(p.members, price) : null;
      return {
        ...p,
        usdPerPoint,
        othersPerHour: othersByKey.get(p.id) ?? 0,
        rate: poolRate(p.members, rows, now, price),
        guardPoints,
        ...(tail !== null ? { tail } : {}),
        ...(recent ? { starts: recent } : {}),
      };
    }),
  );
}
