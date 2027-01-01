import { nudgeForWrite } from "./live";
import { atMost, forgetWith, keepRead, keptMoved, readStamp, standUntil, type KeptRead } from "./read-memo";
import { outsideRequest } from "./request-note";
import { ORDERS_KEEP_MS, sharedOrders, type Orders } from "./order-read";
import { cellSchedules, triedSchedule, type ProductSchedule } from "./order-horizon";
import { failures } from "./schedule-failed";
import { outsideCount } from "./store/connection";
import { Generations, currentRecorder, noteTables, outsideReads } from "./store/reads";
import { log } from "./log";
import { PLAN_KEPT_MAX_MS } from "./plan-rows";
import { SUPERSEDED_HEADER } from "./refetch-mark";
import type { ScheduleAge } from "./domain/route-contracts";

/**
 * The cells' schedule as last worked out, kept off a look's path (AFK-5094),
 * as each product's Plan reading is (`plan-kept.ts`). Pace's GET, Activity's
 * Up next and Plan's milestones read the orders and every product's schedule
 * from it, so a look waits for neither unless nothing is kept yet.
 *
 * - **Worked out as the shared reading** (`sharedOrders`, then
 *   `cellSchedules`), so a refresh that finds the read memo already holding
 *   one, made by the kept Plan's refresh or `planAfterWrite`, costs nothing.
 * - **Judged by everything it read** (`keptMoved`): the orders' tables, the
 *   live map, the Inbox's summary, the landings, the pools and each cell's
 *   count and use, and the orders' bucket (`ORDERS_KEEP_MS`).
 * - **Refreshed by a look**, never by a clock: each route calls
 *   `freshenSchedule` outside its own memo, which starts one refresh where
 *   the reading is outdated and never waits for it. The leader starts the
 *   first once its warm-up has ended and the model catalogue's CLI has been
 *   asked, or a second later (`instrumentation.ts`), off any look.
 * - **A refresh that settles bumps its generation**, the one "table" a
 *   memoised route stands on, and nudges where something it read had moved,
 *   or where only time began it and what a page draws from it moved
 *   (`shapeOf`), or where it replaces a reading older than `BACKSTOP_MS`.
 * - **A tried pace is worked out from the reading** (`keptTried`): its own
 *   cell, from the input the reading came from, kept beside it for the
 *   stepper's next ask.
 * - **A tried pace no viewer still wants is dropped** (`wantTried`,
 *   AFK-11366): each route that reaches a tried pace records the viewer's
 *   latest pace for the product outside its memo, and a pace being worked
 *   out stops once no viewer's latest is it, so the pace a stepper rests on
 *   never waits behind those it was pressed past. The pace's PUT drops the
 *   product's (`dropTried`). A dropped pace's looks are told so
 *   (`TriedDropped`), and answer 409.
 * - **A person's own write reads its own change** (`scheduleAfterWrite`):
 *   the pace's PUT and Plan's moves wait for a reading begun after them.
 * - **A refresh that fails leaves the reading it had**, for `FAILED_STAND_MS`
 *   at most, and starts again at most once every `FAILED_RETRY_MS`. It bumps
 *   the generation too, so Activity's memoised answer that the reading
 *   failed, `ScheduleUnread`, carries the latest failure's retry (AFK-8807).
 * - **A reading with a failed cell is read again `FAILED_RETRY_MS` after it
 *   settled** (AFK-11787), not at the orders' next bucket, which no look may
 *   reach for hours: a look past that retry is one with nothing kept, and
 *   waits for the refresh it starts within its bound, Activity's
 *   `UP_NEXT_COLD_WAIT_MS` and everyone else's `RETRY_WAIT_MS`. A memoised
 *   answer worked out from such a reading stands no later than its retry.
 */

/** The orders and every product's schedule worked out from them, at the orders' instant. */
export interface ScheduleReading {
  orders: Orders;
  schedules: ReadonlyMap<string, ProductSchedule>;
}

