import { listAccounts, clearUsageLimit } from "./store/bound/accounts";
import { needsForTodos } from "./store/bound/needs";
import { getProduct, getTodo, listDueRests, listStartFailedTodos, listIncidentTodos, stampIncidentWait, clearIncidentWaits, incidentWaitsOf, recordStartFailure, todosByIds, setTodoRest, askReadiness } from "./store/bound/products";
import { listLimitedSessions, listUnmarkedWindowRests, clearSessionLimited, sessionsByIds } from "./store/bound/sessions";
import { getSetting, setSetting } from "./store/bound/settings";
import { recordCeilingFired, spendCeilingsReached } from "./store/bound/spend-ceilings";
import { byFiling } from "./filing-order";
import { killSwitchEngaged } from "./kill-switch";
import { reviveHeldOfTodo } from "./revive-hold";
import { type Verification, type HeldFlag, type QueueCell, type QueueProduct, type QueueStatus, type SessionEvent } from "./domain/chrome-status";
import { type Account, type PoolLevel } from "./domain/clients";
import { isLiveStatus, type SessionStatus } from "./domain/sessions";
import { type Todo, type ListedTodo, BY_PLATFORM, freshTodo, metByVerdict } from "./domain/todos";
import { missedRestLine } from "./rest";
import { nudge } from "./live";
import { keepResetAsks, keptResetAsks } from "./reset-asks-board";
import { takeUsedResets } from "./reset-seen";
import { inCountedCall, outsideCount } from "./store/connection";
import { outsideRequest } from "./request-note";
import { outsideReads } from "./store/reads";
import { leadership } from "./leader-gate";
import { startable } from "./needs";
import { liveStand, retryAt, standLine, type QueuedStand } from "./queued-stand";
import { didNotStartLine, startBackingOff, startRetryComing } from "./start-failure";
import { askForReadiness, awaitingReadiness, checksReadiness } from "./readiness";
import { readOrders, type Orders } from "./order-read";
import { liveDosByProduct, startOrder } from "./start-order";
import { paceGate } from "./pace-read";
import { readMeterGuard, tierOneGate, type MeterHold, type TierOneGate } from "./meter-guard";
import { isStalled, liveTodoSessions, readyClosures, type LiveSessionView } from "./ready";
import { slotHolders, slotsHeld, type SlotHolders } from "./slots";
import { runOutOf } from "./order-horizon";
import { sessionAccounts } from "./session-accounts";
import { sessionStarts } from "./session-starts";
import { type NothingOwed, sessionRevives } from "./session-revives";
import { anyReviving, isReviving } from "./revives-in-flight";
import { answerDelivery } from "./answer-delivery";
import { owedAnswers } from "./owed-answers";
import type { LiveSessionFace } from "./live-session-face";
import { liveSessions } from "./live-sessions";
import { refreshSpendCeiling, spendCeilingProductIds } from "./spend-ceiling";
import { admission, holdLine, type Admission, type AdmissionPath, type Hold } from "./admission";
import { sweepStartOf } from "./sweep-starts";
import type { SweepStartLane, SweepStartPassed } from "./domain/sweep-starts";
import { installedVersion } from "./installs";
import { backoffWait, holdWait, standingWait, startThrewWait, type IncidentWait } from "./incident-wait";
import { accountStopLine, credentialOf, WINDOW_STOP_LINE } from "./account-stop";
import { credentialFault, recheckCredentials } from "./credential-recheck";
import { refreshReadings } from "./reading-refresh";
import type { UsageRead } from "./account-check";
import { pushBudgetCrossings } from "./budget-crossings";
import { markHolds } from "./limit-marks";
import { pickForSession, unlessScopeUnread } from "./session-pick";
import { roomKeptLine } from "./hold-words";
import { pendPick, reservedNow, roomAsk, warmDoOf } from "./room-reading";
import { readPools, type PoolWorld } from "./pool-read";
import { heldLimit, poolHeldLine, type AccountPick } from "./account-pick";
import { resetWords } from "./usage-limit";
import { adoptionSettled } from "./adoption-grace";
import { nudgeClock, type ClockSpec } from "./clock";
import { onHub } from "./hub";
import { devServerAccountHold, todoAccountHold, todoPinPick } from "./account-holds";
import { pinnedHeldLine } from "./todo-account";
import { loadRoleWorld, type RoleWorld } from "./roles";
import { ceilingOf, cellOfProduct, localCell, shareQueue, weightsOf } from "./capacity";
import type { Cell, RoomJob } from "./cells/types";
import { markCredentialUnreadable } from "./store/bound/accounts";
import { listCells } from "./store/bound/cells";
import { getClient } from "./store/bound/clients";
import { tierOneUpkeep } from "./store/bound/delivery-lead";
import { recordSweepStart } from "./store/bound/sweep-starts";
import { recordHeldKillSwitch, recordHeldSweepFailed, recordHeldTick, type TickHold } from "./held-stretches";
import { endVerification, noteVerifyStartFailure, queuedVerifications } from "./store/bound/verifications";
import { log } from "./log";
import { startErrorWords } from "./start-error";

/**
 * The ready sweep (AFK-241, ADR 0028; AFK-1184, ADR 0084): start a Do on
 * the todos at the head of each product's order, as their needs allow, as
 * far as each cell has room (AFK-1188, `capacity.ts`), and pick up whatever
 * each close unblocks. The order is `order.ts`'s, derived from the Roadmap rows a
 * person placed, upkeep's own order at its share, and incidents first
 * (AFK-1181); held, iced, stopped and waiting work is not in it. No
 * product's order reaches into another's (ADR 0012): the products' heads
 * are taken in turn, beginning with the one with fewest Dos live, until
 * P7's pace shares the line out by money.
 *
 * Room is the cell's (AFK-1188). Off a hub, the machine afk runs on is one
 * cell, whose ceiling is a count of live Dos; on a hub, each client's cell
 * admits a Do by its memory (`roomForDo`). Across clients, a free slot goes
 * by the clients' shares of their cell (`pickByShare`, taken as `shareQueue`), incidents first. A
 * paused cell starts nothing; paused after running todos finish, its due
 * rests still revive, so the todos it runs can finish, and paused harder,
 * nothing of it revives until Resume. AFK-338's per-product caps and the
 * global cap retired with it.
 *
 * On a product that holds a sitting and has an ops manager, a todo in the
 * order is not a candidate until its readiness check has run (AFK-527,
 * `readiness.ts`): each tick asks for the check on whatever has entered
 * the order unchecked.
 *
 * One clock for the whole server, and it holds nothing of its own: what to
 * start is the order, liveness is the session manager's map, and everything
 * else is todo state. So a tick is idempotent and a restart simply carries
 * on. It never reads the `sessions` table for liveness — rows lie about
 * that, which is why ADR 0003's supervisor hung off the end hook instead,
 * and why this one hangs off neither.
 *
 * The halt rule is not stored either. A Do that ends without closing its
 * todo leaves it on Activity with nothing live (parked), and the sweep
 * never starts a todo that is on Activity; a person's Stop or reopen leaves
 * a stop's hold (`stoppedAt`), which only a person's Start or Lift the stop
 * (AFK-5674) lifts. So that
 * todo — and everything needing it — waits for a human. A need closed won't
 * do is never met, so its branch waits the same way. Nothing retries by
 * itself.
 */

/** How often the sweep looks. A tick is a few indexed reads and the live map. */
export const READY_SWEEP_MS = 15_000;

/**
 * How long after a Do stops being live the nudge ticks. `close_todo` writes
 * before the session goes non-live, so this is margin rather than a race.
 */
export const READY_NUDGE_SETTLE_MS = 3_000;

/** What a tick reads of the world beyond the store — the suite scripts it. */
export interface SweepWorld {
  /** Every live session on this instance, in the manager's sense. */
  liveSessions: () => LiveSessionView[];
  /**
   * Whether a Do's start or revive fits an account of its pool once the
   * sessions running there are counted (AFK-12491): the account and the
   * estimate its pick reserves, the room-kept reason where none fits, or
   * null where room is not read (none yet, a pinned todo). Absent holds
   * nothing.
   */
  roomFor?: (todo: ListedTodo, path: AdmissionPath, pools: PoolWorld, now: number) => Promise<RoomFit | null>;
  /**
   * Start a Do on this todo, as the Start route does after its gate — one
   * that goes back in the queue if its process never comes up (AFK-548).
   * Its session's id, where the world names it, goes on the start's record (AFK-4458).
   */
  startDo: (todoId: string) => void | string | Promise<void | string>;
  /**
   * Revive the Do resting on this todo, its hour come (AFK-407): null on a
   * revive, `NothingOwed` where a bare due stamp had nothing left under it
   * and nothing came up (AFK-9548), or why it cannot happen.
   */
  reviveRest: (todoId: string) => Promise<string | null | NothingOwed>;
  /**
   * On a hub (AFK-639): whether a Do on this product fits in its client's
   * cell now, or a queued Verify does (AFK-4749). Absent off a hub, where
   * only the caps count.
   */
  roomForDo?: (productId: string, job?: RoomJob, todoId?: string) => Promise<boolean>;
  /**
   * On a hub (AFK-4939): each cell's room, taken once at the tick's start and
   * spent down the order, as `roomsAtTick` reads it. The tick asks it in
   * place of `roomForDo`, where it is given.
   */
  roomsAtTick?: () => Promise<(productId: string, job?: RoomJob, todoId?: string) => Promise<boolean>>;
  /**
   * On a hub (AFK-6071): whether the room this todo's change Verify held is
   * handed to its Do and still unclaimed. Such a Do is revived ahead of
   * every other non-incident room. Absent reads as never.
   */
  roomHanded?: (todoId: string) => Promise<boolean>;
  /**
   * On a hub (AFK-2509): why no node of this product's cell can ever hold
   * its Do, or null. Such a Do fails on the sweep's tick rather than waiting
   * for room. Absent off a hub.
   */
  neverHoldsDo?: (productId: string) => Promise<string | null>;
  /** On a hub (AFK-2627): how many Dos wait ahead in this product's cell, where it places by Kubernetes, or null; ahead of a new Do, every session there waiting for room (AFK-4037). */
  dosAhead?: (productId: string, job?: RoomJob) => Promise<number | null>;
  /**
   * On a hub (AFK-4059): hold this todo's Do's room in its cell from before
   * the sweep revives or starts it until its own admit takes it, so the next
   * start in the same tick can't race it there; and give the hold back where
   * the revive or start didn't happen. A queued Verify's the same (AFK-4723),
   * held apart from its todo's Do's. Absent off a hub.
   */
  promiseRoom?: (todo: Pick<ListedTodo, "id" | "productId">, job?: "do" | "verify" | "verdict" | "new") => Promise<void>;
  releaseRoom?: (todo: Pick<ListedTodo, "id">, job?: "do" | "verify") => Promise<void>;
  /**
   * Open todos on Activity whose last start failed (AFK-548), and a retry of
   * the answers a failed revive left untold on one: whether it sent any.
   */
  startFailed: () => Promise<Todo[]>;
  retryAnswers: (todoId: string) => Promise<boolean>;
  /**
   * Whether the newest Do on a todo is a fresh start that never came up and
   * nothing else brings back (AFK-4262), and starting a fresh Do on it again,
   * left on Activity if that fails too. Absent reads as never.
   */
  freshStartNeverUp?: (todoId: string) => Promise<boolean>;
  retryStart?: (todoId: string) => Promise<void>;
  /**
   * Whether the parked Do on this todo is owed answers (AFK-589): a due
   * revive carrying them is held, not demoted, where its product's Ops
   * policy refuses new work. Absent reads as never.
   */
  owesAnswers?: (todoId: string) => Promise<boolean>;
  /**
   * Whether the newest Do on this todo is being brought back after its
   * runner was lost (AFK-9330): its due revive waits, its stamp kept, so the
   * lost revive tells what it is owed after the words of the loss, and the
   * sweep revives it once that revive ends without waking it. Absent reads
   * as never.
   */
  revivingDo?: (todoId: string) => Promise<boolean>;
  /**
   * Whether the runners spared at boot have all been adopted, or their grace
   * has run (AFK-705): until then the live list is short of their Dos. Asked
   * of the live sessions the tick's headroom was counted from (AFK-1341), so
   * a runner adopted after that read still holds the tick. Absent reads as
   * settled.
   */
  adoptionSettled?: (liveIds: string[]) => boolean;
  /**
   * Why a Do on this todo would wait for an account its owner may use
   * (AFK-1053), or null: a subscription serves only its holder. Absent
   * reads as never. `accountHolds` gives a tick one reading of the roles.
   */
  accountHold?: (todo: ListedTodo) => Promise<string | null>;
  accountHolds?: (pools?: PoolWorld) => (todo: ListedTodo) => Promise<string | null>;
  /**
   * On a hub, take every live session off an account its client's pick has
   * moved off, and revive it on the new one (AFK-2754's per-client rule).
   * Absent reads as never.
   */
  moveOffOldPicks?: (pools: PoolWorld) => Promise<string[]>;
  /**
   * Tell a session its account's usage window has reset (AFK-1230), reviving
   * it where it has ended: true where it was told. `movedTo` names the
   * account it runs on now, where that is another (AFK-2657). Absent reads
   * as never, and leaves the mark for a world that can.
   */
  wakeLimited?: (sessionId: string, accountName: string, movedTo?: string) => Promise<boolean>;
  /**
   * Start a queued Verify round's session (AFK-1746): null once it is under
   * way, or why it can't be. Absent reads as never, so a scripted world
   * starts none.
   */
  startVerify?: (v: Verification) => Promise<string | null>;
  /**
   * Check an account whose credential its provider refused (AFK-1983): a
   * one-turn sign-in, on a backoff, whose pass lifts the hold. Absent reads
   * as never, so a scripted world runs none.
   */
  checkCredential?: (account: Account) => Promise<{ signedIn: boolean }>;
  /**
   * Why an account's own credential can't be read, read before a start with
   * no spawn (AFK-1983): null where it reads, undefined where the read says
   * nothing of the account. Absent reads as never, so a scripted world's
   * made-up token paths stamp nothing.
   */
  credentialFault?: (account: Account) => string | null | undefined;
  /**
   * One short turn on a pooled subscription whose reading is stale
   * (AFK-2755): its usage, recorded as a session's is. Absent reads as
   * never, so a scripted world runs none.
   */
  readUsage?: (account: Account) => Promise<UsageRead>;
  /**
   * One read of a Kiro seat's credits (AFK-6742): GetUsageLimits from afk's
   * server, stored as its window and reconciled against the ledger. Absent
   * reads as never.
   */
  readCredits?: (account: Account) => Promise<{ refused: boolean }>;
}

