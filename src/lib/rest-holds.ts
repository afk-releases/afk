import { INBOX_STUCK_COOL_MS, type ParkedWhy } from "./domain/activity";
import { ceilingDue } from "./stated-end";
import { needsYou, ROLE_WARM_MS, type RestVerdict, type SessionRest, type SessionStatus } from "./domain/sessions";

/**
 * The holds a session's rest arms (AFK-1107), decided in one pure step.
 *
 * Six timers share one shape. Each is armed when a session comes to rest,
 * cancelled the moment any turn begins, asks again when it fires whether
 * what armed it still stands, and is rebuilt when a new server adopts the
 * session's runner:
 *
 * - **`finish`** ends a session resting `finished` (AFK-265, `FINISH_HOLD_MS`).
 * - **`close_nudge`** asks a Do that said it finished whether its todo is
 *   done (AFK-432, `CLOSE_NUDGE_HOLD_MS`).
 * - **`ask_nudge`** asks a session that reads as asking you, in a turn you
 *   did not start, before it reaches the Inbox (AFK-803, AFK-998).
 * - **`park`** gives back the slot of a Do resting where only you move it
 *   (AFK-892).
 * - **`ceiling`** stops believing a `waiting` rest after an hour (AFK-569),
 *   and parks a Do on it (AFK-2973).
 * - **`idle`** ends a role's or an exploration's session an hour idle on
 *   a rest nothing of its own ends (AFK-8246, AFK-8272, `ROLE_WARM_MS`),
 *   and an exploration's an hour after a rest that asks a person
 *   (AFK-13839).
 *
 * They were five timers armed and cancelled from ten places, each with its
 * own inline re-check, and the ask nudge's state was written in six
 * methods; AFK-998 took 21 hunks across nine of them. Here the decisions are
 * one function, `step(state, event, now)`, over events the session reports,
 * returning the state after it and the effects to run. The session runs
 * them (`SessionAtRest`) and gathers, before each event, the facts it
 * checks: some are reads it must await (the todo, the job, whether a Do may
 * finish), so they come in on the event rather than being asked for here.
 *
 * Nothing here holds a clock or a timer: `due` is when each armed hold
 * fires, so a state can be rebuilt from a session's log, which a second
 * replica (AFK-1066) needs.
 *
 * **The rules this keeps** (the reasoning behind each is on its own hold):
 * - every hold is cancelled when any turn begins (`turnBegan`), and by
 *   nothing else alone;
 * - each re-checks on firing: idle, the verdict still the one that armed it,
 *   not finishing, not ended by hand, and for the finish and park holds no
 *   Do still asking;
 * - one ask nudge per rest, and nothing while the session is on screen: due
 *   with a viewer, it stays armed until the last viewer leaves;
 * - an adopted ask nudge waits a whole cool-down after the adoption, spaced
 *   15 s from the others an install adopts;
 * - a Do never takes the finish hold (`endsOnFinish`).
 */

/** How long a session sits `finished` before the platform ends it (AFK-265). See `finish` below. */
export const FINISH_HOLD_MS = 10 * 60_000;

/**
 * How long a session rests `waiting` on a real background task before afk
 * stops believing it and reads it as needing you (AFK-569).
 *
 * `waiting` is the one verdict that takes a session off the bell and sends no
 * push, on the premise that the task it waits on will end and wake it. A task
 * that hangs never does, and nothing produces an event to react to: AFK-416 sat 31 minutes until the user asked "Something
 * gone wrong here?". So the premise gets a clock that returns it to the safe
 * state. The reasoning is on `ceiling` below.
 *
 * A Do the ceiling would park is told first and waits it a second time
 * (AFK-13477), so a hung task holds a Do slot two hours rather than one.
 * The second wait is the same hour, not a shorter one: the telling is for
 * a run that really is that long, such as a whole suite, and the waits past
 * an hour AFK-569 counted ran 69 to 105 minutes, which a second hour
 * covers; a Do whose task hangs stops it when told, since the message asks
 * it to read the task's output, and gives its slot back sooner itself.
 */
export const WAITING_CEILING_MS = 60 * 60_000;

/**
 * How long a Do sits on a `finished` verdict `guardFinished` demoted before
 * the platform nudges it to close its todo (AFK-432).
 *
 * A constant of its own rather than a reuse of `FINISH_HOLD_MS`: that one was
 * measured on ending an exploration, a client session, a codebase pass
 * and an epic's Chat (since retired), and this is a different surface with its own evidence —
 * across every `said: "finished"` Do rest since the field began on
 * 2026-09-18, ten minutes catches all three real misses in the 26 hours the
 * todo was filed over (22, 28 and 40 minutes before the user asked) while
 * sparing the said-finished rests that started their next turn on their own.
 * The two happen to agree today; nothing says they must move together later.
 * The reasoning is on `close_nudge` below.
 */
export const CLOSE_NUDGE_HOLD_MS = 10 * 60_000;

/**
 * How long after an adoption its ask nudge waits at least (AFK-998): the
 * whole cool-down, as from a last viewer leaving, since a fresh server knows
 * neither who had the session on screen nor when they left. Less was not
 * enough: on the tier, FIX-41 was nudged a second after an install while its
 * page was still reconnecting, and with a 30 s wait FIX-22, left ten seconds
 * before an install, was nudged under a minute after its viewer left.
 */
export const ADOPTED_VIEWERS_BACK_MS = INBOX_STUCK_COOL_MS;

export type Hold = "finish" | "close_nudge" | "ask_nudge" | "park" | "ceiling" | "idle";

export const HOLDS: readonly Hold[] = ["finish", "close_nudge", "ask_nudge", "park", "ceiling", "idle"];

/**
 * Where a session is with the ask nudge (AFK-803): `armed` while the
 * cool-down runs (or waits for the last viewer to leave), `sent` once the
 * message is on its way, `answering` for the turn that message started and
 * the rest after it, which is never nudged again. Its words are what the
 * `ask_nudged` event and the row carry across a restart, so they are frozen.
 */
export type AskNudge = "armed" | "sent" | "answering" | null;