/** A reading as a look is given it: with when it was worked out, and from when a page says its age (`ScheduleAge`). */
export interface KeptScheduleReading extends ScheduleReading {
  age: ScheduleAge;
  /** Where a cell's schedule in it failed, when a look reads it again, as epoch ms (AFK-11787). */
  retryAt?: number;
}

type Kept = KeptRead<ScheduleReading>;

/** A tried pace being worked out, and what drops it. */
interface Trying {
  schedules: ReadonlyMap<string, ProductSchedule>;
  productId: string;
  perDay: number;
  made: Promise<ProductSchedule | undefined>;
  controller: AbortController;
}

interface State {
  kept?: Kept;
  /** The kept reading's shape, which a refresh only time began nudges on. */
  shape?: string;
  /** Each pace tried against the kept reading, by product and pace: the stepper asks the same few again. */
  whatIfs: Map<string, Promise<ProductSchedule | undefined>>;
  /** Each tried pace being worked out, by product and pace (AFK-11366). */
  trying: Map<string, Trying>;
  /** Each viewer's latest tried pace, by product, then viewer: a pace being worked out that none is is dropped (AFK-11366). */
  wants: Map<string, Map<string, number>>;
  /** The refresh on its way, with the read stamp it began at. */
  flight?: { stamp: string; done: Promise<void> };
  /** The freshen waiting for the flight to end, shared by every call made since it began (`freshenSchedule`). */
  next?: Promise<void>;
  /** The refresh's failure, since when refreshes have failed in a row. */
  failed?: { error: unknown; at: number; since: number };
  /** Where a cell's schedule failed in the kept reading, when a look reads it again (AFK-11787). */
  cellRetry?: number;
  generations: Generations;
  /**
   * How many times the keep has been forgotten (AFK-14747): a refresh or a
   * write's reading begun before a forget neither settles nor records its
   * failure after it, so one a case left on its way never lands in the next
   * case's keep. Only `forgetKeptSchedule` moves it, and only tests reach
   * that, through `forgetReads` (`kept-testing.ts` among them).
   */
  epoch?: number;
}

/** The one "table" a memoised read of the kept schedule is said to have read. */
const TABLE = "kept schedule";
/**
 * A reading older than this is replaced with a nudge, whatever moved, and a
 * page shows it with its age (`ScheduleAge`): Plan's own backstop, so Up next,
 * the pace popover and Plan say their age at the same point (AFK-7156).
 */
export const BACKSTOP_MS = PLAN_KEPT_MAX_MS;
/** How many tried paces each reading keeps: a stepper's few, not every pace it passed. */
const WHAT_IFS_KEPT = 4;
/** How long a failed refresh stands before a look starts another. */
export const FAILED_RETRY_MS = 60_000;
/** How long a look is answered from the last good reading while refreshes keep failing; past it the failure is the answer. */
export const FAILED_STAND_MS = 2 * FAILED_RETRY_MS;
/**
 * How long a look at Plan's milestones or the pace waits for the refresh a
 * failed cell's retry starts (AFK-11787): well inside a hub door's 15 s cut,
 * then it is answered from the kept reading (Verification standard 2.14).
 */
export const RETRY_WAIT_MS = 3_000;

/** On `globalThis`, as the read memo is: the routes and the boot are bundled apart. */
const g = globalThis as unknown as { __afkScheduleKeptV1?: State };

function state(): State {
  return (g.__afkScheduleKeptV1 ??= { whatIfs: new Map(), trying: new Map(), wants: new Map(), generations: new Generations() });
}

/** What a page draws from a reading that time alone can move: each product's next starts, its order's head, its pool's hold and its cell. */
export function shapeOf(reading: ScheduleReading): string {
  return JSON.stringify(
    reading.orders.orders.map((o) => {
      const s = reading.schedules.get(o.productId);
      return [
        o.productId,
        o.sequence.map((t) => t.ref),
        s?.projection.horizons.today ?? null,
        s?.projection.horizons.week ?? null,
        s?.projection.poolHold?.clause ?? null,
        s?.cell ?? null,
      ];
    }),
  );
}