const managerWorld: SweepWorld = {
  roomFor: roomFitOf,
  roomForDo: onHub() ? async (productId, job) => await (await import("./cells/sessions")).roomForDo(productId, job) : undefined,
  roomsAtTick: onHub() ? async () => (await import("./cells/sessions")).roomsAtTick() : undefined,
  neverHoldsDo: onHub() ? async (productId) => await (await import("./cells/sessions")).neverHoldsDo(productId) : undefined,
  dosAhead: onHub() ? async (productId, job) => await (await import("./cells/sessions")).dosAheadOf(productId, job) : undefined,
  promiseRoom: onHub() ? async (todo, job) => await (await import("./cells/sessions")).promiseDoRoom(todo.productId, todo.id, job) : undefined,
  releaseRoom: onHub() ? async (todo, job) => (await import("./cells/sessions")).releaseDoRoom(todo.id, job) : undefined,
  roomHanded: onHub() ? async (todoId) => (await import("./cells/sessions")).roomHandedTo(todoId) : undefined,
  liveSessions: () => liveSessions.listLive(),
  startDo: async (todoId) => (await sessionStarts.startTodoSession(todoId, undefined, "do", undefined, { fromSweep: true })).id,
  reviveRest: async (todoId) => await sessionRevives.reviveRest(todoId),
  startFailed: async () => await listStartFailedTodos(),
  retryAnswers: async (todoId) => await answerDelivery.retryAnswers(todoId),
  freshStartNeverUp: async (todoId) => await sessionStarts.freshStartNeverUp(todoId),
  retryStart: async (todoId) => {
    await sessionStarts.startTodoSession(todoId, undefined, "do", undefined, { fromSweep: true, retry: true });
  },
  owesAnswers: async (todoId) => await owedAnswers.owesAnswers(todoId),
  revivingDo: async (todoId) => anyReviving() && isReviving((await owedAnswers.parkedDoOf(todoId))?.id ?? ""),
  adoptionSettled: (liveIds) => adoptionSettled(liveIds),
  accountHolds: (pools) => {
    // The roles are read once per reading, and only if some unowned work
    // sits on a held subscription; the pools are the reading's own.
    let roles: Promise<RoleWorld> | undefined;
    const world = () => (roles ??= loadRoleWorld());
    return async (todo) => (await devServerAccountHold(todo, pools)) ?? (await todoAccountHold(todo, world, pools));
  },
  wakeLimited: async (sessionId, accountName, movedTo) => await sessionRevives.wakeAfterLimit(sessionId, accountName, movedTo),
  moveOffOldPicks: async (pools) => await sessionAccounts.moveOffOldPicks(pools),
  startVerify: async (v) => await sessionStarts.startVerifyRound("change", v),
  checkCredential: async (account) => await (await import("./account-check")).checkAccount(account),
  credentialFault,
  readUsage: async (account) => await (await import("./account-check")).readUsage(account),
  readCredits: async (account) => await (await import("./kiro-credits")).readKiroCredits(account),
};

/**
 * Whether a revive's hold is the Do's own (AFK-6071), not the cell's room
 * or a hold on the whole tick: a Do held so gives back the room its
 * Verify's verdict handed it.
 */
function ownHold(hold: Hold): boolean {
  return hold.kind !== "cell" && hold.kind !== "slots" && hold.kind !== "adoption";
}

/** One reading's account-hold check (AFK-1053): never, for a world that has none. */
function accountHoldsOf(world: SweepWorld, pools?: PoolWorld): (todo: ListedTodo) => Promise<string | null> {
  return world.accountHolds?.(pools) ?? world.accountHold ?? (async () => null);
}

/**
 * The levels with work on them this tick (AFK-2755): each product with work
 * that could start (a candidate or a due rest, whatever its account holds),
 * a todo session live, or a product session live.
 */
async function busyLevels(world: SweepWorld, waiting: { productId: string }[], liveOn: Set<string>): Promise<PoolLevel[]> {
  const products = new Set(waiting.map((t) => t.productId));
  for (const t of (await todosByIds([...liveOn])).values()) products.add(t.productId);
  const live = world.liveSessions().filter((s) => isLiveStatus(s.status));
  const unknown = live.filter((s) => !s.known).map((s) => s.id);
  const rows = unknown.length > 0 ? await sessionsByIds(unknown) : new Map();
  for (const s of live) {
    const row = s.known ?? rows.get(s.id);
    if (row?.altitude === "product") products.add(row.attachId);
  }
  return [...products].map((id) => ({ kind: "product", id }));
}

/** How soon a tick held for adoption looks again: a runner refused by a restarted server says hello at its next two-second look (AFK-11118). */
const ADOPTION_RECHECK_MS = 1_000;

/** `blockedProductIds`' whole answer: which products it refuses, and which rows are why. */
interface BlockedProducts {
  blocked: Set<string>;
  /** Every product whose spend ceiling was the reason at least one of its candidates was excluded this tick (AFK-342). */
  firedCeilings: Set<string>;
}

/**
 * Which of `productIds` a spend ceiling at or past its cap refuses to start
 * work under (AFK-342; its own table since AFK-1139). Also names which
 * ceilings actually did the blocking, so the caller can credit each with one
 * firing this tick — never for merely sitting at its cap with no candidate
 * in `productIds` to refuse, which would count nothing being asked rather
 * than something being stopped.
 */
async function blockedProductIds(productIds: Iterable<string>): Promise<BlockedProducts> {
  const reached = new Set((await spendCeilingsReached()).map((c) => c.productId));
  const blocked = new Set<string>();
  for (const id of productIds) if (reached.has(id)) blocked.add(id);
  return { blocked, firedCeilings: new Set(blocked) };
}

/**
 * Everything one tick knows, read once: the orders, the todos queued in
 * them, the live Dos, and the todos the sweep could start, in the order it
 * would start them.
 */
async function survey(world: SweepWorld, now: number, read?: Orders) {
  const orders = read ?? (await readOrders());
  const live = world.liveSessions();
  // The ids the headroom is counted from, for the adoption hold to judge
  // (AFK-1341): a second read later in the tick can find runners this one
  // missed, and settle a hold this headroom never counted.
  const liveIds = live.map((s) => s.id);
  const liveTodos = await liveTodoSessions(live);
  // The one count of what holds a slot (AFK-2287): live Dos (a Do only
  // answering another's questions holds none, AFK-673), live Verifies, and
  // running landings no live Do already counts.
  const holders = await slotHolders(live);
  const liveOn = new Set([...liveTodos.map((s) => s.todoId), ...holders.verifies.map((v) => v.todoId)]);
  const liveDos = holders.dos;
  const liveDosByProduct_ = await liveDosByProduct(orders, liveDos);
  // Everything queued, in the order the sweep would take it: incidents
  // first, oldest mark first, whether or not their row is placed
  // (AFK-1181), then each product's head in turn, in money (AFK-1187).
  const ready = (await startOrder(orders, liveDosByProduct_)).filter((t) => !liveOn.has(t.id));
  // A rest whose todo has something live on it is still finishing the turn
  // that called `rest_until`, or was spoken to — not due a revive.
  // So is one backing off a revive that failed (AFK-548): it is still due,
  // and is tried again once the backoff has run.
  // And one an open need holds (AFK-1921) waits for that need, whoever wrote it.
  const due = await listDueRests(new Date(now).toISOString());
  // And one whose Do a lost runner's revive is bringing back (AFK-9330),
  // which tells it what it is owed after the words of the loss.
  const dueRests: typeof due = [];
  for (const t of due) {
    if (t.heldByNeeds || liveOn.has(t.id) || startBackingOff(t, now)) continue;
    if (!(await world.revivingDo?.(t.id))) dueRests.push(t);
  }
  // But a Do idle on a met wait or a due rest is told it (AFK-4483): one a
  // server adopted never ended, and would otherwise hear nothing. One still
  // running is finishing the turn that parked it, which ends it.
  const idle = new Set(live.filter((s) => s.status === "idle").map((s) => s.id));
  const liveDoOn = new Set(liveTodos.filter((s) => s.isDo && !s.answering && idle.has(s.sessionId)).map((s) => s.todoId));
  const dueLive = due.filter((t) => !t.heldByNeeds && liveDoOn.has(t.id));
  const needsOf = (id: string) => orders.needs.get(id) ?? [];
  const { blocked, firedCeilings } = await blockedProductIds(
    new Set([...ready, ...dueRests].map((t) => t.productId)),
  );
  const products = new Map(
    await Promise.all([...new Set(ready.map((t) => t.productId))].map(async (id) => [id, await getProduct(id)] as const)),
  );
  const able = (t: ListedTodo) =>
    startable(t, needsOf(t.id)) &&
    // An incident starts unchecked (AFK-1181): it is live and broken
    // now, and the readiness check is asked only of placed work.
    (t.incidentAt !== null || !awaitingReadiness(t, products.get(t.productId) ?? null)) &&
    // A product afk doesn't manage has no Dos (AFK-2647).
    products.get(t.productId)?.managed !== false &&
    // A start that failed is tried again once its backoff has run (AFK-548).
    !startBackingOff(t, now);
  const candidates = ready.filter((t) => able(t) && !blocked.has(t.productId));
  // What a spend ceiling kept out of the candidates, which the record of held stretches counts (AFK-5364).
  const ceilinged = ready.filter((t) => able(t) && blocked.has(t.productId));
  // Off a hub, one cell holds every Do, and its ceiling is the headroom. On
  // a hub, each cell's memory is (`roomForDo`), so the count is unbounded.
  const local = await localCell();
  const ceiling = local ? ceilingOf(local) : null;
  return {
    orders,
    ready,
    liveOn,
    liveIds,
    liveDos,
    holders,
    dueRests,
    dueLive,
    blocked,
    candidates,
    ceilinged,
    local,
    headroom: ceiling === null ? Number.POSITIVE_INFINITY : ceiling - slotsHeld(holders),
    liveDosByProduct: liveDosByProduct_,
    firedCeilings,
  };
}

/**
 * Recompute every product's spend-ceiling reading from the ledger and write
 * it back, before the tick reads which ceilings are reached — cheap local queries, run
 * once per tick rather than on every `survey()` (including `queueStatus`'s
 * polling reads, which must stay side-effect free).
 */
