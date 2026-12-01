import { BY_PLATFORM } from "./domain/todos";
import { stuckAskedSince } from "./store/bound/delivery-lead";
import { needsForTodos } from "./store/bound/needs";
import { getProduct, getTodo, listOpenOnActivity, markParkSurfaced, clearParkSurfaced, recordStartFailure, markWaitMet, markWaitImpossible, setTodoWait } from "./store/bound/products";
import { lastSessionEnd, listSessionsFor } from "./store/bound/sessions";
import { runningVerifications } from "./store/bound/verifications";
import type { Verification } from "./domain/chrome-status";
import type { Todo, TodoWait } from "./domain/todos";
import { lapseVerify, meetEndedVerifyWaits, requeueUnstartedVerify } from "./verify";
import { missedStartWords } from "./first-turn";
import { meetLapsedLandingWaits } from "./landing-wait";
import { ROUND_GRACE } from "./verify-rounds";
import { roundLost } from "./round-lost";
import { lapseLostPlanVerifies } from "./plan-verify";
import { withdrawSpentDeliveryCards, withdrawUnwaitedCards, type StuckEvidence } from "./deferred-questions";
import { withdrawMovedSubjects } from "./staged-subjects";
import { readHealth } from "./health-wait";
import { healthTickMet, noteHealthReads, type Carries, type HealthTick, type HealthWait } from "./health-reads";
import { carriesCommit } from "./place-carries";
import { CONDITIONS, type ConditionKind, type ConditionWorld } from "./awaits";
import { impossibleWaits } from "./park-stuck";
import { liveTodoSessions } from "./ready";
import { tick as readyTick } from "./ready-sweep";
import { heldDependents, PARK_STALE_MS } from "./rest";
import { isKnownWaitKind, waitKind, type TodoWaitKind, type WaitOf } from "./wait-kinds";
import { sessionRevives } from "./session-revives";
import { heldAnswers } from "./held-answers";
import { breakRouteLoops } from "./route-loops";
import { liveSessions } from "./live-sessions";
import { AWAIT_SWEEP_MS, platformWorld as awaitWorld } from "./await-sweep";
import { didNotWakeLine, lostConversation, startBackingOff } from "./start-failure";
import type { ClockSpec } from "./clock";
import { log } from "./log";
import { startErrorWords } from "./start-error";

/**
 * The park sweep (AFK-472): the clock behind `wait_for`, beside the ready
 * sweep that does the reviving.
 *
 * Two jobs, both over the open todos on Activity with nothing live on them —
 * a parked card, in Activity's word.
 *
 * - **A tier wait is polled.** `/health` is asked for its commit, and the
 *   wait is met when that commit is the one awaited or descends from it —
 *   a tier that follows main has often moved past the commit by the time a
 *   poll lands, so a string match alone would miss it. The URL is read once
 *   a tick, and a line says what it answered whenever that changes
 *   (AFK-10049). Met is a stamp,
 *   `wait_met_at`, and the ready sweep revives on it, counted against the
 *   caps as a due rest is. A todo wait needs no poll: the ready sweep reads
 *   the other todo's state itself.
 * - **A landing wait the lander didn't meet is met** (AFK-2290): its
 *   landing row ended, or is gone, with the wait still unmet.
 * - **A verify wait `tellDo` didn't meet is met** (AFK-8526): its round
 *   ended with the wait still unmet, a server that stopped between the two
 *   writes, so the Do hears the outcome as `tellDo` would have told it
 *   (`meetEndedVerifyWaits`).
 * - **A retired kind's wait is met at once**: a verdicts wait, since
 *   per-commit review retired (AFK-1751), so nothing would meet one written
 *   before it did, and the revival says why. Each kind's reader, or none, is
 *   `PARK_READERS` (AFK-2017).
 * - **What a Backlog todo can wait on is met by the same rule** (AFK-2247,
 *   AFK-2556): an install, a check, a delivery, each by its record in
 *   `CONDITIONS`. A written condition is met by nobody, so a
 *   Start or a message revives the Do. A delivery that finishes ticks this
 *   sweep, so it is met then rather than within the minute.
 * - **A wait nothing can meet any more is met with why** (AFK-1924): the
 *   questions it waited on withdrawn, the role it waited on off, the commit
 *   it waited to see delivered gone from main, the target, alert source or
 *   route an occurrence names gone (`impossibleWait`). Its Do can
 *   act on that, so it is revived to hear it rather than its filer asked.
 * - **A park past a day is surfaced**, once per park: stamped, then put to
 *   the session that filed the todo, where there is one to reach. The card
 *   says it either way. A clock rest still ahead of its hour is not judged —
 *   it named its wait and the wait has not come — unless an open, un-iced
 *   todo needs it (AFK-600), and nor is a Do the user ended by hand, which
 *   is parked on the user's say-so. One the stuck check has already asked
 *   its filer about since it parked is not put to it again (AFK-1924).
 * - **What is held for a role is offered again** (AFK-555): a question
 *   routed to a role that couldn't be reached waits for it, and each tick
 *   tries to reach that role once more (`SessionManager.deliverHeld`).
 * - **A loop of routes is broken** (AFK-10277): two sessions whose open
 *   questions wait on each other, directly or through others, have the
 *   route that closed the loop sent on past its holder (`breakRouteLoops`).
 *
 * Its own clock rather than the ready sweep's, because a poll is network
 * and git, and the ready sweep is synchronous end to end on purpose. It
 * holds nothing: the stamps are the state, so a restart carries on.
 */

