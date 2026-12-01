import { listAccountShares } from "./store/bound/accounts";
import { cadenceRuns, doStarts, paceSpend, paceTotals } from "./store/bound/measures";
import { readPools, type PoolWorld } from "./pool-read";
import { projectionReads } from "./projection-reads";
import { periodBounds } from "./budget-periods";
import {
  cadenceIntervals,
  emptyLaneSpend,
  laneSpendOf,
  laneStartsOf,
  overheadRate,
  pacedSevenDays,
  paceHold,
  type CadenceProduct,
  type LaneSpend,
  type LaneStarts,
  type OverheadKind,
} from "./pace";
import type { ListedTodo } from "./domain/todos";
import { projectionAveragesOf } from "./projection";
import type { Averages } from "./projection-types";
import type { MoneyShares, OrderEpic, Placement, RowKey } from "./order";
import type { CadenceRun, DoStart, PaceSpend, PaceTotal } from "./store/measures";

/**
 * Each product's pace as the store has it now (AFK-1187): the pace someone
 * chose, last week's rate, the averages a todo is weighed by, its overhead
 * (AFK-1946), and what its lanes spent over the last seven days, the last
 * 24 hours and this London week. `readOrders` reads it once for the order's share and the
 * sweep's gate.
 */
export interface ProductPace {
  productId: string;
  /** The pace someone chose, dollars a day; null where none holds the sweep. */
  chosen: number | null;
  /** Last week's real rate (AFK-1946): everything it spent over the last seven days, a day. The projection reads it where none was chosen. */
  lastWeek: number;
  /** What it spends a day on no todo (AFK-1946), and of it each scheduled kind and the rest. */
  overhead: { perDay: number; byKind: Partial<Record<OverheadKind, number>> };
  /** What the projection schedules at: the chosen pace, else last week's rate. */
  perDay: number;
  /**
   * Null where they couldn't be read (AFK-5795): the read's failure is
   * `averagesFailed`, and `paceAverages` throws it. No start waits on them,
   * so the sweep and the queue status go on without them.
   */
  averages: Averages | null;
  averagesFailed?: unknown;
  spend: LaneSpend;
  /** The Dos its lanes started today: what upkeep's share is counted against (AFK-1325). */
  starts: LaneStarts;
}

/** The spend is read at most this often: the sweep ticks every 15 s, and pages poll. */
const SPEND_TTL_MS = 30_000;
const DAY_MS = 86_400_000;
interface SpendRead {
  rows: PaceSpend[];
  totals: PaceTotal[];
  runs: CadenceRun[];
}
interface SpendMemo {
  key: string;
  at: number;
  read: Promise<SpendRead>;
}

/**
 * On `globalThis` (Verification standard 2.15): the ready sweep's bundle and
 * each route's load this module apart, so a module-level memo read the spend
 * once a copy, and the pace route's invalidation reached only its own.
 */
const kept = globalThis as unknown as { __afkPaceSpendV1?: { memo: SpendMemo | null } };
const slot = (kept.__afkPaceSpendV1 ??= { memo: null });

/**
 * Each todo's spend, each product's whole spend and its scheduled kinds'
 * last runs, in three statements whatever the products, sessions or
 * accounts (AFK-1946). The window rolls from the read's own moment.
 */
function spendRead(productIds: string[], now: number): Promise<SpendRead> {
  const date = new Date(now);
  const week = periodBounds("weekly", date).start;
  const key = `${[...productIds].sort().join(",")} ${week}`;
  const memo = slot.memo;
  if (memo && memo.key === key && now - memo.at < SPEND_TTL_MS && now >= memo.at) return memo.read;
  const day = new Date(now - DAY_MS).toISOString();
  const since = new Date(now - 7 * DAY_MS).toISOString();
  const read = Promise.resolve().then(async () => {
    const [rows, totals, runs] = await Promise.all([paceSpend(productIds, week, day, since), paceTotals(productIds, since, day), cadenceRuns(productIds)]);
    return { rows, totals, runs };
  });
  const entry: SpendMemo = { key, at: now, read };
  // A failed read is forgotten, unless a later read has already taken its place.
  read.catch(() => {
    if (slot.memo === entry) slot.memo = null;
  });
  slot.memo = entry;
  return read;
}

/** Forget the spend read in every bundle, so the next read takes it from the ledger. */
export function invalidatePaceSpend(): void {
  slot.memo = null;
}

/**
 * Today's starts, read fresh every time (AFK-1325): unlike the spend, a
 * start the sweep has just made must move the share at its next read, or
 * the sweep and Backlog would take the same lane twice.
 */
function startRows(productIds: string[], now: number): Promise<DoStart[]> {
  return doStarts(productIds, periodBounds("daily", new Date(now)).start);
}

/**
 * Each product's averages, kept or read, or the read's failure (AFK-5795):
 * one that fails leaves the others, and the pace's every other figure, read.
 * `keptReads` has logged it.
 */
async function averagesOf(ids: string[], now: number): Promise<Map<string, PromiseSettledResult<Averages>>> {
  const kept = projectionAveragesOf(projectionReads, ids, now);
  const settled = await Promise.allSettled([...kept.values()]);
  return new Map([...kept.keys()].map((id, i) => [id, settled[i]]));
}

