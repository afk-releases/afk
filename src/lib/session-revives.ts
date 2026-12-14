import { putOnActivity } from "./activity";
import { MOVE_REASON, evictionCause, gib, moveReason, podEndPayload, podWentLine } from "./cells/moves";
import { RUNNER_DIED_LINE } from "./runner-protocol";
import { podEndMessage } from "./cells/session-report";
import { stalledAtLoss, stalledWords } from "./cells/pressure";
import { clientOf, moveDiskFull, movePressured, type PodMove } from "./cells/sessions";
import { diskFullAtEnd } from "./cells/disk-full";
import { diskEndLine, diskMoveWords } from "./cells/disk-words";
import type { CellPodEnd } from "./cells/types";
import type { DeferredQuestion } from "./domain/cards";
import { type HarnessSession, isLiveStatus, isResumable, isRetiredMode } from "./domain/sessions";
import { BY_PLATFORM, type Todo, type TodoWaitState, byPersonIf } from "./domain/todos";
import { type HeldAnswers, heldAnswers, heldWaitOf } from "./held-answers";
import { type DoClaims, doClaims } from "./do-claims";
import { answersAsFiler } from "./job-profiles";
import { killSwitchEngaged, refuseOnKillSwitch } from "./kill-switch";
import type { LiveSessionFace, UserInput } from "./live-session-face";
import { liveSessions } from "./live-sessions";
import { lostAtRevive } from "./lost-call-tells";
import { isAbandoned } from "./needs";
import { log } from "./log";
import { isDraftCard } from "./loose-end-drafts";
import { dialsFor, modelScopeOf } from "./model-dials";
import { afkOwnReady, isOpenBaoOutage } from "./openbao";
import { whenOpenBaoOk } from "./openbao-watch";
import { type Owed, type Untellable, owedAnswers } from "./owed-answers";
import { callerFor } from "./reach";
import { DoRefused, type ReachResult, type ReachRun, reachRun } from "./reach-run";
import { callerSees } from "./ref-sight";
import { heldDependents } from "./rest";
import { heldWhy, refuseOnReviveHold, reviveHold } from "./revive-hold";
import { isReviving, markReviving, unmarkReviving } from "./revives-in-flight";
import { liveRoles } from "./role-sessions";
import { liveLink } from "./runner-link";
import { RUNNER_REVIVE } from "./runner-revive";
import { sessionAccounts } from "./session-accounts";
import { assertSessionsWired } from "./session-factories";
import { type SessionLauncher, sessionLauncher } from "./session-launcher";
import { originRef } from "./session-rows";
import type { SessionSpec } from "./session-spec";
import { endsForDo, specFor, waitFor } from "./session-specs";
import { endedForGood } from "./start-failure";
import { heldQuestionsDeliveredTo, heldQuestionsFor, untoldHeldAnswersFor } from "./store/bound/deferred-questions";
import { claimDo, doClaimHolder } from "./store/bound/leases";
import { needsOf, needsSinceStart } from "./store/bound/needs";
import { claimTodoWait, clearStartFailure, getTodo, markAnswersDue, restoreTodoWait, setTodoRest, setTodoWait, todoWaitOf } from "./store/bound/products";
import { appendSessionEvent, clearSessionLimited, firstPromptBySession, getSession, lastRunnerRevive, mintSessionRef, podEndsBetween, recordSessionStatus, routeHoldOf, sessionEndedSince, todoEditedSinceStop } from "./store/bound/sessions";
import { LIMIT_RESET_EVENT } from "./usage-limit";
import { waitLabel } from "./wait-kinds";
import { needEndsFor } from "./wait-loops";
import { type PlatformText, RUNNER_DIED_MESSAGE, RUNNER_DIED_RESTARTED_MESSAGE, RUNNER_LOST_MESSAGE, afterRestart, limitMovedMessage, limitResetMessage, restRevivalMessage, runnerDiskFullMessage, runnerMovedMessage, staleParkMessage, todoEditedMessage, waitCarriesOutcome, withLostCalls } from "./wakes";
/**
 * Rests revived and sessions brought back (AFK-178, AFK-407, AFK-658,
 * AFK-2837), moved out of `session-manager.ts` by AFK-5223 (SM6 of
 * AFK-5132's plan): a person's words to a session that has stopped, a Do's
 * rest at its hour or its wait met, a runner lost at a boot or dead while
 * this server ran, a pod a cell moved or lost, a usage window that has
 * reset, and a stale park put to its filer.
 */

/** What a person hears where a session on its way out would not go (AFK-2366). */
export const STILL_LEAVING =
  "the session is still ending: the process is still running past the finish, so nothing was sent and the rest still applies. Try again in a minute";

const g = globalThis as unknown as {
  __afkRunnerRevives?: Map<string, number>;
  __afkPodMoves?: Map<string, { move: PodMove; at: number }>;
  __afkRunnerDeaths?: Map<string, number>;
};

/**
 * When each session was last revived after its runner died while this
 * server ran (AFK-2837), on `globalThis` beside the live map (AFK-800):
 * instrumentation and the route handlers are separate bundles holding
 * separate copies of this module. What keeps a runner that cannot stay up
 * from being revived in a loop.
 */
const runnerRevives = (g.__afkRunnerRevives ??= new Map<string, number>());
/**
 * Sessions their cell moved (AFK-2624), by id, with when: what the revive
 * after the loss says and asks. Its runner's end can come before the cell's
 * word of why, so a move counts for `RUNNER_REVIVE.moveHeldMs` either side
 * of it.
 */
const podMoves = (g.__afkPodMoves ??= new Map<string, { move: PodMove; at: number }>());
/**
 * The newest runner death each session's revive tries are on (AFK-11809),
 * so a quiet death's wait for its move stops once a later death of the same
 * session has its own tries, rather than both taking the one move.
 */
const runnerDeaths = (g.__afkRunnerDeaths ??= new Map<string, number>());

/** A dead session's row read since its death no longer `error`: brought back meanwhile (AFK-11809). */
function livesAgain(record: HarnessSession | "retry"): boolean {
  return record !== "retry" && record.status !== "error";
}

/** The move that took this session's pod, where its cell said so close to when it was lost. */
function moveNear(sessionId: string, lostAt: number): PodMove | null {
  const held = podMoves.get(sessionId);
  return held && Math.abs(held.at - lostAt) <= RUNNER_REVIVE.moveHeldMs ? held.move : null;
}

/**
 * The move a cell told an earlier server of, close to when this session was
 * lost (AFK-4414), read from its stored `cell_moved` and `pod_ended`: what a
 * boot's revive does with it, as `moveNear` holds it in memory. A move
 * written before it carried its reason and ask is no move here; one written
 * before it carried the kubelet's words (AFK-4728) takes them from its
 * `pod_ended`, where that has them.
 */
async function storedPodEnd(sessionId: string, lostAt: number): Promise<PodMove | null> {
  const { moved, ended } = await podEndsBetween(sessionId, new Date(lostAt - RUNNER_REVIVE.moveHeldMs).toISOString(), new Date(lostAt + RUNNER_REVIVE.moveHeldMs).toISOString());
  if (!moved) return null;
  const reason = (moved.reason ?? ended?.reason) as PodMove["reason"] | undefined;
  if (!reason || !(reason in MOVE_REASON) || typeof moved.asksBytes !== "number") return null;
  const never = typeof moved.never === "string" ? moved.never : null;
  const message = podEndMessage(moved.message) ?? podEndMessage(ended?.message);
  return { sessionId, reason, message, asksBytes: moved.asksBytes, never, line: String(moved.line ?? "") };
}

export { RUNNER_REVIVE };

/** An eviction's cap, where the kubelet's words name one of a session's disk's (AFK-9717): what its revive tells it of the work. */
function cappedOf(message: string | null): "tmp" | "disk" | null {
  const cause = evictionCause(message);
  return cause === "tmp" || cause === "disk" ? cause : null;
}

/**
 * `reviveRest`'s word for a bare due stamp nothing is owed under (AFK-9548):
 * cleared, with nothing said and nothing revived, which the sweep reads as no
 * revive.
 */
