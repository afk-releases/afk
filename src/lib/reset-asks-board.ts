import type { QueueStatus } from "./domain/chrome-status";
import type { PoolLevel } from "./domain/clients";
import { poolPrices, readMeterGuardPoints, unseenReader } from "./meter-guard";
import { rowsSince } from "./meter-rule";
import { readPools, type PoolWorld } from "./pool-read";
import { holdingResets, resetAsks, type AskPool, type ResetAsk } from "./reset-asks";
import { listPoolWeekRows } from "./store/bound/pools";
import { todosByRefs } from "./store/bound/products";

/**
 * The reset asks on the board (AFK-10638), read once a sweep tick and kept
 * on `globalThis` for the Inbox and the reading refresh (`reset-asks.ts` is
 * the rule). A use-now ask whose pool's guard holds even counting resets
 * carries the work it holds, from the queue the last tick kept: the ready
 * todos of each product on that pool whose queue line is the guard's.
 */

/**
 * An ask as kept: with its waiting work, each todo by its ref and title,
 * opening the todo, and `since`, when it was first read standing, which a
 * tick keeps while it stands: the Inbox item's arrival.
 */
export type KeptResetAsk = ResetAsk & { waiting: { ref: string; title: string; href: string }[]; since: string };

const KEY = Symbol.for("afk.reset-asks");
type Kept = typeof globalThis & { [KEY]?: KeptResetAsk[] };

/** The asks the last tick kept, none before the first. */
export function keptResetAsks(): KeptResetAsk[] {
  return (globalThis as Kept)[KEY] ?? [];
}

/**
 * The asks for the Inbox: the last tick's, or before the first, as a
 * process that runs no sweep reads the board, a read of its own with no
 * queue to name the waiting work from, kept as a tick would keep it.
 */
export async function currentResetAsks(now: number): Promise<KeptResetAsk[]> {
  const kept = (globalThis as Kept)[KEY];
  if (kept) return kept;
  await keepResetAsks(await readPools(now), null, now);
  return keptResetAsks();
}

/** For tests: the asks as a tick would keep them, or none kept yet (`undefined`). */
export function setKeptResetAsks(asks: KeptResetAsk[] | undefined): void {
  (globalThis as Kept)[KEY] = asks;
}

const keyOf = (l: PoolLevel) => (l.kind === "all" ? "all" : `${l.kind}:${l.id}`);

/** Read the asks from this tick's pools and queue, and keep them. True where they changed. With no queue, no ask names its waiting work. */
export async function keepResetAsks(pools: PoolWorld, queue: QueueStatus | null, now: number): Promise<boolean> {
  const before = JSON.stringify(keptResetAsks());
  const holding = holdingResets(pools.accounts.values());
  let asks: KeptResetAsk[] = [];
  if (holding.length > 0) {
    // Each pool holding one, once, by the level that owns it.
    const owned = new Map<string, AskPool>();
    for (const a of holding) {
      for (const level of pools.levelsHolding(a.id)) {
        const pool = pools.poolOf(level);
        owned.set(keyOf(pool.from), { level: pool.from, members: pool.members });
      }
    }
    // Each pool at the prices the guard reads it at, so the two never read it apart (AFK-10873).
    const asking = [...owned.values()];
    // And with the room the starts not yet in its rate will spend, as the guard counts it (AFK-11620).
    const unseen = unseenReader(pools, now);
    const [rows, points] = await Promise.all([
      listPoolWeekRows(rowsSince(now)),
      readMeterGuardPoints(),
      Promise.all(
        asking.map(async (p) => {
          const price = await poolPrices(p.members, now);
          p.price = price;
          p.unseen = await unseen(p.members, price);
        }),
      ),
    ]);
    const read = resetAsks(asking, rows, now, points);
    // The work the guard holds on a held pool: each product on it whose queue line is the guard's, by the flag's refs.
    const refsOf = (ask: ResetAsk): string[] => {
      if (!queue || ask.when !== "now" || !ask.holds) return [];
      const mine = new Set(ask.levels.map(keyOf));
      const lines = new Set(
        queue.products.filter((p) => p.meterHold && mine.has(keyOf(pools.poolOf(pools.levelOf({ productId: p.productId })).from))).map((p) => p.meterHold!),
      );
      return queue.held.flatMap((f) => (f.kind === "meter" && lines.has(f.line) ? f.refs : []));
    };
    const refs = new Map(read.map((a) => [a.accountId, [...new Set(refsOf(a))]]));
    const todos = await todosByRefs([...new Set([...refs.values()].flat())]);
    const was = new Map(keptResetAsks().map((a) => [`${a.accountId}|${a.when}`, a.since]));
    asks = read.map((a) => ({
      ...a,
      since: was.get(`${a.accountId}|${a.when}`) ?? new Date(now).toISOString(),
      waiting: refs.get(a.accountId)!.flatMap((ref) => {
        const t = todos.get(ref);
        return t ? [{ ref, title: t.title, href: `/todos/${encodeURIComponent(ref)}` }] : [];
      }),
    }));
  }
  setKeptResetAsks(asks);
  return JSON.stringify(asks) !== before;
}