/**
 * Where a Do is with the no-wake message (AFK-3840): `sent` once afk has told
 * it nothing will wake it, `answering` for the turn that message started and
 * the rest after it, which the park then parks as it always did.
 */
export type NoWake = "sent" | "answering" | null;

export interface HoldState {
  /** When each armed hold fires; a hold absent is not armed. */
  due: Partial<Record<Hold, number>>;
  askNudge: AskNudge;
  noWake: NoWake;
  /**
   * When the `waiting` rest the ceiling counts from began (AFK-569). Not
   * cleared when a turn begins: a peer's message carrying the rest it stood
   * on is that rest, so its clock keeps running from where it was.
   */
  waitingSince: number | null;
  /**
   * When the first of a run of turns that said nothing settled (AFK-9959):
   * the park counts from it, so a peer's message every few minutes, each
   * starting a turn that fails the same way, no longer puts the park off.
   * Not cleared when a turn begins; a turn that said something clears it.
   */
  wordlessSince?: number | null;
  /**
   * The session answered the ask nudge without asking, and no rest since
   * has asked anything new (AFK-9961): set by the rest of the nudge's own
   * turn where that rest isn't `needs_you`, so the answer itself is judged
   * as any rest is; cleared by a rest that still reads `needs_you` once
   * judged, or a person's turn. Not cleared when a turn begins, so the
   * answer stands for the status turns a tell starts after it, which
   * `guardAnswered` reads. In memory: an adoption reads it back only from
   * an answer's rest it finds, which costs one nudge at most.
   */
  answered?: boolean;
  /**
   * The ceiling told this Do its task has run an hour (AFK-13477), and the
   * `waiting` rest it told it on has not ended: the next firing parks it.
   * Cleared only where a rest stops waiting on a real task
   * (`armCeiling`), never by a turn beginning, so a peer's message every
   * few minutes can't tell a hung task's Do again and again. Read back on an
   * adoption from its `ceiling_told` event.
   */
  ceilingTold?: boolean;
  /**
   * The end the `waiting` rest the ceiling counts from named for itself
   * (AFK-14267), as an ISO time: the ceiling fires past it where that is
   * later than the hour. Set where that rest's clock starts, and only ever
   * made earlier while the clock is kept, so a carried rest never puts the
   * ceiling off.
   */
  waitingUntil?: string | null;
}

export const NO_HOLDS: HoldState = { due: {}, askNudge: null, noWake: null, waitingSince: null, wordlessSince: null, answered: false, ceilingTold: false, waitingUntil: null };

/**
 * How long after the close nudge is due a park that would have fired before
 * it waits (AFK-3840): long enough for the nudge's message to begin its turn,
 * which cancels the park, so the two never race.
 */
export const PARK_AFTER_CLOSE_NUDGE_MS = 60_000;

/**
 * The session as a hold reads it, gathered by the session just before the
 * event. Each field is a fact one rule or another checks; the ones nothing
 * on a given event reads may be left at whatever the session holds.
 */
export interface RestFacts {
  status: SessionStatus;
  /** The rest it is at, read flag and all, or null with no verdict. */
  rest: SessionRest | null;
  /** On its way out: a Do's `close_todo`, an `end_session`, a park. */
  finishing: boolean;
  endedByHand: boolean;
  /** The turn it is in, or last ended on, was the user's (AFK-685). */
  userTurn: boolean;
  /** Dos are still putting questions to it (AFK-178). */
  asked: boolean;
  /** A real (not ambient) background task is live. */
  realTask: boolean;
  /** A live task watches for a human (AFK-278). */
  humanWatcher: boolean;
  /** Browsers on it now. */
  viewers: number;
  /** A Do on a todo, in a mode still run (the park's job test). */
  parkable: boolean;
  /** Its todo is open; null where it has none, or it was not read. */
  todoOpen: boolean | null;
  /**
   * Its todo holds something that wakes its Do (AFK-3840): a `rest_until`, a
   * `wait_for`, or a wait standing on it. Null where it was not read.
   */
  todoWakes?: boolean | null;
  /**
   * A standing role's session at product altitude (AFK-8246), or an
   * exploration's (AFK-8272), at product or client altitude (AFK-14835),
   * which the idle hold ends; absent or null where it was not read.
   */
  idles?: boolean | null;
  /**
   * An exploration's session, at product or client altitude (AFK-13839,
   * AFK-14835), whose
   * `needs_you` rest the idle hold ends too; absent or null where it was
   * not read, and false for a role's.
   */
  explores?: boolean | null;
  /**
   * Something of such a session's own holds it up (AFK-8246): a finding it
   * took and owes a card for, its account's usage window, or the product's
   * open sitting it presents. True where the read failed; absent where it
   * was not read.
   */
  idleHeld?: boolean | null;
}

/** What the session may know about its next rest that a turn-end decides. */
export interface Rested {
  type: "rested";
  /**
   * How it came to this verdict: judged by the rubric, carried from where
   * it stood (AFK-457), or a peer's turn judged afresh.
   */
  how: "judged" | "carried" | "peer";
  verdict: RestVerdict;
  /**
   * A carried rest that stands on the one the turn began on (AFK-998): the
   * ceiling keeps that rest's clock, and an ask nudge answered on it stays
   * answered (`answered`).
   */
  stands?: { answered: boolean };
  /** A stored card's `waiting` (AFK-588): on the user, who has the card, so it takes no ceiling. */
  storedCard?: boolean;
  /** The session's job is a Do on a todo. */
  doTodo: boolean;
  /** Whether this session's verdict may end it (`endsOnFinish`): never a Do. */
  endsOnFinish: boolean;
  facts: RestFacts;
}