async function refreshSpendCeilings(): Promise<void> {
  for (const productId of await spendCeilingProductIds()) {
    await refreshSpendCeiling(productId);
  }
}

/**
 * Lift each usage-limit stamp whose reset has passed (AFK-1230): the
 * account's Inbox line leaves with it, and the write tells every open page.
 */
async function liftPassedUsageLimits(now: number): Promise<void> {
  for (const a of await listAccounts()) {
    if (a.usageLimit && Date.parse(a.usageLimit.until) <= now) await clearUsageLimit(a.id);
  }
}

/**
 * The Dos a usage window rested whose product has moved off the account
 * they wait on (AFK-2657): the client's account changed, the default did
 * for a client with none, or the product went to another client. Each has
 * its mark lifted and its window rest brought forward to now, so the
 * due-rest pass this same tick revives it, and admission holds it there
 * only as any start on the account now is held. A rest that is no longer
 * the window's (its hour is not the mark's reset) is left alone, and one
 * whose account now is at a limit too waits as before.
 */
async function bringMovedRestsForward(pools: PoolWorld, now: number): Promise<void> {
  for (const s of await listLimitedSessions()) {
    if (!(s.altitude === "todo" && s.mode === "do") || Date.parse(s.limitedUntil) <= now) continue;
    const { holds, moved, backAt } = await markHolds(s, pools, now);
    // A wholly held pool (AFK-2754): the rest is brought forward to when its first account comes back.
    if (holds && backAt && Date.parse(backAt) < Date.parse(s.limitedUntil)) {
      const todo = await getTodo(s.attachId);
      if (todo?.state === "open" && todo.restAt && todo.restFor === "blocked" && Date.parse(todo.restAt) === Date.parse(s.limitedUntil)) {
        await setTodoRest(BY_PLATFORM, todo.id, { at: backAt, why: todo.restWhy ?? "", for: "blocked" });
      }
      continue;
    }
    if (!moved || holds) continue;
    await clearSessionLimited(s.id);
    const todo = await getTodo(s.attachId);
    if (!todo || todo.state !== "open" || !todo.restAt || todo.restFor !== "blocked") continue;
    if (Date.parse(todo.restAt) !== Date.parse(s.limitedUntil) && Date.parse(todo.restAt) > now) continue;
    await setTodoRest(BY_PLATFORM, todo.id, { at: new Date(now).toISOString(), why: todo.restWhy ?? "", for: "blocked" });
  }
}

/**
 * The Dos whose window rest outlived their mark (AFK-7651): a turn's
 * `clear` lifted it, or any other path did, and the rest stood until the
 * old reset. The newest `account_limited` event stands in for the mark,
 * read against the pick for its next spawn: any account in the pool with
 * room, the one it was marked on included once nothing holds it, brings the
 * rest forward to now, so the due-rest pass this same tick revives it. A
 * wholly held pool keeps it resting, brought forward only to when its first
 * account comes back.
 */
async function bringClearedRestsForward(pools: PoolWorld, now: number): Promise<void> {
  for (const r of await listUnmarkedWindowRests(new Date(now).toISOString())) {
    // A session whose scope can't be read keeps resting: nothing picks for it (AFK-13269).
    const pick = await unlessScopeUnread(pickForSession(r.sessionId, { pools, now, holder: false }));
    if (!pick) continue;
    const at = pick.account ? new Date(now).toISOString() : pick.backAt;
    if (!at || Date.parse(at) >= Date.parse(r.until)) continue;
    const todo = await getTodo(r.todoId);
    if (!todo || todo.state !== "open" || todo.restFor !== "blocked" || !todo.restAt || Date.parse(todo.restAt) !== Date.parse(r.until)) continue;
    await setTodoRest(BY_PLATFORM, todo.id, { at, why: todo.restWhy ?? "", for: "blocked" });
  }
}

/**
 * The sessions a usage window paused, once it no longer holds them
 * (AFK-1230): its reset has passed and its account is clear, or the
 * account they run on now is another that is not at a limit (AFK-2657,
 * `markHolds`). A Do's mark is lifted and nothing more: it rests on its
 * todo, and the due-rest pass revives it within the caps. Anything else is
 * told the window has reset, and revived where it has ended, under the
 * same adoption wait as a revive; one whose process runs on
 * the old account is revived onto the new one (`wakeAfterLimit`).
 */
async function wakeLimitedSessions(world: SweepWorld, pools: PoolWorld, held: boolean, now: number): Promise<void> {
  const marks = await listLimitedSessions();
  if (marks.length === 0) return;
  const names = new Map((await listAccounts()).map((a) => [a.id, a.name]));
  for (const s of marks) {
    const { holds, moved, accountNow } = await markHolds(s, pools, now);
    if (holds) continue;
    if (s.altitude === "todo") {
      await clearSessionLimited(s.id);
      continue;
    }
    if (held || !world.wakeLimited) continue;
    try {
      const name = names.get(s.limitedAccountId) ?? "Its account";
      if (!(await world.wakeLimited(s.id, name, moved ? accountNow?.name : undefined))) await clearSessionLimited(s.id);
    } catch (e) {
      log.error("ready-sweep", `the ready sweep could not wake ${s.id} after its usage window reset`, e);
    }
  }
}

const GLOBAL_STOP_FIRED_KEY = "global_spend_stop_fired_count";

/** How many ticks the global stop has actually held the sweep to nothing — this refusal's own count (AFK-342). */
export async function globalStopFiredCount(): Promise<number> {
  const n = Number.parseInt(await getSetting(GLOBAL_STOP_FIRED_KEY) ?? "", 10);
  return Number.isFinite(n) ? n : 0;
}

async function recordGlobalStopFired(): Promise<void> {
  await setSetting(GLOBAL_STOP_FIRED_KEY, String(await globalStopFiredCount() + 1));
}


/**
 * Ask the ops manager to check whatever has entered the order unchecked
 * (AFK-527): placing work is what readying was, so it asks by itself. An
 * incident starts unchecked, so is never asked. One statement per product
 * with anything to ask, and `askReadiness` leaves a todo already asked.
 */
async function askReadinessOfOrders(orders: Orders): Promise<void> {
  for (const order of orders.orders) {
    const unasked = order.sequence.filter(
      (t) => t.incidentAt === null && t.readinessCheckedAt === null && t.readinessAskedAt === null,
    );
    if (unasked.length === 0) continue;
    const product = await getProduct(order.productId);
    if (product && checksReadiness(product)) await askReadiness(unasked.map((t) => t.id));
  }
}

/**
 * One tick: start the todos at the head of each product's order that are
 * startable, as far as their cells have room (AFK-1188) — incidents first,
 * then a free slot to whichever client is furthest below its share of its
 * cell, skipping in place any candidate whose cell is paused or full.
 * Returns the ids of the todos it started. A started todo is on Activity, and so out of the
 * order (`setTodoOnActivity`).
 *
 * Two refusals, both AFK-342's. A candidate whose client's Claude account
 * has its own subscription window at its limit is skipped in place (AFK-429),
 * so clients on other accounts still start. Every product carrying a spend
 * ceiling gets its reading refreshed before `survey` reads which are reached, so
 * a product that crossed its ceiling since the last tick is excluded from
 * `candidates` this same tick rather than one tick late. Each ceiling
 * that actually excluded a candidate's product is credited with one firing —
 * see `blockedProductIds`.
 *
 * Two ticks never interleave: `tick` runs one at a time (AFK-654). On
 * Postgres every store call is a round trip another tick could run in, and
 * two ticks reading the same candidates and headroom would start two Dos on
 * one todo and overshoot the ceiling. `startTodoSession` puts its todo on
 * Activity before it returns, so a todo started by one tick is never a
 * candidate for the next.
 */
