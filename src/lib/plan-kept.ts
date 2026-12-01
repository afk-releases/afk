import { nudgeForWrite } from "./live";
import { atMost, keepRead, keptMoved, readStamp, standUntil, type KeptRead } from "./read-memo";
import { outsideRequest } from "./request-note";
import { ORDERS_KEEP_MS, sharedOrders, type Orders } from "./order-read";
import { readPlan } from "./plan-read";
import { PLAN_KEPT_MAX_MS, type PlanWaiting, type WholePlanPayload } from "./plan-rows";
import { EVERYTHING, type Sight } from "./sight";
import { outsideCount } from "./store/connection";
import { Generations, currentRecorder, noteTables, outsideReads } from "./store/reads";
import { log } from "./log";

/**
 * Each product's Plan reading, kept off the request path (AFK-1832), as
 * the chrome keeps the Inbox's summary (AFK-1806). Plan's GET at the
 * product's own pace and an unstarted todo's journey read it as it stands,
 * so the line and the page take a todo's start from one reading, and
 * neither works the whole Plan out inside a request.
 *
 * - **Kept per product and sight**, since a reader who can't see a product
 *   is told its work, never named (AFK-1131). The journey reads it with
 *   everything in sight, as a Mac's person does.
 * - **Judged as a memoised answer is** (`keptMoved`): outdated once a table
 *   it read is written, the live map it read moves or a hand nudge comes, or
 *   once its time is up, which is the orders' bucket (`ORDERS_KEEP_MS`),
 *   since a projected start moves with the clock and no write says so.
 * - **Refreshed by a look**, never by a clock, so only a product someone is
 *   reading is worked out: a look that finds it outdated starts one refresh,
 *   which every look until it ends shares, and never waits for it. Only a
 *   look that finds nothing kept waits (AFK-7156): one at a reading past
 *   `KEPT_MAX_MS`, which a quarter hour with no look leaves as surely as a
 *   refresh that keeps failing, is answered with it at once.
 * - **A refresh that fails leaves the reading it had** (AFK-4090): the look
 *   that waited is answered with it, and the page says how old it is from
 *   `readAt`. Only a product with no reading answers the failure. Each
 *   failed refresh is logged once, by the refresh itself.
 * - **A look at Plan with nothing kept waits `PLAN_COLD_WAIT_MS` at most**
 *   (`planLook`, AFK-8781), as after a boot, when every product's reading is
 *   cold: past it, Plan's GET answers that the plan is still being read, and
 *   the refresh nudges once it ends, so the page draws what it brought. A
 *   cold read that fails is kept `PLAN_FAILED_MS`, and every reader with
 *   nothing kept is answered with it until then, so a failing read starts
 *   again at most once a minute, however many looks and nudges ask.
 * - **A refresh that moves it bumps its generation**, the one "table" a
 *   memoised read of it stands on, and nudges once, so every open tab reads
 *   the change a write made. One only its time began nudges only where its
 *   rows, refs or todo states moved, or where it replaces a reading past
 *   `KEPT_MAX_MS`, which a page may be showing with its age (AFK-7156), so
 *   the clock's drift of its dates nudges at most once a quarter hour, and
 *   nothing loops: a nudge starts no refresh.
 * - **An unstarted todo's standing reads the orders it was worked out
 *   from** (`keptOrders`), so its journey reads no order of its own either.
 * - **A person's own write reads its own change** (`planAfterWrite`): a
 *   move or a pace waits for a reading begun after it, never one in flight.
 *   A todo's own routes don't, since other pages call them too: Plan's
 *   press reads Plan again asking for `?fresh` instead (`planCaughtUp`,
 *   AFK-5854), which waits for the refresh its write made due.
 */

/** How long a reading stands with nothing it read moved, whoever looks. */
export const PLAN_KEEP_MS = ORDERS_KEEP_MS;
/** The oldest reading a look is answered with without waiting for a fresh one. */
export const KEPT_MAX_MS = PLAN_KEPT_MAX_MS;
/** How long Plan's `?fresh` waits for the refresh a write made due: short of a hub door's 15 s cut (AFK-4090, AFK-5854). */
export const STALE_WAIT_MS = 10_000;
/** How long a look at Plan with nothing kept waits for its reading: well under Q1, as Releases' `KEPT_WAIT_MS` (AFK-8781). */
export const PLAN_COLD_WAIT_MS = 300;
/** How long a cold read that failed is the answer, before a look starts it again (AFK-8781). */
export const PLAN_FAILED_MS = 60_000;
/** How many readings are kept, at most; the one read longest ago goes first. */
const MAX_READINGS = 500;

/** The page, and the orders it was worked out from, which an unstarted todo's standing reads (AFK-1832). */
interface Worked {
  payload: WholePlanPayload | null;
  orders: Orders;
}

type Kept = KeptRead<Worked>;