export interface NothingOwed {
  nothingOwed: true;
}
export const NOTHING_OWED: NothingOwed = { nothingOwed: true };

/** Whether the todo still holds the very wait a claim handed back, which `keepOwnEnd` left standing (AFK-12863). */
function keptStanding(todo: Pick<Todo, "waitOn">, wait: TodoWaitState): boolean {
  return !!todo.waitOn && JSON.stringify(todo.waitOn) === JSON.stringify(wait.waitOn);
}

/** Whether the todo holds a wait or rest of its own, which a put-back leaves alone. */
function holdsWait(todo: Pick<Todo, "restAt" | "restWhy" | "waitOn">): boolean {
  return !!(todo.restAt || todo.restWhy || todo.waitOn);
}

/** A due stamp that is all the todo's wait: answers owed (`markAnswersDue`), with no wait or rest of the Do's own. */
function bareStamp(todo: Pick<Todo, "waitMetAt" | "waitOn" | "restAt" | "restWhy">): boolean {
  return todo.waitMetAt !== null && !todo.waitOn && !todo.restAt && !todo.restWhy;
}

/** A held revive's `error`, while OpenBao is out (AFK-5764): what its transcript says until it is back. */
export const OPENBAO_HELD_LINE = "OpenBao was out when afk revived this session, so it is revived once OpenBao is back";

/** What the tries of a revive after a runner's death start from. */
type DiedTries = {
  sessionId: string;
  kind: "mid_turn" | "waiting_on_task";
  dead: LiveSessionFace | null;
  diedAt: number;
  revivedAt: number | null | undefined;
  restarted: boolean;
  /** Its runner was stopped by a signal, as its pod went (AFK-12911): the cell's word of why can come after the first try. */
  podGone?: boolean;
};

export class SessionRevives {
  /** Sessions `wakeAfterLimit` is moving onto their client's account now (AFK-2657): `session-accounts.ts`'s (AFK-5224). */
  get moving(): Set<string> {
    return sessionAccounts.moving;
  }

  private get live(): Map<string, LiveSessionFace> {
    return liveSessions.live;
  }
  private setLive(session: LiveSessionFace): void {
    liveSessions.set(session);
  }
  private get personWaitMs(): number {
    return sessionLauncher.personWaitMs;
  }
  private liveSession(...args: Parameters<SessionLauncher["liveSession"]>): LiveSessionFace {
    return sessionLauncher.liveSession(...args);
  }
  private watchStart(session: LiveSessionFace): Promise<void> {
    return sessionLauncher.watchStart(session);
  }
  private doRefusal(...args: Parameters<DoClaims["doRefusal"]>): string | null {
    return doClaims.doRefusal(...args);
  }
  private dosOn(todoId: string): Promise<HarnessSession[]> {
    return doClaims.dosOn(todoId);
  }
  private offOldAccount(sessionId: string): Promise<boolean> {
    return sessionAccounts.offOldAccount(sessionId);
  }
  private reach(...args: Parameters<ReachRun["reach"]>): Promise<ReachResult> {
    return reachRun.reach(...args);
  }
  private reclaimRouteSoon(...args: Parameters<ReachRun["reclaimRouteSoon"]>): void {
    reachRun.reclaimRouteSoon(...args);
  }
  private releaseOrigins(doSessionId: string): void {
    reachRun.releaseOrigins(doSessionId);
  }
  private standInFor(filer: HarnessSession, reached: HarnessSession, message: PlatformText): Promise<PlatformText> {
    return liveRoles.standInFor(filer, reached, message);
  }
  private parkedDoOf(todoId: string): Promise<HarnessSession | undefined> {
    return owedAnswers.parkedDoOf(todoId);
  }
  private owedAnswersFor(todo: Todo, to: string, opts?: { held?: boolean }): Promise<Owed[]> {
    return owedAnswers.owedAnswersFor(todo, to, opts);
  }
  private untellOnFailure<T>(owed: Untellable[], send: () => Promise<T>): Promise<T> {
    return owedAnswers.untellOnFailure(owed, send);
  }
  private untellIfStartFails(session: LiveSessionFace, owed: Untellable): void {
    owedAnswers.untellIfStartFails(session, owed);
  }
  private deliverHeldTo(...args: Parameters<HeldAnswers["deliverHeldTo"]>): ReturnType<HeldAnswers["deliverHeldTo"]> {
    return heldAnswers.deliverHeldTo(...args);
  }
  private watchHeld(...args: Parameters<HeldAnswers["watchHeld"]>): ReturnType<HeldAnswers["watchHeld"]> {
    return heldAnswers.watchHeld(...args);
  }

  /**
   * Put a parked Do's wait back where its revive cleared it and the process
   * never came up (AFK-548) — unless something has written the todo's wait
   * since, or a newer Do has taken it over: that was a decision, and it
   * stands.
   */
  async putWaitBack(todoId: string, sessionId: string, wait: TodoWaitState | null): Promise<void> {
    if (!wait) return;
    const todo = await getTodo(todoId);
    if (!todo || todo.state !== "open") return;
    if (keptStanding(todo, wait)) return await this.putStampBack(todo, sessionId, wait);
    if (holdsWait(todo)) return;
    if ((await this.parkedDoOf(todoId))?.id !== sessionId) return;
    await restoreTodoWait(BY_PLATFORM, todoId, wait);
  }

  /**
   * A landing or Verify wait the claim left standing (`keepOwnEnd`,
   * AFK-12863) lost only its due stamp, which goes back while the wait is
   * still that one and unstamped.
   */
  private async putStampBack(todo: Todo, sessionId: string, wait: TodoWaitState): Promise<void> {
    if (!wait.waitMetAt || todo.waitMetAt) return;
    if ((await this.parkedDoOf(todo.id))?.id !== sessionId) return;
    await markAnswersDue(todo.id, todo.waitOn!);
  }

  /**
   * Revive a dead session under its existing row: a fresh CLI process resumes
   * the recorded CLI session id (full history intact) and takes `text` as the
   * first message of the revived conversation. A session that is still live
   * just gets the message. Throws when revival is impossible — no row, or no
   * resume handle (sessions from before the handle was recorded).
   *
   * Always a NEW LiveSessionFace, never a restart of a zombie from the map: the
   * map survives HMR, so a kept object would pin the module version that
   * created it (the same trap the manager comment below describes).
   */
  async resume(sessionId: string, input: UserInput): Promise<LiveSessionFace> {
    // Before the wait is cleared: an unwired server writes nothing (AFK-5772).
    assertSessionsWired("Resuming a session");
    // A human speaking to a Do resting on the clock is its wait ending by
    // hand, so the sweep must not revive it again at the hour (AFK-407). A
    // route's revive goes through `revive` and leaves the rest standing.
    // So is a Do waiting on an event, or one already put to its filer as
    // stale (AFK-472): a human spoke, and the next park is judged afresh.
    // Answers it is owed and was due to hear at the sweep's revive (AFK-589)
    // are nothing to do with the wait the human ended, so they are counted as
    // well as the rest (AFK-625).
    const row = await getSession(sessionId);
    const todo = row?.altitude === "todo" ? await getTodo(row.attachId) : null;
    const wait = todo ? await todoWaitOf(todo.id) : null;
    // A session on its way out whose process outlived its finish (AFK-2366)
    // is taken first, and their words revive it below, as they would an
    // ended one. One that won't go refuses them before anything is cleared.
    await this.takeLeaving(sessionId);
    // The wait is cleared only for words that will be heard, and put back
    // wherever they are refused (AFK-2366): a refused message must not leave
    // a Do with nothing to wake it.
    const clears = !!todo && (todo.restWhy != null || !!todo.waitOn || !!todo.parkSurfacedAt || !!todo.waitMetAt);
    if (clears) await setTodoRest(BY_PLATFORM, row!.attachId, null);
    const putBack = async () => {
      if (clears) await this.putWaitBack(todo!.id, sessionId, wait);
    };
    try {
      return await this.resumeWith(sessionId, input, row ?? undefined, todo, putBack);
    } catch (e) {
      await putBack();
      throw e;
    }
  }

