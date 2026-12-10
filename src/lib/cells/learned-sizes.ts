import { sessionUseReading } from "../store/bound/resource-use";
import type { SessionSize } from "./types";
import { log } from "../log";
import { CODEBASE_PASS_TITLES, PASS_ROLE } from "../domain/sessions";

/**
 * Sizes learned from each product's own sessions (AFK-2625, P3 of AFK-2518's
 * plan). afk can't know what products it will have, nor what their sessions
 * will need as each matures, so under a cell's Kubernetes placement a
 * session asks for what its product's recent sessions of its job held while
 * they ran together, and the reading moves with them, up or down.
 *
 * - **The reading** is the store's (`sessionUseReading`): over the last
 *   {@link LEARN}.lives runner lives ended in the last {@link LEARN}.days,
 *   the p95 of each 10-minute window's summed use over how many ran in it,
 *   for memory and for cores. A cell's `sessions.learnedPercentile` reads
 *   another (AFK-13695), so a cell whose node swaps rather than reserving
 *   for peaks sizes sessions at what they typically use.
 * - **Too few lives** (fewer than {@link LEARN}.fewest) and the job's
 *   default stands: today's fixed sizes, and nothing more.
 * - **An installation's `cells.productSizes`** is a floor the reading never
 *   goes below.
 *
 * It is made everywhere, and asked for only where a cell places by
 * Kubernetes: on `admission` a session asks today's sizes, request equal to
 * limit, as before.
 */

export const LEARN = {
  lives: 50,
  days: 14,
  windowS: 600,
  fewest: 10,
  cacheMs: 5 * 60_000,
  /** The percentile read where a cell names none. */
  percentile: 95,
} as const;

const MiB = 1024 ** 2;
const MEMORY_STEP = 256 * MiB;
const CPU_STEP_MILLIS = 50;

/** A session's size as the reading gave it, and how many recent lives it read. */
export interface LearnedSize {
  size: SessionSize;
  /** The recent lives the reading had, learned or not. */
  lives: number;
  /** Whether the size is the reading's; false where the default stood for want of lives. */
  learned: boolean;
}

/**
 * A reading as a size: memory rounded up to 256 MiB and CPU to 50m, never
 * below the installation's floor, the default where it had too few lives.
 * The CPU limit stays the job's, or the installation's where that is higher
 * (it sets `cpu.max`, which holds vitest to its workers), and the request
 * never goes past it (AFK-13336).
 */
export function sizeFromReading(
  reading: { lives: number; memoryBytes: number | null; cores: number | null },
  base: SessionSize,
  floor: SessionSize | null,
): LearnedSize {
  if (reading.lives < LEARN.fewest || !reading.memoryBytes || reading.memoryBytes <= 0) {
    return { size: floor ?? base, lives: reading.lives, learned: false };
  }
  const memoryBytes = Math.max(Math.ceil(reading.memoryBytes / MEMORY_STEP) * MEMORY_STEP, floor?.memoryBytes ?? 0);
  // A session can't use more CPU than its limit lets it, so a reading past
  // the limit is a miscount, and asking it would leave the pod Pending on a
  // node that has less (AFK-13336); raising the limit to it would let the
  // next lives read more again.
  const cpuLimitMillis = Math.max(base.cpuLimitMillis, floor?.cpuLimitMillis ?? 0);
  const cpuRequestMillis = Math.min(
    cpuLimitMillis,
    Math.max(CPU_STEP_MILLIS, Math.ceil(((reading.cores ?? 0) * 1000) / CPU_STEP_MILLIS) * CPU_STEP_MILLIS, floor?.cpuRequestMillis ?? 0),
  );
  return { size: { cpuRequestMillis, cpuLimitMillis, memoryBytes }, lives: reading.lives, learned: true };
}

const g = globalThis as unknown as { __afkLearnedReadings?: Map<string, { at: number; reading: Promise<{ lives: number; memoryBytes: number | null; cores: number | null }> }> };
const readings = (g.__afkLearnedReadings ??= new Map());

/**
 * The store's reading for a product's job, kept {@link LEARN}.cacheMs. A
 * tech lead's leaves out its codebase passes (AFK-4571): each is sized as a
 * Do and asks a Do's reading, so its lives would lift the role's other wakes.
 */
export function readingOf(productId: string, job: string, now = Date.now(), percentile: number = LEARN.percentile): Promise<{ lives: number; memoryBytes: number | null; cores: number | null }> {
  const key = `${productId}\u0000${job}\u0000${percentile}`;
  const held = readings.get(key);
  if (held && now - held.at < LEARN.cacheMs) return held.reading;
  const reading = sessionUseReading({
    productId,
    job,
    since: new Date(now - LEARN.days * 24 * 3600_000).toISOString(),
    lives: LEARN.lives,
    windowS: LEARN.windowS,
    percentile,
    ...(job === PASS_ROLE.architecture ? { exceptTitles: CODEBASE_PASS_TITLES } : {}),
  }).catch((e: unknown) => {
    // A reading that fails keeps no one from starting: the default stands, and the next asks again.
    readings.delete(key);
    log.warn("learned-sizes", `no learned size for ${job} sessions of product ${productId}: ${(e as Error).message}`);
    return { lives: 0, memoryBytes: null, cores: null };
  });
  readings.set(key, { at: now, reading });
  return reading;
}

/** Forget every reading held, for a test. */
export function forgetReadings(): void {
  readings.clear();
}

/** What a session of this product and job asks for, learned at its cell's percentile. */
export async function learnedSize(productId: string | null, job: string, base: SessionSize, floor: SessionSize | null, { percentile = LEARN.percentile, now = Date.now() }: { percentile?: number; now?: number } = {}): Promise<LearnedSize> {
  if (!productId) return { size: floor ?? base, lives: 0, learned: false };
  return sizeFromReading(await readingOf(productId, job, now, percentile), base, floor);
}
