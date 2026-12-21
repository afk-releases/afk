import type { CellSessionReport } from "./cells/types";
import type { DueRest } from "./domain/activity";
import type { QueueProduct, QueueStatus } from "./domain/chrome-status";
import type { KillSwitchAct } from "./domain/delivery-chains";
import type { SweepHold } from "./domain/sweep-holds";
import type { ListedTodo } from "./domain/todos";
import type { ProductOrder } from "./order";
import type { PoolWorld } from "./pool-read";
import type { QueuedStand } from "./queued-stand";
import { accountLine, holdWords, KIND_WORDS, nextHold, outsideWhy, refsSeen, sees, standWords, type HeldCell, type HoldCut, type OutsideContext, type QueueHold, type QueueReader } from "./queue-words";

export type { QueueHold, QueueReader } from "./queue-words";

/**
 * `read_queue` (AFK-14642, part A of AFK-14615's plan): afk's own reasons a
 * product's work waits, as its ready sweep met them, for an exploration or
 * a role on any installation. Each field is read here from its structured
 * source and worded in `queue-words.ts`, through the cut the Security lead
 * ruled (AFK-14631) for a reader on another client's product:
 *
 * 1. each hold's kind, and when it began, is always given;
 * 2. a pool's accounts are named only where the product's pool sits at the
 *    product or its client, never at All clients;
 * 3. a cell is named, and a count across it given only where it serves the
 *    reader's client alone;
 * 4. a ref on a product the reader can't see is only counted (AFK-1131),
 *    taken from the todos' needs, never from a stored line;
 * 5. a cell serves the reader's client alone where the clients it serves,
 *    as `clientsServedBy` decides them at each call (every client for the
 *    local cell), are that client alone; only then are its own figures
 *    given, from its own report;
 * 6. no other product's queue, and no reading of the whole queue's holds.
 *
 * afk's own sessions (`platform`) read everything uncut.
 */

type Orders = { byProduct: ReadonlyMap<string, ProductOrder>; needs: ReadonlyMap<string, ListedTodo[]>; todos: ReadonlyMap<string, ListedTodo> };

/** What one call reads, each once: the real reads, or a queue built in a test. */
export interface QueueWorld {
  /** The shared reading `/api/status` keeps after each sweep tick (`currentQueueStatus`). */
  status(): Promise<QueueStatus>;
  /** The one pool read, shared with the parked Dos' admission. */
  pools: Promise<PoolWorld>;
  killSwitch(): Promise<KillSwitchAct | null>;
  /** The product's latest `sweep_holds` row. */
  sweepHold(productId: string): Promise<SweepHold | null>;
  /** Every product's order, as `sharedOrders` keeps it per nudge. */
  orders(): Promise<Orders>;
  /** The cell that serves the product, as capacity's `cellsOfProducts` decides it: the local cell off a hub. */
  cell(product: { id: string; clientId: string }): Promise<HeldCell | null>;
  /** The clients a cell serves, as `clientsServedBy` decides them: every client for the local cell (rule 5). */
  served(cell: HeldCell): Promise<string[]>;
  /** Activity's parked Dos whose wait is over, and those an open need holds (`restsOver`). */
  rests(): Promise<{ held: ReadonlyMap<string, string[]>; rows: DueRest[] }>;
  /** Where a parked Do stands, from one admission over `pools` (`queuedStands`). */
  stand(todo: DueRest): Promise<QueuedStand>;
  /** Each open incident's stamp: the kind and since of why the sweep passed it over. */
  incidentWaits(ids: string[]): Promise<Map<string, { kind: string; since: string }>>;
  /** A cell's own report, where it has one. */
  report(cellId: string): CellSessionReport | null;
  /** The sessions placed on it that aren't a Do's or a Verify's (`placedBeside`). */
  beside(cellId: string): string[];
  /** A live session's status and since, and whether afk may end it for room now (`endsForRoom`). */
  live(sessionId: string): { status: string; since: number; mayEndForRoom(): Promise<boolean> } | null;
  /** Each session's name and the client it is on. */
  sessions(ids: string[]): Promise<Map<string, { name: string; clientId: string | null }>>;
}

/** One session in the room picture. */
export interface RoomSession {
  session: string;
  job: string;
  memoryBytes: number;
  since: string | null;
}

/** The room picture of the cell that serves the product: the reader's client's sessions there, and the cell's own figures only by rule 5. */
export interface QueueRoom {
  cell: string;
  /** Whether the cell has reported its sessions (a hosted cell under Kubernetes placement). */
  reported: boolean;
  placed: (RoomSession & { state: "working" | "idle"; endsForRoom: boolean })[];
  waiting: RoomSession[];
  /** The cell's own figures, only where it serves the reader's client alone. */
  figures?: { memoryBytes: number; reserveBytes: number; askedBytes: number; sessions: number; waiting: number };
}