  /**
   * Take the process of a live session that is `leaving` (AFK-2366), so a
   * person's message or Start can revive it. Throws where it is still up
   * once `PERSON_WAIT_MS` has passed (AFK-4709), a person waiting on the
   * reply: reviving beside it would run two CLIs on one conversation.
   */
  async takeLeaving(sessionId: string): Promise<void> {
    const leaving = this.live.get(sessionId);
    if (!leaving?.leaving) return;
    if (await leaving.takeProcess("spoken", Math.min(leaving.takeWaitMs, this.personWaitMs))) return;
    throw new Error(STILL_LEAVING);
  }

  /** `resume` past its wait: the words to the live session, or a revive carrying them. */
  private async resumeWith(
    sessionId: string,
    input: UserInput,
    row: HarnessSession | undefined,
    todo: Todo | null,
    putBack: () => Promise<void>,
  ): Promise<LiveSessionFace> {
    // A human speaking to a Do puts it to work, so its open todo goes back on
    // Activity if it had come off — a parked card taken off, or a Do messaged
    // after its Done card left that then reopens (AFK-453) — as Start would.
    // Here rather than in `revive`: every platform wake of a Do on its own
    // todo already refuses one taken off (`tellDo`, `deliverToParked`), and a
    // route waking a Do as some other todo's origin is answering, not working,
    // so it does not overturn the human who took the card off. A session of a
    // retired job never gets this far: it has no resume handle (AFK-661).
    if (todo?.state === "open" && todo.onActivityAt === null && !isRetiredMode(row!.mode)) {
      await putOnActivity(input.wake ? BY_PLATFORM : byPersonIf(input.speaker), todo.id);
    }
    const existing = this.live.get(sessionId);
    if (existing && existing.status !== "ended" && existing.status !== "error") {
      // A Do compacting before its rest (AFK-5687) hears a person here: their
      // words end the rest, so the compaction stops and nothing closes its input.
      if (!input.wake) await existing.stopRestCompaction(input.speaker ?? null);
      await existing.sendUserMessage(input.text, input.attachments, input.speaker ?? null);
      return existing;
    }
    const record = await getSession(sessionId);
    if (!record) throw new Error(`no session with id ${sessionId}`);
    // The parked Do on an open todo hears what it is owed before the human's
    // words (AFK-625): the human ended its wait, which cleared the stamp the
    // sweep would have told them on, and the Do that heard only their text
    // asked its question again. Theirs stays the user message, so it is still
    // the user's words to the classifier.
    const parked = todo?.state === "open" && (await this.parkedDoOf(todo.id))?.id === sessionId;
    // What its last life was told and never read, it hears again (AFK-9958).
    if (parked) await owedAnswers.untellUnheard(todo!.id, sessionId);
    const owed = parked ? await this.owedAnswersFor(todo!, sessionId) : [];
    if (owed.length === 0) {
      const session = await this.revive(record, input);
      session.ifStartFails(putBack);
      return session;
    }
    const session = await this.untellOnFailure(owed, async () =>
      await this.revive(record, input, async (s) => {
        for (const { message, event, toldIn } of owed) await s.sendPlatformMessage(message, event, undefined, toldIn);
      }),
    );
    for (const a of owed) this.untellIfStartFails(session, a);
    session.ifStartFails(putBack);
    return session;
  }

  /**
   * A fresh process on a dead session's conversation, hearing `first` before
   * anything else: a human's message, or — for a route (AFK-178) — a callback
   * that puts a platform message on its input before it spawns, so `start`
   * finds it spoken to and never comes to rest on idle.
   */
  async revive(
    record: HarnessSession,
    first: UserInput | ((session: LiveSessionFace) => void | Promise<void>),
    // Platform messages ahead of a human's `first` (AFK-625): said before
    // `start` holds anything behind its first prompt, so they reach the
    // model first.
    before?: (session: LiveSessionFace) => void | Promise<void>,
  ): Promise<LiveSessionFace> {
    // Every revive, a message's, a wake's and a rest's, passes here (AFK-1062).
    assertSessionsWired("Reviving a session");
    await refuseOnKillSwitch("Reviving a session");
    // A restored board resumes nothing until its transcripts are carried
    // (AFK-3342): a revive before then would meet "No conversation found"
    // and forget the handle for good (AFK-2212).
    if (record.cliSessionId) await refuseOnReviveHold(record.id);
    if (!record.cliSessionId) {
      throw new Error(
        "this session cannot be resumed — it has no Claude conversation: it never recorded one, or Claude Code no longer had it",
      );
    }
    if (!isResumable(record)) {
      throw new Error(
        `this session cannot be resumed — ${record.mode} is a retired job, and its transcript is history; start a Do on the todo instead`,
      );
    }
    // A Do's rows are read before the claim below, so it is judged there
    // with no await between (AFK-800).
    const todoDo = record.altitude === "todo" && record.mode === "do";
    const dos = todoDo ? await this.dosOn(record.attachId) : [];
    const todo = todoDo ? await getTodo(record.attachId) : null;
    // Its todo edited since it last stopped (AFK-2590), read before this
    // revive writes anything: its briefing holds the body as it was.
    const edited = todo?.state === "open" ? await todoEditedSinceStop(record.id, todo.id) : null;
    // The store's claim on the todo's Do (AFK-1066), beneath `doRefusal`,
    // which sees only this server. Taken before the checks below so none of
    // them waits on it: a claim this revive then refuses for its own reasons
    // is held by a row that never comes up, which is no hold at all.
    const holder = todo ? await claimDo(todo.id, record.id) : null;
    // Every caller checked the live map before awaiting its way here, and on
    // Postgres another reviver can have got in since (AFK-654): a human's
    // message and the sweep's rest revive on one parked Do, say. So the map
    // is checked again and claimed with no await between, and whoever comes
    // second says what it came to say to the session already coming up,
    // rather than spawning a second process on the same conversation.
    const already = this.live.get(record.id);
    if (already && isLiveStatus(already.status)) {
      await before?.(already);
      if (typeof first === "function") await first(already);
      else await already.sendUserMessage(first.text, first.attachments, first.speaker ?? null);
      return already;
    }
    // A Do is revived only as its todo's one Do (AFK-800): never beside
    // another that is live or starting, and never once a newer one took the
    // todo over — a peer's message to a parked duplicate revived one on
    // AFK-637.
    const refused = todo ? this.doRefusal(todo, dos, record.id) : null;
    if (refused) throw new DoRefused(refused);
    if (todo && holder) {
      throw new DoRefused(`${todo.ref} already has a live Do (session ${holder}) — message it rather than starting another`);
    }
    // A revive the platform makes — a route, a work review, a rest, a
    // sitting's answer — starts without the user (AFK-530): the new live
    // session's turn is nobody's until their message or interrupt
    // (`userJoined`) or an attended wake says otherwise (AFK-588).
    const session = this.liveSession(record.id, this.relaunchFor(record));
    session.bornAs(record);
    this.setLive(session);
    // An exploration born before refs is minted one here (AFK-177), after the
    // row is known to be revivable and before its spec is built, so the process
    // answers to `afk/AFK-180` from its first turn. The briefing sentence is
    // best-effort: adr/0008 records the briefing once per conversation, so a
    // revival hears it only where that recording is off — and nothing depends
    // on it, since the name and `read_todo` both answer current.
    await mintSessionRef(record.id);
    await before?.(session);
    if (typeof first === "function") await first(session);
    // After the wake's words, and ahead of a person's, which `start` queues
    // behind it: every revival hears it, whatever revived it (AFK-2590).
    if (todo && edited) {
      await session.sendPlatformMessage(todoEditedMessage(todo.ref, edited.stoppedAt, edited.editedAt), {
        type: "todo_edited_told",
        payload: { todo: todo.ref, stoppedAt: edited.stoppedAt, editedAt: edited.editedAt },
      });
    }
    // The same chain a fresh start goes through, off the job and owner the
    // row already says — a revived Do comes back on the Do default, a revived exploration
    // on Explore and a revived codebase pass on its own, rather than on
    // whatever the base happens to be (adr/0006).
    const dials = await dialsFor(record.job, await modelScopeOf(record));
    void session.start(
      typeof first === "function" ? undefined : first,
      dials.model ?? undefined,
      dials.effort,
      record.cliSessionId,
    );
    await this.watchStart(session);
    await this.deliverHeldTo(session);
    return session;
  }

