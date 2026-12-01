import { activityWord, type Standing, type TodoVerify, type WaitingOn } from "./domain/activity";
import { type WaitChain } from "./domain/route-contracts";
import { needsYou, type SessionRest, type SessionStatus } from "./domain/sessions";
import { type ActivityCardState, type ActivityColumn, type ListedTodo, type OpenActivityColumn, type TodoHold, type TodoPlace } from "./domain/todos";

export type { Standing, WaitingOn };
import { isAwaiting } from "./awaits";
import { isSentBack } from "./holds";
import { isIced } from "./icebox";
import { isScheduled } from "./scheduled";
import { queuedColumn, restingColumn } from "./wait-kinds";

/* ---------------------------------------------------------------------------
 * Where an open todo stands (AFK-2011): the one reading every surface words.
 *
 * Activity's column and card, a ref's hover card, the Roadmap's row state,
 * the journey's steps, Backlog's Starts and Waits cells, Place, and the
 * readiness closure each once ranked the same facts in an order of their
 * own, and drifted: an answered parked Do read Needs you on the Roadmap and
 * Blocked on Activity; a stopped todo promised a start on its hover card
 * that the sweep never made. Now `standingOf` decides, in one order of
 * rules, and each surface only puts its answer into words in its own
 * register, as admission.ts decides a hold and hold-words.ts words it
 * (AFK-1111).
 *
 * Pure and browser-safe: what it reads beyond the todo is `StandingFacts`,
 * each fact a required field, so no surface can decide from fewer facts
 * than another. The server gathers them once per list (`standingsFor`,
 * `standing-read.ts`). A `Standing` names no refs, so what it says is never
 * more than the reader may see (ref-sight.ts).
 *
 * The order, first that holds wins:
 *
 * 1. **Closed.**
 * 2. **On Activity**, or with a session live on it: its column (`columnFor`)
 *    and its card's state (`cardState`), whether it resumes by itself once a
 *    slot frees, and whether it is yours.
 * 3. Off Activity, a person's "not now" first (AFK-563): **stopped** (only a
 *    person's Start or Lift the stop lifts it, AFK-5674), **iced**,
 *    **scheduled** for a day.
 * 4. **Held**, by an ask or a trust change (AFK-525), which no Do picks up.
 * 5. Waiting on others: **awaiting** a condition, **its needs** open.
 * 6. **Being checked**: in the order, and the readiness check not yet run
 *    (AFK-1421), so the sweep takes it on no turn yet.
 * 7. **Queued** in its product's order, else **not placed**.
 *
 * What reads it besides the surfaces: `order.ts`'s `inLine`, the sweep's
 * test of a todo by itself, is rules 1 to 5 with no needs (`waitingOf`);
 * the order's pull and the Delivery lead's stuck chains start from no todo
 * a person said "not now" to (`notNow`); the projection's open-ended wait is
 * `waitingOf` with the day set aside, since a day is its own bar
 * (`projectedTodo`, `order-horizon.ts`); and the readiness closure's word
 * for a need is `readyBlock`'s, over `waitingOf`.
 *
 * What still decides for itself, and why:
 * - `order.ts`'s `waitingTodos` is the order's own walk of its needs graph:
 *   which todos sit outside the order, a question of the order (a need is
 *   waited on unless it is in it), not of the todo. A need a person stopped
 *   is in the order still, so what needs it is not waiting there: it stays
 *   in line and stalls, as `readyBlock`'s `stopped` says (AFK-2587's ruling,
 *   26 Oct 2026).
 * - `delivery-lead.ts`'s `stuckChains` walks each need down to the leaf that
 *   holds it and words why in its own register for the filer it asks; its
 *   per-need cases are its leaf kinds (won't do, iced, unstarted, a hold, a
 *   park), each of which this module's order agrees with.
 *
 * The table test holds `inLine` to the standing: in line exactly where the
 * standing is none of closed, Activity, stopped, iced, scheduled, held or
 * awaiting.
 * ------------------------------------------------------------------------- */