/** What `read_queue` answers for one product. */
export interface QueueAnswer {
  product: string;
  sweep: QueueHold | null;
  queued: number;
  live: number;
  stalled: number;
  runOutAt: string | null;
  next: { ref: string | null; hold: QueueHold | null } | null;
  since: { kind: string; at: string } | null;
  outside: (QueueHold & { ref: string })[];
  parked: (QueueHold & { ref: string })[];
  incidents: (QueueHold & { ref: string })[];
  room: QueueRoom | null;
}

/** What one call has read, and the cut it reads through. */
interface Read {
  world: QueueWorld;
  productId: string;
  reader: QueueReader;
  now: number;
  qp: QueueProduct | null;
  cell: HeldCell | null;
  cut: HoldCut;
  order: ProductOrder | undefined;
  orders: Orders;
  outside: OutsideContext;
}

/** The kinds of a `sweep_holds` row that hold the whole sweep, not the product's head. */
const SWEEP_KINDS = new Set(["kill-switch", "sweep-failed", "adoption"]);

/** The kill switch, or the sweep's own hold from the product's row: kind and since only. */
function sweepOf(kill: KillSwitchAct | null, row: SweepHold | null): QueueHold | null {
  if (kill) return { kind: "kill-switch", line: KIND_WORDS["kill-switch"], since: kill.at };
  const kind = row?.hold ?? null;
  return kind && SWEEP_KINDS.has(kind) ? { kind, line: KIND_WORDS[kind], since: row!.at } : null;
}

/** The next todo the sweep would start, and the first hold it meets. */
function nextOf(r: Read, killSwitch: boolean): QueueAnswer["next"] {
  if (!r.qp) return null;
  const hold = nextHold(r.qp, r.cell, killSwitch);
  if (!r.qp.next && !hold) return null;
  return { ref: r.qp.next?.ref ?? null, hold: hold ? { kind: hold.kind, line: holdWords(hold, r.cut) } : null };
}

const needsOf = (r: Read, id: string) => r.orders.needs.get(id) ?? [];

/** The todos in the product's order the sweep can't start yet, each with why. */
function outsideOf(r: Read): QueueAnswer["outside"] {
  const todos = [...(r.order?.inOrder ?? [])].flatMap((id) => r.orders.todos.get(id) ?? []);
  return todos
    .filter((t) => t.onActivityAt === null && t.incidentAt === null)
    .flatMap((t) => {
      const why = outsideWhy(t, needsOf(r, t.id), r.outside);
      return why ? [{ ref: t.ref, ...why }] : [];
    });
}

/** The product's parked Dos waiting to come back, each with the hold its revive meets, and since when it has waited. */
async function parkedOf(r: Read, rests: Awaited<ReturnType<QueueWorld["rests"]>>): Promise<QueueAnswer["parked"]> {
  const mine = rests.rows.filter((t) => t.productId === r.productId);
  return await Promise.all(
    mine.map(async (t) => {
      const since = t.waitMetAt ?? t.restAt;
      if (rests.held.has(t.id)) return { ref: t.ref, kind: "needs", line: `it needs ${refsSeen(needsOf(r, t.id), r.reader)} done first`, since };
      return { ref: t.ref, ...standWords(await r.world.stand(t), r.cut), since };
    }),
  );
}

/** The product's open incidents off Activity, each by its stamp's kind and since, worded as `outside` words its standing, else by its kind alone. */
async function incidentsOf(r: Read): Promise<QueueAnswer["incidents"]> {
  const marked = (r.order?.incidents ?? []).filter((t) => t.onActivityAt === null);
  if (marked.length === 0) return [];
  const stamps = await r.world.incidentWaits(marked.map((t) => t.id));
  return marked.flatMap((t) => {
    const stamp = stamps.get(t.id);
    if (!stamp) return [];
    const own = outsideWhy(t, needsOf(r, t.id), r.outside);
    return [{ ref: t.ref, kind: stamp.kind, line: own?.kind === stamp.kind ? own.line : (KIND_WORDS[stamp.kind] ?? stamp.kind), since: stamp.since }];
  });
}

/** The cell's own figures, from its own report: only where it serves the reader's client alone. */
function figuresOf(report: CellSessionReport): QueueRoom["figures"] {
  const running = report.sandboxes.filter((x) => x.mode === "Running");
  return {
    memoryBytes: report.budget.memoryBytes,
    reserveBytes: report.budget.reserveBytes,
    askedBytes: running.reduce((n, x) => n + x.memoryBytes, 0),
    sessions: running.length,
    waiting: running.filter((x) => x.waiting === "room").length,
  };
}

type Sandbox = CellSessionReport["sandboxes"][number];

/** One of the reader's client's sessions placed on the cell: working or idle, and whether afk may end it for room. */
async function placedOf(r: Read, x: Sandbox, beside: Set<string>, name: string): Promise<QueueRoom["placed"][number]> {
  const live = r.world.live(x.session);
  const idle = live?.status === "idle";
  const ends = idle && beside.has(x.session) ? await live!.mayEndForRoom() : false;
  return { session: name, job: x.job, memoryBytes: x.memoryBytes, since: live ? new Date(live.since).toISOString() : null, state: idle ? "idle" : "working", endsForRoom: ends };
}