  /**
   * Revive the Do resting on this todo, now that its hour has come
   * (AFK-407) or the event it waited on has happened (AFK-472): the newest
   * `do` row on the todo, which is the one that called `rest_until` or
   * `wait_for` — any other start clears the wait — on a fresh process
   * resuming its conversation, hearing the platform say so and quoting its
   * why. Clears the wait either way, but for its own landing or Verify not
   * yet ended, which only loses its due stamp (AFK-12863). Returns null on a revive, `NOTHING_OWED`
   * where a bare due stamp had nothing left under it (AFK-9548), or the reason
   * it cannot happen, for the sweep to leave on the card: among them a Do a
   * person ended by hand, whose End its own hour does not overturn, and one
   * whose todo another Do holds (AFK-1611).
   *
   * `reviewWork`'s revival: a platform event with no asker and nothing
   * parked, so no route and no settle.
   */
  async reviveRest(todoId: string): Promise<string | null | NothingOwed> {
    const todo = await getTodo(todoId);
    if (!todo?.restAt && !todo?.waitOn && !todo?.waitMetAt) return "it is no longer resting";
    // What it needs (AFK-1921): a need closed as won't do is what it hears first, and a `needs` wait names what closed.
    // Cut for the Do revived, before the reach claims its wait (AFK-4540).
    const needs = await endsForDo(todo, (await needsSinceStart([todo.id])).get(todo.id) ?? []);
    // A bare due stamp is answers owed (AFK-9548): where another delivery
    // has told them all, it is cleared with nothing said and nothing revived.
    const quiet = bareStamp(todo) && !needs.some(isAbandoned);
    if (quiet && (await this.clearIfNothingOwed(todo.id))) return NOTHING_OWED;
    // Answers it is owed are what it hears (AFK-589), in the very message a
    // live Do would have — the sitting's, then a holder's — rather than the
    // generic revival: `sittingAnswersMessage` is the shape AFK-577 measured
    // the classifier against. Its wait is cleared now, so nothing revives it
    // twice in the spawn window, and put back if the process never comes up
    // (AFK-548): the wait is all that would ever wake it again. The sweep's
    // backoff paces the retry. A wait that carries what met it — a verdict,
    // a landing's end — is said beside them, and first (AFK-2570): it is
    // what the Do parked for, and a peer's message would otherwise hide it.
    //
    // A Do still live on it hears the same line as a turn (AFK-4483): one an
    // adopting server never ended, or one mid-turn when its wait was met.
    // The wait is claimed off the todo in the write that clears it, and
    // whichever delivery loses that claim says nothing, so it is told once.
    const outcome = !!todo.waitOn && waitCarriesOutcome(todo.waitOn);
    let claimedElsewhere = false;
    let toldBetween = false;
    const reached = await this.reach(
      { doOf: todo },
      async (to) => {
        if (!to.wait) {
          claimedElsewhere = true;
          return null;
        }
        const resting = { ...todo, ...to.wait };
        if (to.owed === 0 && quiet && bareStamp(resting)) {
          // Told in between: nothing is said, and nothing comes up for it.
          toldBetween = true;
          return null;
        }
        return to.owed > 0 && !outcome
          ? []
          : [
              {
                message: restRevivalMessage(resting, needs),
                event: {
                  type: "rest_revived",
                  payload: { todo: todo.ref, at: resting.restAt, why: resting.restWhy, ...(resting.waitOn ? { wait: resting.waitOn } : {}) },
                },
              },
            ];
      },
      {
        ifLive: "tell",
        standIn: "none",
        byHand: "refuse",
        needs: "handle",
        owedFirst: true,
        saidFirst: outcome,
        clearsWait: true,
        // Its own landing or Verify, not yet ended, stays its wait (AFK-12863):
        // that end revives it, or parks it again at this turn's end.
        keepsOwnEnd: true,
        // A live Do on its way out is left its wait: once it has gone the sweep
        // revives it as a due rest, within the caps, rather than this reach
        // reviving it outside them at its turn's end.
        again: async () => undefined,
      },
    );
    // The reach put the stamp back: cleared again unless something is owed since.
    if (toldBetween) {
      await this.clearIfNothingOwed(todo.id);
      return NOTHING_OWED;
    }
    if (claimedElsewhere || !("gone" in reached)) return null;
    // A person's End stands against the hour it set itself (AFK-1611).
    return reached.gone === "ended by hand"
      ? "its Do was ended by hand"
      : reached.gone === "another Do"
        ? "another Do holds it"
        : "no Do session to resume";
  }

  /**
   * Bring back a session whose process went while it had work in hand
   * (AFK-658): a runner that died. The boot sweep finds them (`sessionsLostMidWork`) and
   * calls this instead of ending them, outside the cell's ceiling and the load hold —
   * each held its slot when it went, so this only restores what was running.
   * The revive is the platform's, so the turn is nobody's until someone
   * speaks (AFK-530).
   *
   * False where it cannot be revived — a retired job, no resume handle, or
   * already live here — and the sweep ends it as it always did.
   */
  async reviveLost(sessionId: string, kind: "mid_turn" | "waiting_on_task" | "cell_moved"): Promise<boolean> {
    const record = await getSession(sessionId);
    if (!record) return false;
    try {
      return await this.reachLost(record, RUNNER_LOST_MESSAGE[kind], { kind });
    } catch (e) {
      log.error("session-manager", `could not revive session ${sessionId} after its process was lost`, e);
      return false;
    }
  }

  /**
   * Revive a lost session under its row with `message`: true where it woke,
   * false where it cannot be revived, and a throw where the revive failed.
   */
  private async reachLost(record: HarnessSession, message: PlatformText, payload: Record<string, unknown>): Promise<boolean> {
    // Read before the revive writes a new life over it: an origin woken to
    // answer is still only answering once it is back (AFK-673).
    const hold = await routeHoldOf(record.id);
    // Marked from before its start until the start's outcome is read, so its
    // own `error` never reads as the session gone (AFK-5764).
    const kind = payload.kind === "mid_turn" || payload.kind === "waiting_on_task" ? payload.kind : null;
    if (kind) markReviving(record.id);
    let watched = false;
    // A Do hears what was saved for it while this revive waited, after the
    // words of the loss (AFK-9330): the sweep holds its due revive meanwhile.
    let claimed: { todoId: string; wait: TodoWaitState | null } | null = null;
    // What the calls to afk's own tools its loss cut off came to (AFK-14080), said ahead of CUT_OFF_CALL.
    let lost: Awaited<ReturnType<typeof lostAtRevive>> | null = null;
    try {
      const reached = await this.reach(
        { session: record },
        async () => {
          const owed = await this.owedAtLoss(record);
          claimed = owed.claimed;
          lost = await lostAtRevive(record.id);
          return [{ message: withLostCalls(message, lost.words), event: { type: "runner_lost", payload } }, ...owed.said];
        },
        {
          ifLive: "leave",
          standIn: "none",
          byHand: "revive",
          needs: "resumable",
          // Its own revive, which a reach of anyone else's waits for (AFK-9483).
          lostRevive: true,
          prime: async (s) => {
            // Its grill starts empty, as an adopted one's does: the call it
            // asks again reads back who already holds it (AFK-7438).
            s.cameBack = true;
            // A lost call that parked it ends its first turn, as its park would have (AFK-14080).
            if (lost?.parked) s.finishing = true;
            if (hold.wokenByRoute) await s.wakeForRoute();
          },
        },
      );
      const putBack = async () => {
        if (claimed) await this.putWaitBack(claimed.todoId, record.id, claimed.wait);
        (lost as { putBack: () => void } | null)?.putBack();
      };
      if (!("woke" in reached)) {
        await putBack();
        return false;
      }
      reached.woke.ifStartFails(putBack);
      this.reclaimRouteSoon(reached.woke, hold);
      if (kind) {
        watched = true;
        void this.holdIfOpenBaoOut(reached.woke, kind).finally(() => unmarkReviving(record.id));
      }
      return true;
    } catch (e) {
      const put = claimed as { todoId: string; wait: TodoWaitState | null } | null;
      if (put) await this.putWaitBack(put.todoId, record.id, put.wait);
      (lost as { putBack: () => void } | null)?.putBack();
      throw e;
    } finally {
      if (kind && !watched) unmarkReviving(record.id);
    }
  }

