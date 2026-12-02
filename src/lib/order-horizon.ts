import { tierOneUpkeep } from "./store/bound/delivery-lead";
import { landingsNow, waitedSince } from "./store/bound/landings";
import { doWaitStretches, liveStretches } from "./store/bound/measures";
import { epicMemberCounts, listProducts } from "./store/bound/products";
import { readPools, type PoolWorld } from "./pool-read";
import { startsReader } from "./meter-guard";
import { poolKeyOf, schedulePools, type PoolStartsRead } from "./projection-pool-read";
import { poolAccounts, poolRefillPerDay, type SchedulePool } from "./projection-pool";
import { projectionReads } from "./projection-reads";
import { periodBounds } from "./budget-periods";
import { isPaidProvider } from "./domain/clients";
import { type Product } from "./domain/products";
import { type ListedTodo } from "./domain/todos";
import { isScheduled } from "./scheduled";
import { waitingOf, type WaitingOn } from "./standing";
import { arrivalKey, cellUse, fullCellUsdPerDay, landerLimit, projectCellSliced, projectionAverages, usedSlots, type CellInput, type CellProduct, type ProjectedTodo, type Projection } from "./projection";
import { acrossProducts, rowWithPulled, upkeepLane, type OrderRow, type ProductOrder } from "./order";
import { ORDERS_KEEP_MS, type Orders } from "./order-read";
import { forgetWith, remember } from "./read-memo";
import { eventTimings, FORECAST_READ, forecastOf } from "./forecast";
import { inCountedCall } from "./store/connection";
import { moneySharesOf, paceAverages } from "./pace-read";
import { cellsOfProducts, ceilingOf, clientsServedBy, weightsOf } from "./capacity";
import { slotHolders } from "./slots";
import type { Cell } from "./cells/types";
import { createHash } from "node:crypto";
import { chromeInbox, freshenInboxSummary } from "./inbox-summary";
import { log } from "./log";
import { CellScheduleUnread, failures, scheduleOf } from "./schedule-failed";

/**
 * Where a product's order runs out (AFK-1184): its placed rows and
 * upkeep's order scheduled by P4's projection, as the one list the sweep
 * starts from, upkeep taking its share of the starts (decision 34, 41;
 * AFK-1325). Since AFK-1445 it is scheduled within its cell, beside every
 * other product the cell serves, less the slot time work filed later takes
 * (AFK-1474). The status bar's queue text and Overview's
 * tile say it. A product with no pace someone chose and no rate last week
 * has no pace yet, and so no run-out.
 */
export interface RunOut {
  /** When the placed order runs out, or null with no pace yet, nothing placed, or a cell that runs nothing. */
  at: string | null;
  /** The pace it was read at, dollars a day. */
  perDay: number;
}

/** A product's cell as its schedule saw it: the Roadmap's toolbar and the pace popover name it. */
export interface CellSlots {
  name: string;
  /** How many Dos it runs at once, its count: Settings' figure; null where it has no count. */
  slots: number | null;
  /** How many its schedule runs (AFK-3122): what its Dos filled over the 14 days, at most its count; the count where the record is empty. */
  used: number | null;
}

/** One product's reading of its cell's schedule. */
export interface ProductSchedule {
  projection: Projection;
  /** The pace it shows, dollars a day: the one tried, else the one chosen, else last week's rate. */
  perDay: number;
  cell: CellSlots | null;
  /** What the cell spends a day with every slot on this product's order (AFK-1445); null where it has no count. */
  fullUsdPerDay: number | null;
  /** The lander's limit (AFK-2471): its slowest repo's lander, a landing's minutes there, and what it keeps up with a day; null where it lands nothing. */
  lander: { repo: string; minutes: number; usdPerDay: number } | null;
  /** What the subscription pool it draws on refills a day (AFK-3149, `poolRefillPerDay`); null with no subscription in it. */
  poolRefillPerDay: number | null;
  /** How many accounts refill it, and how many of them are Kiro seats (`poolAccounts`, AFK-10678); absent with no pool. */
  poolAccounts?: { accounts: number; seats: number };
}