/** What a card's live session says, as the board reads it — null with nothing live. */
export type LiveOnCard = { status: SessionStatus; rest?: SessionRest | null; asks: number } | null;

/**
 * Which column a card sits in: who it waits on (AFK-573, the plan's column
 * rule). Derived, never stored — ADR 0002's one mark is still the only thing
 * on the todo. In order:
 *
 * 1. **Closed is Done**, wherever it was.
 * 2. **A live session asking you, or stalled, is Needs you.**
 * 3. **Any other live session is Building** — working, compacting, a live
 *    `waiting`. "Live" is the newest live session of any mode, as
 *    `cardState` reads it.
 * 3h. **Nothing live, its wait over, and an open need holding it** (AFK-2787)
 *    — one written since its card went on Activity, which holds its revive
 *    whatever met the wait (AFK-1921) — **is where that need's chain ends**:
 *    Waiting on people where it reaches a person's act, else Blocked. `held`
 *    is the caller's lookup (`restsOver`), and `chain` runs from those needs.
 *    Read ahead of 3a, since owed answers are told only once it resumes.
 * 3a. **Nothing live, its wait met, and answers owed it is queued**
 *    (AFK-626): the user has answered, and the Do is queued for a slot
 *    (AFK-589). `owesAnswers` is the caller's lookup (`owesAnswersOf`), as
 *    `chain` is.
 * 3b. **Nothing live, and its wait over, is queued** (AFK-775): the clock
 *    rest has passed, the wait is stamped met, or the todo it waits on has
 *    closed — exactly what `listDueRests` returns, which the caller reads
 *    (`dueRestIds`). Nothing is owed by you: it resumes as soon as a slot
 *    is free, so it is never Needs you, even past a day or on a hold.
 *    A queued card sits in the column of the step its Do resumes into
 *    (AFK-4932), read from what met its wait (`queuedColumn`): Landing
 *    after a Verify passed or a landing held, Verifying after a lapsed
 *    round, Proving after a landing landed, a tier's health, its own
 *    delivery or a proving rest, and Building for everything else. Never
 *    Blocked, which keeps the cards something other than a slot holds.
 * 4. **Nothing live, and no wait and no rest at all, is Needs you**: nothing
 *    will wake it, which a missed revive is too.
 *
 * From here a parked card sits where its own wait puts it, whether or not
 * the park sweep has put it to its filer past a day (`parkSurfacedAt`): that
 * stamp wakes the filer, and moves neither the card nor the Inbox
 * (AFK-1169, AFK-1177).
 *
 * 5. **Waiting on the sitting or its own stored card (AFK-588), or on a
 *    chain of waits that ends at a person's act** — an ask, a trust, or a
 *    Do parked on a wait only a person lifts, however many todos along
 *    (AFK-1923) — **is Waiting on people**. `chain` is where it ends, which
 *    the caller reads for the whole board (`waitChainsFor`) so this stays a
 *    pure function.
 * 6. **Waiting on its Verify (AFK-1746) is Verifying** (AFK-1747), queued
 *    or running: the change is in its Verify's hands before it lands.
 *    **Waiting on its landing (AFK-2290) is Landing** while the landing
 *    queues and runs, **and Proving from the push** until its restart ends:
 *    the lander stamps the push on the wait (`landed`), so this reads the
 *    stamp and no landing row. **Waiting on a tier's health, on a delivery
 *    of the card's own landed commit (AFK-2356), or a clock rest for
 *    `proving`, is Proving** — landed, and proof the platform brings.
 *    `wait_for` stamps `own` on a delivery wait when it is written, so this
 *    reads the stamp and no landing row either.
 * 7. **Anything else it rests on is Blocked**: another todo, a peer, a role,
 *    a delivery of another todo's commit,
 *    the origin its questions sat with past `ROUTE_PARK_MS` (AFK-589),
 *    a clock rest for `blocked`, and a clock rest with no purpose, which is
 *    every rest written before AFK-575.
 *
 * Rules 5 to 7 for a wait are its kind's `column` in `WAIT_KINDS` (AFK-2017),
 * so a new kind says its column or fails tsc; `columnWhenHeld` and
 * `columnWhenOwn` are the readings of the wait itself
 * that move it.
 * They are decided once, in `restingColumn` (`wait-kinds.ts`), which
 * Plan reads too, through `flowColumn`
 * (AFK-2292).
 */
