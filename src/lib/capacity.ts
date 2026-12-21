import { hostname } from "node:os";
import { allClients, cellShares, clientsOfCell, clientsWithCells, ensureLocalCell, everyCellShare, getCell, getLocalCell, listCells, setCellBudget, setCellPause, setCellShare } from "./store/bound/cells";
import { getClient, listClients } from "./store/bound/clients";
import { getProduct, getTodo, listDueRests, productsByIds, retellRests, todosByIds } from "./store/bound/products";
import { deleteSetting, getSetting } from "./store/bound/settings";
import { onHub } from "./hub";
import { nudge } from "./live";
import { DEFAULT_WEIGHT, MAX_WEIGHT } from "./cell-share";
import { PAUSE_STRENGTHS, type Cell, type CellClient, type CellShareRow, type PauseStrength } from "./cells/types";
import { BY_PLATFORM } from "./domain/todos";
import { log } from "./log";

/**
 * Cells as capacity (AFK-1188, P8 of AFK-1179's plan): where the line's Do
 * sessions have room, and who gets it.
 *
 * - **The machine afk runs on is a cell** off a hub: the local cell, made at
 *   first read and serving every client. Its ceiling is a count of live Do
 *   sessions, which was the global `do_session_cap` until this moved it
 *   there. A hosted cell's room is its agent's memory budget, which
 *   `cells/sessions.ts` admits against (until the cutover, AFK-815), so it
 *   has no count of its own here.
 * - **A cell can be paused** at three strengths (`PauseStrength`), raised
 *   while it holds, never lowered; Resume clears it, and the ceiling, never
 *   touched by a pause, is what it was.
 * - **Shares** split a full cell's Dos between the clients it serves: a free
 *   slot goes to the client with work to start whose live Dos over its
 *   weight, counting the start, is lowest (`pickByShare`). A share a client isn't using is lent,
 *   since a client with nothing to start is never picked, and nothing
 *   running is stopped to even things out.
 *
 * AFK-1062's kill switch stays apart from all of this: a pause is the line's
 * own capacity, never the installation's emergency stop.
 */

/** The local cell's id: one per installation, and never on a hub. */
export const LOCAL_CELL_ID = "local";

/** The setting the global Do cap was kept in, read once to seed the local cell's ceiling. */
const LEGACY_CAP_KEY = "do_session_cap";

/**
 * Zero (AFK-254): a store that has never been told a ceiling — a fresh dev
 * server's — starts nothing, so placing a todo there never spawns a real Do.
 */
export const DEFAULT_CEILING = 0;

export { DEFAULT_WEIGHT, MAX_WEIGHT, pickByShare, shareQueue } from "./cell-share";

/** The machine's name as people say it: its host name, without its domain. */
function machineName(): string {
  return hostname().split(".")[0] || "This Mac";
}

/**
 * The local cell, made the first time anything asks: its ceiling seeded from
 * the global cap it replaces, which is then forgotten. Null on a hub, which
 * has none.
 */
export async function localCell(): Promise<Cell | null> {
  if (onHub()) return null;
  const held = await getLocalCell();
  if (held) return held;
  const legacy = Number.parseInt((await getSetting(LEGACY_CAP_KEY)) ?? "", 10);
  const cell = await ensureLocalCell(machineName(), Number.isFinite(legacy) ? Math.max(0, legacy) : DEFAULT_CEILING);
  await deleteSetting(LEGACY_CAP_KEY);
  return cell;
}

/** The cell a product's Do runs in: the local cell off a hub, its client's cell on one; null where it has none. */
export async function cellOfProduct(productId: string): Promise<Cell | null> {
  if (!onHub()) return await localCell();
  const product = await getProduct(productId);
  const client = product ? await getClient(product.clientId) : null;
  return client?.cellId ? await getCell(client.cellId) : null;
}

/**
 * Each of these products' cells, as `cellOfProduct` says it, in reads that
 * don't grow with the products (AFK-1814): the local cell once off a hub,
 * and on one every client and every cell once. Given the products still
 * being read, it reads the cells beside them (AFK-7740), and off a hub the
 * local cell whether or not there are any.
 */
export async function cellsOfProducts(
  products: readonly { id: string; clientId: string }[] | Promise<readonly { id: string; clientId: string }[]>,
): Promise<Map<string, Cell | null>> {
  if (!onHub()) {
    const [listed, cell] =
      products instanceof Promise ? await Promise.all([products, localCell()]) : [products, products.length > 0 ? await localCell() : null];
    return new Map(listed.map((p) => [p.id, cell]));
  }
  const [listed, clients, cells] = await Promise.all([products, listClients(), listCells()]);
  const cellOfClient = new Map(clients.map((c) => [c.id, c.cellId ?? null]));
  const byId = new Map(cells.map((c) => [c.id, c]));
  return new Map(listed.map((p) => [p.id, byId.get(cellOfClient.get(p.clientId) ?? "") ?? null]));
}