export type HoldEvent =
  /**
   * The session is running: every hold goes. `fresh` where a turn began from
   * a rest or a first start, rather than going on after a card or a retry:
   * the ask nudge's own turn is `answering` it, and any other ends the round.
   */
  | { type: "turnBegan"; fresh: boolean }
  /** A verdict lands on a rest: judged, carried, or a peer's turn judged. */
  | Rested
  /**
   * The turn has ended and been handed to its verdict: what any rest arms
   * whatever it reads. `wordless` where the turn said nothing (AFK-9959).
   */
  | { type: "settled"; wordless?: boolean; facts: RestFacts }
  /** The last viewer left: an armed ask nudge counts its cool-down from now (AFK-998). */
  | { type: "viewerLeft"; facts: RestFacts }
  /** A hold's time came. */
  | { type: "fired"; hold: Hold; facts: RestFacts }
  /** The last Do asking let go (AFK-1088): a `finished` rest nothing holds is held afresh. */
  | { type: "released"; endsOnFinish: boolean; facts: RestFacts }
  /**
   * Adopted by a new server, the ask nudge read back from the log (AFK-862):
   * `turnsSinceNudge`, `carriedSinceAnswer` and `restedAt` as `askNudgeRecord`
   * reads them.
   */
  | {
      type: "adoptedNudge";
      busy: boolean;
      turnsSinceNudge: number | null;
      carriedSinceAnswer: boolean;
      restedAt: number | null;
      doTodo: boolean;
      /** Turns begun since a `no_wake_told` after the newest nudge (AFK-3840), or null for none. */
      turnsSinceNoWake?: number | null;
      /** A `ceiling_told` stands since the Do last rested on anything but a real task (AFK-13477). */
      ceilingTold?: boolean;
      facts: RestFacts;
    }
  /**
   * Adopted idle by a new server, once it is running again: the park and
   * finish holds for what is left since it came to rest (AFK-1088), not
   * where Dos had routed questions to it (`asked`, armed by its reclaim
   * instead), and the ceiling (AFK-1136), never on a stored card's rest.
   */
  | { type: "adopted"; restedAt: number; asked: boolean; storedCard: boolean; endsOnFinish: boolean; facts: RestFacts };

/** What the session does for a step. */
export type HoldEffect =
  /**
   * Set the hold's timer for `at`; `spaced` asks for the adoption spacing
   * first (AFK-998), which may move it later than `due` says.
   */
  | { type: "arm"; hold: Hold; at: number; spaced?: boolean }
  | { type: "cancel"; hold: Hold }
  /** Send the nudge's message into the session. */
  | { type: "send"; hold: "close_nudge" | "ask_nudge" | "no_wake" | "ceiling_told" }
  /**
   * End the session: held `finished` (AFK-265), parked `stalled` or
   * `asking` (AFK-892) or `waiting` past the ceiling (AFK-2973), or a Do
   * whose todo was closed by someone else (AFK-804's `endForClose`).
   */
  | { type: "end"; by: "finished" }
  | { type: "end"; by: "parked"; why: ParkedWhy }
  | { type: "end"; by: "closed" }
  /**
   * A role's or an exploration's session an hour idle on a rest nothing of
   * its own ends (AFK-8246, AFK-8272); `asking` where it was an
   * exploration's rest that asks a person (AFK-13839).
   */
  | { type: "end"; by: "idle"; asking?: true }
  /**
   * The ceiling turns the `waiting` verdict into needing you (AFK-569), after
   * `waitedMs`, and past the end that rest named, where it named one
   * (AFK-14267).
   */
  | { type: "lift"; waitedMs: number; until?: string };

export interface Step {
  state: HoldState;
  effects: HoldEffect[];
}

/**
 * Whether a rest reads as asking you, which the ask nudge tests when it
 * fires and at an adoption: `needs_you`. Not a rest with no verdict
 * (AFK-9961): its verdict call failed or answered nothing readable, so the
 * nudge's answer couldn't be judged either, and the Inbox lists it once the
 * cool-down is out, as it did before the nudge.
 */
function asking(f: RestFacts): boolean {
  return f.rest?.state === "needs_you";
}

/**
 * Whether a role's or an exploration's session is idle on a rest nothing of
 * its own ends (AFK-8246, AFK-8272): `waiting` with no real task, or
 * `stalled`; or an exploration's on a rest that asks a person (AFK-13839).
 */
function idleRest(f: RestFacts): boolean {
  if (f.idles !== true || f.status !== "idle" || f.finishing || f.endedByHand) return false;
  if (asksIdle(f)) return true;
  return f.rest?.state === "stalled" || (f.rest?.state === "waiting" && !f.realTask);
}

/**
 * Whether this is an exploration's rest that asks a person, which the idle
 * hold ends (AFK-13839): its item stays in the Inbox, and a reply or an
 * answer revives it.
 */
function asksIdle(f: RestFacts): boolean {
  return f.explores === true && asking(f);
}

/** The idle hold's end, marked `asking` where it ends an exploration asking a person (AFK-13839). */
function idleEnd(f: RestFacts): HoldEffect {
  return asksIdle(f) ? { type: "end", by: "idle", asking: true } : { type: "end", by: "idle" };
}

/**
 * Whether a role's or an exploration's session may be ended now to make
 * room for a session or a check's pod waiting on a cell whose pool can't
 * add a node (AFK-11533, AFK-14628, AFK-14833), `idles` taking a
 * client-level exploration in there: idle at a rest the idle hold or the
 * finish hold would end in time (stalled, waiting on no real task, or finished, and an exploration's
 * `needs_you` since AFK-13839), so the end only comes sooner, and spared as
 * the idle hold spares one on firing: a Do putting questions to it, what
 * `idleHeld` reads (a finding it holds among it, and a failed read), or a
 * viewer on it. A role's `needs_you` rest is never ended this way.
 */
export function endsForRoom(f: RestFacts): boolean {
  if (!idleOnItsOwn(f)) return false;
  if (sparedFromRoom(f)) return false;
  return ROOM_RESTS.has(f.rest?.state ?? "") || asksIdle(f);
}

/** The rests {@link endsForRoom} ends: those the idle hold or the finish hold ends in time. */
const ROOM_RESTS: ReadonlySet<string> = new Set(["stalled", "waiting", "finished"]);

/** A role's or an exploration's session idle, neither finishing nor ended by hand. */
function idleOnItsOwn(f: RestFacts): boolean {
  return [f.idles === true, f.status === "idle", !f.finishing, !f.endedByHand].every(Boolean);
}

