import { log } from "./log";
import { outsideRequest } from "./request-note";

/**
 * Releases read before anyone opens it (AFK-13204). Its kept readings
 * (`releases-kept.ts`) are read only when a look asks for them, so the first
 * look at a product's Releases after a server starts finds none and waits
 * for them cold, seconds, where a reading kept, even expired, costs a look
 * `KEPT_WAIT_MS` at most. The warm-up's routes (`WARM_ROUTES`) read none of
 * them. So after each warm-up, a leader's and a standby's (`warm-up.ts`),
 * the server reads Releases and its versions once for each product with a
 * delivery target, one product at a time, outside any request:
 *
 * - **Off the gate:** nothing waits on it, neither the people the warm-up
 *   held nor a standby's readiness, and it never throws.
 * - **One product at a time,** each read to its end or `WARM_READ_MS`, so
 *   the reads overlap on the store only where one runs past that.
 * - **Once per process:** a leader whose standby pre-warm read them reads
 *   none again, since what it kept is still kept.
 */

/**
 * How long one product's readings are waited for before the next is read.
 * It keeps the read ahead's reads from overlapping on the store, and a
 * product whose read sticks from holding the rest back. The longest cold
 * Releases read the hub has logged is 2,740 ms (request afe9d7f2, 17:17
 * UTC on 9 Dec 2026), and the slowest first look before it 4,074 ms (4 Dec
 * 2026, AFK-13204's readings); 30 s is seven times that, room for a busy
 * store and git without lapsing in the ordinary run. Reaching it, the next
 * product's read starts beside the late one, which runs on and is kept
 * when it ends.
 */
export const WARM_READ_MS = 30_000;

export interface KeptWarmWorld {
  /** The products to read: each with a delivery target. */
  products(): Promise<string[]>;
  /** Read one product's kept readings, waiting up to `waitMs` for them. */
  read(productId: string, waitMs: number): Promise<void>;
  now(): number;
  log(line: string): void;
}

const g = globalThis as unknown as { __afkKeptWarmV1?: Promise<void> };

/** Read every product's Releases once in this process; a second call waits on the first. Never rejects. */
export function warmKeptOnce(world: KeptWarmWorld = platformKeptWarm): Promise<void> {
  g.__afkKeptWarmV1 ??= outsideRequest(() => warmKept(world));
  return g.__afkKeptWarmV1;
}

/** Start the read ahead, unawaited: what a warm-up's callers hand it (`warm-up.ts`). */
export function readReleasesAhead(): void {
  void warmKeptOnce();
}

/** Forget that this process warmed: for tests. */
export function forgetKeptWarm(): void {
  g.__afkKeptWarmV1 = undefined;
}

/** Read each product's kept readings in turn, and say what was read and how long it took. Never rejects. */
export async function warmKept(world: KeptWarmWorld): Promise<void> {
  const started = world.now();
  let ids: string[];
  try {
    ids = await world.products();
  } catch (e) {
    world.log(`reading Releases ahead failed: ${(e as Error).message}`);
    return;
  }
  const failed: string[] = [];
  for (const id of ids) {
    await world.read(id, WARM_READ_MS).catch((e: Error) => void failed.push(`${id} (${e.message})`));
  }
  const took = world.now() - started;
  world.log(failed.length === 0 ? `read Releases ahead for ${ids.length} products in ${took} ms` : `read Releases ahead for ${ids.length - failed.length} of ${ids.length} products in ${took} ms; not ${failed.join(", ")}`);
}

/** The board's own products, read from its store, and their kept Releases and versions. */
export const platformKeptWarm: KeptWarmWorld = {
  products: async () => {
    const { listAllDeliveryTargets } = await import("./store/bound/deliveries");
    return [...new Set((await listAllDeliveryTargets()).map((t) => t.productId))];
  },
  read: async (productId, waitMs) => {
    const [{ keptReleases }, { keptVersions }] = await Promise.all([import("./releases-read"), import("./versions-read")]);
    await keptReleases(productId, { coldWaitMs: waitMs });
    await keptVersions(productId, { coldWaitMs: waitMs });
  },
  now: () => Date.now(),
  log: (line) => log.info("warm-up", line),
};