/** How often it looks. A minute is the grain a deploy is waited on at. */
export const PARK_SWEEP_MS = 60_000;

/** What a tick reads of the world beyond the store — the suite scripts it. */
export interface ParkWorld {
  /** The todos with a live session on them — not parked. */
  liveTodoIds: () => Promise<Set<string>>;
  /** What this tier wait's URL answers now (AFK-10049). */
  healthRead: (wait: HealthWait, todo: Todo) => Promise<HealthTick>;
  /** Whether `deployed` carries `awaited` in the todo's product's checkouts. */
  healthCarries: (deployed: string, awaited: string, todo: Todo) => Promise<boolean>;
  /** What the shared kinds' met rules read (AFK-2247, AFK-2556): an install, a check, a delivery. */
  conditions: ConditionWorld;
  /** Why each of these parked todos' wait can no longer be met (AFK-1924), for those where it can't, given why each health wait read this tick never will be. */
  impossible?: (todos: Todo[], healthNever: ReadonlyMap<string, string>) => Promise<Map<string, string>>;
  /** Whether the stuck check has asked this todo's filer about it since `since` (AFK-1924). */
  stuckAsked?: (todoId: string, since: string) => Promise<boolean>;
  /** Put a stale park to its filer: whether a session was reached. */
  surface: (todoId: string, parkedSince: string) => Promise<boolean>;
  /** A wait was met: have the ready sweep look now rather than within its interval. */
  nudge: () => void | Promise<void>;
  /** Try again to reach each role something is held for (AFK-555). */
  deliverHeld: () => void | Promise<void>;
  /** Send on the route that closed each loop of routes among live sessions (AFK-10277). */
  breakRouteLoops?: () => Promise<unknown>;
  /** The Verify rounds still running (AFK-1746), and whether one's session has gone without recording a verdict. */
  runningVerifies?: () => Promise<Verification[]>;
  verifyGone?: (v: Verification, now: number) => Promise<boolean>;
  /** Why a gone round's session never reached its first turn (AFK-5298), or null where it ran. */
  verifyMissed?: (v: Verification) => Promise<string | null>;
  /** Meet each parked landing wait whose landing ended, or went, without the lander meeting it (AFK-2290): the ids it met. */
  meetLapsedLandings?: (parked: Todo[]) => Promise<string[]>;
  /** Meet each parked verify wait whose round ended without `tellDo` meeting it (AFK-8526): the ids it met. */
  meetEndedVerifies?: (parked: Todo[], now: number) => Promise<string[]>;
  /** Lapse each plan Verify round whose session has gone without a verdict (AFK-1750), telling its exploration. */
  lapseLostPlanVerifies?: (now: number) => Promise<void>;
}

/**
 * A filer a stale park was put to that never came up (AFK-548): the todo
 * takes its stamp back, and its failure goes on it — the card's line and the
 * backoff this sweep reads. One whose conversation Claude Code no longer has
 * keeps the stamp (AFK-2212): trying again would only fail again, every hour,
 * so the park was put to its filer once, and the card's line is where the
 * user sees why.
 */