/** What spares a session from {@link endsForRoom}: a real task, a Do asking it, what `idleHeld` reads, or a viewer. */
function sparedFromRoom(f: RestFacts): boolean {
  return [f.realTask, f.asked, f.idleHeld !== false, f.viewers > 0].some(Boolean);
}

/** Whether the ceiling's firing finds the rest it armed on: idle, waiting, neither finishing nor ended by hand. */
function liftsOnCeiling(f: RestFacts): boolean {
  return [f.status === "idle", !f.finishing, !f.endedByHand, f.rest?.state === "waiting"].every(Boolean);
}

/** Whether the ceiling parks this session (AFK-2973): a Do on an open todo, not in a turn the user started, not asked. */
function parksOnCeiling(f: RestFacts): boolean {
  return [!f.userTurn, !f.asked, f.parkable, f.todoOpen === true].every(Boolean);
}

/** Whether a Do is at a rest the park may act on, whatever the verdict (`parksOnRest`). */
function parksOnRest(f: RestFacts): boolean {
  if (f.status !== "idle" || f.finishing || f.endedByHand || f.userTurn) return false;
  if (f.asked || f.realTask) return false;
  return f.parkable;
}

class Stepper {
  state: HoldState;
  effects: HoldEffect[] = [];
  constructor(
    from: HoldState,
    readonly now: number,
  ) {
    this.state = {
      due: { ...from.due },
      askNudge: from.askNudge,
      noWake: from.noWake ?? null,
      waitingSince: from.waitingSince,
      wordlessSince: from.wordlessSince ?? null,
      answered: from.answered ?? false,
      ceilingTold: from.ceilingTold ?? false,
      waitingUntil: from.waitingUntil ?? null,
    };
  }

  arm(hold: Hold, at: number, spaced = false) {
    this.state.due[hold] = at;
    this.effects.push(spaced ? { type: "arm", hold, at, spaced } : { type: "arm", hold, at });
  }

  cancel(hold: Hold) {
    if (this.state.due[hold] === undefined) return;
    delete this.state.due[hold];
    this.effects.push({ type: "cancel", hold });
  }

  /**
   * A session that says it has finished is ended by the platform, after a
   * hold (AFK-265).
   *
   * **Why the platform and not the session.** `end_session` was an
   * instruction obeyed; the verdict is an observation. Replayed over all 120
   * turn-ends in the log that ever called it, the two agreed 94 times of 104
   * on these surfaces — and of the ten disagreements, eight were the
   * classifier catching an ask the session had ended on ("the four candidate
   * todos above are waiting on your word"). The self-report is wrong exactly
   * where the observation is right, which is why the tool and
   * `SESSION_FINISH_RULE` went with this.
   *
   * **Why a hold, and why ten minutes.** Ending the moment the verdict lands
   * would undo AFK-266: an ended row carries no verdict, so the quiet
   * `finished, unread` ground would never paint and the finished push would
   * never send. The hold is also what makes a wrong `finished` nearly free —
   * of 45 exploration turn-ends that went on to start another turn unasked,
   * 25 read `finished`, and their median idle was 2.9 minutes, so ten minutes
   * covers seventeen of them and they are never ended at all. Past p75 the
   * tail runs to nine hours, which no hold buys. Reading changes nothing
   * either way: the most likely moment you want to reply is just after
   * reading, and `read` already has AFK-266's job.
   *
   * **Every way this fails leaves the session alive.** A verdict that never
   * lands, a `needs_you`, a `stalled`, a turn beginning inside the hold, a
   * Do still asking — all of them simply do not end it. The one failure that
   * costs anything is a wrong `finished` on a session that would have woken
   * itself, and that costs one revive, which keeps the whole transcript.
   *
   * **Every way in arms it** (AFK-1088). A rest that reads `finished`, judged
   * or carried; a work review that revives an ended session (`settleTurn`);
   * a restart, for what is left of the hold since it came to rest (`adopt`);
   * and the last Do asking letting go (`holdIfFinished`, from
   * `endIfReleased`), for a whole hold from then. Before that, the last two
   * left a session `finished` and up until End.
   */
  holdFinish(endsOnFinish: boolean, f: RestFacts, at = this.now + FINISH_HOLD_MS) {
    if (f.finishing || !endsOnFinish) return;
    this.arm("finish", at);
  }

  /**
   * A `waiting` rest is believed for an hour, and then reads as needing you
   * (AFK-569).
   *
   * **Why a clock.** `guard` believes `waiting` only while a real background
   * task is live, which assumes the task ends and wakes the session. Every
   * other guard on the verdict fails towards `needs_you`; this premise fails
   * silent, because a task that hangs or dies with a restart produces no event
   * to react to. AFK-416 rested `waiting` on a task that never reported
   * ending, and the user found it 31 minutes later.
   *
   * **Why an hour.** Of 537 judged `waiting` rests on a real task from
   * 2026-09-18 to 2026-10-16, 526 woke by themselves: median 4.3 minutes,
   * p90 16.4. Three of those ran past an hour — a deliberate two-hour poller
   * (105 minutes), a GitHub Actions run (70) and a TestFlight build (69) —
   * and would have rung early; eight past it were hangs or restarts, the
   * ones this exists for. The costs are lopsided: an early ring is one push
   * that says it is still waiting, a hang is a session nobody sees. So the
   * figure comes from that trade, not from the longest wait seen, which grows
   * as builds do. The line says "Still waiting after an hour", so one glance
   * tells a long build from a hang.
   *
   * **Past an end it named** (AFK-14267). A session that isn't a Do, waiting
   * on a background task until a time its final message names, is waited on
   * until `STATED_END_GRACE_MS` past that time where it is later than the
   * hour (`stated-end.ts`), and lifted as "Still waiting past 08:01 UTC". A
   * role has no `rest_until`, so this is how its wait on a clock stays out
   * of the Inbox; a hang with no time named still rings at the hour.
   *
   * **What it changes.** The verdict becomes `needs_you`, keeping the
   * model's line behind that prefix and `said: "waiting"`, so the card, the
   * bell, the Inbox and the push read it with no new state. It is written as
   * a `rest` event marked `ceiling`, for the fold and AFK-291's scoring. In a
   * turn the user started it buzzes as a turn-end does; outside one it is an
   * Inbox item, which pushes as one.
   *
   * **When.** Armed wherever a guarded `waiting` lands with a real task
   * live — judged, a peer's turn judged, or carried — and cancelled by
   * `turnBegan` when any turn begins. A carried rest that stands on the one
   * before it (`keep`) keeps that rest's clock, and the end it named, which
   * a kept rest only ever makes earlier, so a stream of peers' messages
   * cannot hold it off. It re-asks status and verdict when it fires,
   * as the finish hold does.
   *
   * **Across a restart.** The clock is in memory, but the task is not: the
   * runner outlives the server (AFK-659), so after an install the CLI and
   * its background task are still running, and a hung one is as silent as
   * before. `adopt` arms it again (AFK-1136) from when the session came to
   * rest (`since`), on the reading and the task set it reads back (AFK-752,
   * AFK-1176), and the end that reading named, so what is left of the hour
   * still runs, and one past it fires at once. With no real task in that set it arms nothing, as here.
   */
  armCeiling(keep: boolean, f: RestFacts, since = this.now) {
    this.cancel("ceiling");
    if (f.status !== "idle" || f.rest?.state !== "waiting" || !f.realTask) {
      this.state.waitingSince = null;
      this.state.waitingUntil = null;
      this.state.ceilingTold = false;
      return;
    }
    const until = f.rest.until ?? null;
    if (!keep || this.state.waitingSince === null) {
      this.state.waitingSince = since;
      this.state.waitingUntil = until;
    } else this.state.waitingUntil = earlierEnd(this.state.waitingUntil ?? null, until);
    this.arm("ceiling", Math.max(this.now, ceilingDue(this.state.waitingSince, this.state.waitingUntil, WAITING_CEILING_MS)));
  }

