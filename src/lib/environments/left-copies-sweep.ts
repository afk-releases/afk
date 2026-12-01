import type { ClockSpec } from "../clock";
import { askCell } from "../cells/ask";
import { listEnvironments } from "../store/bound/environments";
import { listProducts } from "../store/bound/products";
import type { Product } from "../domain/products";
import type { EnvRoomNamespace, EnvRoomResult } from "../cells/types";
import { nudge } from "../live";
import { log } from "../log";
import { COPY_MAX_AGE_MS } from "./copies";
import { placeOfClientNow } from "./place";
import { readEnvRoom } from "./pool-room";
import { isCopy, type EnvironmentName } from "./spec";

/**
 * A pinned copy's namespace left in its cell with no row (AFK-10922). Every
 * copy's end removes its namespace and then its row, and every clock that
 * ends one starts from the row, so a namespace whose row went without it
 * runs for nobody, holding room on the environments pool. One ended while
 * its install ran was one such (`takeDownEnded` in `deploy.ts` now catches
 * that case); a hub that restarted between the two could leave another.
 *
 * So a clock asks each cell its environment namespaces (`pool-room`, which
 * says when each was made), and takes down a copy's namespace with no row of
 * its name once it is older than `LEFT_AFTER_MS`: past the most any copy runs,
 * so no copy still deploying or held is ever judged, whatever a read of the
 * rows returned. A namespace from an agent that doesn't say its age is left,
 * as is one of a product the cell doesn't serve.
 */

/** How old a copy's namespace with no row must be before it goes: an hour past the most a copy runs (`COPY_MAX_AGE_MS`). */
export const LEFT_AFTER_MS = COPY_MAX_AGE_MS + 60 * 60_000;

/** How the clock reaches the cells and the rows: swapped in a test. */
export interface LeftReach {
  /** Each cell that serves a product, with the products it serves. */
  cells: () => Promise<Map<string, Product[]>>;
  room: (cellId: string) => Promise<EnvRoomResult>;
  rows: (productId: string) => Promise<{ name: string }[]>;
  takeDown: (product: Product, env: EnvironmentName) => Promise<unknown>;
}

const realReach: LeftReach = {
  cells: async () => {
    const out = new Map<string, Product[]>();
    for (const p of await listProducts("active")) {
      const place = await placeOfClientNow(p.clientId).catch(() => null);
      if (place?.kind === "cell") out.set(place.cellId, [...(out.get(place.cellId) ?? []), p]);
    }
    return out;
  },
  room: async (cellId) => readEnvRoom(await askCell(cellId, { action: "pool-room", args: {} }, 60_000)),
  rows: (id) => listEnvironments(id),
  takeDown: async (p, env) => (await import("./deploy")).takeDownEnvironment(p, env),
};

/** Whether a namespace is a copy's old enough to judge: past `LEFT_AFTER_MS`, by the age its agent gave. */
function oldCopy(ns: EnvRoomNamespace, now: number): boolean {
  if (!isCopy(ns.env) || !ns.createdAt) return false;
  return now - Date.parse(ns.createdAt) >= LEFT_AFTER_MS;
}

/** The cell's environment namespaces, or null where it couldn't say. */
async function roomOf(cellId: string, reach: LeftReach): Promise<EnvRoomResult | null> {
  try {
    return await reach.room(cellId);
  } catch (e) {
    log.warn("environments", `cell ${cellId}'s environment namespaces couldn't be read: ${(e as Error).message}`);
    return null;
  }
}

/** One cell's left copies taken down. How many. */
async function sweepCell(cellId: string, products: Product[], now: number, reach: LeftReach): Promise<number> {
  const room = await roomOf(cellId, reach);
  if (!room) return 0;
  // Each product's rows, read once a tick and only for a product with a namespace old enough to judge.
  const rowsOf = new Map<string, Promise<Set<string>>>();
  const names = (id: string) => rowsOf.get(id) ?? rowsOf.set(id, reach.rows(id).then((rows) => new Set(rows.map((r) => r.name)))).get(id)!;
  let n = 0;
  for (const ns of room.namespaces.filter((x) => oldCopy(x, now))) {
    const product = products.find((p) => p.slug === ns.product);
    if (!product) continue;
    try {
      if ((await names(product.id)).has(ns.env)) continue;
      await reach.takeDown(product, ns.env as EnvironmentName);
      log.info("environments", `${product.slug} ${ns.env} taken down: its namespace, made ${ns.createdAt}, was left in its cell with no row`);
      n++;
    } catch (e) {
      log.warn("environments", `${product.slug} ${ns.env} was left with no row but wasn't taken down: ${(e as Error).message}`);
    }
  }
  return n;
}

/** Every copy's namespace left with no row past `LEFT_AFTER_MS`, taken down. How many. */
export async function sweepLeftCopies(now: number = Date.now(), reach: LeftReach = realReach): Promise<number> {
  let n = 0;
  for (const [cellId, products] of await reach.cells()) n += await sweepCell(cellId, products, now, reach);
  if (n > 0) nudge();
  return n;
}

/** The left copies' clock: hourly, since what it finds is already a day old. */
export const leftCopiesClock: ClockSpec = {
  name: "left copies sweep",
  everyMs: 60 * 60_000,
  first: 10 * 60_000,
  tick: () => sweepLeftCopies(),
};