/** The schedule worked out with what it read recorded, as nobody's request: never counted, timed or remembered as one. */
function work(): Promise<Kept> {
  const worked = async (): Promise<ScheduleReading> => {
    const orders = await sharedOrders();
    return { orders, schedules: await cellSchedules(orders) };
  };
  return outsideReads(() => outsideRequest(() => outsideCount(() => keepRead(worked, ORDERS_KEEP_MS))));
}

/**
 * Keep a reading, unless one of later orders is kept already: bump the
 * generation, and nudge where `why` is a moved read, where only time had run
 * out and the shape moved, or where the reading it replaces is past
 * `BACKSTOP_MS`. The first reading nudges too, since a look may have been
 * answered without it.
 */
function settle(next: Kept, why: "read" | "time" | null): void {
  const s = state();
  const before = s.kept;
  if (before && next.value.orders.at < before.value.orders.at) return;
  const shape = shapeOf(next.value);
  const old = !before || next.at - before.at >= BACKSTOP_MS;
  // One replacing a reading with a failed cell nudges too, as a cold one does: a look may have been answered without it.
  const moved = why !== "time" || shape !== s.shape || old || s.cellRetry !== undefined;
  s.kept = next;
  s.shape = shape;
  s.whatIfs.clear();
  s.failed = undefined;
  s.cellRetry = cellRetryOf(next.value);
  s.generations.bump([TABLE]);
  if (moved) nudgeForWrite();
}

/** When a reading's failed cells are read again: a minute after it settles, or never where none failed (AFK-11787). */
function cellRetryOf(reading: ScheduleReading): number | undefined {
  return failures().get(reading.schedules)?.size ? Date.now() + FAILED_RETRY_MS : undefined;
}

/** One refresh at a time, begun by whoever finds the reading outdated, and never waited for but by a look with nothing kept. */
function refresh(): Promise<void> {
  const s = state();
  if (s.flight) return s.flight.done;
  const why = s.kept ? (keptMoved(s.kept) ?? "time") : null;
  const flight = { stamp: readStamp(), done: Promise.resolve() };
  const epoch = s.epoch;
  flight.done = work()
    .then((next) => {
      if (s.epoch === epoch) settle(next, why);
    })
    .catch((error: unknown) => {
      if (s.epoch !== epoch) throw error;
      log.error("schedule-kept", "the kept schedule's refresh failed", error);
      const now = Date.now();
      s.failed = { error, at: now, since: s.failed?.since ?? now };
      // A memoised answer that said the reading failed, or was under way, is worked out again with this failure's time (AFK-8807).
      s.generations.bump([TABLE]);
      throw error;
    })
    .finally(() => {
      if (s.flight === flight) s.flight = undefined;
    });
  s.flight = flight;
  return flight.done;
}

/** Whether a look should start a refresh: the reading is outdated, or missing, and no failure stands. */
function due(now: number): boolean {
  const s = state();
  if (s.flight) return false;
  if (s.failed && now - s.failed.at < FAILED_RETRY_MS) return false;
  return !s.kept || keptMoved(s.kept, now) !== null;
}

/**
 * Start a refresh of the kept schedule where it is outdated, and never wait
 * for it: each route that reads it calls this before its memo answers, so a
 * memoised answer never holds a page behind a write. A test awaits what it
 * returns, to read the reading once it has caught up (AFK-8866): a call at
 * the stamp a refresh on its way began at joins it, and a call after
 * something moved waits for the next, which runs once that one ends where
 * the reading is still outdated, and is shared by every call until then.
 */
export function freshenSchedule(): Promise<void> {
  const s = state();
  if (s.flight && s.flight.stamp !== readStamp())
    return (s.next ??= s.flight.done
      .catch(() => {})
      .then(() => {
        s.next = undefined;
        return freshenSchedule();
      }));
  if (!due(Date.now())) return s.flight?.done.catch(() => {}) ?? Promise.resolve();
  return refresh().catch(() => {});
}