  /**
   * A Do that says it has finished on a todo it has not closed gets a nudge
   * from the platform, instead of sitting quiet until the user notices and
   * asks (AFK-432, the backstop to AFK-433's skill fix).
   *
   * `guardFinished` (`rest-verdict.ts`) has already demoted the verdict to
   * `needs_you` by the time this runs — `said: "finished"` is what is left of
   * the session's own read of itself, and it is the only fact this arms on.
   * Three times in the 26 hours to 2026-09-25 the user asked "so are you
   * done?" 22, 28 and 40 minutes after a rest like this, and each Do called
   * `close_todo` as its first tool call on being asked — so the platform asks
   * the same question first. This does not end the session; `close_todo`
   * stays the Do's own write with an outcome (ADR 0033's "a Do is untouched"
   * still holds), and the nudge only asks.
   *
   * **Why the hold, and why it re-checks rather than trusts it.** Same shape
   * as the finish hold: any turn beginning cancels it through `turnBegan`, so
   * the callback re-asks everything it would otherwise take on faith —
   * `CLOSE_NUDGE_HOLD_MS`'s own reasoning is there.
   *
   * **Why a live human-watcher task suppresses it.** A Do watching for a
   * human to review or approve something (`isHumanWatcher`, AFK-278) is not
   * the miss this nudge exists for, and its todo often cannot close until
   * that person acts: nudging "close it" there would be wrong advice, not
   * just redundant. A merge is no longer such a wait (AFK-579): the session
   * merges its own pull request, so a watcher on its checks is its own work.
   *
   * **At most one nudge per rest.** Nothing re-arms it; a Do that answers
   * "not done, waiting on X" starts a turn, which cancels this through
   * `turnBegan`, and the next arming only happens off its next `said:
   * "finished"` rest.
   */
  armCloseNudge() {
    this.arm("close_nudge", this.now + CLOSE_NUDGE_HOLD_MS);
  }

  /**
   * Before a session's "asking you" reaches the Inbox, afk asks it first
   * (AFK-803, M8 of AFK-759's plan).
   *
   * A session the user is not in that needs them has a channel for it:
   * `ask_questions` stores a card, which is an Inbox item with a subject and
   * a batch (AFK-588). So a rest that reads as asking you, in a turn the
   * user did not start, is either a misreading — AFK-426's reading took a
   * mention of a client's ask already in the Inbox, as AFK-426 asking, and
   * sat there for hours — or a session that should have used the channel.
   * Either way the session is the one that can tell, so afk asks it, as the
   * close nudge asks a Do whether it is done (AFK-432).
   *
   * **When.** Armed at every turn end the user did not start, and fired once
   * the Inbox's cool-down (`INBOX_STUCK_COOL_MS`, AFK-791) is out, if the
   * session still reads as asking: `needs_you`, never a rest with no verdict
   * (AFK-9961).
   * Until then `asksFirst` keeps it off the Inbox. Not for a permission card
   * (not idle), a stall (it has Revive), a parked Do (its process is gone)
   * or a Do whose close nudge is armed (that nudge asks the better question).
   *
   * **At most one nudge per rest.** Any turn beginning cancels it through
   * `turnBegan`; the nudge's own turn is `answering`, and the rest after it
   * is not armed again, so a session that still ends on prose asking is
   * listed as stuck, once, after the cool-down. A rest carried from it by a
   * peer's message or a routed question is the same rest, and stays
   * `answering` (AFK-998, a carried `rested` that stands).
   *
   * **Not while it is on screen** (AFK-998). The cool-down must run with
   * nobody watching: due while a viewer has it open, the nudge waits, still
   * `armed` and so still off the Inbox, and the last viewer leaving starts
   * the cool-down again, as the card slot's clock waits out a card (AFK-893).
   * This reads viewers where presence does not (AFK-588, AFK-886): it moves
   * only when afk asks, not whose turn it is.
   *
   * **Across a restart** (AFK-862) it is worked out again from the log, as
   * the reading is: `adopt` arms it for what is left of the cool-down, and
   * passes that as `delayMs`.
   */
  armAskNudge(f: RestFacts, at = this.now + INBOX_STUCK_COOL_MS, spaced = false) {
    if (f.status !== "idle" || f.finishing || f.userTurn) return;
    if (this.state.askNudge === "answering") return;
    this.state.askNudge = "armed";
    this.arm("ask_nudge", at, spaced);
  }