export async function filerDidNotWake(todoId: string, why: string, who: string): Promise<void> {
  if (!lostConversation(why)) await clearParkSurfaced(todoId);
  await recordStartFailure(todoId, didNotWakeLine(who, await startErrorWords(why)));
}

/** When each todo's check wait was last run (AFK-2247). */
const checkedAt = new Map<string, number>();

/**
 * The running commit, read once however many Dos wait on it, and again only
 * once a tick has passed (AFK-2247).
 */
const memo = new Map<string, { at: number; value: Promise<unknown> }>();
function remembered<T>(key: string, read: () => Promise<T>): Promise<T> {
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < PARK_SWEEP_MS / 2) return hit.value as Promise<T>;
  const value = read().catch(() => null as T);
  memo.set(key, { at: Date.now(), value });
  return value;
}

const managerWorld: ParkWorld = {
  liveTodoIds: async () => new Set((await liveTodoSessions(liveSessions.listLive())).map((s) => s.todoId)),
  healthRead: async (wait) => ({ read: await readHealth(wait.url) }),
  healthCarries: async (deployed, awaited, todo) =>
    carriesCommit(
      deployed,
      awaited,
      ((await getProduct(todo.productId))?.repos ?? []).filter((r) => r.cloned).map((r) => r.localPath),
    ),
  conditions: {
    ...awaitWorld,
    runningCommit: () => remembered("running", awaitWorld.runningCommit),
    // A check is a network call to a vault or a provider, so a todo's is run
    // at the await sweep's pace, not every minute.
    check: async (todo, wait) => {
      const now = Date.now();
      if (now - (checkedAt.get(todo.id) ?? 0) < AWAIT_SWEEP_MS) return { passed: false };
      // A todo whose wait went is no longer read, so its stamp goes once it is past use.
      for (const [id, at] of checkedAt) if (now - at >= AWAIT_SWEEP_MS) checkedAt.delete(id);
      checkedAt.set(todo.id, now);
      return await awaitWorld.check(todo, wait);
    },
  },
  surface: async (todoId, parkedSince) =>
    await sessionRevives.surfaceStalePark(todoId, parkedSince, async (why, who) => await filerDidNotWake(todoId, why, who)),
  impossible: async (todos, healthNever) => await impossibleWaits(todos, healthNever),
  stuckAsked: async (todoId, since) => await stuckAskedSince(todoId, since),
  nudge: async () => await readyTick(),
  deliverHeld: async () => await heldAnswers.deliverHeld(),
  breakRouteLoops: async () => await breakRouteLoops(),
  runningVerifies: async () => await runningVerifications(),
  meetLapsedLandings: async (parked) => await meetLapsedLandingWaits(parked),
  meetEndedVerifies: async (parked, now) => await meetEndedVerifyWaits(parked, now),
  lapseLostPlanVerifies: async (now) => await lapseLostPlanVerifies(now),
  // The row is trusted only that it ended: one claiming to run long after its process died lapses on the clock (ADR 0003).
  verifyGone: async (v, now) => await roundLost(v, ROUND_GRACE.change, now),
  verifyMissed: async (v) => (v.sessionId ? await missedStartWords(v.sessionId) : null),
};

/** A shared kind's reader: met where its record's rule finds it (AFK-2556), none where nothing meets it by itself. */
function sharedReader<K extends ConditionKind>(kind: K): ParkReader<K> | null {
  const met = CONDITIONS[kind].met as ((wait: WaitOf<K>, todo: Todo, world: ConditionWorld) => Promise<string | null>) | null;
  return met && (async (wait, todo, world) => (await met(wait, todo, world.conditions)) !== null);
}

/** What a reader is given of the tick: its health reads by todo id, which only a health wait's reads, and its own `now`, which only a room wait's reads (AFK-11645). */
interface ParkTick {
  health: ReadonlyMap<string, HealthTick>;
  now: number;
}

/** A kind's reader, given this tick. */
type ParkReader<K extends TodoWaitKind> = (wait: WaitOf<K>, todo: Todo, world: ParkWorld, tick: ParkTick) => Promise<boolean>;