export function columnFor(
  todo: ListedTodo,
  live: LiveOnCard,
  chain: WaitChain | null = null,
  owesAnswers = false,
  due = false,
  held = false,
): ActivityColumn {
  if (todo.state === "closed") return "done";
  if (live) {
    const state = cardState(todo, live);
    return state === "needs_you" || state === "stalled" ? "needs_you" : "building";
  }
  return parkedColumn(todo, chain, owesAnswers, due, held);
}

/**
 * `columnFor`'s rules 3h to 7: the column of a card with nothing live on it,
 * read from its wait or rest alone. Needs you here is the one answer to
 * whether a parked Do waits on a person — its wait's `personsAct`, a
 * `columnWhenHeld` where its chain ends at a person's act, a widening's
 * `columnWhenWidening`, or nothing to wake it — and Place's `readyBlock`
 * reads it too (AFK-10663), so a press is refused exactly where Activity
 * shows a person the need as theirs.
 */
export function parkedColumn(
  todo: Pick<ListedTodo, "state" | "waitOn" | "waitMetAt" | "restAt" | "restFor">,
  chain: WaitChain | null,
  owesAnswers: boolean,
  due: boolean,
  held: boolean,
): ActivityColumn {
  if (held) return chain?.behind ? "needs_you" : "blocked";
  if (due || (answersMayQueue(todo) && owesAnswers)) return queuedColumn(todo);
  if (!todo.restAt && !todo.waitOn) return "needs_you";
  return restingColumn(todo, Boolean(chain?.behind));
}

/**
 * A parked Do whose answers are saved and queued for a slot (AFK-626):
 * nothing live, its wait met, and answers owed. A Do the user ended by hand
 * is never here, since answering it stamps nothing.
 */
export function answersQueued(todo: ListedTodo, live: boolean, owesAnswers: boolean): boolean {
  return answersMayQueue(todo) && !live && owesAnswers;
}

/**
 * `answersQueued`'s test of the todo alone: open, and its wait met. Until it
 * holds, no read of who is live or what is owed can queue its answers, so a
 * parked Do's pane asks it before reading the board's queued lines (AFK-8532).
 */
export function answersMayQueue(todo: Pick<ListedTodo, "state" | "waitMetAt">): boolean {
  return todo.state === "open" && todo.waitMetAt !== null;
}

/**
 * What the card says about itself.
 *
 * A live session outranks everything, closed included: pressing Done on a
 * todo does not end the session working it, and a card that went to Done
 * mid-sitting keeps its wash and its activity line while that session runs.
 * The struck title and the fade come from the todo being closed, which is a
 * different channel. A Do revived only to answer what a todo it filed asks
 * (AFK-249) reads `working` too, for the minutes it is out: it is a session on
 * this todo, and a card that hid it would let Start put a second one beside it.
 *
 * What a live session *says* is the rest verdict (AFK-266), and only at
 * `idle`: every other status is exact from the stream, so a verdict left over
 * from the turn before must not colour one. Three of the four states get a
 * card of their own — `waiting`, `stalled` and an unread `finished` — and the
 * fourth is `needs_you`, which is also what no verdict at all reads as, so a
 * turn-end before the classifier answers paints exactly what it painted
 * yesterday.
 *
 * The one state that falls through is `finished` once it has been read. It
 * has nothing left to say and nothing will move it without you, which is what
 * `parked` means; a closed one reads `done`, as any closed card does. A Do
 * whose todo is still open never arrives here saying `finished` at all — the
 * classifier demotes that one to `needs_you` (AFK-292), which is what stops a
 * card going quiet over work the todo says is not done. The
 * session is still live underneath — ending it is AFK-265's — and a card that
 * hid that would let Start put a second session beside it, so `session` on the
 * card stays set and the pane still offers what it always did.
 *
 * After that: closed reads `done`; a Do parked on its Verify while that
 * Verify's session is live reads `working` (AFK-1747); and anything else on
 * Activity with nothing running reads `parked` — which covers every cause at once, a session told to
 * park it included (AFK-145), because the card says how long rather than
 * which, its needs mark says what it waits on, and the detail pane has the
 * session history.
 */