/** The cell a todo's Do runs in. */
export async function cellOfTodo(todoId: string): Promise<Cell | null> {
  const todo = await getTodo(todoId);
  return todo ? await cellOfProduct(todo.productId) : null;
}

/** The clients a cell serves: every client for the local cell, its assigned ones for a hosted cell. */
export async function clientsServedBy(cell: Pick<Cell, "id" | "kind">): Promise<CellClient[]> {
  return cell.kind === "local" ? await allClients() : await clientsOfCell(cell.id);
}

/**
 * How many Do sessions a cell admits at once, where it is a count: the local
 * cell's ceiling. Null for a hosted cell, whose room is its memory budget.
 */
export function ceilingOf(cell: Cell): number | null {
  return cell.kind === "local" ? cell.sessionBudget : null;
}

/** Set the local cell's ceiling. Refuses anything but a whole number of at least zero, or a hosted cell. */
export async function setCellCeiling(cellId: string, ceiling: number): Promise<number> {
  if (!Number.isInteger(ceiling) || ceiling < 0) throw new Error("the ceiling is a whole number of at least 0");
  const cell = cellId === LOCAL_CELL_ID ? await localCell() : await getCell(cellId);
  if (!cell) throw new Error("no such cell");
  if (cell.kind !== "local") throw new Error(`${cell.name}'s room is its memory budget, which its chart sets`);
  await setCellBudget(cell.id, ceiling);
  nudge();
  return ceiling;
}

/** Set the local cell's ceiling, making it where there is none: tests' and seeds' one call. */
export async function setLocalCeiling(ceiling: number): Promise<number> {
  await localCell();
  return await setCellCeiling(LOCAL_CELL_ID, ceiling);
}

/** The local cell's ceiling: 0 on a hub, which has none. */
export async function localCeiling(): Promise<number> {
  return (await localCell())?.sessionBudget ?? 0;
}

/** Whether `next` is stronger than `held`: a pause only ever rises while it holds. */
export function stronger(next: PauseStrength, held: PauseStrength | null): boolean {
  return held === null || PAUSE_STRENGTHS.indexOf(next) > PAUSE_STRENGTHS.indexOf(held);
}

/**
 * What a pause does to the Dos already running, by strength: nothing at
 * `todos`; at `turn` each is told to push its branch and rests when its turn
 * ends; at `now` each turn is interrupted and the Do rests where it is. The
 * session manager's, handed in so this module stays below it.
 */
export interface PauseActs {
  /** The live Do sessions in this cell that hold a slot, by session id. */
  liveDosIn: (cell: Cell) => Promise<string[]>;
  restAfterTurn: (sessionId: string, cellName: string) => Promise<void>;
  restNow: (sessionId: string, cellName: string) => Promise<void>;
}

async function managerActs(): Promise<PauseActs> {
  const { liveSessions } = await import("./live-sessions");
  const { liveTodoSessions, slotDos } = await import("./ready");
  return {
    liveDosIn: async (cell) => {
      const dos = slotDos(await liveTodoSessions(liveSessions.listLive()));
      const ids: string[] = [];
      for (const d of dos) if ((await cellOfTodo(d.todoId))?.id === cell.id) ids.push(d.sessionId);
      return ids;
    },
    restAfterTurn: async (id, name) => await liveSessions.get(id)?.restForPause(name, false),
    restNow: async (id, name) => await liveSessions.get(id)?.restForPause(name, true),
  };
}

/**
 * Pause a cell, or raise a pause that holds. Refuses a strength no stronger
 * than the one holding. What it does to the Dos running is `PauseActs`'.
 */
export async function pauseCell(
  cellId: string,
  strength: PauseStrength,
  by: string | null,
  acts?: PauseActs,
): Promise<Cell> {
  const cell = cellId === LOCAL_CELL_ID ? await localCell() : await getCell(cellId);
  if (!cell) throw new Error("no such cell");
  if (!PAUSE_STRENGTHS.includes(strength)) throw new Error(`a pause is one of ${PAUSE_STRENGTHS.join(", ")}`);
  if (!stronger(strength, cell.pause?.strength ?? null)) {
    throw new Error(`${cell.name} is already paused ${pauseWords(cell.pause!.strength)}`);
  }
  await setCellPause(cell.id, strength, by);
  await retellPausedRests(cell, strength);
  nudge();
  if (strength !== "todos") {
    const a = acts ?? (await managerActs());
    for (const id of await a.liveDosIn(cell)) {
      try {
        if (strength === "now") await a.restNow(id, cell.name);
        else await a.restAfterTurn(id, cell.name);
      } catch (e) {
        log.error("capacity", `pausing ${cell.name} could not rest session ${id}`, e);
      }
    }
  }
  return (await getCell(cell.id))!;
}