  /**
   * A Do resting where only the user can move it gives its slot back
   * (AFK-892): afk parks it after the same hold the finish hold gives a
   * `finished` session, `FINISH_HOLD_MS`.
   *
   * An idle Do is live, so it holds a Do slot however long it rests, and
   * `endsOnFinish` keeps every Do from the finished hold. Two rests are ones
   * nothing but the user moves, in a turn the user did not start:
   *
   * - **`stalled`.** The ask nudge skips it, since it has Revive; and Revive
   *   is exactly what a parked Do gets.
   * - **Still asking after the ask nudge's answer turn** (AFK-803): a
   *   `needs_you`, or no verdict, when `askNudge` is `answering`. Asked
   *   first and still asking, it is the Inbox's stuck item either way.
   *
   * Parked is what a Do ending without closing its todo already gets: its
   * process ends, its todo stays on Activity reading Needs you, the Inbox
   * lists it parked with nothing to wake it, quoting what it last said, and
   * Revive resumes the conversation. A Do whose todo is already closed has
   * nothing to rest on, and ends at once: AFK-804's `endForClose` catches a
   * close while it lives, and this catches the rest.
   *
   * **Unchanged:** a turn the user started, a `waiting` rest, a Do with a
   * real background task running, an origin a Do is still asking (as
   * the finish hold spares), and every job but Do. A Do on a card is
   * `awaiting_permission`, not idle, so nothing here reaches it. Any turn
   * beginning cancels the hold through `turnBegan`; the callback re-asks
   * everything when it fires, as the other holds do.
   *
   * **Across a restart** `adopt` arms it for what is left of the hold,
   * counted from when the Do came to rest.
   *
   * A `waiting` rest on a hung task is parked by the ceiling instead
   * (AFK-2973), below.
   *
   * **A run of wordless turns** (AFK-9959) rests `stalled`, and the park
   * counts from the first of them (`wordlessSince`), not from each: on 18
   * Nov 2026 a Do whose engine failed every turn heard a peer's message
   * every few minutes, each a turn that would have put the park off.
   *
   * **Told first** (AFK-3840). A Do still asking whose todo holds no rest or
   * wait has nothing that will wake it once parked, and it may not know:
   * AFK-3514's Do ended its turn believing it was parked on two needs, said
   * "I don't need Laurence" to the ask nudge, and was parked into the Inbox
   * as nothing will wake it. So the park's first firing on such a Do sends
   * it one message saying so (`no_wake`) instead, and the turn that answers
   * it keeps the ask nudge answered: a Do that then waits ends on its wait,
   * and one that still names nothing is parked here, at the rest after,
   * as it always was. A stall, a Do with a rest or wait, and a Do with a real
   * task (spared above) are not told.
   *
   * **After the close nudge** (AFK-3840). Both take ten minutes from the
   * same rest, and on AFK-3514 the park fired first, so the close nudge was
   * never sent. A park due while the close nudge is still armed moves to
   * `PARK_AFTER_CLOSE_NUDGE_MS` after the nudge is due: a nudge that goes
   * begins a turn, which cancels the park, and one its re-check holds back
   * leaves the park to fire as before.
   */
  armPark(f: RestFacts, at = this.now + FINISH_HOLD_MS) {
    if (!parksOnRest(f)) return;
    if (f.todoOpen === false) {
      this.effects.push({ type: "end", by: "closed" });
      return;
    }
    this.arm("park", at);
  }

  /**
   * A role's or an exploration's session idle on a rest nothing of its own
   * ends is ended after `ROLE_WARM_MS` (AFK-8246, AFK-8272).
   *
   * **Why.** A role rests `waiting` with no task when it waits on a peer, a
   * person or a build, and `stalled` when it stopped without finishing or
   * asking. Nothing wakes either: the ceiling arms only on a real task, the
   * finish hold only on `finished` and the park only on a Do. A wake
   * replaces such a session only within `ROLE_WARM_CONTEXT`, and the ops
   * manager's wakes and tells pass a full one over and start a fresh
   * session beside it. So it held its pod until a person ended it: on 18
   * Nov 2026 three ops manager sessions were live at once, two of them
   * idle for hours.
   *
   * An exploration (AFK-8272) rests so for the same reasons, and nothing
   * but a person, a Do asking it or a reply gave it a turn: on 18 Nov 2026
   * four sat idle at once, one waiting on a day two weeks off. Ending it
   * loses nothing either: a peer's message is saved for its next turn
   * (AFK-7385), a reply revives it (`deliverToEndedExploration`), and an
   * answer to its Questions or a Do's routed question revives it, since an
   * idle end is not `endedForGood`. Its place on Explorations reads no
   * liveness, so it stays where it was.
   *
   * **Why an end, and why it loses nothing.** A peer's message to it is
   * saved for the role's next turn (AFK-7385), and a reply to one it sent
   * revives it while warm and starts its role fresh past that; an answer to
   * a question of its own in the Inbox revives it (AFK-1018), so its stored
   * questions do not hold it up. A usage window's reset revives it too, but
   * it is spared here all the same.
   *
   * **Why the hour.** It is `ROLE_WARM_MS`, the prompt cache's hour, past
   * which a route starts the role fresh rather than revive it: staying up
   * longer keeps nothing a revive would. Over the 14 days to 18 Nov 2026,
   * 62 of 367 such `waiting` rests woke after an hour, each of which now
   * costs one revive, and 492 of their 610 idle pod-hours sat past it.
   *
   * **Spared** on firing: a turn running, a session finishing or ended by
   * hand, or a real task live, each of which the next rest arms afresh; and
   * a Do putting questions to it (`asked`), what `idleHeld` reads (a failed
   * read among it) or a viewer on it, each of which arms the hold again for
   * a whole hour, since it can lift without a turn. Counted from each rest, judged,
   * carried or a peer's, since a turn warms the cache again; and from the
   * rest it came to before a restart (`adopt`), so a session idle past the
   * hour before the install ends soon after it: no sooner than
   * `ADOPTED_VIEWERS_BACK_MS` on (`notBefore`), as the ask nudge waits,
   * since a fresh server reads no viewer until the pages reconnect.
   *
   * **An exploration asking a person** (AFK-13839) is ended the same way,
   * an hour after its `needs_you` rest, with the same spares: on 11 Dec 2026
   * nothing ended one, and each held its pod until a person did. It loses
   * nothing either: its Inbox item stays while it can be resumed
   * (`endedAskingItems` in `inbox/stuck.ts`), and a reply from it, a
   * message or an answer revives it. A role's `needs_you` is left alone.
   * A client's exploration is ended as a product's is (AFK-14835), on each
   * of these rests: a peer's message is saved for its next turn, or revives
   * it, as for a product's (`peerReaderOf`).
   *
   * Over the 14 days to 11 Dec 2026, of 163 `needs_you` rests of explorations at product altitude on Dev Squad's
   * hub, 139 woke or were ended by a person within the hour. Of the 22 that
   * woke or were ended later, 16 woke, each of which now costs one revive,
   * and 6 a person ended after 95 idle hours between them; two more had not
   * moved at the window's end, 294 hours between them. Of those 24, a Do
   * put questions to 8 while they rested (`asked`, which spares), 2 held a
   * finding they had taken (`idleHeld`), and no record says whether anyone
   * had them on screen (`viewers`).
   */
  armIdle(f: RestFacts, since = this.now, notBefore = this.now) {
    this.cancel("idle");
    if (!idleRest(f)) return;
    this.arm("idle", Math.max(notBefore, since + ROLE_WARM_MS));
  }