/** A product that schedules no event of its own. */
const NO_SCHEDULE = {
  rolesOn: [] as Product["rolesOn"],
  lastArchPassAt: null,
  archPassIntervalDays: null,
  lastUxPassAt: null,
  uxPassIntervalDays: null,
  lastSecurityPassAt: null,
  securityPassIntervalDays: null,
};

/** What the store says of todos now that the schedule needs: which a Do holds a slot on, and which wait on you. */
interface Now {
  live: ReadonlySet<string>;
  inbox: ReadonlySet<string>;
  /** Since when each resting Do's recorded wait for an install or a delivery has run, by todo id (AFK-3145). */
  waited?: ReadonlyMap<string, string | null>;
}

/** The install or delivery a resting Do recorded it waits on, where it still stands (AFK-3145). */
function recordedWait(t: Pick<ListedTodo, "waitOn" | "waitMetAt">): { place: string; repo: string | null; commit: string } | null {
  const w = t.waitOn;
  if (!w || t.waitMetAt) return null;
  if (w.kind === "install") return { place: arrivalKey(w), repo: null, commit: w.commit };
  if (w.kind === "delivery" && !w.impossible) return { place: arrivalKey(w), repo: w.repo, commit: w.commit };
  return null;
}

export function projected(
  t: ListedTodo,
  needs: ReadonlyMap<string, ListedTodo[]>,
  now?: Now,
  unchecked: ReadonlySet<string> = new Set(),
): ProjectedTodo {
  return {
    ref: t.ref,
    inEpic: t.epicId !== null,
    size: t.size,
    needs: (needs.get(t.id) ?? []).map((n) => n.ref),
    startedAt: t.onActivityAt,
    ...(now && t.onActivityAt !== null
      ? {
          underWay: now.live.has(t.id) ? ("running" as const) : ("resting" as const),
          inbox: now.inbox.has(t.id),
          restUntil: t.restAt,
          waitsOn: waitsOnOf(t, now),
        }
      : {}),
    // What afk read its proof waits for once it lands (AFK-3166): its wake, never its start.
    ...(FORECAST_READ && t.waitReading ? { forecast: forecastOf(t.waitReading) } : {}),
    incident: t.incidentAt !== null,
    // Open-ended: its standing's wait with the day set aside, which is its own bar (`standing.ts`, AFK-2011).
    waiting: isOpenEnded(waitingOf({ ...t, surfacesOn: null }, 0)),
    waitsUntil: isScheduled(t) ? t.surfacesOn : null,
    // The sweep starts nothing still awaiting its check (AFK-1421, AFK-1563); work under way is past it.
    ...(t.onActivityAt === null && unchecked.has(t.id) ? { checking: true } : {}),
  };
}

/** A resting Do's recorded install or delivery wait, as the schedule clears it, and since when it has run. */
function waitsOnOf(t: ListedTodo, now: Now): ProjectedTodo["waitsOn"] {
  const wait = now.live.has(t.id) ? null : recordedWait(t);
  return wait ? { place: wait.place, since: now.waited?.get(t.id) ?? null } : null;
}

/** A wait with no day to it: a person's stop, the icebox, a condition. A hold is in no projection, and needs are its own. */
function isOpenEnded(waiting: WaitingOn | "held" | null): boolean {
  switch (waiting) {
    case "stopped":
    case "iced":
    case "awaiting":
      return true;
    case "scheduled":
    case "held":
    case "needs":
    case null:
      return false;
  }
}

/**
 * How many Dos a cell runs at once: the local cell's ceiling, or a hosted
 * cell's burst pool at its most nodes (AFK-1445). Under a hosted cell's
 * Kubernetes placement (AFK-2627) no budget says it, so its record does:
 * `queueSlots`, from the hours a Do waited there, where it has any, read
 * only there (AFK-7740).
 */
async function slotsOf(cell: Cell, queueSlots: () => Promise<number | null>): Promise<number | null> {
  const ceiling = ceilingOf(cell);
  if (ceiling !== null) return ceiling;
  const [{ reportedHere }, { doSlots }] = await Promise.all([import("./cells/session-state"), import("./cells/session-room")]);
  const waited = reportedHere(cell.id) ? await queueSlots() : null;
  return waited ?? doSlots(cell.id);
}