  /**
   * What the Do a lost runner's revive brings back is owed (AFK-9330): what
   * a reach saved for it, and the sitting's answers it has not been told,
   * while the revive waited to hear why its pod went. Claimed told as read,
   * and untold by the reach where the start fails. The due stamp those
   * reaches left is claimed too, where it is all the todo's wait, so the
   * sweep doesn't revive it again for them, and put back where a holder's
   * answers stay untold (AFK-9548): those answering any batch but the lost
   * call's are told by the sweep once the Do is idle. Only the newest Do on
   * its open todo is owed anything.
   */
  private async owedAtLoss(record: HarnessSession): Promise<{ said: Owed[]; claimed: { todoId: string; wait: TodoWaitState | null } | null }> {
    if (record.altitude !== "todo" || record.mode !== "do") return { said: [], claimed: null };
    const todo = await getTodo(record.attachId);
    if (todo?.state !== "open" || (await this.parkedDoOf(todo.id))?.id !== record.id) return { said: [], claimed: null };
    // A wait or rest of its own stands: the sweep tells a met one once the Do is idle (AFK-4483).
    // Claimed before what is owed is read (AFK-9548), so a row settled in between keeps it.
    const wait = bareStamp(todo) ? await claimTodoWait(BY_PLATFORM, todo.id) : null;
    // A holder's answers go back through the lost batch, asked again (AFK-7558).
    // What its lost life was told and never read, it is told again (AFK-9958).
    await owedAnswers.untellUnheard(todo.id, record.id);
    const said = await this.owedAnswersFor(todo, record.id, { held: false });
    if (!wait) return { said, claimed: null };
    // Those it never asks again keep the stamp, for the sweep to tell once the Do is idle.
    if ((await untoldHeldAnswersFor(todo.id)).length > 0) {
      await this.putWaitBack(todo.id, record.id, wait);
      return { said, claimed: null };
    }
    return { said, claimed: { todoId: todo.id, wait } };
  }

  /**
   * Clear a bare due stamp where nothing is owed under it (AFK-9548):
   * claimed first, then what is owed read, and put back where anything is,
   * so a row settled between the two keeps the stamp its `markAnswersDue`
   * found set. True where it stays cleared.
   */
  private async clearIfNothingOwed(todoId: string): Promise<boolean> {
    const wait = await claimTodoWait(BY_PLATFORM, todoId);
    if (!wait) return true;
    if (!(await owedAnswers.owesAnswers(todoId))) return true;
    const record = await this.parkedDoOf(todoId);
    if (record) await this.putWaitBack(todoId, record.id, wait);
    return false;
  }

  /**
   * A revive whose start failed because OpenBao was out (AFK-5764): rather
   * than leave the session in `error`, it is held there as a runner's death
   * is, its newest `error` naming the work it had in hand (`lost`), marked
   * in flight, and revived once a reading finds OpenBao back. A later
   * leader finds it held the same way (`sessionsDiedUnrevived`) and carries
   * on, so a leader change while OpenBao is out drops neither the session
   * nor a Verify round on it. Any other outcome is left as it is.
   */
  private async holdIfOpenBaoOut(session: LiveSessionFace, kind: "mid_turn" | "waiting_on_task"): Promise<void> {
    try {
      const outcome = await session.startOutcome;
      if (outcome.up || !("why" in outcome) || !isOpenBaoOutage(outcome.why)) return;
      const heldAt = new Date().toISOString();
      await appendSessionEvent(session.id, "error", { message: OPENBAO_HELD_LINE, lost: kind, held: "openbao" });
      markReviving(session.id);
      log.warn("session-manager", `session ${session.id}'s revive found OpenBao out, so it is revived once OpenBao is back`);
      whenOpenBaoOk(() => {
        void this.reviveDiedAfterRestart({ id: session.id, kind, diedAt: heldAt, revivedAt: null })
          .catch((e) => log.error("session-manager", `could not revive session ${session.id} once OpenBao was back`, e))
          .finally(() => unmarkReviving(session.id));
      });
    } catch (e) {
      // Most often the store is out too, as afk-pg switching primary leaves
      // it: the hold isn't written, and the session stays `error`.
      log.error("session-manager", `could not hold session ${session.id}'s revive until OpenBao is back`, e);
    }
  }

  /**
   * Bring back a session whose runner died while this server ran
   * (AFK-2837), mid-turn or waiting on a background task: most often afk's
   * store was out for over half an hour, so no hello was answered and the
   * runner gave up. Called from the dead session's pump, which never awaits it.
   *
   * It waits until a session can start again, retrying at most a minute
   * apart for up to 12 hours ({@link RUNNER_REVIVE}):
   * the store answering, OpenBao holding afk's own secrets and the kill
   * switch released, and a revive that throws is tried again. Unlike a
   * boot's revive it re-reads what happened since the loss, since a person
   * may have acted meanwhile: it leaves the session as it stands where a
   * person ended it, it is live again, another Do holds its todo or its todo
   * has closed. A session this revived whose runner dies again within ten
   * minutes is left as `error`, so a runner that cannot stay up is not
   * revived in a loop, unless its cell tells of a move within two minutes of
   * the death, which it waits out first (AFK-11809). A runner stopped by a
   * signal (`podGone`) waits the same two minutes for its cell's word of the
   * move before its first try revives it as a plain death (AFK-12911). One
   * that cannot be revived at all — a retired job, no resume handle — stays
   * `error`, as before.
   */
  async reviveDied(dead: LiveSessionFace, kind: "mid_turn" | "waiting_on_task", disk: { holds: string | null } | null = null, podGone = false): Promise<void> {
    // Marked before the first await, so before the pump writes `error`: no
    // reader sees the row errored without its revive (AFK-3979). Counted, so
    // an earlier revive's end can't unmark a later one.
    markReviving(dead.id);
    try {
      // A CLI that ended in error with its own disk full (AFK-9717), where a
      // new pod's empty /tmp frees enough: moved, so the revive says why.
      if (disk) await moveDiskFull(dead.id, diskMoveWords(disk.holds)).catch((e) => log.warn("session-manager", `session ${dead.id}'s full disk could not be moved: ${(e as Error).message}`));
      await this.reviveDiedTries({ sessionId: dead.id, kind, dead, diedAt: Date.now(), revivedAt: undefined, restarted: false, podGone });
    } finally {
      unmarkReviving(dead.id);
    }
  }

  /**
   * Bring back a session whose runner died while an earlier server ran, and
   * which that server's {@link reviveDied} had not brought back before afk
   * restarted (AFK-4414): the boot sweep's, for each row
   * `sessionsDiedUnrevived` reads. The same tries as `reviveDied`, from the
   * stored death: its 12 hours count from then, its quiet rule reads the
   * stored last revive, and a move or OOM kill the cell told the earlier
   * server is read from the session's events. The session is told afk
   * restarted before it was brought back.
   *
   * Marked in flight before it returns, so nothing the boot starts after its
   * sweep reads the row as plain `error` (AFK-3979's race, at boot).
   */
  reviveDiedAfterRestart(row: { id: string; kind: "mid_turn" | "waiting_on_task"; diedAt: string; revivedAt: string | null }): Promise<void> {
    markReviving(row.id);
    return this.reviveDiedTries({
      sessionId: row.id,
      kind: row.kind,
      dead: null,
      diedAt: Date.parse(row.diedAt),
      revivedAt: row.revivedAt === null ? null : Date.parse(row.revivedAt),
      restarted: true,
    })
      .catch((e) => log.error("session-manager", `session ${row.id} was not revived after afk restarted: ${(e as Error).message}`))
      .finally(() => unmarkReviving(row.id));
  }