/**
 * What reads each wait kind as met (AFK-2017), keyed by the kinds
 * `WAIT_KINDS` is, so a new kind says how it is met or fails tsc. Null where
 * the sweep reads nothing: a `todo` wait is met by `listDueRests`' own query,
 * a `verify` one by its verdict, or at the top of a tick by the lapse or by
 * `meetEndedVerifyWaits` where the verdict's tell was cut off, and the
 * four answer kinds by the answer. A kind a later release wrote has none
 * here (`isKnownWaitKind`).
 */
export const PARK_READERS: {
  [K in TodoWaitKind]: ParkReader<K> | null;
} = {
  // A tier's `/health` is read once a tick, the commit or one descended from it (AFK-10049).
  health: async (wait, todo, world, { health }) => {
    const tick = health.get(todo.id);
    return !!tick && (await healthTickMet(wait, tick, (deployed, awaited) => world.healthCarries(deployed, awaited, todo))) !== null;
  },
  // What a Backlog todo can wait on (AFK-1650, AFK-2247), met by its record's rule as the await sweep meets it (AFK-2556).
  delivery: sharedReader("delivery"),
  install: sharedReader("install"),
  // Retired with Colima (AFK-2282): `waitMetNow` meets it at once from `WAIT_KINDS`.
  colima_restart: null,
  check: sharedReader("check"),
  written: sharedReader("written"),
  occurrence: sharedReader("occurrence"),
  // Retired (AFK-1751): `waitMetNow` meets it at once from `WAIT_KINDS`.
  verdicts: null,
  todo: null,
  // Met by `tellDo` at the verdict, and by `meetEndedVerifyWaits` at the top of a tick where a stop cut that off (AFK-8526).
  verify: null,
  // Met by the lander as the landing ends (AFK-2290), and by the lapse at the top of a tick where it didn't.
  landing: null,
  // Met by `acceptsMoved` as a recording, a still or an answer moves; read here each minute as the backstop (AFK-5505).
  accepted: async (_wait, todo) => {
    const { acceptsMoved } = await import("./accepts-wait");
    return await acceptsMoved(todo.id);
  },
  // Its turn in its cell's line (AFK-5080), read each minute with every parked holder kept in the line, at the tick's own now so every wait it judges shares one (AFK-11645).
  room: async (wait, todo, _world, { now }) => {
    const { roomWaitMet } = await import("./environments/room-wait");
    return await roomWaitMet(wait, todo, undefined, now);
  },
  // Its own sandbox copy (AFK-10914): its state and place written where they change, met once it is ready, failed or gone.
  copy: async (wait, todo) => {
    const { copyWaitMet } = await import("./environments/copy-wait");
    return await copyWaitMet(wait, todo);
  },
  session: null,
  sitting: null,
  card: null,
  role: null,
  origin: null,
  // Met by the verdict, which tells the Do (AFK-2863).
  guardrail: null,
  // Met, or held, by `listDueRests`' own query (AFK-1921).
  needs: null,
};

/**
 * Whether the sweep meets this wait now: at once for a retired kind, whose
 * revival says why, and otherwise by its reader. A reader that throws is
 * logged and read as not met, so one todo's wait never ends the tick.
 */
async function waitMetNow<W extends TodoWait>(wait: W, todo: Todo, world: ParkWorld, tick: ParkTick): Promise<boolean> {
  if (waitKind(wait).retired) return true;
  if (!isKnownWaitKind(wait.kind)) return false;
  const read = PARK_READERS[wait.kind] as ((wait: W, todo: Todo, world: ParkWorld, tick: ParkTick) => Promise<boolean>) | null;
  if (!read) return false;
  try {
    return await read(wait, todo, world, tick);
  } catch (e) {
    log.error("park-sweep", `the park sweep could not read ${todo.ref}'s ${wait.kind} wait`, e);
    return false;
  }
}

/**
 * When this todo's Do parked, and whether the user parked it: its newest
 * `do` session's last event, and how that session last ended. Null where
 * no Do has ever run on it.
 */
async function parkOf(todoId: string): Promise<{ since: string; byHand: boolean } | null> {
  const record = (await listSessionsFor("todo", todoId))
    .filter((s) => s.mode === "do")
    .at(-1);
  if (!record) return null;
  const end = await lastSessionEnd(record.id);
  return end ? { since: end.at, byHand: end.by === "you" } : null;
}

