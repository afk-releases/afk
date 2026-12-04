import { AFK_PROMOTION_JOB } from "../afk-jobs";
import type { Delivery } from "../domain/declared-tools";
import type { Product } from "../domain/products";
import type { SoakFreeInput, SoakFreeRead } from "./staging-targets";
import type { StagingStep } from "./staging";

/**
 * The candidates each staging step freed on a soak reading (AFK-12803): the
 * ops manager's *Staging freed* wake. Since AFK-12789 staging frees for a
 * newer build once a candidate's memory reads rising past its window, or it
 * reports any crash or stall, as it does once its soak crossed the register's
 * targets past its re-soaks, and afk then stages the newest signed build by
 * itself, so a candidate replaced within the day draws no *Candidate held*.
 *
 * Read per staging step, over its candidates since the step after it last
 * took a version, newest first: each version once, read through `soakFree`
 * at the instant the build staged in its place started, or now for the one
 * staging still holds, so the free is the one afk acted on and never a
 * verdict derived again here. A failed release proof is left out, since the
 * proof files its own fix todo (`soak:proof`), and so is a candidate refused
 * by its rounds, freed by a stale render or a red check, none of them a soak
 * reading. A candidate already told is kept in its line's run by its stamp
 * (`told`) rather than read again, since `soakTargetsVerdict`'s guards read
 * probes and overrides at the time of the read and not at `at`.
 */

/** The lines whose free is told: the readings a load run reports (`readingLines`) and the register's targets (`soakTargetsVerdict`). */
export const TOLD_LINES = ["soak:memory", "soak:crashes", "soak:stalls", "soak:targets"] as const;
export type ToldLine = (typeof TOLD_LINES)[number];

/**
 * The most candidates read back on one staging step a tick. A tick reads each
 * untold one through `soakFree`, whose targets verdict reads the place's
 * hourly readings, every five minutes. Ten is about a day and a half of frees
 * at the two-hour floor after two warm-up runs, beyond the day *Candidate held*
 * takes to tell a stall, so a run of frees past it has already been told in
 * full more than once; the wake says when the run reaches the cap.
 */
export const FREES_BACK = 10;

/** A candidate staging freed on a soak line. */
export interface StagingFree {
  /** The staging target. */
  staging: string;
  version: string;
  line: ToldLine;
  /** The hold's why as `soakFree` renders it; null for one kept by its stamp alone. */
  why: string | null;
  /** What the reading reported beneath it: each load run's count, or each crossing. */
  detail: string[];
  /** When it was read freed: when the build staged in its place started, or the tick. */
  at: string;
  /** The build staged in its place, running or delivered, never a failed try; null while staging holds nothing newer. */
  placed: { version: string; state: string; byAfk: boolean } | null;
}

/** One staging step's frees, newest first, with when the step after it last took a version. */
export interface StepFrees {
  staging: string;
  next: string | null;
  /** When the step after staging last took a version, or null where it never has. */
  nextTookAt: string | null;
  frees: StagingFree[];
  /** Whether the read stopped at `FREES_BACK` before reaching what the step after took. */
  capped: boolean;
}

export interface StagingFreesWorld {
  steps: (product: Product) => Promise<StagingStep[]>;
  /** A staging target's deliveries that run or delivered, newest first, at most `limit`. */
  deliveries: (productId: string, target: string, limit: number) => Promise<Delivery[]>;
  /** The step after staging's newest delivered delivery, or null. */
  lastTaken: (productId: string, target: string) => Promise<Delivery | null>;
  /** Whether the step after staging has taken a candidate: delivered it, or runs past it (`takenBy`). */
  taken: (product: Product, step: StagingStep, version: string) => Promise<boolean>;
  soakFree: (q: SoakFreeInput) => Promise<SoakFreeRead>;
  /** Whether the ops manager was told of a free under this subject (`freedSubject`). */
  told: (productId: string, subject: string) => Promise<boolean>;
}

/** A free's subject on `ops_wakes`, under kind `stalled`: once per candidate and line, apart from a held candidate's `<target>@<version>` and a restage's. */
export const freedSubject = (f: Pick<StagingFree, "staging" | "version" | "line">): string => `freed:${f.staging}@${f.version}#${f.line}`;