export async function sweep(world: SweepWorld = managerWorld, now = Date.now()): Promise<string[]> {
  // The kill switch (AFK-1062) holds every start and revive. Its rested Dos
  // are due now, so the first tick after its release revives them.
  if (await killSwitchEngaged()) {
    // The whole sweep is held, so every incident waiting says so (AFK-3995).
    await stampIncidents(await listIncidentTodos(), async () => holdWait({ kind: "kill-switch" }));
    await recordHeldKillSwitch(now, installedVersion());
    return [];
  }
  // A budget reached since the last tick pushes once (AFK-840), here and
  // never in a read, so a page's poll can't send it.
  try {
    await pushBudgetCrossings();
  } catch (e) {
    log.error("ready-sweep", "the budget pushes failed", e);
  }
  await liftPassedUsageLimits(now);
  try {
    await recheckCredentials({ check: world.checkCredential }, now);
  } catch (e) {
    log.error("ready-sweep", "the credential recheck failed", e);
  }
  // Every pool, read once this tick (AFK-2754): admission, the marks and the moves all ask it.
  let pools = await readPools(now);
  // A Claude reset the refresh read used comes off its count (AFK-10638), and the pools are read again to see it gone.
  try {
    if ((await takeUsedResets(pools.accounts.values())).length > 0) pools = await readPools(now);
    // What the Inbox asks of their holders, from these pools and the queue the last tick kept: nothing read where none holds any.
    if (await keepResetAsks(pools, keptQueue.__afkQueueStatus ?? null, now)) nudge();
  } catch (e) {
    log.error("ready-sweep", "the Claude resets' reads failed", e);
  }
  // Before the survey, so a Do whose pool's pick moved off a spent account
  // is a due rest this same tick (AFK-2657, AFK-2754).
  await bringMovedRestsForward(pools, now);
  // And a Do whose mark went while its rest stood (AFK-7651).
  await bringClearedRestsForward(pools, now);
  // Counted once per tick, and only where the stop actually held a start
  // back: an account at its limit with nothing waiting refused nothing.
  let heldByStop = false;
  await refreshSpendCeilings();
  const orders = await readOrders();
  await askReadinessOfOrders(orders);
  const { candidates, ceilinged, dueRests, dueLive, blocked, headroom, liveIds, liveOn, liveDos, firedCeilings, local } = await survey(
    world,
    now,
    orders,
  );
  for (const productId of firedCeilings) await recordCeilingFired(productId);
  // A stale pooled subscription with work on it gets a short turn (AFK-2755),
  // never awaited: the pick below uses the newest reading it has.
  try {
    // And one its holder is asked to use a reset on, held or not (AFK-10638).
    const asked = keptResetAsks().flatMap((a) => (a.when === "now" ? [a.accountId] : []));
    await refreshReadings(world, pools, await busyLevels(world, [...candidates, ...dueRests], liveOn), now, asked);
  } catch (e) {
    log.error("ready-sweep", "the usage readings refresh failed", e);
  }
  // After a restart, the runners still working are adopted at their first
  // hello (AFK-659), and until they are the live list is short of their Dos
  // and the headroom reads as the whole ceiling (AFK-705). So nothing starts
  // or revives until adoption has settled; a hand Start is outside this as
  // it is outside the ceiling. It is judged on the survey's own read of the
  // live list (AFK-1341): asked afresh, it can find every runner adopted
  // while the headroom still counts none of them.
  const heldForAdoption = !(world.adoptionSettled?.(liveIds) ?? true);
  if (heldForAdoption && world === managerWorld) setTimeout(tick, ADOPTION_RECHECK_MS).unref?.();
  // Answers a failed revive left untold are stamped due again (AFK-548); the
  // revive that tells them is the due-rest pass below, inside both caps
  // like every answer to a parked Do (AFK-589).
  // Read once for both of the passes that retry failed starts.
  const startFailed = await world.startFailed();
  await retryUntoldAnswers(world, startFailed, now);
  const started: string[] = [];
  // Each product's cell and client, read once a tick (AFK-1188).
  const cells = new Map<string, Promise<Cell | null>>();
  const cellFor = (productId: string) => {
    let c = cells.get(productId);
    if (!c) cells.set(productId, (c = cellOfProduct(productId)));
    return c;
  };
  const clients = new Map<string, Promise<string>>();
  const clientFor = (productId: string) => {
    let c = clients.get(productId);
    if (!c) clients.set(productId, (c = getProduct(productId).then((p) => p?.clientId ?? "")));
    return c;
  };
  // The credential of an account the tick is about to start work on is read
  // once, with no spawn (AFK-1983). One that can't be read is stamped, and
  // held as a stamped one is, so it costs no failed start; the slots it
  // would have filled go to other clients' work.
  // Since AFK-2754 the account a start would take is its pool's pick, and
  // one whose credential can't be read is passed over for the pool's next.
  const faulted = new Map<string, string>();
  const credentialRead = new Map<string, Promise<boolean>>();
  const credentialHolds = (account: Account): Promise<boolean> => {
    let held = credentialRead.get(account.id);
    if (!held) {
      held = (async () => {
        const fault = world.credentialFault?.(account);
        if (!fault) return false;
        await markCredentialUnreadable(account.id, fault);
        faulted.set(account.id, accountStopLine(account.name, { kind: "unreadable", credential: credentialOf(account) }));
        return true;
      })();
      credentialRead.set(account.id, held);
    }
    return held;
  };
  const stops = new Map<string, Promise<string | null>>();
  const poolStop = (productId: string): Promise<string | null> => {
    let stop = stops.get(productId);
    if (!stop) {
      stop = (async () => {
        const level = { kind: "product" as const, id: productId };
        for (;;) {
          const pick = pools.pickAt(level, { model: (a) => faulted.get(a.id) ?? null });
          if (!pick.account) {
            if (faulted.size === 0) return pools.heldLine(level);
            return poolHeldLine(pools.nameOf(pools.poolOf(level).from), pick, (iso) => resetWords(iso, now));
          }
          if (!(await credentialHolds(pick.account))) return null;
        }
      })();
      stops.set(productId, stop);
    }
    return stop;
  };
  // Every hold is decided in `admission.ts` (AFK-1111), from what this tick
  // read. A subscription serves only its holder (AFK-1053): work someone
  // else owns is skipped in place, as an account at its limit is, and moves
  // on once its client's account serves its owner or it's reassigned. A
  // product's pace (AFK-1187) holds new work only: nothing new once the
  // last seven days' spend reaches a week at it (AFK-3595); an incident
  // spends past it from its reserve. The meter
  // guard (AFK-1946) holds new work while its client's subscriptions' room
  // would not last until the next one is back (AFK-8265), every reading read
  // at once, and lets one tier-1 upkeep todo of each client past it (AFK-3084).
  // Each Do started lately, this tick's among them, spends from that room
  // before the rate shows it (AFK-11620).
  const meter = await readMeterGuard(now, pools);
  const tierOne = tierOneGate(await tierOneUpkeep(), liveDos.map((d) => d.todoId));
  // Each cell's room is taken once, here, and spent down the order (AFK-4939):
  // room that frees during the tick is the next tick's, and a cell that
  // refuses one todo room starts nothing more this tick.
  const roomForDo = (await world.roomsAtTick?.()) ?? world.roomForDo;
  const admit = admission({
    killSwitch: false,
    // A restored board's held revives (AFK-3342) stay due, and go on the first tick after the carry.
    reviveHeld: await reviveHeldOfTodo(),
    spendCeiling: async (productId) => (blocked.has(productId) ? ((await getProduct(productId))?.name ?? "This product") : null),
    room: local && headroom !== Number.POSITIVE_INFINITY ? { cell: local.name, ceiling: ceilingOf(local) ?? 0, free: headroom } : null,
    adoptionPending: heldForAdoption,
    accountStop: async (productId) => {
      const stop = await poolStop(productId);
      // Counted once per tick, and only where the stop actually held a start back.
      if (stop !== null) heldByStop = true;
      return stop;
    },
    holder: accountHoldsOf(world, pools),
    // A pinned todo's hold is its account's alone (AFK-7264), which the holder's reading already says.
    pinStop: accountHoldsOf(world, pools),
    cell: cellFor,
    roomForDo,
    neverHoldsDo: world.neverHoldsDo,
    dosAhead: world.dosAhead,
    pace: paceGate(orders.paces),
    meter: async (productId) => (await meter(productId))?.line ?? null,
    roomKept: async (todo, path) => {
      const fit = (await world.roomFor?.(todo, path, pools, now)) ?? null;
      if (fit && "held" in fit) return fit.held;
      if (fit) fits.set(todo.id, fit);
      else fits.delete(todo.id);
      return null;
    },
    tierOne,
  });
  // Each admitted Do's fit, so its start reserves its estimate on that account at once (AFK-12491).
  const fits = new Map<string, Extract<RoomFit, { accountId: string }>>();
  // A revive's session, given none, is the warm Do its fit read, where it
  // read one; a retried start's is null, since its spawn makes a new one (AFK-12794).
  const pend = (todo: ListedTodo, sessionId?: string | null): void => {
    const fit = fits.get(todo.id);
    if (fit) pendPick({ key: todo.id, sessionId: sessionId === undefined ? fit.sessionId : sessionId, accountId: fit.accountId, usd: fit.usd }, now, { keepAccount: true });
  };
  const isIncident = (t: Pick<Todo, "incidentAt">) => t.incidentAt !== null;
  // Due rests, longest-due first (AFK-407): a resting card is work already
  // in flight that gave its slot up on a promise, and the order's head is
  // new work. Counted against the cell's room like any start; one that cannot happen
  // is demoted to parked with the reason on its rest line. Answers owed to
  // a parked Do are one of these (AFK-589): its wait is met, and it revives
  // here with them rather than outside the caps. Its other holds leave it
  // due: an account's window resets, a cell resumes or frees a slot, and
  // it is revived on the first tick after. One no node of its cell can ever
  // hold has no tick after (AFK-2509), so it is demoted with why.
  const reviveDue = async (todo: Todo): Promise<void> => {
    // A Do its change Verify's verdict woke asks room as one (AFK-6072).
    const job = metByVerdict(todo.waitOn) ? "verdict" : "do";
    const hold = await admit.hold(todo, "revive", job);
    // Held for a reason of its own, a Do gives back the room its Verify handed it (AFK-6071):
    // the next tick's room is the next in the order's. Held for room, it keeps it.
    if (hold && ownHold(hold) && (await world.roomHanded?.(todo.id))) await world.releaseRoom?.(todo);
    if (hold?.kind === "never") {
      log.error("ready-sweep", `the ready sweep could not revive ${todo.ref}: ${hold.why}`);
      await setTodoRest(BY_PLATFORM, todo.id, { missed: missedRestLine(todo, hold.why) });
      return;
    }
    if (hold?.kind === "spend-ceiling") {
      // Held rather than demoted (AFK-589), as the account stop holds: its
      // answers are stored and it resumes once the limit clears.
      if (await world.owesAnswers?.(todo.id)) return;
      await setTodoRest(BY_PLATFORM, todo.id, { missed: missedRestLine(todo, "the spend ceiling on its product refuses new work") });
      return;
    }
    if (hold) return;
    // Its room is held before the revive, so a new Do this tick can't race it to its cell (AFK-4059).
    let missed: string | null | NothingOwed;
    try {
      // Inside the try (AFK-4173): a promise that throws is this revive's failure, not the tick's.
      await world.promiseRoom?.(todo, job);
      missed = await world.reviveRest(todo.id);
    } catch (e) {
      missed = e instanceof Error ? e.message : String(e);
    }
    // Nothing came up for it (AFK-9548): the room goes back, and nothing is demoted.
    if (missed && typeof missed === "object") {
      await world.releaseRoom?.(todo);
      return;
    }
    if (missed) {
      await world.releaseRoom?.(todo);
      const why = await startErrorWords(missed);
      log.error("ready-sweep", `the ready sweep could not revive ${todo.ref}: ${why}`);
      await setTodoRest(BY_PLATFORM, todo.id, { missed: missedRestLine(todo, why) });
      return;
    }
    started.push(todo.id);
    admit.take(todo, "revive");
    pend(todo);
  };
  // Fresh starts on Activity that never came up (AFK-4262), once their
  // backoff has run: work a person or the sweep already started, so admitted
  // as a revive is, ahead of new work, with its room promised first. One
  // that fails again stays on Activity and backs off for longer.
  const retries = await retriableStarts(world, startFailed, liveOn, now);
  const retryStart = async (todo: Todo): Promise<void> => {
    if (!world.retryStart) return;
    const hold = await admit.hold(todo, "revive");
    if (hold?.kind === "never") {
      log.error("ready-sweep", `the ready sweep could not start ${todo.ref} again: ${hold.why}`);
      await recordStartFailure(todo.id, didNotStartLine(hold.why));
      return;
    }
    if (retryHeld(hold)) return;
    // Past a full cell (AFK-5468) it waits in afk's queue for room, as the
    // Start it retries did, and no room is promised that it hasn't got.
    try {
      if (!hold) await world.promiseRoom?.(todo);
      await world.retryStart(todo.id);
    } catch (e) {
      await world.releaseRoom?.(todo);
      const why = await startErrorWords(e instanceof Error ? e.message : String(e));
      log.error("ready-sweep", `the ready sweep could not start ${todo.ref} again: ${why}`);
      await recordStartFailure(todo.id, didNotStartLine(why));
      return;
    }
    started.push(todo.id);
    admit.take(todo, "revive");
    pend(todo, null);
  };
  // Each queued Verify (AFK-1746), oldest first: it takes the slot its Do
  // gave back by parking, ahead of due revives and new work (AFK-4723),
  // admitted as a revive is, so it counts against the ceiling and never as a
  // start of a lane's share. Its room is promised before it starts, as a
  // Do's is (AFK-4059), and its own admit takes the promise over.
  const verifies: { v: Verification; todo: Todo }[] = [];
  if (world.startVerify) {
    for (const v of await queuedVerifications()) {
      const todo = await getTodo(v.todoId);
      if (!todo || todo.state !== "open") {
        // Its todo closed under it (AFK-2010): it would never start, so it
        // lapses, full or not, rather than waiting for good. Its Do is not
        // told, since its todo is closed.
        await endVerification(v.id, "lapsed", [], "its todo closed before a Verify could start");
        continue;
      }
      // A round whose start failed waits out its backoff, as a Do's start does (AFK-4781).
      if (startBackingOff(v, now)) continue;
      verifies.push({ v, todo });
    }
  }
  const startQueuedVerify = async (q: { v: Verification; todo: Todo }): Promise<boolean> => {
    const { v, todo } = q;
    if (!world.startVerify || admit.full()) return false;
    // Its room is a Verify's (AFK-4749): no Do waiting in afk's queue is ahead of it.
    if (await admit.hold(todo, "revive", "verify")) return false;
    let missed: string | null;
    try {
      await world.promiseRoom?.(todo, "verify");
      missed = await world.startVerify(v);
    } catch (e) {
      missed = e instanceof Error ? e.message : String(e);
    }
    if (missed) {
      await world.releaseRoom?.(todo, "verify");
      const why = await startErrorWords(missed);
      log.error("ready-sweep", `the ready sweep could not start ${todo.ref}'s Verify, round ${v.round}: ${why}`);
      // Counted for its backoff (AFK-4781), as a start that fails once under way is.
      await noteVerifyStartFailure(v.id, why).catch((e: unknown) => log.error("ready-sweep", `the ready sweep could not count ${todo.ref}'s failed Verify start`, e));
      return false;
    }
    started.push(v.todoId);
    admit.take(todo, "revive");
    return true;
  };
  // Why each incident tried this tick did not start (AFK-3995), for its stamp below.
  const incidentHeld = new Map<string, IncidentWait>();
  // What each start's record reads beside the orders (AFK-4458): what the
  // tick tried and could not start, and the lanes of what it started.
  const passed: SweepStartPassed[] = [];
  const tickStarts: { productId: string; lane: SweepStartLane }[] = [];
  // The first hold each product's work met this tick, for the record of held stretches (AFK-5364).
  const firstHeld = new Map<string, { hold: string; line: string; ref: string }>();
  const release = installedVersion();
  const recordStart = async (todo: ListedTodo, sessionId: string | null): Promise<void> => {
    try {
      const record = sweepStartOf({ orders, todo, list: candidates, started: new Set(started), passed, tickStarts, now, release, sessionId });
      tickStarts.push({ productId: todo.productId, lane: record.lane });
      await recordSweepStart(record);
    } catch (e) {
      log.error("ready-sweep", `the ready sweep could not record its start of ${todo.ref}`, e);
    }
  };
  const tryStart = async (todo: ListedTodo): Promise<boolean> => {
    const hold = await admit.hold(todo, "start");
    if (hold && todo.incidentAt !== null) incidentHeld.set(todo.id, holdWait(hold));
    if (hold) passed.push({ ref: todo.ref, hold: hold.kind, line: holdLine(hold) });
    if (hold && !firstHeld.has(todo.productId)) firstHeld.set(todo.productId, { hold: hold.kind, line: holdLine(hold), ref: todo.ref });
    // A Do no node of its cell can ever hold fails now (AFK-2509), as a start
    // whose process never came up does: the line its todo carries, and the
    // backoff its retries wait on, where room would hold it for good.
    if (hold?.kind === "never") {
      log.error("ready-sweep", `the ready sweep could not start ${todo.ref}: ${hold.why}`);
      await recordStartFailure(todo.id, didNotStartLine(hold.why));
      return false;
    }
    if (hold) return false;
    try {
      // A new Do's promise spends what its cell owes for landings that landed (AFK-8991).
      await world.promiseRoom?.(todo, freshTodo(todo) ? "new" : "do");
      const sessionId = startedSession(await world.startDo(todo.id));
      // Recorded against what the tick had started before it.
      await recordStart(todo, sessionId);
      started.push(todo.id);
      admit.take(todo, "start");
      pend(todo, sessionId);
      // Its spend counts against its pool's room before the next todo meets the guard (AFK-11620).
      meter.started(todo.id, todo.productId);
      return true;
    } catch (e) {
      await world.releaseRoom?.(todo);
      const threw = await startErrorWords(e instanceof Error ? e.message : String(e));
      log.error("ready-sweep", `the ready sweep could not start ${todo.ref}: ${threw}`);
      passed.push({ ref: todo.ref, hold: "threw", line: threw });
      if (!firstHeld.has(todo.productId)) firstHeld.set(todo.productId, { hold: "threw", line: threw, ref: todo.ref });
      if (todo.incidentAt !== null) incidentHeld.set(todo.id, startThrewWait(threw));
      return false;
    }
  };
  const held = () => admit.full() !== null;
  // Incident work first (AFK-1181, AFK-3995), whoever's it is: its due rests,
  // then its queued Verifies, then new incident Dos, each oldest mark first.
  // Then the rest: queued Verifies (AFK-4723), due rests, retried starts,
  // new work, all drawing on the room the tick took at its start (AFK-4939).
  const byMark = (a: Pick<Todo, "incidentAt">, b: Pick<Todo, "incidentAt">) => a.incidentAt!.localeCompare(b.incidentAt!);
  // A live Do's met wait (AFK-4483) takes no room, so it is told before anything is admitted.
  for (const todo of dueLive) {
    // Live, it holds its room already: none handed it at its Verify's verdict stays held (AFK-6071).
    if (await world.roomHanded?.(todo.id)) await world.releaseRoom?.(todo);
    const missed = await world.reviveRest(todo.id).catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
    if (typeof missed === "string") log.error("ready-sweep", `the ready sweep could not tell ${todo.ref}'s live Do its wait: ${await startErrorWords(missed)}`);
  }
  for (const todo of dueRests.filter(isIncident).sort(byMark)) await reviveDue(todo);
  for (const todo of retries.filter(isIncident).sort(byMark)) await retryStart(todo);
  for (const q of verifies.filter((q) => isIncident(q.todo)).sort((a, b) => byMark(a.todo, b.todo))) await startQueuedVerify(q);
  for (const todo of candidates.filter(isIncident)) {
    const all = admit.full();
    if (all) {
      // Never tried: the whole tick is held (adoption, a full cell).
      incidentHeld.set(todo.id, holdWait(all));
      continue;
    }
    await tryStart(todo);
  }
  // A Do whose own Verify's verdict handed it that round's room comes back into it first (AFK-6071).
  const handed = new Set<string>();
  for (const todo of dueRests) if (!isIncident(todo) && (await world.roomHanded?.(todo.id))) handed.add(todo.id);
  for (const todo of dueRests.filter((t) => handed.has(t.id))) await reviveDue(todo);
  for (const q of verifies.filter((q) => !isIncident(q.todo))) await startQueuedVerify(q);
  for (const todo of dueRests.filter((t) => !isIncident(t) && !handed.has(t.id))) await reviveDue(todo);
  for (const todo of retries.filter((t) => !isIncident(t))) await retryStart(todo);
  await wakeLimitedSessions(world, pools, heldForAdoption, now);
  // On a hub a client's sessions share one slot (AFK-2754): once its pick moves, none stays on the old account.
  if (!heldForAdoption && world.moveOffOldPicks) {
    try {
      await world.moveOffOldPicks(pools);
    } catch (e) {
      log.error("ready-sweep", "the ready sweep could not move sessions off their clients' old accounts", e);
    }
  }
  // Then each free slot to the client furthest below its share of its cell
  // (AFK-1188): live Dos over weight, lowest first. A client with nothing
  // to start is never picked, so its share is lent; ties go by the order.
  const waiting = candidates.filter((t) => !isIncident(t));
  if (waiting.length > 0 && !held()) {
    const clientOf = new Map<string, string>();
    for (const t of waiting) clientOf.set(t.id, await clientFor(t.productId));
    const live = new Map<string, number>();
    for (const d of liveDos) {
      const productId = (await getTodo(d.todoId))?.productId;
      if (!productId) continue;
      const client = await clientFor(productId);
      live.set(client, (live.get(client) ?? 0) + 1);
    }
    const weights = new Map<string, number>();
    const weighed = new Set<string>();
    for (const t of waiting) {
      const cell = await cellFor(t.productId);
      if (!cell || weighed.has(cell.id)) continue;
      weighed.add(cell.id);
      for (const [client, weight] of await weightsOf(cell)) weights.set(client, weight);
    }
    const queue = shareQueue(waiting, (t) => clientOf.get(t.id)!, weights);
    while (queue.size > 0 && !held()) {
      const next = queue.take(live)!;
      if (await tryStart(next)) {
        const client = clientOf.get(next.id)!;
        live.set(client, (live.get(client) ?? 0) + 1);
      }
    }
  }
  // Every open incident still off Activity says why it didn't start (AFK-3995).
  const tried = new Set(candidates.map((t) => t.id));
  // As the orders read them at the tick's start, less what this tick started.
  const incidents = [...orders.todos.values()].filter(
    (t) => t.incidentAt !== null && t.onActivityAt === null && !started.includes(t.id),
  );
  await stampIncidents(incidents, async (todo) => {
    const why = incidentHeld.get(todo.id);
    if (why) return why;
    if (tried.has(todo.id)) {
      const all = admit.full();
      return all ? holdWait(all) : null;
    }
    if (liveOn.has(todo.id)) return { kind: "live", line: "a session is live on it, so the sweep starts no Do there" };
    const standing = standingWait(todo, orders.needs.get(todo.id) ?? []);
    if (standing && standing.kind !== "needs") return standing;
    if (blocked.has(todo.productId)) {
      return holdWait({ kind: "spend-ceiling", product: (await getProduct(todo.productId))?.name ?? "This product" });
    }
    if (startBackingOff(todo, now)) return backoffWait(todo);
    return standing;
  });
  // Why each product's ready work waited this tick, where that changed (AFK-5364).
  const waitingOn = new Map<string, number>();
  for (const t of [...candidates, ...ceilinged]) waitingOn.set(t.productId, (waitingOn.get(t.productId) ?? 0) + 1);
  const whole = admit.full();
  const seen = new Map<string, TickHold>();
  for (const [productId, waiting] of waitingOn) {
    if (tickStarts.some((s) => s.productId === productId)) {
      seen.set(productId, { started: true, waiting });
      continue;
    }
    // Its head's hold; else the spend ceiling that kept its work out, or the whole tick's.
    const held =
      firstHeld.get(productId) ??
      (blocked.has(productId) ? holdOf({ kind: "spend-ceiling", product: (await getProduct(productId))?.name ?? "This product" }) : null) ??
      (whole ? holdOf(whole) : null) ?? { hold: "untried", line: "the tick tried none of its work", ref: null };
    seen.set(productId, { started: false, waiting, ...held });
  }
  await recordHeldTick(seen, now, release);
  if (heldByStop) await recordGlobalStopFired();
  if (world === managerWorld) await watchLiveDos();
  return started;
}

