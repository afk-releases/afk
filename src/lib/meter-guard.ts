import type { PoolMember } from "./account-pick";
import { readPools, type PoolWorld } from "./pool-read";
import { listPoolWeekRows } from "./store/bound/pools";
import { getSetting } from "./store/bound/settings";
import type { TierOneTodo } from "./store/delivery-lead";
import { sweepStartsSince } from "./store/bound/sweep-starts";
import { inCountedCall } from "./store/connection";
import {
  cappedSeat,
  guardInputs,
  guardPool,
  METER_GUARD_SETTING,
  meterGuardPoints,
  meterHold,
  poolRise,
  rowsSince,
  START_SPEND_MS,
  startSpend,
  unseenSpend,
  type GuardPool,
  type MeterHold,
  type PoolStarts,
  type WeekRow,
} from "./meter-rule";
import { usdPerPointOf } from "./projection-pool-read";

/** The guard's points as this installation sets them (AFK-8998). */
export const readMeterGuardPoints = async (): Promise<number> => meterGuardPoints(await getSetting(METER_GUARD_SETTING));

export * from "./meter-rule";

/**
 * The meter guard on the board (AFK-1946): the rule is `meter-rule.ts`'s,
 * and this reads what it is given, each pool and the pool's weekly readings,
 * for admission, Overview, the status bar and a wake waiting for money.
 */

/**
 * What the guard prices a pool's points at (AFK-10678): where it holds a
 * capped seat, each subscription's dollars a point (`usdPerPointOf`, read at
 * most hourly); none otherwise, where a point is a point. The prices
 * `guardInputs` takes, for the guard and the reset asks alike.
 */
export async function poolPrices(members: readonly PoolMember[], now: number): Promise<(accountId: string) => number | undefined> {
  const subs = members.some(cappedSeat) ? members.filter((m) => m.account.provider === "subscription").map((m) => m.account.id) : [];
  const usd = subs.length > 0 ? await usdPerPointOf(subs, now) : new Map<string, number>();
  return (id) => usd.get(id);
}

const HOUR = 3_600_000;

/**
 * Each pool's spend a start (`startSpend`, AFK-11620), by its members' ids,
 * read at most hourly: 7 days of readings and starts move little in an hour,
 * and the read is a week of both.
 */
const spends = new Map<string, { at: number; spend: Promise<number | null> }>();

/** What one start costs this pool now (`startSpend`), from the last 7 days of its readings and of the sweep's starts on its products. */
async function startSpendOf(pools: PoolWorld, members: readonly PoolMember[], now: number, price: (accountId: string) => number | undefined): Promise<number | null> {
  const key = members
    .map((m) => m.account.id)
    .sort()
    .join(",");
  const read = async () => {
    const since = new Date(Math.floor((now - START_SPEND_MS) / HOUR) * HOUR).toISOString();
    const [rows, starts] = await Promise.all([listPoolWeekRows(since), sweepStartsSince(since)]);
    const { rise } = poolRise(members, rows, { now, ms: START_SPEND_MS }, price);
    const mine = starts.filter((s) => pools.poolOf({ kind: "product", id: s.productId }).members === members).length;
    return startSpend(rise, mine);
  };
  // A counted call reads straight through, so a measure never depends on what an earlier call kept (2.14).
  if (inCountedCall()) return await read();
  let hit = spends.get(key);
  if (!hit || now - hit.at >= HOUR) {
    const spend = read();
    spend.catch(() => spends.get(key) === hit && spends.delete(key));
    spends.set(key, (hit = { at: now, spend }));
  }
  return await hit.spend.catch(() => null);
}

/**
 * Each pool's lately started Dos (`PoolStarts`, AFK-11620): the sweep's
 * starts on its products over the rate's window, read once for every pool
 * asked about, beside `made`, the starts the caller saw made since, each
 * by its todo, and what a start costs the pool (`startSpendOf`). Null
 * where the sweep started none in 7 days, so nothing is counted. The
 * guard, the reset asks and the schedule (AFK-11735) all read it.
 */
export function startsReader(
  pools: PoolWorld,
  now: number,
  made: ReadonlyMap<string, { productId: string; at: number }> = new Map(),
): (members: readonly PoolMember[], price: (accountId: string) => number | undefined) => Promise<PoolStarts | null> {
  let recorded: Promise<{ todoId: string; productId: string; at: string }[]> | null = null;
  const readStarts = async () => await sweepStartsSince(rowsSince(now));
  return async (members, price) => {
    const spend = await startSpendOf(pools, members, now, price);
    if (spend === null) return null;
    recorded ??= readStarts();
    const onPool = (s: { productId: string }) => pools.poolOf({ kind: "product", id: s.productId }).members === members;
    // By todo, so a start the caller saw made and the store has since recorded counts once; one
    // recorded after `now`, by a sweep that read later, is a start made by now.
    const ats = new Map<string, number>([
      ...(await recorded).filter(onPool).map((s) => [s.todoId, Math.min(Date.parse(s.at), now)] as const),
      ...[...made].filter(([, s]) => onPool(s)).map(([todoId, s]) => [todoId, s.at] as const),
    ]);
    return { spend, ats };
  };
}

/**
 * What each pool's lately started Dos will spend that its rate doesn't
 * show yet, in its unit (`GuardPool.unseen`, AFK-11620): `unseenSpend` now
 * over `startsReader`. `readMeterGuard` and the reset asks
 * (`keepResetAsks`) both read the room through it, so they never read a
 * pool apart.
 */