const isTold = (key: string | undefined): key is ToldLine => (TOLD_LINES as readonly string[]).includes(key ?? "");

/** Every staging step's frees on a told line, newest first. */
export async function stagingFrees(product: Product, now: Date, world: StagingFreesWorld): Promise<StepFrees[]> {
  const out: StepFrees[] = [];
  for (const step of await world.steps(product)) out.push(await stepFrees(product, step, now, world));
  return out;
}

async function stepFrees(product: Product, step: StagingStep, now: Date, world: StagingFreesWorld): Promise<StepFrees> {
  const took = step.next ? await world.lastTaken(product.id, step.next) : null;
  const base = { staging: step.staging.name, next: step.next, nextTookAt: took ? (took.finishedAt ?? took.createdAt) : null };
  // A re-delivered version shows as more than one delivery, so a few past the cap's versions are asked for.
  const all = candidatesOf(await world.deliveries(product.id, step.staging.name, FREES_BACK * 3));
  const frees: StagingFree[] = [];
  for (const { d, placedBy } of all.slice(0, FREES_BACK)) {
    if (await world.taken(product, step, d.version)) return { ...base, frees, capped: false };
    const free = await freeOf({ product, step, now, world }, d, placedBy);
    if (free) frees.push(free);
  }
  return { ...base, frees, capped: all.length > FREES_BACK };
}

/** Each delivered version once, newest first, at its newest delivery, with the build staged after it: the next delivery of another version, running or delivered. */
function candidatesOf(deliveries: Delivery[]): { d: Delivery; placedBy: Delivery | null }[] {
  const out: { d: Delivery; placedBy: Delivery | null }[] = [];
  for (let i = 0; i < deliveries.length; i++) {
    const d = deliveries[i];
    const newer = deliveries.slice(0, i);
    if (d.state !== "delivered" || newer.some((n) => n.version === d.version)) continue;
    out.push({ d, placedBy: newer.reverse().find((n) => n.version !== d.version) ?? null });
  }
  return out;
}

/** The candidate's free on a told line, by its stamp where one was told, else read through `soakFree` when the build after it started. */
async function freeOf({ product, step, now, world }: { product: Product; step: StagingStep; now: Date; world: StagingFreesWorld }, d: Delivery, placedBy: Delivery | null): Promise<StagingFree | null> {
  const at = placedBy ? new Date(placedBy.createdAt) : now;
  const placed = placedBy ? { version: placedBy.version, state: placedBy.state, byAfk: placedBy.job === AFK_PROMOTION_JOB } : null;
  const one = { staging: step.staging.name, version: d.version, at: at.toISOString(), placed };
  for (const line of TOLD_LINES) if (await world.told(product.id, freedSubject({ ...one, line }))) return { ...one, line, why: null, detail: [] };
  const read = await world.soakFree({ product, step, candidate: d, at });
  if (!read.free || !isTold(read.line?.key)) return null;
  return { ...one, line: read.line.key, why: read.free, detail: read.line.detail };
}

/** The store's reads, imported as the sweep needs them. */
export async function storeStagingFreesWorld(): Promise<StagingFreesWorld> {
  const [{ listDeliveryChains }, { listDeliveries, listDeliveryTargets }, { opsWokenFor }, staging, targets] = await Promise.all([
    import("../store/bound/chains"),
    import("../store/bound/deliveries"),
    import("../store/bound/ops"),
    import("./staging"),
    import("./staging-targets"),
  ]);
  const soakWorld = await targets.storeStagingTargetsWorld();
  return {
    steps: async (product) => staging.stagingSteps(await listDeliveryChains(product.id), await listDeliveryTargets(product.id)),
    deliveries: async (productId, target, limit) => await listDeliveries(productId, { target, state: ["running", "delivered"], limit }),
    lastTaken: async (productId, target) => (await listDeliveries(productId, { target, state: "delivered", limit: 1 }))[0] ?? null,
    taken: async (product, step, version) => !!step.next && (await staging.takenBy(product.id, step.next, { version }, staging.descendsIn(product, step.chain))),
    soakFree: async (q) => await targets.soakFree(q, soakWorld),
    told: async (productId, subject) => await opsWokenFor(productId, "stalled", subject),
  };
}