/** A hold as the record of held stretches names it, where no todo of the product was tried. */
const holdOf = (hold: Hold) => ({ hold: hold.kind, line: holdLine(hold), ref: null });

/**
 * What this process last stamped on each incident (AFK-3995), by id, or
 * null before its first stamp pass. A tick whose reasons match it writes
 * nothing, and one with nothing stamped and no incident waiting reads
 * nothing either: the ready tick's own budget holds it to that. The first
 * pass after boot clears whatever an earlier process left stamped. On
 * `globalThis`, as the tick's latch is, since the clock's bundle and the
 * routes' each run a copy of this module and must share one memo.
 */
const stampMemo = globalThis as unknown as { __afkIncidentStamped?: Map<string, string> | null };

/**
 * Stamp each open incident off Activity with why this tick didn't start it
 * (AFK-3995), where that differs from what it carries, with a log line for
 * each write; and clear the stamp from every todo it no longer describes. A
 * failure here is logged and never holds the sweep.
 */
async function stampIncidents(
  incidents: readonly ListedTodo[],
  why: (todo: ListedTodo) => Promise<IncidentWait | null>,
): Promise<void> {
  try {
    const last = stampMemo.__afkIncidentStamped ?? null;
    const stamped = new Map<string, string>();
    for (const todo of incidents) {
      const wait = await why(todo);
      if (!wait) continue;
      const key = `${wait.kind}\n${wait.line}`;
      stamped.set(todo.id, key);
      if (last?.get(todo.id) === key) continue;
      if (await stampIncidentWait(todo.id, wait)) log.info("ready-sweep", `${todo.ref} is an incident and waits: ${wait.line}`);
    }
    // Cleared where a stamp this process wrote no longer stands, and once after boot.
    const stale = !last || [...last.keys()].some((id) => !stamped.has(id));
    if (stale) await clearIncidentWaits([...stamped.keys()]);
    stampMemo.__afkIncidentStamped = stamped;
  } catch (e) {
    stampMemo.__afkIncidentStamped = null;
    log.error("ready-sweep", "the ready sweep could not stamp why its incidents wait", e);
  }
}

/**
 * Try again to tell each parked Do the answers its failed revive left
 * untold (AFK-548), once that todo's backoff has run — since AFK-589 by
 * stamping them due, for the due-rest pass to revive inside the caps. A Do
 * that comes up clears the failure; one that fails again counts another.
 */
async function retryUntoldAnswers(world: SweepWorld, startFailed: Todo[], now: number): Promise<void> {
  const live = new Set((await liveTodoSessions(world.liveSessions())).map((s) => s.todoId));
  for (const todo of startFailed) {
    if (live.has(todo.id) || startBackingOff(todo, now)) continue;
    try {
      await world.retryAnswers(todo.id);
    } catch (e) {
      log.error("ready-sweep", `the ready sweep could not retell ${todo.ref} its answers`, e);
    }
  }
}

/**
 * Whether a hold keeps the retry pass from starting a failed start again
 * (AFK-5468): every hold a revive meets but a full cell's. A person's Start
 * there waits in afk's queue for room, in the order it came, and so does
 * its retry, rather than waiting outside it while later Starts go ahead.
 */
export function retryHeld(hold: Hold | null): hold is Hold {
  return hold !== null && hold.kind !== "cell";
}

/**
 * The todos on Activity whose fresh start never came up and is due another
 * try (AFK-4262), oldest failure first: nothing live on them, no wait or rest
 * of theirs (the due-rest pass and `retryUntoldAnswers` bring a parked Do
 * back), its backoff run, and its newest Do one nothing else brings back.
 */
async function retriableStarts(world: SweepWorld, startFailed: Todo[], liveOn: Set<string>, now: number): Promise<Todo[]> {
  const neverUp = world.freshStartNeverUp;
  if (!neverUp || !world.retryStart) return [];
  const due: Todo[] = [];
  for (const todo of startFailed) {
    if (liveOn.has(todo.id) || startBackingOff(todo, now)) continue;
    if (await startRetryComing(todo, neverUp)) due.push(todo);
  }
  return due.sort((a, b) => (a.startFailedAt ?? "").localeCompare(b.startFailedAt ?? ""));
}

/**
 * The queue as the chrome reads it (AFK-253; AFK-1184; AFK-1188): each
 * cell's room and pause, the live Dos, how many todos are queued in the
 * products' orders, what starts next and where its product's order runs
 * out, and what the queue is stalled on — every todo in some queued todo's
 * closure that a human has to act on (parked, won't do, iced, scheduled, or
 * open and outside the order) — deduped, oldest filed first. One blocker can
 * stall many queued todos; it is named once.
 */