/** The room picture: the reader's client's sessions on the cell, placed and waiting for room. */
async function roomOf(r: Read, cell: HeldCell): Promise<QueueRoom> {
  const { id: cellId, name } = cell;
  const report = r.world.report(cellId);
  if (!report) return { cell: name, reported: false, placed: [], waiting: [] };
  const sessions = await r.world.sessions(report.sandboxes.map((x) => x.session));
  const mine = report.sandboxes.filter((x) => r.reader.platform || sessions.get(x.session)?.clientId === r.reader.clientId);
  const beside = new Set(r.world.beside(cellId));
  const nameOf = (id: string) => sessions.get(id)?.name ?? id;
  const placed = await Promise.all(mine.filter((x) => x.mode === "Running" && !!x.node && !x.waiting).map((x) => placedOf(r, x, beside, nameOf(x.session))));
  const waiting = mine.filter((x) => x.waiting === "room").map((x) => {
    const live = r.world.live(x.session);
    return { session: nameOf(x.session), job: x.job, memoryBytes: x.memoryBytes, since: live ? new Date(live.since).toISOString() : null };
  });
  return { cell: name, reported: true, placed, waiting, ...(r.cut.cellAlone ? { figures: figuresOf(report) } : {}) };
}

/** Whether the cell serves the reader's client alone (rule 5): the clients `clientsServedBy` gives it, read at each call, are that one. */
async function servesAlone(world: QueueWorld, cell: HeldCell | null, reader: QueueReader): Promise<boolean> {
  if (reader.platform) return true;
  const served = cell ? await world.served(cell) : [];
  return served.length > 0 && served.every((id) => id === reader.clientId);
}

/** The cut's rules as they hold for this reader on this product (rules 2 and 5). */
function cutOf(pools: PoolWorld, productId: string, alone: boolean, reader: QueueReader): HoldCut {
  const poolNamed = reader.platform || pools.poolOf({ kind: "product", id: productId }).from.kind !== "all";
  return { platform: reader.platform, poolNamed, cellAlone: alone, accountLine: accountLine(pools, productId, reader.platform) };
}

/** Whether the reader may read the product a delivery's carrier, by its ref, is on. */
function carrierSight(orders: Orders, reader: QueueReader): (ref: string) => boolean {
  const carriers = new Map([...orders.todos.values()].map((t) => [t.ref, t.productId]));
  return (ref) => {
    const on = carriers.get(ref);
    return on !== undefined && sees(reader, on);
  };
}

/** The product's own counts, from its `QueueProduct`. */
function countsOf(qp: QueueProduct | null): Pick<QueueAnswer, "queued" | "live" | "stalled" | "runOutAt"> {
  return qp ? { queued: qp.queued, live: qp.live, stalled: qp.stalled, runOutAt: qp.runOutAt } : { queued: 0, live: 0, stalled: 0, runOutAt: null };
}

/** What a call has read, gathered with the cut it reads through. */
function readOf(world: QueueWorld, product: { id: string; clientId: string }, reader: QueueReader, got: { now: number; status: QueueStatus; pools: PoolWorld; orders: Orders; cell: HeldCell | null; alone: boolean }): Read {
  const { now, cell } = got;
  const order = got.orders.byProduct.get(product.id);
  return {
    world, productId: product.id, reader, now, order, orders: got.orders, cell,
    cut: cutOf(got.pools, product.id, got.alone, reader),
    qp: got.status.products.find((p) => p.productId === product.id) ?? null,
    outside: { reader, carrierSeen: carrierSight(got.orders, reader), unchecked: order?.unchecked ?? new Set(), now },
  };
}

/** Read one product's queue for a reader, each field through the cut. `product` is the product the reader may read. */
export async function readQueue(world: QueueWorld, product: { id: string; name: string; clientId: string }, reader: QueueReader, now = Date.now()): Promise<QueueAnswer> {
  const [status, pools, kill, row, orders, cell, rests] = await Promise.all([world.status(), world.pools, world.killSwitch(), world.sweepHold(product.id), world.orders(), world.cell(product), world.rests()]);
  const r = readOf(world, product, reader, { now, status, pools, orders, cell, alone: await servesAlone(world, cell, reader) });
  return {
    product: product.name,
    sweep: sweepOf(kill, row),
    ...countsOf(r.qp),
    next: nextOf(r, kill !== null),
    since: row?.hold ? { kind: row.hold, at: row.at } : null,
    outside: outsideOf(r),
    parked: await parkedOf(r, rests),
    incidents: await incidentsOf(r),
    room: r.cell ? await roomOf(r, r.cell) : null,
  };
}

/** The answer kept to what names one todo, or null where nothing does. */
export function forTodo(answer: QueueAnswer, ref: string): Partial<QueueAnswer> | null {
  const out: Partial<QueueAnswer> = { product: answer.product, sweep: answer.sweep, since: answer.since };
  if (answer.next?.ref === ref) out.next = answer.next;
  for (const key of ["outside", "parked", "incidents"] as const) {
    const named = answer[key].filter((x) => x.ref === ref);
    if (named.length > 0) out[key] = named;
  }
  return Object.keys(out).length > 3 ? out : null;
}