/** A cell's weights, what its Dos' stretches say of it, and its count, as its schedule reads them. */
interface CellCount {
  weights: Map<string, number>;
  use: Awaited<ReturnType<typeof cellUse>>;
  count: number | null;
}

/**
 * A cell's count and use (AFK-1445, AFK-3122), from every product it serves:
 * the schedule's read of its cell, which the hover card's Up next takes
 * alone (AFK-3312), so a card works no schedule out to read one number.
 */
async function cellCount(cell: Cell | null, products: readonly Product[], mine: readonly string[], now: number): Promise<CellCount> {
  const weights = cell ? await weightsOf(cell) : new Map<string, number>();
  // The slot time work filed later takes (AFK-1474), and the slots the cell's Dos filled (AFK-3122), from every product the cell serves.
  const served = cell ? products.filter((p) => weights.has(p.clientId)).map((p) => p.id) : [...mine];
  const use = await cellUse({ liveStretches, doWaitStretches }, cell?.id ?? `none ${mine[0]}`, served, now);
  return { weights, use, count: cell ? await slotsOf(cell, async () => use.queueSlots) : null };
}

/**
 * How many Dos a product's cell runs at once, as its schedule reads it: null
 * where it has no cell or no count. What the hover card's Up next is cut at
 * (AFK-3593), read without the schedule (AFK-3312).
 */
export async function cellSlotsOf(productId: string, now: number = Date.now()): Promise<number | null> {
  return (await cellSlotsOfProducts([productId], now)).get(productId)?.slots ?? null;
}

/**
 * Each product's cell, by its name, and how many Dos it runs at once, as
 * the schedule reads them (`cellCount`), with no schedule worked out
 * (AFK-7152): what Overview's Up next tile is cut at. A product with no
 * cell is left out. Each distinct cell is read once, side by side.
 */
export async function cellSlotsOfProducts(
  productIds: readonly string[],
  now: number = Date.now(),
): Promise<Map<string, { name: string; slots: number | null }>> {
  return await cellSlotsAmong(() => productIds, now);
}

/** `cellSlotsOfProducts` for every active product, the orders' own (`readOrders`), read without waiting for them (AFK-7740). */
export async function activeCellSlots(now: number = Date.now()): Promise<Map<string, { name: string; slots: number | null }>> {
  return await cellSlotsAmong((products) => products.filter((p) => p.status === "active").map((p) => p.id), now);
}

/**
 * The products' cells and counts, the cells read beside the products
 * (AFK-7740), and each count as `cellCount` reads it, but with a cell's
 * clients and use read only where the count stands on them (`slotsOf`).
 */
async function cellSlotsAmong(
  pick: (products: readonly Product[]) => readonly string[],
  now: number,
): Promise<Map<string, { name: string; slots: number | null }>> {
  const read = listProducts().then((all) => {
    const clientOf = new Map(all.map((p) => [p.id, p.clientId]));
    return { all, picked: pick(all).map((id) => ({ id, clientId: clientOf.get(id) ?? "" })) };
  });
  const cellOf = await cellsOfProducts(read.then((r) => r.picked));
  const { all } = await read;
  const cells = new Map<string, Cell>();
  for (const cell of cellOf.values()) if (cell) cells.set(cell.id, cell);
  const counts = new Map(
    await Promise.all(
      [...cells.values()].map(async (cell) => [cell.id, await slotsOf(cell, async () => await queueSlotsOf(cell, all, now))] as const),
    ),
  );
  const out = new Map<string, { name: string; slots: number | null }>();
  for (const [productId, cell] of cellOf) if (cell) out.set(productId, { name: cell.name, slots: counts.get(cell.id) ?? null });
  return out;
}

/** A hosted cell's slots from the hours its Dos waited, as `cellCount` reads its use: over every product of every client it serves. */
async function queueSlotsOf(cell: Cell, products: readonly Product[], now: number): Promise<number | null> {
  const served = new Set((await clientsServedBy(cell)).map((c) => c.id));
  const ids = products.filter((p) => served.has(p.clientId)).map((p) => p.id);
  return (await cellUse({ liveStretches, doWaitStretches }, cell.id, ids, now)).queueSlots;
}

