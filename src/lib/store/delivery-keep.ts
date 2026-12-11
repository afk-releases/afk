import { AsyncLocalStorage } from "node:async_hooks";
import { currentRecorder, noteTables, type Generations } from "./reads";

/**
 * The delivery rows one promote sweep tick has read to pick what is due
 * (AFK-13771). Its first profiled tick on the hub read 8.4 MB of
 * `SELECT * FROM deliveries` rows, the product's evaluated deliveries 18
 * times over: the proposals due, the promotions due, the restaging and the
 * prepare each ask the store again for what another has just read. Inside
 * `inDeliveryKeep`, the deliveries store answers a list it has already read
 * by the same statement and arguments from the rows it holds, while nothing
 * this process has heard of has written to deliveries since that read
 * began; a read inside a transaction always goes to the database. A write
 * by another server reaches the keep only once its NOTIFY is heard, so the
 * sweep enters the keep only for the reads that pick candidates, and the
 * checks made just before an act (a hold, a delivery running, the
 * evaluation and the confirming call) read the store afresh. Each answer is
 * made afresh from the rows, so no caller shares an object another caller
 * holds. On `globalThis`, as `aside` is, since Next loads this module once
 * per bundle.
 */
export interface KeptRows<R> {
  /** `generations.everything` when the read began. */
  all: number;
  /** The deliveries table's generation when the read began. */
  seen: number;
  rows: Promise<R[]>;
}

/** One tick's kept rows, by statement and arguments. */
export type DeliveryKeep = Map<string, KeptRows<unknown>>;

const g = globalThis as unknown as { __afkDeliveryKeepV1?: AsyncLocalStorage<DeliveryKeep> };
const scope = (g.__afkDeliveryKeepV1 ??= new AsyncLocalStorage<DeliveryKeep>());

/** Run `fn` with the delivery lists it reads answered from `keep`, and kept there. */
export function inDeliveryKeep<T>(keep: DeliveryKeep, fn: () => Promise<T>): Promise<T> {
  return scope.run(keep, fn);
}

/** Whether rows read when `kept` began still stand: nothing heard of has written to deliveries since, nor everything. */
function stands(kept: KeptRows<unknown>, generations: Generations): boolean {
  return kept.all === generations.everything && kept.seen === generations.of("deliveries");
}

/**
 * `read()`'s rows, from the keep where the caller runs inside one and it
 * holds rows of `key` read since the last write to deliveries; otherwise
 * read, and kept where a keep runs. A read that fails is dropped from the
 * keep.
 */
export async function keptRows<R>(generations: Generations, key: string, read: () => Promise<R[]>): Promise<R[]> {
  const kept = scope.getStore() as Map<string, KeptRows<R>> | undefined;
  if (!kept) return await read();
  const hit = kept.get(key);
  if (hit && stands(hit, generations)) {
    // A hit sends no statement, so a recorded computation is told what it read, as `db.cached` tells it.
    noteTables(currentRecorder(), generations, ["deliveries"], [hit.seen]);
    return await hit.rows;
  }
  const entry: KeptRows<R> = { all: generations.everything, seen: generations.of("deliveries"), rows: read() };
  kept.set(key, entry);
  try {
    return await entry.rows;
  } catch (e) {
    if (kept.get(key) === entry) kept.delete(key);
    throw e;
  }
}