interface Reading {
  /** The one "table" a memoised read of this reading is said to have read. */
  table: string;
  kept?: Kept;
  /** The reading as JSON, its instant left out: what a change is judged by. */
  json?: string;
  /** Its rows, refs and todo states: what a change the clock alone found is judged by. */
  shape?: string;
  flight?: { done: Promise<void>; stamp: string };
  /** The refresh that starts once the one on its way ends, for looks after something it began before moved. */
  next?: Promise<void>;
  /** A cold read that failed, with nothing kept: the answer until `PLAN_FAILED_MS` has gone. */
  failed?: { at: number; error: unknown };
  /** A look gave up waiting on the refresh on its way, so its end nudges. */
  late?: boolean;
}

interface State {
  readings: Map<string, Reading>;
  generations: Generations;
}

/** On `globalThis`, as the read memo is: the routes and the journey are bundled apart. */
const g = globalThis as unknown as { __afkRoadmapKeptV1?: State };

function state(): State {
  return (g.__afkRoadmapKeptV1 ??= { readings: new Map(), generations: new Generations() });
}

function keyOf(productId: string, sight: Sight): string {
  return `${productId} ${JSON.stringify(sight)}`;
}

function reading(productId: string, sight: Sight): Reading {
  const s = state();
  const key = keyOf(productId, sight);
  let r = s.readings.get(key);
  if (r) s.readings.delete(key);
  else r = { table: `roadmap reading ${key}` };
  s.readings.set(key, r);
  if (s.readings.size > MAX_READINGS) s.readings.delete(s.readings.keys().next().value!);
  return r;
}

/** What the clock alone moving can't change without something worth a nudge: the rows, their todos and where each stands. */
export function shapeOf(payload: WholePlanPayload | null): string {
  if (!payload) return "null";
  const todos = (ts: WholePlanPayload["upkeep"]["todos"]) => ts.map((t) => `${t.ref}:${t.state.kind}`);
  return JSON.stringify([payload.rows.map((r) => [r.key, r.state, todos(r.todos)]), todos(payload.upkeep.todos)]);
}

/** Plan worked out with what it read recorded, as nobody's request: never counted, timed or remembered as one. */
function work(productId: string, sight: Sight): Promise<Kept> {
  // The orders first: `readPlan` reads the same shared reading, so both are of one moment.
  const worked = async (): Promise<Worked> => {
    const orders = await sharedOrders();
    return { payload: await readPlan(productId, undefined, undefined, sight), orders };
  };
  return outsideReads(() => outsideRequest(() => outsideCount(() => keepRead(worked, PLAN_KEEP_MS))));
}

/**
 * Keep a reading, unless one begun later is kept already. One that moved
 * bumps its generation and, but for the first, nudges: on any change but
 * its instant where something it read moved (`why` is `read`), and only on a
 * change of shape where only its time had run out. One that replaces a
 * reading past `KEPT_MAX_MS` bumps and nudges whatever moved, since a page
 * answered with that reading draws its age until it reads the new one.
 */
function settle(r: Reading, next: Kept, why: "read" | "time" | null): void {
  const before = r.kept;
  if (before && next.at < before.at) return;
  const old = !!before && next.at - before.at >= KEPT_MAX_MS;
  r.kept = next;
  const payload = next.value.payload;
  const json = JSON.stringify(payload ? { ...payload, now: null } : null);
  const shape = shapeOf(payload);
  const [json0, shape0] = [r.json, r.shape];
  r.json = json;
  r.shape = shape;
  if (json === json0 && !old) return;
  state().generations.bump([r.table]);
  if (!before) return;
  if (why === "time" && shape === shape0 && !old) return;
  nudgeForWrite();
}

/**
 * One refresh at a time for a reading, which every look that finds it
 * outdated shares while nothing has moved since it began. One begun before
 * a write is never what a look after it waits for: that look waits for the
 * next, which starts once the one on its way ends and is shared by every
 * look until it starts, so a burst of writes costs two refreshes, not one
 * each.
 */
function refresh(productId: string, sight: Sight, r: Reading): Promise<void> {
  if (!r.kept && r.failed && Date.now() - r.failed.at < PLAN_FAILED_MS) return Promise.reject(r.failed.error);
  if (r.flight?.stamp === readStamp()) return r.flight.done;
  if (r.flight) return (r.next ??= r.flight.done.catch(() => {}).then(() => {
    r.next = undefined;
    return refresh(productId, sight, r);
  }));
  const why = r.kept ? (keptMoved(r.kept) ?? "time") : null;
  const flight = {
    stamp: readStamp(),
    done: work(productId, sight)
      .then((next) => {
        r.failed = undefined;
        settle(r, next, why);
      })
      .catch((e) => {
        log.error("plan-kept", "a kept Plan reading failed", e);
        // With nothing kept the failure is the answer, so it moves what a memoised look said.
        if (!r.kept) {
          r.failed = { at: Date.now(), error: e };
          state().generations.bump([r.table]);
        }
        throw e;
      })
      .finally(() => {
        if (r.flight === flight) r.flight = undefined;
        if (r.late) {
          r.late = false;
          nudgeForWrite();
        }
      }),
  };
  r.flight = flight;
  return flight.done;
}