export async function queueStatus(world: SweepWorld = managerWorld, now = Date.now()): Promise<QueueStatus> {
  const { orders, ready, liveOn, liveDos, holders, dueRests, blocked, candidates, local } = await survey(world, now);
  const inOrder = new Set(orders.orders.flatMap((o) => [...o.inOrder]));
  const closures = await readyClosures(
    ready.map((t) => t.id),
    liveOn,
    inOrder,
    [...orders.todos.values()],
    now,
  );
  const stalledOn = new Map<string, ListedTodo>();
  for (const todo of ready) {
    const closure = closures.get(todo.id)!;
    if (isStalled(true, closure)) {
      for (const t of [...closure.blockedBy.map((b) => b.todo), ...closure.marks]) {
        stalledOn.set(t.id, t);
      }
    }
  }
  // Every pool, read once for this reading (AFK-2754).
  const pools = await readPools(now);
  // What waits for an account its owner may use (AFK-1053), in the sweep's order.
  const accountHold = accountHoldsOf(world, pools);
  const heldForAccount: ListedTodo[] = [];
  for (const todo of [...candidates, ...dueRests.filter((t) => !blocked.has(t.productId))]) {
    if (await accountHold(todo)) heldForAccount.push(todo);
  }
  const meter = await readMeterGuard(now, pools);
  // Tier-1 upkeep past the guard (AFK-3084): each reader takes a fresh gate, so what it lets past is what the sweep would.
  const tierOneRows = await tierOneUpkeep();
  const tierOne = () => tierOneGate(tierOneRows, liveDos.map((d) => d.todoId));
  // A Kubernetes-placed cell's room, as the sweep's start would meet it (AFK-4037): where it holds, the cell and how many wait ahead.
  const room =
    world.roomForDo && world.dosAhead
      ? async (t: ListedTodo) => {
          const job: RoomJob = t.incidentAt === null ? "new" : "incident";
          const ahead = await world.dosAhead!(t.productId, job);
          if (ahead === null || (await world.roomForDo!(t.productId, job))) return null;
          // A paused cell says so first, as admission meets its pause first.
          const cell = await cellOfProduct(t.productId);
          return cell && !cell.pause ? { cellId: cell.id, cell: cell.name, ahead } : null;
        }
      : undefined;
  // Room on its pool's accounts, as the sweep's admission would meet it (AFK-12491), read from what is kept alone.
  const roomKept = world.roomFor
    ? async (t: ListedTodo) => {
        const fit = await world.roomFor!(t, "start", pools, now).catch(() => null);
        return fit && "held" in fit ? { level: pools.nameOf(pools.poolOf({ kind: "product", id: t.productId }).from), line: fit.held } : null;
      }
    : undefined;
  const products = await queueProducts({ orders, ready, dueRests, closures, candidates, blocked, liveDos, heldForAccount, meter, tierOne, pools, now, room, roomKept });
  const cells = await queueCells(local, holders);
  return {
    cells,
    // What holds a slot (AFK-2041): on the local cell, its every holder, as
    // the headroom counts them; on a hub, each cell's live Dos.
    live: local ? slotsHeld(holders) : holders.dos.length,
    // A due rest waits on headroom as the order does, so the pill counts it
    // with them and its amber names the hold (AFK-407).
    queued: ready.length + dueRests.length,
    heldForAccount: heldForAccount.map((t) => t.ref),
    heldForAccountProducts: heldForAccount.map((t) => t.productId),
    stalledOn: [...stalledOn.values()].sort(byFiling).map((t) => t.ref),
    products,
    held: await heldFlags({ cells, local, waiting: [...ready, ...dueRests.filter((t) => !blocked.has(t.productId))], candidates, heldForAccount, holding: local ? slotsHeld(holders) : holders.dos.length, orders, meter, tierOne, pools }),
  };
}

/**
 * What holds work back, for the status bar's Held pill (AFK-1274): read off
 * the holds the sweep decides, one entry per thing. A cell paused, or over
 * its ceiling; an account at its limit or stopped on money,
 * with the work it holds; work waiting for an account its owner may use;
 * and, where nothing is working while work waits and none of those says
 * why, a ceiling of 0 or every waiting product's pace spent. A cell that is
 * only full is never here: that is the sweep doing what it was told, and a
 * product's pace holding its own starts while others run is the Roadmap's.
 * The one exception is an incident (AFK-4027): each open one the sweep
 * passed over is named, whatever held it, a full cell included.
 */
async function heldFlags(q: {
  cells: QueueCell[];
  local: Cell | null;
  /** Queued todos and due rests the Ops policy doesn't refuse. */
  waiting: ListedTodo[];
  candidates: ListedTodo[];
  heldForAccount: ListedTodo[];
  /** How many slots are held, as `QueueStatus.live` says. */
  holding: number;
  orders: Orders;
  /** Why the meter guard holds a product's new work (AFK-1946). */
  meter: (productId: string) => Promise<MeterHold | null>;
  /** A fresh gate on the tier-1 upkeep it lets past (AFK-3084), for each use. */
  tierOne: () => TierOneGate;
  pools: PoolWorld;
}): Promise<HeldFlag[]> {
  const flags: HeldFlag[] = [];
  const cellIdOf = new Map<string, string | null>();
  for (const t of q.waiting) {
    if (!cellIdOf.has(t.productId)) cellIdOf.set(t.productId, (await cellOfProduct(t.productId))?.id ?? null);
  }
  const waitingIn = (cellId: string) => q.waiting.filter((t) => cellIdOf.get(t.productId) === cellId).length;
  for (const c of q.cells) {
    if (c.pause) {
      flags.push({ kind: "paused", cell: c.name, by: c.pause.by, at: c.pause.at, strength: c.pause.strength, live: c.live, waiting: waitingIn(c.id) });
    } else if (c.ceiling !== null && c.live > c.ceiling) {
      flags.push({ kind: "over", cell: c.name, live: c.live, ceiling: c.ceiling });
    }
  }
  // Wholly held pools (AFK-2754), with the work each holds, oldest filed first.
  // A pool of one reads as its account always has; a pool of several names
  // its level and the account that comes back first.
  const heldByStop = new Set<string>();
  const held = new Map<string, { pool: ReturnType<PoolWorld["poolOf"]>; stop: string; refs: ListedTodo[] }>();
  for (const t of q.waiting) {
    // A todo pinned to an account (AFK-7264) never waits on its pool: its own account's flag is below.
    if (t.accountId) continue;
    const level = { kind: "product" as const, id: t.productId };
    const stop = q.pools.heldLine(level);
    if (stop === null) continue;
    const pool = q.pools.poolOf(level);
    const key = pool.from.kind === "all" ? "all" : `${pool.from.kind}:${pool.from.id}`;
    const h = held.get(key) ?? { pool, stop, refs: [] };
    h.refs.push(t);
    heldByStop.add(t.id);
    held.set(key, h);
  }
  for (const h of held.values()) {
    const backAt = q.pools.backAt(h.pool.level);
    const pick = q.pools.pickAt(h.pool.level);
    const first = (!pick.account && pick.passed.find((p) => p.until === backAt)) || pick.passed[0];
    const limit = heldLimit(first, h.stop);
    flags.push({
      kind: "account",
      account: first?.accountName ?? q.pools.nameOf(h.pool.from),
      stop: limit ? null : h.stop,
      ...(limit && limit !== "week" ? { limit } : {}),
      resetsAt: limit ? (first?.until ?? null) : null,
      refs: h.refs.sort(byFiling).map((t) => t.ref),
      ...(h.pool.members.length > 1 ? { pool: { name: q.pools.nameOf(h.pool.from), size: h.pool.members.length, backAt } } : {}),
    });
  }
  // Todos pinned to an account its stop holds (AFK-7264), by account, each flagged as a pool of one is.
  const pinnedHeld = new Map<string, { account: string; stop: string | null; limit?: "ceiling" | "credits"; resetsAt: string | null; refs: ListedTodo[] }>();
  for (const t of q.heldForAccount) {
    if (!t.accountId) continue;
    const pick = await todoPinPick({ productId: t.productId, owner: t.owner, accountId: t.accountId }, undefined, q.pools);
    if (pick.account) continue;
    const first = pick.passed[0];
    const limit = heldLimit(first, first?.why);
    const h = pinnedHeld.get(t.accountId) ?? {
      account: first?.accountName ?? "Its pinned account",
      stop: limit ? null : pinnedHeldLine(pick, q.pools.now),
      ...(limit && limit !== "week" ? { limit } : {}),
      resetsAt: limit ? (first?.until ?? null) : null,
      refs: [],
    };
    h.refs.push(t);
    heldByStop.add(t.id);
    pinnedHeld.set(t.accountId, h);
  }
  for (const h of pinnedHeld.values()) {
    flags.push({ kind: "account", account: h.account, stop: h.stop, ...(h.limit ? { limit: h.limit } : {}), resetsAt: h.resetsAt, refs: h.refs.sort(byFiling).map((t) => t.ref) });
  }
  // A client's subscriptions held by the meter guard (AFK-1946), with the new work they hold, oldest filed first.
  // The tier-1 upkeep it lets past, one per client (AFK-3084), is not held:
  // `admits` plays the sweep's starts to say which. Only what has a Do live
  // or resting is named as having started anyway, read from a gate nothing
  // starts on.
  const admits = q.tierOne();
  const flying = q.tierOne();
  const metered = new Map<string, { hold: MeterHold; refs: ListedTodo[]; started: Set<string> }>();
  const heldIds = new Set(q.heldForAccount.map((t) => t.id));
  for (const t of q.candidates) {
    if (t.incidentAt !== null || heldIds.has(t.id) || heldByStop.has(t.id)) continue;
    const hold = await q.meter(t.productId);
    if (!hold) continue;
    const m = metered.get(hold.line) ?? { hold, refs: [], started: new Set<string>() };
    for (const ref of flying.inFlight(t.productId)) m.started.add(ref);
    metered.set(hold.line, m);
    if (admits.past(t.id)) {
      admits.started(t.id);
      continue;
    }
    m.refs.push(t);
  }
  for (const { hold, refs, started } of metered.values()) {
    if (refs.length === 0) continue;
    flags.push({
      kind: "meter",
      client: hold.clientName,
      ahead: hold.ahead,
      ...(hold.why.rule === "room" ? { room: true as const } : {}),
      accounts: hold.accountIds.length,
      ...(hold.seats ? { seats: hold.seats } : {}),
      ...(hold.when ? { when: hold.when } : {}),
      ...(hold.points !== undefined ? { points: hold.points } : {}),
      line: hold.line,
      refs: refs.sort(byFiling).map((t) => t.ref),
      ...(started.size > 0 ? { started: [...started] } : {}),
    });
  }
  // A pinned todo's holder is its account's, flagged above (AFK-7264).
  const ownerHeld = q.heldForAccount.filter((t) => !t.accountId);
  if (ownerHeld.length > 0) {
    const clients = new Map<string, { name: string; slug: string }>();
    for (const t of ownerHeld) {
      const clientId = (await getProduct(t.productId))?.clientId;
      const client = clientId && !clients.has(clientId) ? await getClient(clientId) : null;
      if (client) clients.set(client.id, { name: client.name, slug: client.slug });
    }
    flags.push({ kind: "holder", refs: ownerHeld.map((t) => t.ref), clients: [...clients.values()] });
  }
  // Nothing working while work waits, and nothing above saying why.
  if (flags.length === 0 && q.holding === 0 && q.waiting.length > 0) {
    if (q.local && ceilingOf(q.local) === 0) {
      flags.push({ kind: "no-room", cell: q.local.name, waiting: q.waiting.length });
    } else if (q.candidates.length > 0) {
      const pace = paceGate(q.orders.paces);
      if (q.candidates.every((t) => pace.hold(t) !== null)) flags.push({ kind: "pace", waiting: q.waiting.length });
    }
  }
  // Every open incident the sweep passed over (AFK-4027), oldest mark first, with why from its stamp (AFK-3995).
  const marked = [...q.orders.todos.values()]
    .filter((t) => t.state === "open" && t.incidentAt !== null && t.onActivityAt === null)
    .sort((a, b) => a.incidentAt!.localeCompare(b.incidentAt!) || byFiling(a, b));
  const stamps = await incidentWaitsOf(marked.map((t) => t.id));
  for (const t of marked) {
    const stamp = stamps.get(t.id);
    if (!stamp) continue;
    const slug = (await getProduct(t.productId))?.slug;
    if (slug) flags.push({ kind: "incident", ref: t.ref, slug, markedAt: t.incidentAt!, line: stamp.line });
  }
  return flags;
}