/**
 * The todos a slot-holding Do or a live Verify is on (AFK-2041), and those
 * with a question card or stuck row in the Inbox. A running landing is
 * `landingsNow`'s. The Inbox's are its summary as the chrome keeps it
 * (AFK-1806), never a read of the Inbox here (AFK-1814): a stale summary is
 * freshened beside, and the next schedule reads it.
 */
export async function readNow(): Promise<Now> {
  const { liveSessions } = await import("./live-sessions");
  const holders = await slotHolders(liveSessions.listLive());
  const live = new Set([...holders.dos, ...holders.verifies].map((h) => h.todoId));
  void freshenInboxSummary();
  return { live, inbox: new Set((await chromeInbox()).todos) };
}

/**
 * Each cell's projection, kept by what went into it (AFK-3312). A read of the
 * orders works each cell's input out again on any write it read, a session's
 * status among them, yet the input is mostly as it was: a Do between live
 * statuses holds its slot as before, and a spend row lands in the pace's
 * keep. So a projection worked out in this bucket of `ORDERS_KEEP_MS` from an
 * equal input is taken as it is, which is the age the read memo already lets
 * a schedule reach. A placed row, a chosen or tried pace, a filed todo or a
 * slot given back changes the input, so the next read works it out (Q2).
 * Only the bucket's own are kept, and a few what-ifs. On `globalThis`, so
 * the sweep's bundle and a route's share it (Verification standard 2.15).
 */
interface Projections {
  bucket: number;
  plain: Map<string, Promise<Map<string, Projection>>>;
  whatIfs: Map<string, Promise<Map<string, Projection>>>;
}

/** How many inputs a bucket keeps the projection of: every cell's, as the board's writes move it within the bucket. */
const PLAIN_KEPT = 32;
/** How many what-ifs it keeps: a slider's few paces, not every pace it passed. */
const WHAT_IFS_KEPT = 4;

function projections(): Projections {
  const held = globalThis as unknown as { __afkCellProjectionsV1?: Projections };
  return (held.__afkCellProjectionsV1 ??= { bucket: -1, plain: new Map(), whatIfs: new Map() });
}

/** Forget every kept projection: `forgetReads` calls it too. */
export function forgetProjections(): void {
  const p = projections();
  p.plain.clear();
  p.whatIfs.clear();
}
forgetWith(forgetProjections);

/** A cell's projection: the one kept for an equal input in this bucket, else worked out and kept. */
function keptProjection(input: CellInput, now: number, whatIf: boolean): Promise<Map<string, Projection>> {
  const bucket = Math.floor(now / ORDERS_KEEP_MS);
  const p = projections();
  // A read from an earlier bucket, finishing late, keeps nothing over the new one's.
  if (bucket < p.bucket) return projectCellSliced(input);
  if (bucket > p.bucket) {
    p.bucket = bucket;
    forgetProjections();
  }
  const key = inputKey(input);
  const kept = p.plain.get(key) ?? p.whatIfs.get(key);
  if (kept) return kept;
  const made = projectCellSliced(input);
  const into = whatIf ? p.whatIfs : p.plain;
  into.set(key, made);
  made.catch(() => {
    if (into.get(key) === made) into.delete(key);
  });
  while (into.size > (whatIf ? WHAT_IFS_KEPT : PLAIN_KEPT)) into.delete(into.keys().next().value!);
  return made;
}

/**
 * A cell's input as a key: a sha1 of every field written out, Sets and Maps
 * in their own order, so equal keys are equal inputs. Two fields are left
 * out by name. `now` moves on every read, and the bucket stands in for it.
 * Each pool's `clock` words a reset relative to that same now. Any other
 * function is refused, since nothing could say what it would answer.
 */
export function inputKey(input: CellInput): string {
  const hash = createHash("sha1");
  const { now: _now, pools, ...rest } = input;
  write(hash, { ...rest, pools: pools?.map(({ clock: _clock, ...pool }) => pool) }, "input");
  return hash.digest("base64url");
}