export function cardState(
  todo: ListedTodo,
  live: LiveOnCard,
  /** Its Verify (AFK-1747): a parked Do whose Verify is reading its change is a card at work. */
  verify: Pick<TodoVerify, "live"> | null = null,
): ActivityCardState {
  if (live) {
    // A stored card (AFK-588) is a question to you whatever the turn that
    // raised it rests on — and that turn rests `waiting`, so it comes first.
    if (live.asks > 0) return "needs_you";
    const rest = live.status === "idle" ? (live.rest ?? null) : null;
    switch (rest?.state) {
      case "waiting":
      case "stalled":
        return rest.state;
      case "finished":
        // Activity is one board: read by some and not others (AFK-1132), it
        // stays news, and each reader's card goes quiet on their own look.
        if (!rest.read || rest.readBy) return "finished";
        break;
      default:
        return needsYou(live.status, rest, live.asks) ? "needs_you" : "working";
    }
  }
  if (todo.state === "closed") return "done";
  // Its Verify is a session at work on this todo's change, though not a
  // session on it (AFK-1746): the card wears the working wash, and "N
  // running" counts it as it counts a Do (AFK-1747).
  if (todo.waitOn?.kind === "verify" && verify?.live) return "working";
  return "parked";
}

/**
 * What `standingOf` reads beyond the todo. Every field is required, so a
 * surface that has not read a fact says so with its empty value rather
 * than leaving it out, and no surface decides from fewer facts by accident
 * (defect 3 of AFK-2011: the hover card took no due rest, an epic's member
 * rows no Verify).
 */
export interface StandingFacts {
  /** The live session on it, as the board reads it. */
  live: LiveOnCard;
  /** Its Verify, where it waits on one (AFK-1747). */
  verify: Pick<TodoVerify, "live"> | null;
  /** Where its chain of waits ends (`waitChainsFor`). */
  chain: WaitChain | null;
  /** Answers are saved for it and not yet told (`owesAnswersFor`). */
  owesAnswers: boolean;
  /** Its wait is over and nothing holds it (`restsOver`'s `due`). */
  due: boolean;
  /** Its wait is over but an open need written since its Start holds it (`restsOver`'s `held`). */
  held: boolean;
  /** In its product's order: its Roadmap row placed, or in upkeep's order. */
  queued: boolean;
  /** In the order, and its readiness check not yet run (`ProductOrder.unchecked`). */
  unchecked: boolean;
  /** How many of its needs are open and unmet. */
  needs: number;
}

/** Facts that say nothing: a todo nobody has read anything of. A test's start, and what a surface off Activity spreads its own few onto. */
export const NO_FACTS: StandingFacts = {
  live: null,
  verify: null,
  chain: null,
  owesAnswers: false,
  due: false,
  held: false,
  queued: false,
  unchecked: false,
  needs: 0,
};

/** Where an open todo stands, by the module's order of rules. */
export function standingOf(todo: ListedTodo, facts: StandingFacts): Standing {
  if (todo.state === "closed") return { kind: "closed" };
  if (todo.onActivityAt !== null || facts.live) {
    const column = columnFor(todo, facts.live, facts.chain, facts.owesAnswers, facts.due, facts.held) as OpenActivityColumn;
    return {
      kind: "activity",
      column,
      card: cardState(todo, facts.live, facts.verify),
      resumes: !facts.live && !facts.held && (facts.due || answersQueued(todo, false, facts.owesAnswers)),
      yours: column === "needs_you",
    };
  }
  const waiting = waitingOf(todo, facts.needs);
  if (waiting === "held") return isSentBack(todo) ? { kind: "held", hold: todo.hold!, sentBack: true } : { kind: "held", hold: todo.hold! };
  if (waiting) return { kind: "waiting", on: waiting };
  if (facts.queued && facts.unchecked) return { kind: "checking" };
  return facts.queued ? { kind: "queued" } : { kind: "not_placed" };
}