/**
 * Resume a cell: its ceiling is what it was, since a pause never changed it,
 * and the Dos it rested are due now, so the sweep revives them first. Until
 * it does, which waits for room, their line says the cell has resumed
 * (AFK-14619), rather than that it is paused.
 */
export async function resumeCell(cellId: string): Promise<Cell> {
  const cell = cellId === LOCAL_CELL_ID ? await localCell() : await getCell(cellId);
  if (!cell) throw new Error("no such cell");
  await setCellPause(cell.id, null, null);
  await retellResumedRests(cell);
  nudge();
  return (await getCell(cell.id))!;
}

/** How a pause's strength is said: "after the current turn". */
export function pauseWords(strength: PauseStrength): string {
  return strength === "todos" ? "after running todos finish" : strength === "turn" ? "after the current turn" : "now";
}

/**
 * Whether a role's own scheduled wake on this product waits (AFK-1188): its
 * cell is paused after the current turn or now. A wake on an event — an
 * answer, an ask, a landing — is never held, nor is anything at `todos`.
 */
export async function scheduledWakesHeld(productId: string): Promise<boolean> {
  const strength = (await cellOfProduct(productId))?.pause?.strength;
  return strength === "turn" || strength === "now";
}

/**
 * Each client's weight in a cell, by client id, for every client it serves.
 * `every` is every client, where the caller has read them already
 * (AFK-2177): the local cell serves them all, so they aren't read again.
 */
export async function weightsOf(cell: Cell, every?: readonly { id: string }[]): Promise<Map<string, number>> {
  const [shares, served] = await Promise.all([
    cellShares(cell.id),
    cell.kind === "local" && every ? every : clientsServedBy(cell),
  ]);
  const set = new Map(shares.map((s) => [s.clientId, s.weight]));
  return new Map(served.map((c) => [c.id, set.get(c.id) ?? DEFAULT_WEIGHT]));
}

/** Set a client's weight in a cell: a whole number from 0 to `MAX_WEIGHT`. */
export async function setClientWeight(cellId: string, clientId: string, weight: number): Promise<void> {
  if (!Number.isInteger(weight) || weight < 0 || weight > MAX_WEIGHT) {
    throw new Error(`a weight is a whole number from 0 to ${MAX_WEIGHT}`);
  }
  const cell = cellId === LOCAL_CELL_ID ? await localCell() : await getCell(cellId);
  if (!cell) throw new Error("no such cell");
  if (!(await clientsServedBy(cell)).some((c) => c.id === clientId)) {
    throw new Error(`${cell.name} doesn't serve that client`);
  }
  await setCellShare(cell.id, clientId, weight);
  nudge();
}

/** The line a Do's rest carries while its cell is paused. */
export function pausedRestLine(cellName: string): string {
  return `${cellName} is paused`;
}

/** The line a Do rested by a pause carries once its cell resumes, until it is revived (AFK-14619). */
export function resumedRestLine(cellName: string): string {
  return `${cellName} has resumed. It's revived when there's room.`;
}

/**
 * The cell's paused rests say it has resumed (AFK-14619), where no pause
 * that holds revives stands by the time the store reads it.
 */
export async function retellResumedRests(cell: Pick<Cell, "id" | "name">): Promise<void> {
  await retellRests(BY_PLATFORM, [pausedRestLine(cell.name)], resumedRestLine(cell.name), { cell: cell.id, held: false }).catch((e: unknown) =>
    log.error("capacity", `${cell.name} could not tell its paused rests it has resumed`, e),
  );
}

/**
 * Rests a resume retold say the pause again where it holds them again, at
 * `turn` or `now` (AFK-14619), and the store still reads that pause.
 */
async function retellPausedRests(cell: Pick<Cell, "id" | "name">, strength: PauseStrength): Promise<void> {
  if (strength === "todos") return;
  await retellRests(BY_PLATFORM, [resumedRestLine(cell.name)], pausedRestLine(cell.name), { cell: cell.id, held: true }).catch((e: unknown) =>
    log.error("capacity", `pausing ${cell.name} could not tell its resumed rests it is paused`, e),
  );
}

/** The queue as the ready sweep last read it, by product: what `cellRooms` counts as queued. */
export interface QueueReading {
  products: { productId: string; queued: number }[];
}