/**
 * Start a refresh of the product's reading where it is outdated, and never
 * wait for it: Plan's GET calls this on every request, before its
 * memo answers, so a memoised answer never holds the page behind a write.
 * A test awaits what it returns, to read the reading once it has caught up.
 */
export function freshenPlan(productId: string, sight: Sight = EVERYTHING): Promise<void> {
  const r = reading(productId, sight);
  if (r.kept && keptMoved(r.kept) === null) return Promise.resolve();
  // The refresh logs its own failure, once however many looks share it.
  return refresh(productId, sight, r).catch(() => {});
}

/**
 * Wait for the product's reading to read every write made before the call,
 * for `STALE_WAIT_MS` at most (AFK-5854): Plan's GET asked `?fresh`, which a
 * press on one of Plan's todos sends once its write has answered, so its
 * word holds until Plan can draw the change. It waits on the refresh the
 * write made due, which the page's nudge would start anyway, so nothing is
 * worked out twice; one begun before the write is never what it waits for.
 * A refresh that fails, or runs past the wait, leaves the reading kept.
 */
export async function planCaughtUp(productId: string, sight: Sight = EVERYTHING): Promise<void> {
  await atMost(freshenPlan(productId, sight), STALE_WAIT_MS);
}

/**
 * The product's Plan at its own pace as it stands, never worked out in
 * the request but where none is kept yet. An outdated one starts a refresh. A memoised read of it
 * stands on its generation.
 */
export async function keptPlan(productId: string, sight: Sight = EVERYTHING): Promise<WholePlanPayload | null> {
  return (await keptPlanRead(productId, sight)).payload;
}

/** `keptPlan`, with when the reading was worked out: Plan's GET sends it, so an old one says its age (AFK-4090). */
export async function keptPlanRead(productId: string, sight: Sight = EVERYTHING): Promise<{ payload: WholePlanPayload | null; readAt: string }> {
  const r = await kept(productId, sight);
  return { payload: r.value.payload, readAt: new Date(r.at).toISOString() };
}

/**
 * Plan's GET at the product's own pace, for a page that draws `PlanWaiting`
 * (AFK-8781): the reading as `keptPlanRead` answers it, but with nothing
 * kept the look waits `PLAN_COLD_WAIT_MS` at most. Past it the answer is
 * that the reading is still being read, and the refresh nudges once it
 * ends; a cold read that failed is answered as unread until afk reads it
 * again. The reading's table is noted in the same step as `r.kept` is read,
 * so a refresh that lands past the bound outdates a memoised answer.
 */
export async function planLook(productId: string, sight: Sight = EVERYTHING): Promise<{ payload: WholePlanPayload | null; readAt: string } | PlanWaiting> {
  const r = reading(productId, sight);
  if (r.kept) return await keptPlanRead(productId, sight);
  await atMost(refresh(productId, sight, r).catch(() => {}), PLAN_COLD_WAIT_MS);
  noteTables(currentRecorder(), state().generations, [r.table]);
  // Read again after the wait, in the step that noted the table: the refresh may have landed meanwhile.
  const landed = r.kept as Kept | undefined;
  if (landed) return { payload: landed.value.payload, readAt: new Date(landed.at).toISOString() };
  if (r.failed && !r.flight) {
    // A memoised answer naming the retry stands no later than it (AFK-11787).
    standUntil(r.failed.at + PLAN_FAILED_MS);
    return { unread: true, retryAt: new Date(r.failed.at + PLAN_FAILED_MS).toISOString() };
  }
  r.late = true;
  return { reading: true };
}

/**
 * The orders the product's kept reading was worked out from: where an
 * unstarted todo's journey reads it stands (queued, its readiness check
 * pending, its needs), so its line says what the start beside it reads.
 */
export async function keptOrders(productId: string): Promise<Orders> {
  return (await kept(productId, EVERYTHING)).value.orders;
}

/**
 * The reading as it stands, waiting for a fresh one only where none is
 * kept, when the failure is the answer. One older than `KEPT_MAX_MS` is
 * answered at once, saying its age (AFK-4090), while its refresh goes on
 * behind the look and nudges once it lands (AFK-7156).
 */
async function kept(productId: string, sight: Sight): Promise<Kept> {
  const r = reading(productId, sight);
  if (!r.kept) await refresh(productId, sight, r);
  else void freshenPlan(productId, sight);
  noteTables(currentRecorder(), state().generations, [r.table]);
  return r.kept!;
}

/**
 * The product's reading worked out after a person's write, for its answer:
 * begun now, so after the write, rather than joining a refresh already on
 * its way, and kept for every look after it.
 */
export async function planAfterWrite(productId: string, sight: Sight = EVERYTHING): Promise<WholePlanPayload | null> {
  const r = reading(productId, sight);
  const next = await work(productId, sight);
  settle(r, next, "read");
  return next.value.payload;
}

/** Forget every reading: for tests. */
export function forgetPlanReadings(): void {
  state().readings.clear();
}