  /** A hold's time came: re-ask everything it would otherwise take on faith. */
  fire(hold: Hold, f: RestFacts) {
    delete this.state.due[hold];
    switch (hold) {
      case "finish":
        // A Do still putting questions to this origin (AFK-178) rests
        // between batches, and those rests are minutes long.
        if (f.status !== "idle" || f.rest?.state !== "finished" || f.asked) return;
        this.effects.push({ type: "end", by: "finished" });
        return;
      case "close_nudge":
        // A Do watching for a human (AFK-278) often cannot close until that
        // person acts: "close it" there would be wrong advice.
        if (f.status !== "idle" || f.rest?.said !== "finished" || f.humanWatcher) return;
        if (f.todoOpen !== true) return;
        this.effects.push({ type: "send", hold: "close_nudge" });
        return;
      case "ask_nudge": {
        if (this.state.askNudge !== "armed") return;
        const still =
          f.status === "idle" &&
          !f.finishing &&
          !f.endedByHand &&
          !f.userTurn &&
          this.state.due.close_nudge === undefined &&
          asking(f);
        if (!still) {
          this.state.askNudge = null;
          return;
        }
        // On screen: armed until the last viewer leaves, which arms it again.
        if (f.viewers > 0) return;
        this.state.askNudge = "sent";
        this.effects.push({ type: "send", hold: "ask_nudge" });
        return;
      }
      case "park": {
        if (!parksOnRest(f)) return;
        const closeNudge = this.state.due.close_nudge;
        if (closeNudge !== undefined) {
          this.arm("park", Math.max(this.now, closeNudge) + PARK_AFTER_CLOSE_NUDGE_MS);
          return;
        }
        const why =
          f.rest?.state === "stalled"
            ? "stalled"
            : this.state.askNudge === "answering" && needsYou(f.status, f.rest, 0)
              ? "asking"
              : null;
        if (!why || f.todoOpen !== true) return;
        if (why === "asking" && this.state.noWake === null && f.todoWakes === false) {
          this.state.noWake = "sent";
          this.effects.push({ type: "send", hold: "no_wake" });
          return;
        }
        this.effects.push({ type: "end", by: "parked", why });
        return;
      }
      case "ceiling":
        this.fireCeiling(f);
        return;
      case "idle": {
        if (!idleRest(f)) return;
        if (f.asked || f.idleHeld !== false || f.viewers > 0) {
          this.arm("idle", this.now + ROLE_WARM_MS);
          return;
        }
        this.effects.push(idleEnd(f));
        return;
      }
    }
  }

  /**
   * The ceiling's firing (AFK-569): a `waiting` rest it still finds lifted
   * to needing you, and a Do it may park told first, then parked.
   */
  private fireCeiling(f: RestFacts) {
    if (!liftsOnCeiling(f)) return;
    const parks = parksOnCeiling(f);
    // **Told first** (AFK-13477), as `armPark` tells a Do nothing will
    // wake it (AFK-3840): a Do the ceiling would park hears once that
    // its task has run an hour, with no lift, which would list it in
    // the Inbox. AFK-12980's Do sat on its own whole suite run, said
    // "No overlap. Waiting." to peers' messages, and was parked into
    // the Inbox as nothing will wake it. Its clock starts again from
    // the telling, so a rest the reply carries gets a whole
    // `WAITING_CEILING_MS` more; the next firing lifts and parks it.
    if (parks && !this.state.ceilingTold) {
      this.state.ceilingTold = true;
      this.state.waitingSince = this.now;
      this.state.waitingUntil = null;
      this.effects.push({ type: "send", hold: "ceiling_told" });
      return;
    }
    const since = this.state.waitingSince ?? this.now;
    const until = this.state.waitingUntil ?? null;
    this.state.waitingSince = null;
    this.state.waitingUntil = null;
    this.effects.push(until ? { type: "lift", waitedMs: this.now - since, until } : { type: "lift", waitedMs: this.now - since });
    // A Do lifted here gives its slot back (AFK-2973). The lift tells
    // you, but the Do stays live, so a hung task held a Do slot until a
    // person noticed, and the ready sweep admits a queued Verify only
    // into a free one: on 26 Oct a dead poller held the last of four
    // for over two hours, with four Verifies queued behind it.
    //
    // **On the ceiling alone**, not also on the task falling silent:
    // afk never sees a task's output (a `BackgroundTask` is its type,
    // description and ambient flag), so silence can't be read, and the
    // waits past an hour AFK-569 counted were silent pollers anyway.
    // A wrong park costs one Revive, which keeps the conversation.
    //
    // **Spared** as `armPark` spares them: a turn the user started, an
    // origin a Do is still asking, any job but Do, and a todo no longer
    // open. A Do on a card is not idle, so the ceiling never lifts it.
    if (parks) this.effects.push({ type: "end", by: "parked", why: "waiting" });
  }
}