export function unseenReader(
  pools: PoolWorld,
  now: number,
  made: ReadonlyMap<string, { productId: string; at: number }> = new Map(),
): (members: PoolMember[], price: (accountId: string) => number | undefined) => Promise<number> {
  const starts = startsReader(pools, now, made);
  return async (members, price) => unseenSpend(await starts(members, price), now);
}

/** The guard as `readMeterGuard` reads it: why a product's new starts wait, or null, and the starts the sweep makes as it reads. */
export interface MeterGuard {
  (productId: string): Promise<MeterHold | null>;
  /** The sweep started a Do on this todo (AFK-11620): its spend counts against its pool's room from now. */
  started(todoId: string, productId: string): void;
}

/**
 * The guard as one read sees it (AFK-2754): each product's pool, from the
 * one read of every pool, what the guard reads of it (`guardPool`), and
 * the pool's rate (`poolRate`) from one read of every pooled account's
 * weekly readings over the window, taken only once a product is asked
 * about. Only subscriptions and capped Kiro seats, as AFK-1827 and
 * AFK-10678 settled: a paid member has no window, so the guard never fights
 * the drain. A pool holding a capped seat is read in dollars, each
 * subscription at its dollars a point (`usdPerPointOf`, read at most hourly),
 * and its tail from the same rows (`poolTail`), so it adds no statement.
 * The pool is read once (`guardInputs`, as the reset asks read it),
 * whichever of its products asks first.
 * Where the rate is read, the Dos the sweep started on the pool's products
 * over the rate's window count against its room (AFK-11620): each a start's
 * spend (`startSpendOf`) times the share of it the rate doesn't show yet
 * (`startsUnseen`), from the store's record of starts (`sweep_starts`), so
 * a restart or a new leader counts them too, and each start this read sees
 * made (`started`) whole, so a tick that sees the guard lift lets through
 * only what the room lasts for.
 * Then, for each product asked about, why its new starts wait or null.
 */
export async function readMeterGuard(now: number = Date.now(), given?: PoolWorld): Promise<MeterGuard> {
  const pools = given ?? (await readPools(now));
  const memo = new Map<string, Promise<MeterHold | null>>();
  // Products on one pool share its members, so it is read once for all of them.
  const perPool = new Map<PoolMember[], Promise<{ pool: GuardPool; rate: number | null; price: (accountId: string) => number | undefined }>>();
  let rows: Promise<WeekRow[]> | null = null;
  let points: Promise<number> | null = null;
  // The starts this read saw made, by todo, beside those the store had recorded when it was read.
  const made = new Map<string, { productId: string; at: number }>();
  const readRows = async () => await listPoolWeekRows(rowsSince(now));
  const readPool = (members: PoolMember[]) => {
    let p = perPool.get(members);
    if (!p) {
      p = (async () => {
        const price = await poolPrices(members, now);
        // A pool with nothing to read holds nothing, so its rows are never read.
        const bare = guardPool(members, now, price);
        if (bare.readings.length === 0) return { pool: bare, rate: null, price };
        rows ??= readRows();
        return { ...guardInputs(members, await rows, now, price), price };
      })();
      perPool.set(members, p);
    }
    return p;
  };
  const unseen = unseenReader(pools, now, made);
  const guard = (productId: string) => {
    let hit = memo.get(productId);
    if (!hit) {
      hit = (async () => {
        const level = { kind: "product" as const, id: productId };
        const members = pools.poolOf(level).members;
        const { pool: mine, rate, price } = await readPool(members);
        if (mine.readings.length === 0) return null;
        const clientId = pools.clientOf(level);
        points ??= readMeterGuardPoints();
        const counted = rate !== null ? { ...mine, unseen: await unseen(members, price) } : mine;
        return meterHold(clientId ? pools.nameOf({ kind: "client", id: clientId }) : "This client", counted, rate, now, await points);
      })();
      memo.set(productId, hit);
    }
    return hit;
  };
  return Object.assign(guard, {
    started(todoId: string, productId: string) {
      made.set(todoId, { productId, at: now });
      // Every product's hold is read again, since a start on one pool's product spends from that pool's room.
      memo.clear();
    },
  });
}

/**
 * Which tier-1 upkeep goes past a holding guard (AFK-3084), from one read
 * of every open tier-1 todo and the todos with a Do live now. A todo goes
 * past where it is scored tier 1 and no other tier-1 todo of its client
 * has a Do live or resting; `started` counts one admitted this tick, so a
 * sweep never lets two through.
 */
export interface TierOneGate {
  /** Whether the guard lets this todo past: tier 1, with none of its client's in flight. */
  past(todoId: string): boolean;
  /** A Do started on this todo: where it is tier 1, its client now has one in flight. */
  started(todoId: string): void;
  /** The refs of this product's tier-1 todos in flight, oldest filed first: what started anyway where its guard holds. */
  inFlight(productId: string): string[];
}

export function tierOneGate(rows: readonly TierOneTodo[], liveTodoIds: Iterable<string>): TierOneGate {
  const byId = new Map(rows.map((r) => [r.todoId, r]));
  const live = new Set(liveTodoIds);
  const flying = new Set(rows.filter((r) => r.resting || live.has(r.todoId)).map((r) => r.todoId));
  const clients = new Set([...flying].map((id) => byId.get(id)!.clientId));
  return {
    past(todoId) {
      const row = byId.get(todoId);
      return !!row && !flying.has(todoId) && !clients.has(row.clientId);
    },
    started(todoId) {
      const row = byId.get(todoId);
      if (!row) return;
      flying.add(todoId);
      clients.add(row.clientId);
    },
    inFlight(productId) {
      return rows.filter((r) => r.productId === productId && flying.has(r.todoId)).map((r) => r.ref);
    },
  };
}