/** Whether a cell failed in the kept reading and its retry has come (AFK-11787): a look then counts nothing as kept. */
function pastRetry(now: number): boolean {
  const retry = state().cellRetry;
  return retry !== undefined && now >= retry;
}

/** Whether a look within a wait is answered from the kept reading: one is kept, no failed cell in it is past its retry, and refreshes have not failed for `FAILED_STAND_MS`. */
function answersKept(now: number): boolean {
  const s = state();
  if (!s.kept || pastRetry(now)) return false;
  return !s.failed || now - s.failed.since < FAILED_STAND_MS;
}

/**
 * The kept reading, noted as read by whatever memoised answer is being
 * worked out, which stands no later than a failed cell's retry (AFK-11787).
 */
function reading(kept: Kept): KeptScheduleReading {
  const s = state();
  noteTables(currentRecorder(), s.generations, [TABLE]);
  if (s.cellRetry !== undefined) standUntil(s.cellRetry);
  return {
    ...kept.value,
    age: { readAt: new Date(kept.at).toISOString(), oldAt: new Date(kept.at + BACKSTOP_MS).toISOString() },
    ...(s.cellRetry !== undefined ? { retryAt: s.cellRetry } : {}),
  };
}

/**
 * The kept reading as it stands, waiting only where none is kept. An
 * outdated one starts a refresh. While refreshes keep failing a look is
 * answered from the last good reading for `FAILED_STAND_MS` at most; past
 * that, and with nothing kept, the failure is the answer. Past a failed
 * cell's retry the look waits `RETRY_WAIT_MS` at most for the refresh it
 * starts, then is answered from the reading kept by then (AFK-11787).
 */
export async function keptSchedule(): Promise<KeptScheduleReading> {
  const s = state();
  const now = Date.now();
  if (s.failed && (!s.kept || now - s.failed.since >= FAILED_STAND_MS)) {
    if (now - s.failed.at < FAILED_RETRY_MS) throw s.failed.error;
    await refresh();
  } else if (!s.kept) await refresh();
  else if (pastRetry(now)) await atMost(freshenSchedule(), RETRY_WAIT_MS);
  else void freshenSchedule();
  return reading(s.kept!);
}

/**
 * What `keptScheduleWithin` throws where the schedule couldn't be read and
 * no good reading answers (AFK-8807): the failure, as `cause`, and when a
 * look starts the reading again, `FAILED_RETRY_MS` after it failed.
 */