/**
 * Each cell's room as the chrome says it (AFK-1188): the local cell off a
 * hub, with its ceiling and everything holding one of its slots (AFK-2041);
 * on a hub every cell joined, its room its memory, so no ceiling, with its
 * live Dos. Each with its pause.
 */
async function queueCells(local: Cell | null, holders: SlotHolders): Promise<QueueCell[]> {
  const of = (cell: Cell, live: number): QueueCell => ({
    id: cell.id,
    name: cell.name,
    kind: cell.kind,
    ceiling: ceilingOf(cell),
    live,
    pause: cell.pause,
  });
  if (local) return [of(local, slotsHeld(holders))];
  const byCell = new Map<string, number>();
  for (const d of holders.dos) {
    const productId = (await getTodo(d.todoId))?.productId;
    const cellId = productId ? (await cellOfProduct(productId))?.id : null;
    if (cellId) byCell.set(cellId, (byCell.get(cellId) ?? 0) + 1);
  }
  // A cell placed by Kubernetes says its pods' running and waiting (AFK-2627).
  const { cellQueue } = await import("./cells/sessions");
  return (await listCells()).map((c) => {
    const queue = cellQueue(c.id);
    return { ...of(c, byCell.get(c.id) ?? 0), ...(queue ? { queue: { running: queue.running, waiting: queue.waiting } } : {}) };
  });
}

/**
 * `queueStatus` product by product (AFK-979), from what its survey already
 * read: Overview counts the queue and Working at a client or a product off
 * it, and says what holds them and where each order runs out. The accounts
 * at their limit and the limits at their line are read once; the live Dos'
 * starts in one batch.
 */
async function queueProducts(q: {
  orders: Orders;
  ready: ListedTodo[];
  dueRests: ListedTodo[];
  closures: Awaited<ReturnType<typeof readyClosures>>;
  candidates: ListedTodo[];
  blocked: Set<string>;
  liveDos: { todoId: string; sessionId: string }[];
  heldForAccount: ListedTodo[];
  meter: (productId: string) => Promise<MeterHold | null>;
  /** A fresh gate on the tier-1 upkeep the guard lets past (AFK-3084), for each use. */
  tierOne: () => TierOneGate;
  pools: PoolWorld;
  now: number;
  /** Where a Kubernetes-placed cell holds this todo's start for room (AFK-4037), its cell and how many wait ahead; absent off a hub. */
  room?: (t: ListedTodo) => Promise<{ cellId: string; cell: string; ahead: number } | null>;
  /** Where room on its pool's accounts is kept for the sessions running there (AFK-12491), its level and R; absent holds nothing. */
  roomKept?: (t: ListedTodo) => Promise<{ level: string; line: string } | null>;
}): Promise<QueueProduct[]> {
  const out = new Map<string, QueueProduct>();
  const of = (productId: string): QueueProduct => {
    let p = out.get(productId);
    if (!p) {
      p = { productId, queued: 0, stalled: 0, live: 0, liveSince: null, next: null, runOutAt: null, accountAtLimit: false, accountStop: null, accountHeld: 0, overCeiling: false, paceHold: null, meterHold: null };
      out.set(productId, p);
    }
    return p;
  };
  for (const t of q.ready) {
    const p = of(t.productId);
    p.queued += 1;
    if (isStalled(true, q.closures.get(t.id)!)) p.stalled += 1;
  }
  for (const t of q.dueRests) of(t.productId).queued += 1;
  const heldIds = new Set(q.heldForAccount.map((t) => t.id));
  for (const t of q.heldForAccount) of(t.productId).accountHeld += 1;
  // Its next start's pace hold (AFK-1266), as the sweep's gate reads it.
  const pace = paceGate(q.orders.paces);
  // Which next start the guard lets past, as the sweep would, one per client (AFK-3084).
  const admits = q.tierOne();
  for (const [at, t] of q.candidates.entries()) {
    const p = of(t.productId);
    if (!p.next && !heldIds.has(t.id)) {
      p.next = { ref: t.ref, at };
      p.paceHold = pace.hold(t);
      // The meter guard, where the pace lets it start (AFK-1946): admission meets the pace first.
      // Tier-1 upkeep it lets past is not held by it (AFK-3084).
      if (!p.paceHold && t.incidentAt === null) {
        if (admits.past(t.id)) admits.started(t.id);
        else p.meterHold = (await q.meter(t.productId))?.line ?? null;
      }
      // Room on its pool's accounts (AFK-12491), then in its cell (AFK-4037), where nothing before it holds it.
      if (!p.paceHold && !p.meterHold) Object.assign(p, await nextRoom(t, q));
    }
  }
  // Every product with an order, so Overview can say where one runs out
  // even while nothing in it is startable.
  // A run-out whose schedule can't be read is left empty (AFK-5795): one
  // whose own averages failed, or whose cell's schedule failed, such as a
  // cell holding such a product (AFK-8864), while every other cell's reads
  // whole. The chrome answers without it, and the read logged its own failure.
  for (const order of q.orders.orders) {
    if (order.rows.some((r) => r.state === "placed") || out.has(order.productId)) {
      of(order.productId).runOutAt = await runOutOf(order, q.orders, q.now).then(
        (r) => r.at,
        () => null,
      );
    }
  }
  const started = await sessionsByIds(q.liveDos.map((d) => d.sessionId));
  for (const d of q.liveDos) {
    const productId = (await getTodo(d.todoId))?.productId;
    if (!productId) continue;
    const p = of(productId);
    p.live += 1;
    const at = started.get(d.sessionId)?.createdAt ?? null;
    if (at && (!p.liveSince || at < p.liveSince)) p.liveSince = at;
  }
  // What has a Do live or resting, from a gate nothing starts on.
  const flying = q.tierOne();
  for (const p of out.values()) {
    // Only a wholly held pool holds its work (AFK-2754).
    const stop = q.pools.heldLine({ kind: "product", id: p.productId });
    p.accountAtLimit = stop !== null;
    p.accountStop = stop;
    // A pool out of room is what holds it, as admission meets it first (AFK-1946).
    if (stop !== null) {
      p.meterHold = null;
      p.roomKept = null;
      p.roomHold = null;
    }
    // Where its guard holds, the tier-1 upkeep that started anyway (AFK-3084).
    const started = flying.inFlight(p.productId);
    const guard = started.length > 0 ? await q.meter(p.productId) : null;
    if (guard) p.meterStarted = { line: guard.line, refs: started };
    if (q.blocked.has(p.productId)) p.overCeiling = true;
  }
  return [...out.values()].sort((a, b) => a.productId.localeCompare(b.productId));
}

/** What holds a product's next start for room: its pool's accounts kept for their running sessions (never an incident's), else its cell's room. */
async function nextRoom(t: ListedTodo, q: Pick<Parameters<typeof queueProducts>[0], "room" | "roomKept">): Promise<Pick<QueueProduct, "roomKept" | "roomHold">> {
  const kept = t.incidentAt === null ? ((await q.roomKept?.(t)) ?? null) : null;
  if (kept) return { roomKept: kept };
  return q.room ? { roomHold: await q.room(t) } : {};
}

/** What a queued card's reason reads of its todo. */
export type QueuedTodo = Pick<Todo, "productId" | "owner"> & Partial<Pick<Todo, "id" | "startFailedAt" | "startFailedWhy" | "startFailures">>;

/**
 * Why the parked Do on this todo, its answers saved, has not resumed yet
 * (AFK-626): the hold the sweep would stop its revive at, as `admission.ts`
 * decides it (AFK-1111). The
 * caller has already decided the todo is queued (`answersQueued`).
 */
export async function queuedReasonFor(todo: QueuedTodo, world: SweepWorld = managerWorld): Promise<string> {
  return await queuedReasons(world)(todo);
}

/**
 * `queuedReasonFor` for every queued card one request draws (AFK-722): the
 * facts that are the whole platform's — the kill switch, the live Dos, the
 * adoption hold, the accounts at their limit — are read once, on
 * the first card that asks, and each product's own once per product,
 * however many cards wait. It reads no orders: a revive needs none.
 */
export function queuedReasons(world: SweepWorld = managerWorld, now = Date.now()): (todo: QueuedTodo) => Promise<string> {
  const { stand } = revivalReads(world, now);
  return async (todo) => standLine(await stand(todo), now);
}

/** `queuedReasons`' stand unworded (AFK-14642), its admission reading the pools handed in rather than its own. */
export function queuedStands(pools: Promise<PoolWorld>, world: SweepWorld = managerWorld, now = Date.now()): (todo: QueuedTodo) => Promise<QueuedStand> {
  return revivalReads(world, now, pools).stand;
}

/**
 * The hold on each failed start the retry pass would try again now
 * (AFK-5468), as `retryHeld` reads it, worded as a queued card's reason
 * is, or null where none holds it: what a retry's card says in place of a
 * next try that is already due. `job` reads it as that job's, as a queued
 * Verify round's is (AFK-4781). Read as `queuedReasons` reads, once per
 * request, and asked only of a card whose backoff has run.
 */
export function retryHolds(world: SweepWorld = managerWorld, now = Date.now()): (todo: QueuedTodo, job?: AdmissionJob) => Promise<string | null> {
  const { hold } = revivalReads(world, now);
  return async (todo, job) => {
    const held = await hold(todo, job);
    return retryHeld(held) ? holdLine(held) : null;
  };
}

/** The job admission reads a hold as: a Do's, or a Verify's (AFK-4781). */
type AdmissionJob = Parameters<Admission["hold"]>[2];

/** The reads `queuedReasons` and `retryHolds` share, each made once on the first card that asks. */
function revivalReads(world: SweepWorld, now: number, pooled?: Promise<PoolWorld>) {
  const cells = new Map<string, Promise<Cell | null>>();
  const cellFor = (productId: string) => {
    let c = cells.get(productId);
    if (!c) cells.set(productId, (c = cellOfProduct(productId)));
    return c;
  };
  // A hub's per-product cell asks, once per product (AFK-4086), as `cellFor` is:
  // each card asked them again though the answer is its product's. `roomForDo`
  // stays per card, since it takes the todo (AFK-6071).
  const nevers = new Map<string, Promise<string | null>>();
  const neverHoldsDo = world.neverHoldsDo;
  const neverOf = neverHoldsDo
    ? (productId: string) => {
        let n = nevers.get(productId);
        if (!n) nevers.set(productId, (n = neverHoldsDo(productId)));
        return n;
      }
    : undefined;
  const aheads = new Map<string, Promise<number | null>>();
  const dosAhead = world.dosAhead;
  // Keyed by job too: a new Do's count is every session waiting for room (AFK-4037).
  const aheadOf = dosAhead
    ? (productId: string, job: RoomJob = "do") => {
        const key = `${productId} ${job}`;
        let a = aheads.get(key);
        if (!a) aheads.set(key, (a = dosAhead(productId, job)));
        return a;
      }
    : undefined;
  // The ceilings at their cap, read once for every product a card is on (AFK-2957), as `blockedProductIds` reads them.
  let reached: Promise<Set<string>> | undefined;
  const spendCeilings = new Map<string, Promise<string | null>>();
  const spendCeilingOf = (productId: string) => {
    let p = spendCeilings.get(productId);
    if (!p) {
      reached ??= spendCeilingsReached().then((rows) => new Set(rows.map((c) => c.productId)));
      spendCeilings.set(
        productId,
        (p = reached.then(async (at) => (at.has(productId) ? ((await getProduct(productId))?.name ?? "This product") : null))),
      );
    }
    return p;
  };
  let admit: Promise<Admission> | undefined;
  // What the sweep passes a due rest over for before admission is asked
  // (AFK-4059), as `survey` reads it: its Verify, or another of its
  // sessions, still live.
  let liveOn: Promise<{ verifying: Set<string>; live: Set<string> }> | undefined;
  // The slot holders, read once for both (AFK-2957).
  let holding: Promise<Awaited<ReturnType<typeof slotHolders>>> | undefined;
  const holdersOf = (live: ReturnType<SweepWorld["liveSessions"]>) => (holding ??= slotHolders(live));
  const readLive = async () => {
    const live = world.liveSessions();
    const [todos, holders] = await Promise.all([liveTodoSessions(live), holdersOf(live)]);
    return { verifying: new Set(holders.verifies.map((v) => v.todoId)), live: new Set(todos.map((t) => t.todoId)) };
  };
  const read = async (): Promise<Admission> => {
    const live = world.liveSessions();
    // The sweep's own count (AFK-2287), so a parked card's line says full
    // exactly when the sweep's headroom is spent.
    // Side by side (AFK-2869): none reads another's answer, and Activity waits on the lot.
    const [holders, local, pools, kill, reviveHeld] = await Promise.all([
      holdersOf(live),
      localCell(),
      pooled ?? readPools(),
      killSwitchEngaged(),
      reviveHeldOfTodo(),
    ]);
    const held = slotsHeld(holders);
    const ceiling = local ? ceilingOf(local) : null;
    return admission({
      killSwitch: kill !== null,
      reviveHeld,
      spendCeiling: spendCeilingOf,
      room: local && ceiling !== null ? { cell: local.name, ceiling, free: ceiling - held } : null,
      adoptionPending: !(world.adoptionSettled?.(live.map((s) => s.id)) ?? true),
      accountStop: async (productId) => pools.heldLine({ kind: "product", id: productId }),
      holder: accountHoldsOf(world, pools),
      pinStop: accountHoldsOf(world, pools),
      cell: cellFor,
      roomForDo: world.roomForDo,
      neverHoldsDo: neverOf,
      dosAhead: aheadOf,
      // Room on its pool's accounts, as the sweep's revive meets it (AFK-12491), from what is kept alone.
      roomKept: world.roomFor
        ? async (todo, path) => {
            const fit = await world.roomFor!(todo, path, pools, now).catch(() => null);
            return fit && "held" in fit ? fit.held : null;
          }
        : undefined,
    });
  };
  // The one decider of a queued card's reason (AFK-14642): `queuedReasons` words it, `read_queue` cuts it.
  const stand = async (todo: QueuedTodo): Promise<QueuedStand> => {
    const live = liveStand(await (liveOn ??= readLive()), todo.id);
    const retry = live ? null : retryAt(todo, now);
    if (live) return live;
    return retry !== null ? { kind: "backoff", at: retry, why: todo.startFailedWhy ?? null } : { kind: "hold", hold: await hold(todo) };
  };
  // With a job, as a queued Verify's next try is read (AFK-4781): a Do's otherwise.
  const hold = async (todo: QueuedTodo, job?: AdmissionJob): Promise<Hold | null> => await (await (admit ??= read())).hold(todo as ListedTodo, "revive", job);
  return { stand, hold };
}