function write(hash: ReturnType<typeof createHash>, v: unknown, path: string): void {
  if (typeof v === "function") throw new Error(`a cell's input holds a function at ${path}, which its kept projection can't key`);
  if (v === undefined) return void hash.update("u");
  if (v === null || typeof v !== "object") return void hash.update(JSON.stringify(v));
  if (v instanceof Map) {
    hash.update("M{");
    for (const [k, x] of v) {
      write(hash, k, path);
      hash.update(":");
      write(hash, x, `${path}.${String(k)}`);
      hash.update(",");
    }
    return void hash.update("}");
  }
  if (v instanceof Set) {
    hash.update("S[");
    for (const x of v) {
      write(hash, x, `${path}[]`);
      hash.update(",");
    }
    return void hash.update("]");
  }
  if (v instanceof Date) return void hash.update(`D${v.toISOString()}`);
  if (Array.isArray(v)) {
    hash.update("[");
    v.forEach((x, i) => {
      write(hash, x, `${path}[${i}]`);
      hash.update(",");
    });
    return void hash.update("]");
  }
  hash.update("{");
  for (const [k, x] of Object.entries(v)) {
    hash.update(JSON.stringify(k));
    hash.update(":");
    write(hash, x, `${path}.${k}`);
    hash.update(",");
  }
  hash.update("}");
}

/** A cell's input as its schedule worked it out, and the products it holds: what a tried pace runs again (AFK-5094). */
interface CellRun {
  input: CellInput;
  productIds: readonly string[];
}

/**
 * Each worked-out schedule's cells, by the map it answered: a tried pace
 * reads its cell's input here rather than again from the store. On
 * `globalThis`, as the kept schedule that holds the maps is, so a schedule
 * the boot's bundle worked out is tried by a route's (Verification standard
 * 2.15).
 */
function runs(): WeakMap<ReadonlyMap<string, ProductSchedule>, CellRun[]> {
  const held = globalThis as unknown as { __afkScheduleRunsV1?: WeakMap<ReadonlyMap<string, ProductSchedule>, CellRun[]> };
  return (held.__afkScheduleRunsV1 ??= new WeakMap());
}

/**
 * One product's schedule at a tried pace, from a schedule already worked
 * out (AFK-5094): its cell's input as that schedule read it, the product's
 * pace swapped for the one tried, projected again. Only its own cell is
 * worked out, and nothing is read from the store, so it answers what
 * `cellSchedules` with `tried` would at that schedule's instant. Undefined
 * where the schedule holds no such product. `signal` drops it, as
 * `projectCellSliced` does (AFK-11366).
 */
export async function triedSchedule(
  schedules: ReadonlyMap<string, ProductSchedule>,
  productId: string,
  perDay: number,
  signal?: AbortSignal,
): Promise<ProductSchedule | undefined> {
  const plain = scheduleOf(schedules, productId);
  const run = runs().get(schedules)?.find((r) => r.productIds.includes(productId));
  if (!plain || !run) return undefined;
  const input: CellInput = {
    ...run.input,
    products: run.input.products.map((p) => (p.productId === productId ? { ...p, pace: { perDay } } : p)),
  };
  const projection = (await projectCellSliced(input, undefined, signal)).get(productId);
  return projection ? { ...plain, projection, perDay } : undefined;
}

/** The cells whose schedule is failing, so each is said once as it starts failing and once as it reads again, as `pastCap` in `cells/session-state.ts` does. */
function failingCells(): Set<string> {
  const held = globalThis as unknown as { __afkScheduleFailingCellsV1?: Set<string> };
  return (held.__afkScheduleFailingCellsV1 ??= new Set());
}

/** Each read of the orders, scheduled once per moment and tried pace: the sweep's queue text reads every product's. */
const memo = new WeakMap<Orders, Map<string, Promise<Map<string, ProductSchedule>>>>();

/**
 * Every product's schedule within its cell (AFK-1445): each cell's products
 * together, in the sweep's one list across them (`acrossProducts` in money,
 * `moneySharesOf`), within the cell's slots shared by its clients' weights,
 * each held by its own chosen pace as the sweep is. `tried` runs one product
 * at another pace, the popover's what-if. Each product reads only its own
 * schedule: another client's work is only the slots it takes.
 */