/**
 * The end a kept clock counts past (AFK-14267): the earlier of the two, and
 * none where either names none, so a carried rest never moves it later.
 */
function earlierEnd(kept: string | null, now: string | null): string | null {
  if (kept === null || now === null) return null;
  return Date.parse(now) < Date.parse(kept) ? now : kept;
}

/** One event on a session's holds: the state after it, and what to do. */
export function step(state: HoldState, event: HoldEvent, now: number): Step {
  const s = new Stepper(state, now);
  switch (event.type) {
    case "turnBegan":
      for (const hold of HOLDS) s.cancel(hold);
      // The nudge's own turn is answering it; any other turn ends the round.
      // So is the no-wake message's turn (AFK-3840), which keeps the ask
      // nudge answered so that the park reads the rest after it as still asking.
      if (event.fresh && s.state.noWake === "sent") s.state.noWake = "answering";
      else if (event.fresh) {
        s.state.askNudge = s.state.askNudge === "sent" ? "answering" : null;
        s.state.noWake = null;
      }
      break;
    case "rested": {
      const f = event.facts;
      // A rest that still asks once judged, or a person's turn, ends the
      // answer's standing (AFK-9961): what it asks is new, and nudged so.
      if (f.userTurn || (event.how !== "carried" && event.verdict.state === "needs_you")) s.state.answered = false;
      // The nudge's answer, or a rest standing on it, that asks nothing
      // stands past it (AFK-9961).
      else if (s.state.askNudge === "answering" && event.verdict.state !== "needs_you") s.state.answered = true;
      if (event.how === "carried" && event.stands) {
        // Back where the session stood (AFK-998): an ask nudge answered on
        // that rest stays answered, and one armed on the turn's own reading
        // is undone where the turn was the user's or the nudge answered.
        if (event.stands.answered) s.state.askNudge = "answering";
        if (f.userTurn || s.state.askNudge === "answering") {
          s.cancel("ask_nudge");
          if (s.state.askNudge === "armed") s.state.askNudge = null;
        }
      }
      if (event.how === "peer") {
        // A yes from the peer rubric is a new rest (AFK-998), nudged afresh.
        if (s.state.askNudge === "answering") s.state.askNudge = null;
        s.armAskNudge(f);
        s.armCeiling(false, f);
        s.armIdle(f);
        break;
      }
      if (event.verdict.state === "finished") s.holdFinish(event.endsOnFinish, f);
      if (event.doTodo && event.verdict.said === "finished") s.armCloseNudge();
      if (!event.storedCard) s.armCeiling(event.how === "carried" && !!event.stands, f);
      s.armIdle(f);
      break;
    }
    case "settled": {
      s.armAskNudge(event.facts);
      // A run of turns that said nothing is parked counting from the first
      // (AFK-9959): each re-arms the park no later than it first stood.
      const since = event.wordless ? (s.state.wordlessSince ?? now) : null;
      s.state.wordlessSince = since;
      s.armPark(event.facts, since === null ? undefined : Math.max(now, since + FINISH_HOLD_MS));
      break;
    }
    case "viewerLeft":
      if (event.facts.viewers === 0 && s.state.askNudge === "armed") s.arm("ask_nudge", now + INBOX_STUCK_COOL_MS);
      break;
    case "fired":
      s.fire(event.hold, event.facts);
      break;
    case "released": {
      const f = event.facts;
      if (s.state.due.finish !== undefined || f.status !== "idle" || f.asked) break;
      if (f.rest?.state !== "finished") break;
      s.holdFinish(event.endsOnFinish, f);
      break;
    }
    case "adoptedNudge": {
      const f = event.facts;
      s.state.ceilingTold = event.ceilingTold === true;
      // Told nothing will wake it since the nudge (AFK-3840), its answer not
      // yet over: the ask nudge stays answered, and the message is not sent
      // again. A turn after the answer ended that round live, so falls through.
      if (event.turnsSinceNoWake != null && event.turnsSinceNoWake <= 1) {
        s.state.askNudge = "answering";
        s.state.noWake = event.turnsSinceNoWake === 0 ? "sent" : "answering";
        break;
      }
      // The nudge's own turn adopted midway, or the rest after it; or a rest
      // carried from that one (AFK-998): still the rest it answered on.
      if (event.turnsSinceNudge === 1 || (!event.busy && event.carriedSinceAnswer)) {
        s.state.askNudge = "answering";
        if (!event.busy && f.rest && f.rest.state !== "needs_you") s.state.answered = true;
        break;
      }
      if (event.busy || f.userTurn || !asking(f)) break;
      if (f.rest?.said === "finished" && event.doTodo) break;
      // Not before the viewers it had are back (AFK-998).
      const rested = event.restedAt ?? now;
      s.armAskNudge(f, Math.max(rested + INBOX_STUCK_COOL_MS, now + ADOPTED_VIEWERS_BACK_MS), true);
      break;
    }
    case "adopted": {
      const f = event.facts;
      const at = Math.max(now, event.restedAt + FINISH_HOLD_MS);
      s.armPark(f, at);
      if (!event.asked && f.rest?.state === "finished") s.holdFinish(event.endsOnFinish, f, at);
      if (!event.storedCard) s.armCeiling(false, f, event.restedAt);
      s.armIdle(f, event.restedAt, now + ADOPTED_VIEWERS_BACK_MS);
      break;
    }
  }
  return { state: s.state, effects: s.effects };
}

/**
 * Whether afk is still asking a session before listing it as asking you
 * (AFK-803): its ask nudge is pending, or its close nudge is due, which the
 * ask nudge stands aside for (AFK-13478). Without the second, a Do that said
 * it finished with its todo open reached the Inbox at the cool-down, eight
 * minutes before afk's own nudge asked it.
 */
export function asksFirst(state: HoldState): boolean {
  return state.askNudge === "armed" || state.askNudge === "sent" || state.due.close_nudge !== undefined;
}