/**
 * The nudge: when a live Do stops being live, tick after a settle, so a close
 * starts what it unblocked within seconds rather than within an interval. An
 * optimisation only — with it gone the interval still gets there. Every live
 * Do is watched, hand-started ones included, since each frees a slot. The
 * pattern is `SessionManager.watchRoute`'s.
 */
const watched = new WeakSet<LiveSessionFace>();

async function watchLiveDos(): Promise<void> {
  for (const { sessionId, isDo } of await liveTodoSessions(managerWorld.liveSessions())) {
    const session = liveSessions.get(sessionId);
    if (!isDo || !session || watched.has(session)) continue;
    watched.add(session);
    const onEvent = (event: SessionEvent) => {
      if (event.type !== "status") return;
      const { status } = event.payload as { status: SessionStatus };
      if (isLiveStatus(status)) return;
      session.emitter.off("event", onEvent);
      setTimeout(tick, READY_NUDGE_SETTLE_MS).unref?.();
    };
    session.emitter.on("event", onEvent);
    // No longer live, so no status will say so (AFK-654): the live list
    // above is a store round trip old, and a Do that ended in it would
    // otherwise free its slot unannounced until the interval.
    if (!isLiveStatus(session.status)) {
      session.emitter.off("event", onEvent);
      setTimeout(tick, READY_NUDGE_SETTLE_MS).unref?.();
    }
  }
}

/**
 * A tick that logs rather than throws — what the clock, the nudge and Start
 * run. It also sends the ops manager any readiness check that is due
 * (AFK-527), so a todo readied on a sitting product is asked about within
 * the same tick that holds it.
 */
export async function tick(): Promise<void> {
  // One at a time, and a call that lands mid-tick is not lost: it runs once
  // more when this one ends, since what it was nudged for may have happened
  // after this tick read the board.
  if (ticks.ticking) {
    ticks.again = true;
    return;
  }
  ticks.ticking = true;
  try {
    do {
      ticks.again = false;
      await tickOnce();
    } while (ticks.again);
  } finally {
    ticks.ticking = false;
  }
}

/**
 * Nudge the sweep from a request that doesn't wait on it: a Place, a Roadmap
 * move, a pace or a pool. The tick is the sweep's work, not the request's,
 * so it runs outside the request's note and its count (AFK-1806), and a
 * request's statements are its own (AFK-3676).
 */
export function nudgeTick(): void {
  outsideRequest(() => outsideCount(() => void tick()));
}

/**
 * One tick at a time across every copy of this module (AFK-800): `tick` is
 * called from instrumentation's copy and from routes' and tools' (ask close,
 * the park sweep, a hand-back), which are separate bundles. With the latch
 * per copy, two ticks read one freed slot and both started its candidate.
 */
const latch = globalThis as unknown as { __afkReadyTicking?: { ticking: boolean; again: boolean } };
const ticks = (latch.__afkReadyTicking ??= { ticking: false, again: false });

/**
 * One sweep, and where it throws, the error logged and its open held
 * stretches turned to `sweep-failed` (AFK-7148), so an hour it fails in
 * reads as the fault rather than as the hold before it.
 */
export async function sweepOnce(world: SweepWorld = managerWorld, now = Date.now()): Promise<void> {
  try {
    await sweep(world, now);
  } catch (e) {
    log.error("ready-sweep", "the ready sweep failed", e);
    await recordHeldSweepFailed(now, installedVersion(), e);
  }
}

async function tickOnce(): Promise<void> {
  await sweepOnce();
  try {
    await askForReadiness();
  } catch (e) {
    log.error("ready-sweep", "the readiness ask failed", e);
  }
  try {
    await keepQueueStatus();
  } catch (e) {
    log.error("ready-sweep", "the Ready queue's status failed", e);
  }
}

const keptQueue = globalThis as unknown as {
  __afkQueueStatus?: QueueStatus;
  /** Before the first tick, the survey on its way, which every request asking meanwhile shares. */
  __afkQueueSurvey?: Promise<QueueStatus>;
  /** Before the first tick, the last survey's answer and when it began (AFK-9482). */
  __afkQueueSurveyed?: { at: number; status: QueueStatus };
};

/**
 * The queue as this tick left it, kept for the chrome (AFK-723). Every tab's
 * `/api/status` ran the sweep's whole survey on every nudge; now the tick
 * that has just surveyed the board reads it once and every poll is served
 * that. A read nudges nothing, so a queue that changed nudges here: the pill
 * moves on a start or a ceiling press as it did. What changes without a tick (an
 * icing, say) shows within the interval.
 */
async function keepQueueStatus(): Promise<void> {
  const before = keptQueue.__afkQueueStatus;
  const now = await queueStatus();
  keptQueue.__afkQueueStatus = now;
  if (before && JSON.stringify(before) !== JSON.stringify(now)) nudge();
}

/**
 * The queue for `/api/status`: the last tick's, or before the first a
 * survey of its own. Requests that ask while one is on its way share it
 * (AFK-1806): at a restart every tab asks at once, and each survey is
 * hundreds of statements.
 *
 * Before the first tick the survey's answer is kept too (AFK-9482): a new
 * leader's ticks wait on its first sweep, and every nudge meanwhile had
 * `/api/status` survey again, so people's first looks ran some 90 more
 * statements than a settled one. It is served as it is for the sweep's
 * interval, and after that while one survey behind it, nobody's request,
 * brings it up to date, nudging where it moved, as a tick's keep does. Only
 * a survey begun since this process took the lease is kept (`keptSurvey`).
 */
export async function currentQueueStatus(): Promise<QueueStatus> {
  if (keptQueue.__afkQueueStatus) return keptQueue.__afkQueueStatus;
  // A call the suite is counting surveys afresh, as the read memo does, so a budget measures the read.
  if (inCountedCall()) return await queueStatus();
  const kept = keptSurvey(keptQueue.__afkQueueSurveyed);
  if (kept) {
    if (Date.now() - kept.at >= READY_SWEEP_MS && !keptQueue.__afkQueueSurvey) {
      void outsideReads(() => outsideRequest(() => outsideCount(() => sharedSurvey()))).catch((e) =>
        log.error("ready-sweep", "the Ready queue's survey failed", e),
      );
    }
    return kept.status;
  }
  return await sharedSurvey();
}

/**
 * The one survey on its way, begun where none is, which keeps its answer
 * once it ends and nudges where that moved from the answer kept before.
 */
function sharedSurvey(): Promise<QueueStatus> {
  if (keptQueue.__afkQueueSurvey) return keptQueue.__afkQueueSurvey;
  const at = Date.now();
  const survey = (keptQueue.__afkQueueSurvey = queueStatus()
    .then((status) => {
      const before = keptSurvey(keptQueue.__afkQueueSurveyed);
      keptQueue.__afkQueueSurveyed = { at, status };
      if (before && JSON.stringify(before.status) !== JSON.stringify(status)) nudge();
      return status;
    })
    .finally(() => {
      if (keptQueue.__afkQueueSurvey === survey) keptQueue.__afkQueueSurvey = undefined;
    }));
  return survey;
}

/**
 * A survey's answer, where it may be served: where the lease is off, any;
 * on a hub, only one begun since this process took the lease, since a
 * standby's pre-warm survey reads no live sessions of its own.
 */
export function keptSurvey(
  surveyed: { at: number; status: QueueStatus } | undefined,
  standing = leadership(),
): { at: number; status: QueueStatus } | null {
  if (!surveyed) return null;
  if (!standing) return surveyed;
  const since = standing.since();
  return since !== null && surveyed.at >= since ? surveyed : null;
}

/**
 * The sweep's clock, from `instrumentation.ts` beside the surface sweep: a
 * mark set before a restart should go on starting todos with or without a
 * browser. A run asked for mid-tick runs once more after it, as `tick`'s own
 * latch does for its other callers.
 *
 * Starting it lets answers reaching a parked Do look at once rather than
 * within the interval (AFK-589): a nudge is a timer, so a delivery made
 * inside a tick — the untold-answers retry — never runs one tick inside
 * another.
 */
export const readyClock: ClockSpec = {
  name: "ready sweep",
  everyMs: READY_SWEEP_MS,
  coalesce: 0,
  onStart: () => {
    (globalThis as unknown as { __afkNudgeReadySweep?: () => void }).__afkNudgeReadySweep = () => nudgeClock("ready sweep");
  },
  tick: () => tick(),
};

/** The session a start's world names, where it names one (AFK-4458). */
const startedSession = (id: void | string): string | null => (typeof id === "string" ? id : null);

/** A Do's fit, as the sweep's admission reads it (AFK-12491): the account and estimate its pick reserves, or the room-kept reason. */
export type RoomFit = { accountId: string; usd: number; sessionId: string | null } | { held: string };

/**
 * Whether a Do fits an account of its product's pool once the sessions
 * running there are counted: a fresh Do's stretch at its todo's size, its
 * own reservation left out, and for a revive the account its Do is warm on
 * kept first, as the spawn's pick keeps it. Read from the kept reading and
 * the pools alone, so a page asking it of every queued card reads nothing
 * more for each. Null where room is not read: a todo pinned to an account,
 * no reading yet, or no estimate.
 */
export async function roomFitOf(todo: ListedTodo, path: AdmissionPath, pools: PoolWorld, now: number): Promise<RoomFit | null> {
  // No reading, or a pinned todo: nothing waits for room, and nothing more is read (AFK-12491).
  if (todo.accountId || !reservedNow(now)) return null;
  const level = { kind: "product" as const, id: todo.productId };
  const warm = path === "revive" ? warmDoOf(todo.id, now) : null;
  const work = { job: "do", size: todo.size ?? null, except: warm ? [todo.id, warm.sessionId] : todo.id };
  const room = await roomAsk(work, pools.poolOf(level).members, now, true);
  return room ? fitOf(pools.pickAt(level, { keep: warm?.accountId ?? null, room }), room.need, warm?.sessionId ?? null, pools.nameOf(pools.poolOf(level).from)) : null;
}

/** A pick with room kept as a Do's fit: its account and estimate, R where none fits, or null where neither applies. */
function fitOf(pick: AccountPick, need: number | null, sessionId: string | null, level: string): RoomFit | null {
  if (pick.account) return need === null ? null : { accountId: pick.account.id, usd: need, sessionId };
  return pick.roomKept ? { held: roomKeptLine(level) } : null;
}