/** One tick. Returns what it did, for the suite. */
export async function parkSweep(
  world: ParkWorld = managerWorld,
  now = Date.now(),
): Promise<{ met: string[]; surfaced: string[] }> {
  const live = await world.liveTodoIds();
  const met: string[] = [];
  const surfaced: string[] = [];
  // A Verify that ended without recording a verdict (AFK-1746) lapses: its
  // round counts for nothing, and its Do's wait is met to say ask again. One
  // whose session never reached its first turn, a restart's cut included,
  // never ran, so it is queued again with its Do left parked (AFK-5298).
  for (const v of (await world.runningVerifies?.()) ?? []) {
    try {
      if (!(await world.verifyGone?.(v, now))) continue;
      const missed = (await world.verifyMissed?.(v)) ?? null;
      if (missed) await requeueUnstartedVerify(v, missed);
      else await lapseVerify(v);
    } catch (e) {
      log.error("park-sweep", `the park sweep could not read Verify round ${v.round} on ${v.todoId}`, e);
    }
  }
  // And a plan Verify's (AFK-1750), whose exploration is told to ask again.
  try {
    await world.lapseLostPlanVerifies?.(now);
  } catch (e) {
    log.error("park-sweep", "the park sweep could not read the plan Verify rounds", e);
  }
  const parked = (await listOpenOnActivity()).filter((t) => !live.has(t.id));
  // A landing that ended, or went, without the lander meeting its Do's wait
  // (AFK-2290): a server that died between the two writes, or one a
  // takeover marked interrupted.
  try {
    const lapsed = new Set((await world.meetLapsedLandings?.(parked.filter((t) => t.waitOn?.kind === "landing" && !t.waitMetAt))) ?? []);
    for (const t of parked) {
      if (!lapsed.has(t.id)) continue;
      met.push(t.id);
      t.waitMetAt = new Date(now).toISOString();
    }
  } catch (e) {
    log.error("park-sweep", "the park sweep could not read the landings parked Dos wait on", e);
  }
  // A round that ended without `tellDo` meeting its Do's wait (AFK-8526): a
  // server that stopped between the two writes.
  try {
    const ended = new Set((await world.meetEndedVerifies?.(parked.filter((t) => t.waitOn?.kind === "verify" && !t.waitMetAt), now)) ?? []);
    for (const t of parked) {
      if (!ended.has(t.id)) continue;
      met.push(t.id);
      t.waitMetAt = new Date(now).toISOString();
    }
  } catch (e) {
    log.error("park-sweep", "the park sweep could not read the Verify rounds parked Dos wait on", e);
  }
  // Each health wait's URL, read once for the met check, the never-met tell
  // and the line that says what it answered (AFK-10049).
  const health = new Map<string, HealthTick>();
  const healthReads = new Map<string, { todo: Todo; wait: HealthWait; tick: HealthTick; carries: Carries }>();
  for (const t of parked) {
    if (t.waitOn?.kind !== "health" || t.waitMetAt) continue;
    try {
      const tick = await world.healthRead(t.waitOn, t);
      health.set(t.id, tick);
      healthReads.set(t.id, { todo: t, wait: t.waitOn, tick, carries: (deployed, awaited) => world.healthCarries(deployed, awaited, t) });
    } catch (e) {
      log.error("park-sweep", `the park sweep could not read ${t.ref}'s health wait`, e);
    }
  }
  let healthNever = new Map<string, string>();
  try {
    healthNever = await noteHealthReads(healthReads, now);
  } catch (e) {
    log.error("park-sweep", "the park sweep could not read which health waits will never be met", e);
  }
  let impossible = new Map<string, string>();
  try {
    impossible = (await world.impossible?.(parked.filter((t) => t.waitOn && !t.waitMetAt), healthNever)) ?? impossible;
  } catch (e) {
    log.error("park-sweep", "the park sweep could not read which waits can no longer be met", e);
  }
  for (const todo of parked) {
    const wait = todo.waitOn;
    if (wait && !todo.waitMetAt && (await waitMetNow(wait, todo, world, { health, now }))) {
      await markWaitMet(todo.id);
      met.push(todo.id);
      continue;
    }
    // Read again before the stamp, as a surfacing is (AFK-654): a Do revived meanwhile has no wait to meet.
    const cannot = impossible.get(todo.id);
    if (cannot && !(await world.liveTodoIds()).has(todo.id) && (await markWaitImpossible(BY_PLATFORM, todo.id, cannot))) {
      met.push(todo.id);
      continue;
    }
    if (todo.parkSurfacedAt) continue;
    // A park its filer can do nothing about is not put to it (`surfacesToFiler`).
    if (wait && !waitKind(wait).surfacesToFiler) continue;
    // A clock rest still ahead named its wait, unless a todo that is work now
    // needs this one (AFK-600): then it holds that todo, and is judged like any
    // park — the backstop for a need written after the rest, or an escape
    // `rest_until` was given wrongly.
    if (
      todo.restAt &&
      Date.parse(todo.restAt) > now &&
      heldDependents((await needsForTodos([todo.id])).get(todo.id)?.neededBy ?? []).length === 0
    ) {
      continue;
    }
    // A failed try is tried again once the todo's backoff has run (AFK-548).
    if (startBackingOff(todo, now)) continue;
    const park = await parkOf(todo.id);
    if (!park || park.byHand) continue;
    if (now - Date.parse(park.since) < PARK_STALE_MS) continue;
    // One ask per wait (AFK-1924): the stuck check's walk already put it to the filer.
    if (await world.stuckAsked?.(todo.id, park.since)) continue;
    // Read again just before the stamp (AFK-654): the todo and the live set
    // above are store round trips old, and a Do revived, a todo closed or
    // taken off Activity, or another tick's stamp meanwhile is not a park to
    // surface. A conditional `markParkSurfaced` would close the last window.
    const fresh = await getTodo(todo.id);
    if (!fresh || fresh.state !== "open" || fresh.onActivityAt === null || fresh.parkSurfacedAt) continue;
    if ((await world.liveTodoIds()).has(todo.id)) continue;
    await markParkSurfaced(todo.id);
    try {
      await world.surface(todo.id, park.since);
    } catch (e) {
      log.error("park-sweep", `the park sweep could not surface ${todo.ref}`, e);
    }
    surfaced.push(todo.id);
  }
  if (met.length > 0) await world.nudge();
  try {
    await world.breakRouteLoops?.();
  } catch (e) {
    log.error("park-sweep", "the park sweep could not break a loop of routes", e);
  }
  try {
    await world.deliverHeld();
  } catch (e) {
    log.error("park-sweep", "the park sweep could not offer held questions again", e);
  }
  return { met, surfaced };
}