export function cellSchedules(
  orders: Orders,
  now: number = orders.at,
  tried?: { productId: string; perDay: number },
): Promise<Map<string, ProductSchedule>> {
  const key = `${now} ${tried ? `${tried.productId} ${tried.perDay}` : ""}`;
  // The shared reading's schedule is the read memo's (AFK-1814): one for
  // every nudge's read while it stands, with what it read (the live map, the
  // Inbox's summary, the landings) passed on to each route that used it. A
  // call the suite counts skips the memo, so there it is kept per reading
  // below, as a cold request's first product keeps it for the rest (AFK-3082).
  if (orders.shared && !inCountedCall()) {
    // Its size for the memo's reading (AFK-12742): the todos it schedules.
    return remember(`cell schedules ${orders.shared} ${key}`, () => scheduleCells(orders, now, tried), { bucketMs: ORDERS_KEEP_MS, sizeOf: () => orders.todos.size });
  }
  let byOrders = memo.get(orders);
  if (!byOrders) memo.set(orders, (byOrders = new Map()));
  let hit = byOrders.get(key);
  if (!hit) {
    const kept = byOrders;
    hit = scheduleCells(orders, now, tried);
    hit.catch(() => kept.delete(key));
    kept.set(key, hit);
  }
  return hit;
}