/**
 * Rules 3 to 5 alone, for an open todo off Activity: what it waits on before
 * anything starts it, or `held` for a hold, or null for neither. What
 * Place's refusal and the readiness closure read,
 * which hold no live session or order of their own.
 */
export function waitingOf(
  todo: Pick<ListedTodo, "state" | "stoppedAt" | "icedAt" | "surfacesOn" | "hold" | "awaits">,
  needs: number,
): WaitingOn | "held" | null {
  if (todo.stoppedAt !== null) return "stopped";
  if (isIced(todo)) return "iced";
  if (isScheduled(todo)) return "scheduled";
  if (todo.hold !== null) return "held";
  if (isAwaiting(todo)) return "awaiting";
  if (needs > 0) return "needs";
  return null;
}

/**
 * A person's "not now" (rule 3): stopped, iced or scheduled for a day, so
 * nothing walks on from it as work until a person moves it. What the order's
 * pull (`pulledByRows`) and the Delivery lead's stuck chains (`stuckChains`)
 * start no walk from.
 */
export function notNow(todo: Pick<ListedTodo, "state" | "stoppedAt" | "icedAt" | "surfacesOn" | "hold" | "awaits">): boolean {
  const waiting = waitingOf(todo, 0);
  return waiting === "stopped" || waiting === "iced" || waiting === "scheduled";
}

/**
 * Why a press of Place on the todo itself is refused, or null: closed, on
 * Activity, iced, scheduled or a hold, in the standing's order. ready.ts
 * words it for the route and PlaceButton for a person, from this one rule.
 * A stopped todo can be placed: its row keeps its place, and a person's
 * Start or Lift the stop lifts the stop (AFK-5674).
 */
export function placeRefusal(
  todo: Pick<ListedTodo, "state" | "onActivityAt" | "stoppedAt" | "icedAt" | "surfacesOn" | "hold" | "awaits">,
): "closed" | "activity" | "iced" | "scheduled" | TodoHold | null {
  if (todo.state !== "open") return "closed";
  if (todo.onActivityAt !== null) return "activity";
  const waiting = waitingOf({ ...todo, stoppedAt: null }, 0);
  if (waiting === "iced" || waiting === "scheduled") return waiting;
  if (waiting === "held") return todo.hold;
  return null;
}

/**
 * The hover card's place (AFK-563), or null where it is closed — a closed
 * todo is closed even while its card sits in Done. On Activity, its column
 * and the card's own word, so a ref's card and the board cannot disagree.
 */
export function todoPlace(todo: ListedTodo, facts: StandingFacts): TodoPlace | null {
  const standing = standingOf(todo, facts);
  switch (standing.kind) {
    case "closed":
      return null;
    case "activity":
      return { on: "activity", column: standing.column, word: activityWord(standing.card, standing.column, facts.live?.status ?? null, standing.resumes) };
    case "held":
      return standing.sentBack ? { on: standing.hold, sentBack: true } : { on: standing.hold };
    case "waiting":
      if (standing.on === "scheduled") return { on: "scheduled", day: todo.surfacesOn! };
      if (standing.on === "iced") return { on: "iced" };
      return standing.on === "stopped" && todo.stoppedBy ? { on: "waiting", why: "stopped", by: todo.stoppedBy.name } : { on: "waiting", why: standing.on };
    case "checking":
      return { on: "waiting", why: "checking" };
    case "queued":
      return { on: "ready" };
    case "not_placed":
      return { on: "backlog" };
  }
}