  /**
   * Whether a {@link reviveDied} is still bringing this session back
   * (AFK-3979): its row reads `error` meanwhile, and it is not gone yet.
   */
  reviving(sessionId: string): boolean {
    return isReviving(sessionId);
  }

  /**
   * The tries of a revive after a runner's death. `revivedAt` is when it was
   * last revived, or undefined where it is read from this server's memory and
   * else the store (AFK-4414), so a restart in between can't reset it.
   * `restarted`: afk restarted between the death and this revive, so the
   * cell's word of a move or OOM kill is read from the store too.
   */
  private async reviveDiedTries(at: DiedTries): Promise<void> {
    const { sessionId, diedAt } = at;
    if ((runnerDeaths.get(sessionId) ?? -Infinity) < diedAt) runnerDeaths.set(sessionId, diedAt);
    try {
      await this.reviveDiedTriesOn(at);
    } finally {
      if (runnerDeaths.get(sessionId) === diedAt) runnerDeaths.delete(sessionId);
    }
  }

  private async reviveDiedTriesOn(at: DiedTries): Promise<void> {
    const { sessionId, kind, dead, diedAt, restarted } = at;
    let revivedAt = at.revivedAt;
    const since = new Date(diedAt).toISOString();
    for (let wait = RUNNER_REVIVE.firstMs, first = true; ; wait = Math.min(wait * 2, RUNNER_REVIVE.retryMs), first = false) {
      await new Promise((r) => setTimeout(r, wait).unref?.());
      let outcome: "woke" | "left" | "retry";
      try {
        // Read after the first wait, since a runner stopped by a signal says
        // so before its cell says why its pod went (AFK-2624). A move is the
        // cell's doing, not a runner that can't stay up: it is revived
        // however soon after the last, at what the move asks.
        if (first && !restarted && (await this.firstTryStops(at))) return;
        const stored = restarted ? await storedPodEnd(sessionId, diedAt) : null;
        const move = moveNear(sessionId, diedAt) ?? stored;
        // Its last revive, from memory and else the store, read once
        // (AFK-4414), and checked at the try that first reads it.
        let quiet = first;
        if (revivedAt === undefined) {
          const remembered = runnerRevives.get(sessionId);
          if (remembered !== undefined) revivedAt = remembered;
          else {
            const last = await lastRunnerRevive(sessionId, since);
            revivedAt = last ? Date.parse(last) : null;
          }
          quiet = true;
        }
        if (quiet && !move && revivedAt !== null && diedAt - revivedAt < RUNNER_REVIVE.quietMs) return this.quietDeath(at, revivedAt);
        if (move?.never) {
          // Held only where a revive would have reached it (AFK-4414): a boot
          // may come long after a person acted, and the hold rewrites the
          // todo's rest.
          const gate = await this.diedLeftAlone(dead, sessionId, since);
          if (gate === "left") return;
          if (gate !== "retry") {
            await this.holdNeverFits(sessionId, move).catch((e) => log.error("session-manager", `session ${sessionId} was moved and no node holds it, and it could not be held: ${(e as Error).message}`));
            return;
          }
          outcome = "retry";
        } else outcome = await this.reviveDiedOnce(dead, sessionId, kind, since, move, restarted);
      } catch (e) {
        log.warn("session-manager", `session ${sessionId}'s revive after its runner died is put off: ${e instanceof Error ? e.message : String(e)}`);
        outcome = "retry";
      }
      if (outcome === "woke") {
        runnerRevives.set(sessionId, Date.now());
        log.info("session-manager", `session ${sessionId} revived after its runner died ${restarted ? "and afk restarted" : "while afk ran"}`);
        return;
      }
      if (outcome === "left") return;
      if (Date.now() - diedAt + Math.min(wait * 2, RUNNER_REVIVE.retryMs) > RUNNER_REVIVE.forMs) {
        log.error("session-manager", `session ${sessionId} was not revived: no session could start for ${Math.round(RUNNER_REVIVE.forMs / 60_000)} minutes after its runner died`);
        return;
      }
    }
  }

  /**
   * A runner's death inside the quiet window (AFK-11809): left as it is,
   * unless the cell's word of a move comes within `moveHeldMs` of it, since a
   * drain that takes the pod its last revive came up in tells of the move a
   * second or two after the runner's own end. A move found is revived by the
   * same tries, the quiet rule already read.
   */
  private async quietDeath(at: DiedTries, revivedAt: number): Promise<void> {
    const move = await this.awaitedMove(at.dead, at.sessionId, at.diedAt, at.restarted);
    if (move === "stop") return;
    if (move) return this.reviveDiedTriesOn({ ...at, revivedAt: null, podGone: false });
    const after = Math.round((at.diedAt - revivedAt) / 1000);
    log.warn("session-manager", `session ${at.sessionId}'s runner died again ${after}s after its revive, so it is left as it is`);
  }

  /**
   * What the first try of a revive after a runner's death reads before it
   * revives, in this server's memory alone, so never after a restart: true
   * where the tries stop there.
   * A runner stopped by a signal waits for its cell's word of the move until
   * `moveHeldMs` after the death (AFK-12911), ahead of the stall and disk
   * reads, so they see a late move as they see an early one.
   */
  private async firstTryStops(at: DiedTries): Promise<boolean> {
    const { sessionId, diedAt } = at;
    if (await this.signalDeathStops(at)) return true;
    if (moveNear(sessionId, diedAt)) return false;
    // A runner lost while its pod was stalled for memory (AFK-3602) went
    // with its frozen pod: revived at the same size, it would freeze
    // again, so the hub moves it, as its cell would have.
    const stalled = stalledAtLoss(sessionId, diedAt);
    if (stalled) await movePressured(sessionId, stalledWords(stalled, true));
    // A runner lost with its own disk full (AFK-9717): moved where a new
    // pod's empty /tmp frees enough; otherwise a revive meets the same
    // full disk, so it is left down in words that name what holds it.
    const disk = stalled ? null : diskFullAtEnd(sessionId, diedAt);
    if (disk?.frees) await moveDiskFull(sessionId, diskMoveWords(disk.holds));
    else if (disk) await this.endOnFullDisk(sessionId, disk);
    return disk !== null && !disk.frees;
  }

  /**
   * A runner stopped by a signal with no move held yet (AFK-12911): waits
   * for its cell's word of the move, and true where the wait stopped, so the
   * tries revive nothing.
   */
  private async signalDeathStops(at: DiedTries): Promise<boolean> {
    if (!at.podGone || moveNear(at.sessionId, at.diedAt)) return false;
    return (await this.awaitedMove(at.dead, at.sessionId, at.diedAt, at.restarted)) === "stop";
  }

  /**
   * The cell's word of a move for a quiet death, or a runner stopped by a
   * signal (AFK-12911), looked for every `firstMs` until `moveHeldMs` after
   * the death. Null where none came, and `stop` as soon as a look says the
   * wait has nothing left to revive, which then revives nothing.
   */
  private async awaitedMove(dead: LiveSessionFace | null, sessionId: string, diedAt: number, restarted: boolean): Promise<PodMove | "stop" | null> {
    const until = diedAt + RUNNER_REVIVE.moveHeldMs;
    for (;;) {
      const last = Date.now() >= until;
      const look = await this.quietLook(dead, sessionId, diedAt, restarted);
      if (look || last) return look;
      await new Promise((r) => setTimeout(r, Math.min(RUNNER_REVIVE.firstMs, Math.max(0, until - Date.now()))).unref?.());
    }
  }