async function scheduleCells(orders: Orders, now: number, tried?: { productId: string; perDay: number }): Promise<Map<string, ProductSchedule>> {
  // Landing now (AFK-2471), every product's in one statement: each todo landing waits at its place in its repo's queue.
  // Every pool once, as the guard reads them (AFK-3144), and the tier-1 upkeep that goes past it.
  const [products, read, landings, pools, tierOne] = await Promise.all([listProducts(), readNow(), landingsNow(), readPools(now), tierOneUpkeep()]);
  // Since when each resting Do's recorded install or delivery wait has run (AFK-3145), read only where one stands.
  const recorded = [...orders.todos.values()].flatMap((t) => {
    const w = t.onActivityAt !== null && !read.live.has(t.id) ? recordedWait(t) : null;
    return w ? [{ todoId: t.id, productId: t.productId, repo: w.repo, commit: w.commit }] : [];
  });
  const state: Now = { ...read, waited: recorded.length ? await waitedSince(recorded) : new Map() };
  const lastWeek = new Map([...orders.paces].map(([id, p]) => [id, p.lastWeek]));
  const clientOf = new Map(products.map((p) => [p.id, p.clientId]));
  const productOf = new Map(products.map((p) => [p.id, p]));
  const epicIds = [...new Set(orders.orders.flatMap((o) => o.rows.flatMap((r) => (r.epicId ? [r.epicId] : []))))];
  const counts = await epicMemberCounts(epicIds);
  // A row began before now where one of its todos is under way, or, for an epic, a member has closed.
  const beganBefore = (r: OrderRow) =>
    r.todos.some((t) => t.onActivityAt !== null) || (r.epicId !== null && (counts[r.epicId]?.done ?? 0) > 0);

  const open = new Set([...orders.todos.values()].map((t) => t.ref));
  const asks = new Set<string>();
  for (const needs of orders.needs.values()) {
    for (const n of needs) {
      if (n.state !== "open") continue;
      open.add(n.ref);
      if (n.hold !== null) asks.add(n.ref);
    }
  }

  // Each product's cell; a product with none is a cell of its own with no count.
  const cellOf = await cellsOfProducts(orders.orders.map((o) => ({ id: o.productId, clientId: clientOf.get(o.productId) ?? "" })));
  const groups = new Map<string, { cell: Cell | null; orders: ProductOrder[] }>();
  for (const order of orders.orders) {
    const cell = cellOf.get(order.productId) ?? null;
    const id = cell?.id ?? `none ${order.productId}`;
    const g = groups.get(id) ?? { cell, orders: [] };
    g.orders.push(order);
    groups.set(id, g);
  }
  const live = new Map<string, number>();
  for (const t of orders.todos.values()) if (state.live.has(t.id)) live.set(t.productId, (live.get(t.productId) ?? 0) + 1);

  const unchecked = new Set(orders.orders.flatMap((o) => [...o.unchecked]));
  const one = (t: ListedTodo) => projected(t, orders.needs, state, unchecked);
  const nowIso = new Date(now).toISOString();
  const todayEnds = periodBounds("daily", new Date(now)).end;
  const out = new Map<string, ProductSchedule>();
  const cellRuns: CellRun[] = [];
  const failed = new Map<string, CellScheduleUnread>();
  // Each cell's schedule is worked out apart (AFK-8864): one that throws,
  // such as a cell holding a product whose averages are unread, fails for
  // its own products alone, and every other cell's reads whole.
  for (const [cellKey, { cell, orders: mine }] of groups) {
    const name = cell?.name ?? productOf.get(mine[0].productId)?.name ?? cellKey;
    try {
      const {
        weights,
        use: { reserve, liveHours },
        count,
      } = await cellCount(cell, products, mine.map((o) => o.productId), now);
      const slots = usedSlots(count, liveHours);
      const money = await moneySharesOf(
        mine.map((o) => ({ id: o.productId, clientId: clientOf.get(o.productId) ?? "" })),
        orders.paces,
        pools,
      );
      const across = acrossProducts(mine, live, money).map((t) => t.ref);
      const inputs: CellProduct[] = await Promise.all(
        mine.map(async (order) => {
          const pace = orders.paces.get(order.productId);
          const averages = pace ? paceAverages(pace) : await projectionAverages(projectionReads, order.productId, now);
          const charted = order.rows.filter((r) => r.state === "placed" || r.state === "held");
          // A placed row's run-out counts the upkeep todos it pulls (AFK-2245), and upkeep's leaves them out.
          const todosOf = (r: OrderRow) => (r.state === "placed" ? rowWithPulled(order, r) : r.todos);
          const upkeep = upkeepLane(order);
          const shown = new Set([...charted.filter((r) => r.state === "placed").flatMap(todosOf), ...upkeep].map((t) => t.id));
          // Work under way anywhere else still holds its slot.
          const elsewhere = [...orders.todos.values()].filter(
            (t) => t.productId === order.productId && t.onActivityAt !== null && t.incidentAt === null && !shown.has(t.id),
          );
          return {
            productId: order.productId,
            clientId: clientOf.get(order.productId) ?? "",
            clientName: pools.nameOf({ kind: "client", id: clientOf.get(order.productId) ?? "" }),
            poolId: poolKeyOf(pools, order.productId),
            rows: [
              ...charted.map((r) => ({ key: r.key, placed: r.state === "placed", todos: todosOf(r).map(one), beganBefore: beganBefore(r) })),
            ],
            upkeep: upkeep.map(one),
            // Each moment's turns as the sweep would take them then (AFK-7090), at upkeep's share of today's starts.
            lanes: { share: order.upkeep.share, startedToday: pace?.starts ?? [] },
            incidents: order.incidents.map(one),
            elsewhere: elsewhere.map(one),
            open,
            asks,
            // The sweep is held by a chosen pace alone (AFK-1187); the what-if tries one.
            pace: { perDay: tried?.productId === order.productId ? tried.perDay : (pace?.chosen ?? null) },
            averages,
            // When each event a forecast names next happens (AFK-3166).
            events: eventTimings(productOf.get(order.productId) ?? NO_SCHEDULE, averages.events, now),
            // The last seven days by the hour, and the overhead that keeps accruing (AFK-1946, AFK-3595).
            spentHours: pace?.spend.pacedHours ?? {},
            overheadPerDay: pace?.overhead.perDay ?? 0,
            incidentWeekUsd: pace?.spend.week.incident ?? 0,
          };
        }),
      );
      // The pools its products draw on, with what the products on them other cells schedule spend, and their recent starts.
      const cellPools = await schedulePools(pools, mine.map((o) => o.productId), now, { others: lastWeek, starts: startsByRef(pools, orders, now) });
      const refillOf = (pool: SchedulePool | undefined) =>
        pool && pool.members.some((m) => !isPaidProvider(m.account.provider)) ? poolRefillPerDay(pool, now) : null;
      const poolAccountsOf = (pool: SchedulePool | undefined) => (pool ? { poolAccounts: poolAccounts(pool) } : {});
      const input: CellInput = { now: nowIso, todayEnds, slots, weights, products: inputs, order: across, reserve, landings, pools: cellPools, tierOne };
      cellRuns.push({ input, productIds: inputs.map((p) => p.productId) });
      const schedule = await keptProjection(input, now, tried !== undefined);
      for (const [i, p] of inputs.entries()) {
        const pace = orders.paces.get(p.productId);
        out.set(p.productId, {
          projection: schedule.get(p.productId)!,
          perDay: tried?.productId === p.productId ? tried.perDay : (pace?.perDay ?? 0),
          cell: cell ? { name: cell.name, slots: count, used: slots } : null,
          fullUsdPerDay:
            slots === null ? null : fullCellUsdPerDay(slots, mine[i].sequence.map((t) => ({ inEpic: t.epicId !== null, size: t.size })), p.averages),
          lander: landerLimit(p.averages),
          poolRefillPerDay: refillOf(cellPools.find((x) => x.id === p.poolId)),
          ...poolAccountsOf(cellPools.find((x) => x.id === p.poolId)),
        });
      }
      // A what-if is no reading of the cell: what is said of it follows the plain schedule alone.
      if (!tried && failingCells().delete(cellKey)) log.info("order-horizon", `${name}'s schedule reads again`);
    } catch (e) {
      const unread = new CellScheduleUnread(name, e, now + ORDERS_KEEP_MS);
      for (const o of mine) {
        out.delete(o.productId);
        failed.set(o.productId, unread);
      }
      if (!tried && !failingCells().has(cellKey)) {
        log.warn("order-horizon", unread.message, e);
        failingCells().add(cellKey);
      }
    }
  }
  runs().set(out, cellRuns);
  if (failed.size) failures().set(out, failed);
  return out;
}