/** What Settings › Cells shows of a cell beyond its row: `cellRooms`' answer for each cell. */
export interface CellRoom {
  shares: CellShareRow[];
  running: string[];
  waiting: string[];
  rested: { ref: string; at: string }[];
  /** The clients it serves: every client for the local cell, its assigned ones, each with `since`, for a hosted cell. */
  clients: CellClient[];
}

/**
 * What Settings › Cells shows of each cell beyond its row (AFK-1188): each
 * client's weight, what holds its slots (AFK-2041), and those its pause
 * has rested. `queue` is the ready sweep's, handed in by the reader above
 * it (AFK-5214); without one, nothing counts as queued. `waitingIn` names,
 * under a cell's Kubernetes placement, the sessions whose pods wait for
 * room (AFK-6586): their Dos are `waiting`, never `running`. `clients` is
 * `clientsWithCells`, where the caller has read it already.
 *
 * Every cell's room comes from the same few reads, whatever the live Dos
 * and however many cells (AFK-2467): the slot holders, their todos and
 * products once each, every client with its cell and every cell's weights
 * once, and the due rests once where a cell is paused.
 */
export async function cellRooms(
  cells: readonly Cell[],
  opts: {
    queue?: QueueReading | null;
    waitingIn?: (cellId: string) => ReadonlySet<string> | null;
    clients?: readonly (CellClient & { cellId: string | null })[];
  } = {},
): Promise<Map<string, CellRoom>> {
  const rooms = new Map<string, CellRoom>();
  if (cells.length === 0) return rooms;
  const { liveSessions } = await import("./live-sessions");
  const { slotHolders } = await import("./slots");
  const hub = onHub();
  const paused = cells.some((c) => c.pause);
  // Everything holding a slot (AFK-2041), as the Working menu reads it:
  // only the local cell has slots for a Verify or a landing to hold.
  const [holders, clients, weights, due] = await Promise.all([
    slotHolders(liveSessions.listLive()),
    (async () => opts.clients ?? (await clientsWithCells()))(),
    everyCellShare(),
    paused ? listDueRests(new Date().toISOString()) : [],
  ]);
  const slotted = [...holders.dos, ...(hub ? [] : holders.verifies)];
  const todos = await todosByIds(slotted.map((h) => h.todoId));
  const held = [
    ...slotted.flatMap((h) => {
      const todo = todos.get(h.todoId);
      return todo ? [{ ref: todo.ref, productId: todo.productId, sessionId: h.sessionId as string | null }] : [];
    }),
    ...holders.landings.map((l) => ({ ref: l.ref, productId: l.productId, sessionId: null as string | null })),
  ];
  const queuedProducts = (opts.queue?.products ?? []).filter((p) => p.queued > 0);
  const products = await productsByIds([...held.map((h) => h.productId), ...queuedProducts.map((p) => p.productId)]);
  const clientOf = (productId: string) => products.get(productId)?.clientId ?? "";
  // Off a hub every Do runs in the local cell; on one, in its client's cell.
  const cellOfClient = new Map(clients.map((c) => [c.id, c.cellId]));
  const cellOf = (productId: string) => (hub ? (products.has(productId) ? (cellOfClient.get(clientOf(productId)) ?? null) : null) : LOCAL_CELL_ID);
  const queued = new Map<string, number>();
  for (const p of queuedProducts) {
    const client = clientOf(p.productId);
    queued.set(client, (queued.get(client) ?? 0) + p.queued);
  }
  for (const cell of cells) {
    const waits = opts.waitingIn?.(cell.id) ?? null;
    const running: string[] = [];
    const waiting: string[] = [];
    const live = new Map<string, number>();
    for (const h of held) {
      if (cellOf(h.productId) !== cell.id) continue;
      (h.sessionId && waits?.has(h.sessionId) ? waiting : running).push(h.ref);
      const client = clientOf(h.productId);
      live.set(client, (live.get(client) ?? 0) + 1);
    }
    const served: CellClient[] =
      cell.kind === "local"
        ? clients.map((c) => ({ id: c.id, slug: c.slug, name: c.name }))
        : clients.filter((c) => c.cellId === cell.id).map(({ cellId: _, ...c }) => c);
    const set = new Map((weights.get(cell.id) ?? []).map((s) => [s.clientId, s.weight]));
    const shares = served.map((c) => ({
      clientId: c.id,
      name: c.name,
      slug: c.slug,
      weight: set.get(c.id) ?? DEFAULT_WEIGHT,
      live: live.get(c.id) ?? 0,
      queued: queued.get(c.id) ?? 0,
    }));
    const line = pausedRestLine(cell.name);
    const rested = cell.pause ? due.filter((t) => t.restWhy === line && t.restAt).map((t) => ({ ref: t.ref, at: t.restAt! })) : [];
    rooms.set(cell.id, { shares, running, waiting, rested, clients: served });
  }
  return rooms;
}
