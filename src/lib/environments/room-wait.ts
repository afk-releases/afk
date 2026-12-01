import type { Todo, TodoWait } from "../domain/todos";
import { getCell } from "../store/bound/cells";
import { getProduct, listOpenOnActivity } from "../store/bound/products";
import { cellBudgetRoom } from "./cell-budget";
import { placeOfClientNow } from "./place";
import { poolFitsNow } from "./pool-room";
import { keepParked, metPlace, placeOf, sweepAheadOf } from "./room-line";

/**
 * A Do parked on its turn for room in its cell (AFK-5080): `wait_for({ room })`
 * once `pinned_copy` or `own_environment` has refused it for room, keeping
 * the place in the cell's line it held then (`room-line.ts`). Each minute the
 * park sweep keeps every parked holder's place and meets a wait once the room
 * free fits its need and every need ahead of it that hasn't gone
 * (`sweepAheadOf`, AFK-11645), in disks and, where its cell judges so, by
 * request (AFK-8179); its revival has the line's
 * `KEEP_PLACE_MS` to call again in, at the place it held, which gives way
 * to a call behind it until it does (AFK-10768).
 */

type RoomWait = Extract<TodoWait, { kind: "room" }>;

/** How the room wait reaches the store and the cell: swapped in a test. */
export interface RoomWaitReach {
  parked: () => Promise<Todo[]>;
  cellOf: (todo: Todo) => Promise<string | null>;
  /** Whether the room now fits the wait's need and what waits ahead of it; null where it can't be judged. */
  fits: (cellId: string, todo: Todo, wait: RoomWait, ahead: ReturnType<typeof sweepAheadOf>) => Promise<boolean | null>;
}

async function cellOfProduct(productId: string): Promise<string | null> {
  const product = await getProduct(productId);
  if (!product) return null;
  const place = await placeOfClientNow(product.clientId);
  return place.kind === "cell" ? place.cellId : null;
}

const realReach: RoomWaitReach = {
  parked: async () => await listOpenOnActivity(),
  cellOf: async (todo) => await cellOfProduct(todo.productId),
  fits: async (cellId, todo, wait, ahead) => {
    const { reportedHere } = await import("../cells/sessions");
    if (reportedHere(cellId)) {
      const product = await getProduct(todo.productId);
      return product ? await poolFitsNow(cellId, product, wait.need, wait.local ?? null, ahead) : null;
    }
    return (await cellBudgetRoom(cellId, (await getCell(cellId))?.sessionBudget ?? 0)).free >= wait.need + ahead.need;
  },
};

/**
 * The room wait a Do writes: the place its session holds in its product's
 * cell's line. Throws, for `wait_for` to say, where it holds none.
 */
export async function roomWaitFor(productId: string, sessionId: string, now: number = Date.now()): Promise<RoomWait> {
  const cellId = await cellOfProduct(productId);
  const holder = `session:${sessionId}`;
  const place = cellId ? placeOf(cellId, holder, now) : null;
  if (!cellId || !place) throw new Error("you hold no place in a line for room: wait_for room only once pinned_copy or own_environment has refused you for room in its cell, within 30 minutes of that");
  return { kind: "room", cellId, holder, since: new Date(place.since).toISOString(), need: place.need, ...(place.local ? { local: place.local } : {}) };
}

/**
 * Whether a parked Do's turn for room has come: every parked holder in its
 * cell kept in the line, then the room free fitting its need and every need
 * ahead of it but those gone (`sweepAheadOf`). `now` is the `now` of the
 * park sweep's tick, which every wait judged in that tick shares
 * (AFK-11645). Its product's environments moved out of that cell meets it
 * too, since that line is no longer its.
 */
export async function roomWaitMet(wait: RoomWait, todo: Todo, reach: RoomWaitReach = realReach, now: number = Date.now()): Promise<boolean> {
  if ((await reach.cellOf(todo)) !== wait.cellId) return true;
  const parked = (await reach.parked()).flatMap((t) => {
    const w = t.waitOn;
    return w?.kind === "room" && !t.waitMetAt && w.cellId === wait.cellId ? [{ who: w.holder, need: w.need, local: w.local, since: Date.parse(w.since) }] : [];
  });
  keepParked(wait.cellId, [...parked, { who: wait.holder, need: wait.need, local: wait.local, since: Date.parse(wait.since) }], now);
  const fits = await reach.fits(wait.cellId, todo, wait, sweepAheadOf(wait.cellId, wait.holder, now));
  const met = fits === null || fits;
  if (met) metPlace(wait.cellId, wait.holder, now);
  return met;
}