/**
 * The Dos the sweep started lately on each pool, as the guard reads them
 * (`startsReader`), keyed by ref as the schedule's pool keys its own starts
 * (AFK-11735): one read of the recorded starts for each cell's pools.
 */
function startsByRef(pools: PoolWorld, orders: Orders, now: number): PoolStartsRead {
  const read = startsReader(pools, now);
  return async (members, price) => {
    const got = await read(members, price);
    return got && { spend: got.spend, ats: new Map([...got.ats].map(([id, at]) => [orders.todos.get(id)?.ref ?? id, at])) };
  };
}

/**
 * One product's order scheduled within its cell (AFK-1187, AFK-1445): its
 * placed rows and upkeep's order, taken in the sweep's own sequence
 * (AFK-1325). `perDay` tries another pace, the popover's what-if; the
 * product's own is the pace someone chose, else last week's rate. Null
 * with no pace to show.
 */
export async function projectOrder(
  order: ProductOrder,
  orders: Orders,
  now: number = orders.at,
  perDay?: number,
): Promise<ProductSchedule | null> {
  const read = async () => scheduleOf(await cellSchedules(orders, now, perDay !== undefined ? { productId: order.productId, perDay } : undefined), order.productId);
  return await scheduleAtRate(order, orders, now, read, perDay);
}

/**
 * A product's schedule read off `read`, at the pace it shows: `perDay`
 * tried, else the one chosen, else last week's rate. Null with no pace to
 * show, or no schedule. `projectOrder` reads it from `cellSchedules`, and a
 * look from the kept schedule (`schedule-kept.ts`, AFK-5094).
 */
export async function scheduleAtRate(
  order: ProductOrder,
  orders: Orders,
  now: number,
  read: () => Promise<ProductSchedule | undefined>,
  perDay?: number,
): Promise<ProductSchedule | null> {
  const pace = orders.paces.get(order.productId);
  const averages = pace ? paceAverages(pace) : await projectionAverages(projectionReads, order.productId, now);
  const rate = perDay ?? pace?.perDay ?? averages.lastWeekUsdPerDay;
  if (!(rate > 0)) return null;
  const got = await read();
  return got ? { ...got, perDay: rate } : null;
}

/** One product's run-out, at now, at its own pace. */
export async function runOutOf(order: ProductOrder, orders: Orders, now: number = orders.at): Promise<RunOut> {
  const placed = order.rows.some((r) => r.state === "placed");
  const read = await projectOrder(order, orders, now);
  if (!read) return { at: null, perDay: orders.paces.get(order.productId)?.perDay ?? 0 };
  return { at: placed ? read.projection.runOutAt : null, perDay: read.perDay };
}