/**
 * The lines of a delivery's evidence that no wait lifts, read afresh
 * (AFK-6580), for `withdrawSpentDeliveryCards`. The delivery machinery is
 * imported only when a card stands for an evaluated delivery, as the ops wake
 * sweep imports it.
 */
export const stuckEvidence: StuckEvidence = async (productId, d) => {
  const product = await getProduct(productId);
  if (!product) return [];
  const now = await (await import("./delivery/deliver")).unmetNow(product, d);
  return typeof now === "string" ? [] : now.stuck;
};

let running = false;

/** A tick that logs rather than throws, and never overlaps a slow one. */
export async function tick(): Promise<void> {
  if (running) return;
  running = true;
  try {
    await parkSweep();
  } catch (e) {
    log.error("park-sweep", "the park sweep failed", e);
  }
  // A stored card nobody waits on any more is withdrawn here, not where the
  // Inbox reads it, so a GET never writes (AFK-721).
  try {
    await withdrawUnwaitedCards();
  } catch (e) {
    log.error("park-sweep", "the park sweep could not withdraw stored cards nobody waits on", e);
  }
  // A delivery's card whose delivery was superseded or ended another way
  // (AFK-4457), or whose evidence went unmet on a line no wait lifts
  // (AFK-6580): its Accept would run nothing.
  try {
    await withdrawSpentDeliveryCards(undefined, stuckEvidence);
  } catch (e) {
    log.error("park-sweep", "the park sweep could not withdraw delivery cards whose delivery moved on", e);
  }
  // A staged question whose subject moved on (AFK-1231): its todo closed, or
  // a path it names changed on main.
  try {
    await withdrawMovedSubjects();
  } catch (e) {
    log.error("park-sweep", "the park sweep could not withdraw staged questions whose subject moved on", e);
  } finally {
    running = false;
  }
}

/** The sweep's clock, started from `instrumentation.ts`: within seconds, then every minute. */
export const parkClock: ClockSpec = {
  name: "park sweep",
  everyMs: PARK_SWEEP_MS,
  tick: () => tick(),
};