  /**
   * One look of {@link awaitedMove}: the move, `stop` where a person ended the
   * session, it lives again or a later death of it has tries of its own, and
   * null otherwise. A store that throws is read again at the next look, so
   * the death is never revived without its move.
   */
  private async quietLook(dead: LiveSessionFace | null, sessionId: string, diedAt: number, restarted: boolean): Promise<PodMove | "stop" | null> {
    if (runnerDeaths.get(sessionId) !== diedAt) return "stop";
    try {
      const record = await this.diedLeftAlone(dead, sessionId, new Date(diedAt).toISOString());
      if (record === "left" || livesAgain(record)) return "stop";
      return moveNear(sessionId, diedAt) ?? (restarted ? await storedPodEnd(sessionId, diedAt) : null);
    } catch (e) {
      log.warn("session-manager", `session ${sessionId}'s wait for its move is read again: ${(e as Error).message}`);
      return null;
    }
  }

  /**
   * One try of {@link reviveDied}: `woke`, `left` where it is not to be
   * revived, or `retry` where no session can start yet. Throws where the
   * store does, which is a retry too.
   */
  private async reviveDiedOnce(
    dead: LiveSessionFace | null,
    sessionId: string,
    kind: "mid_turn" | "waiting_on_task",
    since: string,
    move: PodMove | null = null,
    restarted = false,
  ): Promise<"woke" | "left" | "retry"> {
    const record = await this.diedLeftAlone(dead, sessionId, since);
    if (record === "left" || record === "retry") return record;
    if (await killSwitchEngaged()) return "retry";
    if (record.cliSessionId && heldWhy(await reviveHold(), record.id)) return "retry";
    try {
      await afkOwnReady(5_000);
    } catch (e) {
      if (isOpenBaoOutage(e)) return "retry";
      throw e;
    }
    // A retired job or no resume handle is refused here, for good.
    // A boot's revive says afk restarted between the loss and now (AFK-4414).
    const said = (m: PlatformText) => (restarted ? afterRestart(m) : m);
    const after = restarted ? { restarted: true } : {};
    if (move) {
      podMoves.delete(sessionId);
      const words = move.reason === "disk_full" ? runnerDiskFullMessage(move.message) : runnerMovedMessage(moveReason(move.reason, move.message), gib(move.asksBytes), move.reason === "evicted" ? cappedOf(move.message) : null);
      if (await this.reachLost(record, said(words), { kind, cause: "moved", reason: move.reason, asksBytes: move.asksBytes, ...(move.message ? { message: move.message } : {}), ...after })) return "woke";
    } else if (await this.reachLost(record, restarted ? RUNNER_DIED_RESTARTED_MESSAGE[kind] : RUNNER_DIED_MESSAGE[kind], { kind, cause: "runner_died", ...after })) return "woke";
    await this.markDiedUnrevived(sessionId);
    return "left";
  }

  /**
   * What a revive after a runner's death leaves alone, read at each try
   * since a person may have acted meanwhile: `left` where a person ended it,
   * it is live again, another Do holds its todo or its todo has closed;
   * `retry` while the dead session's own pump has yet to say `error`; and
   * otherwise its row.
   */
  private async diedLeftAlone(dead: LiveSessionFace | null, sessionId: string, since: string): Promise<HarnessSession | "left" | "retry"> {
    const record = await getSession(sessionId);
    if (!record) return "left";
    // The dead session itself reads live until its pump has said `error`,
    // which waits on the store: wait for it. Any other is a life since.
    const own = this.live.get(sessionId);
    if (own && own === dead && isLiveStatus(own.status)) return "retry";
    if (own && isLiveStatus(own.status)) return "left";
    // A boot's revive has no dead session of its own: a row no longer
    // `error` was brought back meanwhile, as by the server that went, still
    // running out its shutdown when this one booted (AFK-4414).
    if (!dead && record.status !== "error") return "left";
    if (endedForGood((await sessionEndedSince(sessionId, since))?.by)) return "left";
    if (record.altitude === "todo" && record.mode === "do") {
      const todo = await getTodo(record.attachId);
      if (!todo || todo.state !== "open") return "left";
      if (this.doRefusal(todo, await this.dosOn(todo.id), sessionId) !== null) return "left";
      if ((await doClaimHolder(todo.id, sessionId)) !== null) return "left";
    }
    return record;
  }

  /**
   * A session's pod went (AFK-2624): recorded on it, through its own chain
   * where it is live. Where its cell moves it, as it does every fresh end,
   * its transcript says so, and its runner, if this server still holds it,
   * is lost now rather than after its silence, which revives it
   * (`reviveDied`).
   */
  async podEnded(end: CellPodEnd, move: PodMove | null): Promise<void> {
    const live = this.live.get(end.session);
    const record = async (type: string, payload: unknown) => {
      if (live) await live.record(type, payload);
      else await appendSessionEvent(end.session, type, payload);
    };
    await record("pod_ended", podEndPayload(end));
    if (!move) return;
    podMoves.set(end.session, { move, at: Date.now() });
    // Moved, it asks nothing until a node holds it again (AFK-10854): the
    // origins it asked are let go now, not only once its stream says so.
    this.releaseOrigins(end.session);
    // All of the move (AFK-4414), so a boot whose server never heard it can revive it as a move.
    await record("cell_moved", { line: move.line, reason: move.reason, message: move.message, asksBytes: move.asksBytes, never: move.never });
    // The runner this session holds, lost now rather than after its silence.
    const link = live?.runnerLink() ?? liveLink(end.session);
    if (link && !link.died) link.lose(podWentLine(move.reason, move.message), true);
  }

  /**
   * A moved session no node of its cell can hold at what it now asks
   * (AFK-2624, AFK-2509's hold): a Do parks, its card saying why, until a
   * person starts it again; anything else stays in error, its transcript's
   * moved line saying why.
   */
  private async holdNeverFits(sessionId: string, move: PodMove): Promise<void> {
    podMoves.delete(sessionId);
    log.error("session-manager", `session ${sessionId} was not revived: ${move.line}`);
    // Its error says why it stays down, and, written after the pump's, takes
    // it out of what a boot revives (AFK-4414).
    await appendSessionEvent(sessionId, "error", { message: `${move.line}, so it was not revived` });
    const record = await getSession(sessionId);
    if (record?.altitude !== "todo" || record.mode !== "do") return;
    const todo = await getTodo(record.attachId);
    if (todo?.state === "open") await setTodoRest(BY_PLATFORM, todo.id, { missed: move.line });
  }

  /**
   * A session lost with its own disk full where a new pod would not free
   * enough (AFK-9717). Its error says why it stays down and what a person can
   * do, a Do's naming Start (AFK-9898), and, written after the runner's, as
   * {@link holdNeverFits} writes its own, is what the transcript and the
   * Inbox read, and takes it out of what a boot revives onto the same disk.
   */
  private async endOnFullDisk(sessionId: string, disk: { holds: string | null; moved: boolean }): Promise<void> {
    const row = await getSession(sessionId);
    const line = diskEndLine(disk.holds, disk.moved, row?.altitude === "todo" && row.mode === "do");
    log.warn("session-manager", `session ${sessionId} was not revived: ${line}`);
    await appendSessionEvent(sessionId, "error", { message: line });
    if (row && isLiveStatus(row.status) && !this.live.has(sessionId)) await recordSessionStatus(sessionId, "error");
  }

  /** A row the store missed `error` on while it was out (AFK-2837), said once it is back. */
  private async markDiedUnrevived(sessionId: string, line: string = RUNNER_DIED_LINE): Promise<void> {
    const row = await getSession(sessionId);
    if (row && isLiveStatus(row.status) && !this.live.has(sessionId)) {
      await appendSessionEvent(sessionId, "error", { message: line });
      await recordSessionStatus(sessionId, "error");
    }
  }