export class ScheduleUnread extends Error {
  readonly scheduleUnread = true;
  constructor(
    readonly cause: unknown,
    /** When a look starts the reading again, as epoch ms. */
    readonly retryAt: number,
  ) {
    super(`The cells' schedule couldn't be read: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
}

/** Whether `e` is `ScheduleUnread`, from this module's copy or another bundle's. */
export const isScheduleUnread = (e: unknown): e is ScheduleUnread =>
  typeof e === "object" && e !== null && (e as { scheduleUnread?: unknown }).scheduleUnread === true;

/**
 * The standing failure as a look is given it, noted so the memoised answer
 * is worked out again once a refresh settles or fails, and stands no later
 * than the retry it names (AFK-11787).
 */
function unread(failed: NonNullable<State["failed"]>): ScheduleUnread {
  noteTables(currentRecorder(), state().generations, [TABLE]);
  standUntil(failed.at + FAILED_RETRY_MS);
  return new ScheduleUnread(failed.error, failed.at + FAILED_RETRY_MS);
}

/**
 * `keptSchedule`, waiting `ms` at most where no good reading answers, as a
 * page people open first may (Verification standard 2.14): null once the
 * wait runs out, while the refresh goes on and nudges once it lands. Where
 * nothing is kept, or refreshes have failed for `FAILED_STAND_MS`, a look is
 * one with nothing kept: a standing failure, or a refresh that fails within
 * the wait, throws `ScheduleUnread` (AFK-8807). So is a look past a failed
 * cell's retry (AFK-11787): it waits for the refresh rather than be answered
 * from a reading that cell has not been read again for.
 */
export async function keptScheduleWithin(ms: number): Promise<KeptScheduleReading | null> {
  const s = state();
  const now = Date.now();
  if (answersKept(now)) {
    void freshenSchedule();
    return reading(s.kept!);
  }
  if (s.failed && now - s.failed.at < FAILED_RETRY_MS) throw unread(s.failed);
  const first = refresh();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const landed = await Promise.race([
      first.then(
        () => true as const,
        () => "failed" as const,
      ),
      new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), ms))),
    ]);
    if (landed === "failed") throw unread(s.failed!);
    if (!landed) {
      first.catch(() => {});
      // Stands on the generation, so a memoised answer without it is worked out again once it lands.
      noteTables(currentRecorder(), s.generations, [TABLE]);
      return null;
    }
  } finally {
    clearTimeout(timer);
  }
  return reading(s.kept!);
}

/**
 * The kept reading, and one product's schedule at a tried pace worked out
 * from it (`triedSchedule`): only that product's cell, from the input the
 * reading came from, and kept beside the reading, a few paces at most, until
 * the next reading replaces it.
 */
export async function keptTried(productId: string, perDay: number): Promise<{ reading: KeptScheduleReading; schedule: ProductSchedule | undefined }> {
  const r = await keptSchedule();
  const s = state();
  // Kept beside the reading only while it is still the one kept: a settle since has cleared the what-ifs for another.
  if (s.kept?.value.orders !== r.orders) return { reading: r, schedule: await tryPace(r.schedules, productId, perDay) };
  const key = `${productId} ${perDay}`;
  let hit = s.whatIfs.get(key);
  if (!hit) {
    hit = tryPace(r.schedules, productId, perDay);
    const made = hit;
    s.whatIfs.set(key, made);
    made.catch(() => {
      if (s.whatIfs.get(key) === made) s.whatIfs.delete(key);
    });
    while (s.whatIfs.size > WHAT_IFS_KEPT) s.whatIfs.delete(s.whatIfs.keys().next().value!);
  }
  return { reading: r, schedule: await hit };
}

/** Whether a viewer's latest tried pace for the product is `perDay`, or none is recorded: a run nobody records stands. */
function wanted(productId: string, perDay: number): boolean {
  const wants = state().wants.get(productId);
  return !wants || [...wants.values()].includes(perDay);
}

/**
 * One product's schedule at a tried pace (AFK-11366): the run already being
 * worked out at that pace from the same reading where there is one, so
 * Plan's look, the popover's and an unfolded row's share it, and none at
 * all where no viewer's latest pace is it any more.
 */
function tryPace(schedules: ReadonlyMap<string, ProductSchedule>, productId: string, perDay: number): Promise<ProductSchedule | undefined> {
  const s = state();
  const key = `${productId} ${perDay}`;
  const before = s.trying.get(key);
  if (before?.schedules === schedules) return before.made;
  if (!wanted(productId, perDay)) return Promise.reject(new TriedDropped(productId, perDay));
  const controller = new AbortController();
  const made = triedSchedule(schedules, productId, perDay, controller.signal);
  const trying = { schedules, productId, perDay, made, controller };
  s.trying.set(key, trying);
  made
    .finally(() => {
      if (s.trying.get(key) === trying) s.trying.delete(key);
    })
    .catch(() => {});
  return made;
}

/** Stop a run being worked out, its looks answered with `TriedDropped`. */
function drop(key: string): void {
  const s = state();
  const trying = s.trying.get(key);
  if (!trying) return;
  s.trying.delete(key);
  trying.controller.abort(new TriedDropped(trying.productId, trying.perDay));
}

/**
 * A viewer's latest tried pace for a product (AFK-11366), recorded by each
 * route that reaches one, outside its memo, since a memoised answer is
 * worked out once for every viewer sharing its URL. Every run of the
 * product's that no viewer's latest pace is any more stops.
 */
export function wantTried(productId: string, viewer: string, perDay: number): void {
  const s = state();
  const wants = s.wants.get(productId) ?? new Map<string, number>();
  wants.set(viewer, perDay);
  s.wants.set(productId, wants);
  for (const [key, trying] of [...s.trying]) if (trying.productId === productId && !wanted(productId, trying.perDay)) drop(key);
}

/** `wantTried` where `raw`, a look's query value, names a tried pace above $0, and nothing where it doesn't. */
export function wantAsked(productId: string, viewer: string | null, raw: string | null): void {
  const perDay = Number(raw ?? "");
  if (Number.isFinite(perDay) && perDay > 0) wantTried(productId, viewer ?? "", perDay);
}

/**
 * Drop every pace a product has being worked out, and forget what its
 * viewers last tried (AFK-11366): the pace's PUT does, before the refreshes
 * it waits for, since a chosen pace ends the trying.
 */
export function dropTried(productId: string): void {
  const s = state();
  s.wants.delete(productId);
  for (const [key, trying] of [...s.trying]) if (trying.productId === productId) drop(key);
}

/** What a tried pace rejects with once a later one, or a chosen one, drops it (AFK-11366). */
export class TriedDropped extends Error {
  readonly triedDropped = true;
  constructor(
    readonly productId: string,
    readonly perDay: number,
  ) {
    super(`The tried pace of $${perDay} a day was dropped for a later one`);
  }
}

/** Whether `e` is `TriedDropped`, from this module's copy or another bundle's. */
export const isTriedDropped = (e: unknown): e is TriedDropped =>
  typeof e === "object" && e !== null && (e as { triedDropped?: unknown }).triedDropped === true;

/** `made`, or "dropped" where no viewer wants the tried pace any more: a look then answers `DROPPED_ANSWER` with 409, which no memo keeps. */
export function orDropped<T>(made: Promise<T>): Promise<T | "dropped"> {
  return made.catch((e: unknown) => {
    if (isTriedDropped(e)) return "dropped" as const;
    throw e;
  });
}

/** What a look at a dropped tried pace answers, with `DROPPED_INIT`. */
export const DROPPED_ANSWER = { error: "a later pace was tried" };

/** A dropped tried pace's 409, marked so a tab draws it as still loading (`SUPERSEDED_HEADER`). */
export const DROPPED_INIT = { status: 409, headers: { [SUPERSEDED_HEADER]: "1" } };

/**
 * The reading worked out after a person's write, for its answer: begun now,
 * so after the write, rather than joining a refresh already on its way, and
 * kept for every look after it. It waits `ms` at most, then answers with
 * the write done while the refresh goes on and nudges once it lands
 * (Verification standard 2.14).
 */
export async function scheduleAfterWrite(ms = AFTER_WRITE_WAIT_MS): Promise<void> {
  const epoch = state().epoch;
  const done = work().then(
    (next) => {
      if (state().epoch === epoch) settle(next, "read");
    },
    (e: unknown) => log.error("schedule-kept", "the kept schedule after a write failed", e),
  );
  await atMost(done, ms);
}

/**
 * How long Activity's look waits for the reading where none is kept yet, the
 * first look after a boot: well inside a hub door's 15 s cut, then Up next
 * says it is still being read (Verification standard 2.14).
 */
export const UP_NEXT_COLD_WAIT_MS = 3_000;

/** How long a write waits for the reading begun after it: well inside a hub door's 15 s cut. */
export const AFTER_WRITE_WAIT_MS = 5_000;

/** Forget the kept reading: for tests. */
export function forgetKeptSchedule(): void {
  const s = state();
  s.kept = undefined;
  s.shape = undefined;
  s.whatIfs.clear();
  for (const key of [...s.trying.keys()]) drop(key);
  s.wants.clear();
  s.failed = undefined;
  s.cellRetry = undefined;
  s.flight = undefined;
  s.next = undefined;
  s.epoch = (s.epoch ?? 0) + 1;
}
forgetWith(forgetKeptSchedule);