/** A product's averages as its pace read them, or the read's own failure, thrown (AFK-5795). */
export function paceAverages(pace: Pick<ProductPace, "averages" | "averagesFailed">): Averages {
  if (pace.averages) return pace.averages;
  throw pace.averagesFailed;
}

const averagesField = (read: PromiseSettledResult<Averages>): Pick<ProductPace, "averages" | "averagesFailed"> =>
  read.status === "fulfilled" ? { averages: read.value } : { averages: null, averagesFailed: read.reason };

export async function readPaces(
  products: readonly ({ id: string; paceUsdPerDay: number | null } & CadenceProduct)[],
  world: {
    epics: ReadonlyMap<string, OrderEpic>;
    placementsOf: (productId: string) => ReadonlyMap<RowKey, Placement>;
  },
  now: number = Date.now(),
): Promise<Map<string, ProductPace>> {
  const ids = products.map((p) => p.id);
  const [{ rows, totals, runs }, started, averages] = await Promise.all([
    spendRead(ids, now),
    startRows(ids, now),
    // Every product's averages in one read, however many are cold (AFK-2801).
    averagesOf(ids, now),
  ]);
  const worldOf = (productId: string) => ({ epics: world.epics, placements: world.placementsOf(productId) });
  const spend = laneSpendOf(rows, worldOf, totals);
  const starts = laneStartsOf(started, worldOf);
  const totalOf = new Map(totals.map((t) => [t.productId, t]));
  const onTodos = new Map<string, number>();
  for (const r of rows) onTodos.set(r.productId, (onTodos.get(r.productId) ?? 0) + (r.sevenDaysUsd ?? 0));
  return new Map(
    products.map((p) => {
      const total = totalOf.get(p.id);
      const lastWeek = (total?.weekUsd ?? 0) / 7;
      const overhead = overheadRate({
        intervals: cadenceIntervals(p),
        runs: runs.filter((r) => r.productId === p.id),
        overheadWeekUsd: Math.max((total?.weekUsd ?? 0) - (onTodos.get(p.id) ?? 0), 0),
        cadenceWeekUsd: total?.cadenceWeekUsd ?? {},
      });
      return [
        p.id,
        {
          productId: p.id,
          chosen: p.paceUsdPerDay,
          lastWeek,
          overhead,
          perDay: p.paceUsdPerDay ?? lastWeek,
          ...averagesField(averages.get(p.id)!),
          spend: spend.get(p.id) ?? emptyLaneSpend(),
          starts: starts.get(p.id) ?? [],
        },
      ];
    }),
  );
}

/**
 * How the sweep takes products against each other in money (AFK-1187,
 * item 25, settled with AFK-1123): a client's spend today over its weight
 * on the account it runs on, 1 where no one set one, and a product's spend
 * today over its pace, or over last week's rate where none was chosen. A
 * weight of 0 has no room of its own, so it goes last.
 */
export async function moneySharesOf(
  products: readonly { id: string; clientId: string }[],
  paces: ReadonlyMap<string, ProductPace>,
  given?: PoolWorld,
): Promise<MoneyShares> {
  // Each client's account from the one read of every pool, never one client at a time (AFK-1814, AFK-2754); the schedule's own where it has one (AFK-3144).
  const [shares, pools] = await Promise.all([listAccountShares(), given ?? readPools()]);
  const weightOf = new Map(shares.map((s) => [`${s.accountId} ${s.clientId}`, s.weight]));
  const clientOf = new Map(products.map((p) => [p.id, p.clientId]));
  const spentByClient = new Map<string, number>();
  const productScore = new Map<string, number>();
  for (const p of products) {
    const pace = paces.get(p.id);
    const spent = pace ? pace.spend.today.roadmap + pace.spend.today.upkeep + pace.spend.today.overhead + pace.spend.today.incident : 0;
    spentByClient.set(p.clientId, (spentByClient.get(p.clientId) ?? 0) + spent);
    // A product with no pace and no record yet has nothing to be measured against.
    const perDay = pace?.perDay ?? 0;
    productScore.set(p.id, perDay > 0 ? spent / perDay : 0);
  }
  const clientScore = new Map<string, number>();
  for (const [clientId, spent] of spentByClient) {
    // The account its new work goes to now (AFK-2754): its pool's pick, or its first where every one is held.
    const level = { kind: "client" as const, id: clientId };
    const accountId = pools.pickAt(level).account?.id ?? pools.poolOf(level).members[0]?.account.id ?? "";
    const weight = weightOf.get(`${accountId} ${clientId}`) ?? 1;
    clientScore.set(clientId, weight > 0 ? spent / weight : Infinity);
  }
  return { clientOf, clientScore, productScore };
}

/**
 * The sweep's pace gate for one tick (AFK-1187): why a start waits on its
 * product's pace, or null. Only the last seven days' spend holds a start
 * (AFK-3595), so what starts this tick moves nothing until it spends.
 */
export function paceGate(paces: ReadonlyMap<string, ProductPace>): { hold(todo: ListedTodo): string | null } {
  return {
    hold(todo) {
      const pace = paces.get(todo.productId);
      if (!pace) return null;
      return paceHold({
        perDay: pace.chosen,
        sevenDaysUsd: pacedSevenDays(pace.spend),
        incidentWeekUsd: pace.spend.week.incident,
        incident: todo.incidentAt !== null,
      });
    },
  };
}