  /**
   * Tell a session its account's usage window has reset (AFK-1230): the
   * ready sweep's wake for anything but a Do, which rests on its todo and
   * revives as a due rest. A live session hears it as a platform message;
   * one that has ended is revived to hear it, as a lost one is. Either way
   * its mark is lifted. False where it can be neither: no resume handle, a
   * retired job, or a person ended it by hand (AFK-1611).
   *
   * `movedTo` names the account its client runs on now, where that is not
   * the one it was marked on (AFK-2657). A live, idle process still on
   * another account is taken and the session revived, so its next turn goes
   * to the new account rather than meeting the old window again. What is
   * held with it is not settled by that stop (`moving`): the turn that read
   * it was cut off, and it is watched again on the revive.
   */
  async wakeAfterLimit(sessionId: string, accountName: string, movedTo?: string): Promise<boolean> {
    const said = {
      message: movedTo ? limitMovedMessage(accountName, movedTo) : limitResetMessage(accountName),
      event: { type: LIMIT_RESET_EVENT, payload: { account: accountName, ...(movedTo ? { movedTo } : {}) } },
    };
    const record = await getSession(sessionId);
    if (!record) return false;
    if (movedTo && !(await this.offOldAccount(sessionId))) return false;
    let reached: ReachResult;
    try {
      // Its mark is lifted either way. Mid-turn, a human or a peer has
      // already moved it on, so a live session hears it only while idle.
      reached = await this.reach(
        { session: record },
        async (to) => {
          await clearSessionLimited(sessionId);
          return to.live && to.live.status !== "idle" ? [] : [said];
        },
        // A reset window does not overturn a person's End (AFK-1611).
        { ifLive: "tell", standIn: "none", byHand: "refuse", needs: "resumable" },
      );
    } finally {
      this.moving.delete(sessionId);
    }
    if ("gone" in reached) return false;
    // What was held with it while the window held it (AFK-1962) is watched
    // again, so a turn that rests without settling it still sends it back.
    const woken = this.live.get(sessionId);
    const held = await heldQuestionsDeliveredTo(sessionId);
    if (woken && held.length > 0) this.watchHeld(woken);
    await this.unsayWindow(held);
    return true;
  }

  /**
   * The Dos whose questions were held with a session its window has let go
   * (AFK-1962, AFK-2657): a wait line that still says the holder waits on
   * its window is said again as `parkOnHeld` says it. Chosen by the held
   * rows, and changed only where the line names the window, which is the
   * Do's own `wait_for` wording from `heldWindow`: any other line stands.
   */
  private async unsayWindow(held: DeferredQuestion[]): Promise<void> {
    for (const todoId of new Set(held.map((q) => q.todoId).filter((id): id is string => !!id))) {
      const todo = await getTodo(todoId);
      if (!todo || todo.state !== "open" || !todo.waitOn || !/window/i.test(todo.restWhy ?? "")) continue;
      if (todo.waitOn.kind !== "role" && todo.waitOn.kind !== "origin") continue;
      const rows = (await heldQuestionsFor(todoId)).filter((q) => !isDraftCard(q));
      if (rows.length === 0) continue;
      const on = await heldWaitOf(rows);
      const who = on.kind === "role" ? `the ${on.role}` : on.kind === "origin" ? on.name : "";
      const named = rows.map((q) => q.header ?? q.question).join("; ");
      await setTodoWait(BY_PLATFORM, todoId, { on: todo.waitOn, why: `${who}'s answer to: ${named}`.slice(0, 200) });
    }
  }

  /**
   * Put a Do parked past a day to the session that filed its todo
   * (AFK-472), once per park — the park sweep stamps the todo first. Its
   * live successor hears it where the filer was a role that has since been
   * replaced (`reach`), which is the case that drew this: a client's Do
   * waited on a product manager replaced thirty seconds after promising it
   * a message. A filer that is itself a parked Do has it saved and is
   * stamped due (AFK-1649), revived by the ready sweep inside the caps.
   * Returns whether a session was reached, or will be; the card says it
   * either way.
   */
  async surfaceStalePark(
    todoId: string,
    parkedSince: string,
    // Where the filer never comes up (AFK-548): the park sweep takes its
    // stamp back, and the todo's backoff paces the next try.
    onNotStarted?: (why: string, who: string) => void | Promise<void>,
  ): Promise<boolean> {
    const todo = await getTodo(todoId);
    if (!todo?.creatorSessionId) return false;
    const filer = await getSession(todo.creatorSessionId);
    if (!filer || !answersAsFiler(filer)) return false;
    const holds = heldDependents((await needsOf(todo.id)).neededBy);
    const event = { type: "park_surfaced", payload: { todo: todo.ref, parkedSince } };
    let record = filer;
    const reached = await this.reach(
      { session: filer },
      async (to) => {
        record = to.record;
        const message = await this.standInFor(
          filer,
          to.record,
          await (async () => {
            // The dependents and the wait as the session reached may see them
            // (AFK-4540): its reach is its own, not the parked todo's product.
            // The parked todo itself, and its Do's words, are the filer's own.
            const sees = callerSees(await callerFor(to.record.id));
            return staleParkMessage({
              ref: todo.ref,
              title: todo.title,
              parkedSince,
              waitingOn: todo.waitOn ? waitLabel(await waitFor(todo.waitOn, sees)) : null,
              why: todo.restWhy,
              restAt: todo.restAt,
              holds: needEndsFor(holds, sees),
            });
          })(),
        );
        return [{ message, event }];
      },
      { ifLive: "tell", standIn: "live", byHand: "revive", needs: "handle", parked: "due", saves: { sender: null }, clockFinding: "stale park" },
    );
    if ("due" in reached || "held" in reached || "quiet" in reached) return true;
    const woken = "told" in reached ? reached.told : "woke" in reached ? reached.woke : null;
    if (!woken) return false;
    if (onNotStarted) {
      const who = await originRef(await getSession(record.id)) ?? record.title;
      woken.ifStartFails(async (why) => await onNotStarted(why, who));
      // A filer that comes up takes back the line its last failure left.
      void woken.startOutcome.then(async (outcome) => {
        const line = (await getTodo(todoId))?.startFailedWhy;
        if (outcome.up && line?.startsWith(`${who} didn't wake`)) await clearStartFailure(todoId);
      });
    }
    return true;
  }

  /**
   * Rebuild what a session ran with from its persisted attachment. The cwd the
   * spec produces must match the original's, or the CLI cannot find the
   * transcript to resume — true today because every spec derives its cwd
   * deterministically from the attached record.
   */
  relaunchFor(record: HarnessSession): () => Promise<SessionSpec> {
    // A scheduled pass revived by its answers is still one (AFK-747): its first
    // prompt is the wake that started it.
    return async () =>
      await specFor(record, record.altitude === "product" ? (await firstPromptBySession([record.id]))[record.id] : undefined);
  }
}

export const sessionRevives = new SessionRevives();

// ---------------------------------------------------------------------------
// A client moved to another cell (AFK-811's hook).

/** How long a moved session's old runner has to go before it is revived anyway: past its link's silence. */
const MOVE_WAIT_MS = 5 * 60_000;

/**
 * A client moving cells takes its sessions with it. The old cell drops the
 * client's namespaces, and its Sandboxes with them, so nothing is left
 * running there. A live session's runner then goes unheard, and once its
 * link has given it up the session is revived on its conversation in the new
 * cell, its transcript from the hub, and it clones afresh from afk's remote,
 * where its pushed branches are, whatever it needs. A parked or resting session needs
 * nothing: its next revive is placed in the new cell.
 *
 * On the coordinator's `onClientMoved` hook, which `session-wire.ts` joins it
 * to, since the coordinator is below the revives (AFK-6048).
 */
export async function followClientMove(move: { clientId: string; from: string | null; to: string | null }): Promise<void> {
  if (!move.from || move.from === move.to) return;
  const moving: string[] = [];
  for (const live of liveSessions.listLive()) {
    if (!liveLink(live.id)?.pull) continue;
    const row = await getSession(live.id);
    if (row && (await clientOf(row)).clientId === move.clientId) moving.push(live.id);
  }
  for (const id of moving) {
    void (async () => {
      for (const until = Date.now() + MOVE_WAIT_MS; Date.now() < until; ) {
        if (!liveSessions.listLive().some((s) => s.id === id && liveLink(id))) break;
        await new Promise((r) => setTimeout(r, 5_000));
      }
      if (move.to && (await sessionRevives.reviveLost(id, "cell_moved"))) log.info("cells", `session ${id} revived in the new cell for its client`);
    })().catch((e) => log.warn("cells", `session ${id} did not follow its client to the new cell: ${(e as Error).message}`));
  }
}
