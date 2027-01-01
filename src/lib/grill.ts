import type { AskAnswer, AskQuestionSpec, AskResolution } from "./question-types";
import type { Actor } from "./domain/jobs";

/**
 * The `ask_questions` queue (AFK-102), as a state machine the session owns.
 *
 * A call arrives carrying the question being asked plus speculative
 * successors, each premised on the recommended answer to the one before. The
 * queue serves them one at a time with no wait; the call is resolved the
 * moment ONE new answer exists, so the session is never more than one answer
 * behind. While it re-plans and calls again, the human keeps answering from
 * the held tail — those answers wait here and auto-resolve the next call the
 * instant it lands, matched by verbatim question text. A non-recommended pick
 * flushes everything premised on the road not taken; the session hears
 * `divergedAt` and starts a fresh chain.
 *
 * All of that is unchanged from AFK-102. What changed is where it lives
 * (AFK-111). It ran in the browser, one copy per viewer, and a viewer that
 * did not answer kept its copy forever: a phone woken by the push seeded its
 * queue from the first call, watched the desktop answer the next nine, and
 * went on offering question one — labelled "10 of ~17", because the settled
 * count came from the transcript while the question came from a batch that
 * had been dead for an hour.
 *
 * One copy, in the session, is the fix and it is also the feature: a grill
 * moves between surfaces. Pick up your phone mid-interview and it is on the
 * question you are actually on, because there is only one answer to what that
 * is. Every viewer renders this state; answers arrive from whichever one you
 * are holding.
 *
 * Pure on purpose — no session, no emitter, no clock. `LiveSession` holds one
 * of these and does the blocking; everything the protocol actually decides is
 * decided here, where a test can drive it directly.
 */

/** One answer, plus whether it spurned the recommendation it was premised on. */
export interface GrillRecord extends AskAnswer {
  diverged: boolean;
}

/**
 * The session a Do session's questions go to first (AFK-178): the one that
 * filed its todo — an exploration, or a Do or Chat that found it (AFK-249).
 * `label` is what the Do's transcript calls it — its ref, its todo's ref for a
 * todo session, or its title where it has neither.
 */
export interface Origin {
  sessionId: string;
  ref: string | null;
  label: string;
  /**
   * Set where a standing role is answering (AFK-439): what it calls itself,
   * e.g. "ops manager". Its answer carries a note of its own, since an ops
   * manager's yes to consent its policy covers means the act may go ahead,
   * and an origin's never does.
   */
  role?: string;
  /**
   * Beside `role` where the role is another product's (AFK-595): that
   * product's name, which its answers carry so the note can say they
   * authorise nothing here.
   */
  product?: string;
  /**
   * Set where the origin is a standing role that filed this todo itself
   * (AFK-344): what it calls itself. It answers as the todo's origin, so
   * `role` stays unset and its answers keep the origin's note; but what it
   * sends on was written for a role, so it comes back to the Do as a role's
   * forward does (AFK-665).
   */
  filedAs?: string;
  /**
   * Set where afk's go-ahead check holds the batch (AFK-10942): a session
   * of its own that answers a Do's plan go-ahead or passes it on, which it
   * does as no forward, so its pass-on goes on as though it had not seen
   * the batch.
   */
  check?: true;
}

/** What the go-ahead check calls itself in a sentence (AFK-10942). */
export const GO_AHEAD_CHECK = "the go-ahead check";

/** What it is called at the start of a line or a label (the plan's *Words*). */
export const GO_AHEAD_CHECK_LABEL = "Go-ahead check";

/** A question the origin sent on to the user, or the user took back. */
export interface Forwarded {
  question: string;
  /** Who sent it on — absent when the user took it back by answering first. */
  by?: string;
  why?: string;
  /**
   * Set where who sent it on was answering as a standing role (AFK-665),
   * which the Do's note names it by. A forward with a sender, a role's or
   * the todo's origin's (AFK-2831), was written for that sender, so it never
   * reaches the user as it stands — the Do asks it again, marked `for_user`.
   */
  role?: string;
  /**
   * Set where `by` ended twice without settling it (AFK-11024): it never
   * answered, so nothing was written for it, and the question reaches the
   * user as the Do asked it rather than coming back to the Do.
   */
  unanswered?: true;
}

export interface GrillState {
  /** The unresolved `ask_questions` call the head of the queue belongs to. */
  requestId: string | null;
  /** The question on screen, then the tail still premise-valid, in order. */
  queue: AskQuestionSpec[];
  /** Answers not yet delivered — given from the tail, awaiting the refill. */
  records: GrillRecord[];
  /** Every answer this grill has taken, delivered or not, in order. */
  settled: AskAnswer[];
  /** The session's estimate of questions beyond the queue, from the last call. */
  estimate: number;
  /** The user turned to the composer; the in-flight refill gets turned down. */
  abandonNext: boolean;
  /**
   * The questions out with the todo's origin (AFK-178), and which origin:
   * sent to it and not yet answered, forwarded, or taken back by the user.
   * Null whenever nothing is out, which is always true of a call arriving —
   * the origin settles a batch in one call, and a user who answers first takes
   * the rest of it back.
   *
   * `hop` marks a route the role hop made (AFK-339) — a standing role reached
   * past the origin, or where there was none — rather than the origin itself.
   * It is what `forwardRouted` reads to keep adr/0022's one hop past the
   * origin: a forward from the hop falls through to the user (AFK-392).
   */
  routed: { origin: Origin; questions: string[]; hop?: true } | null;
  /** Questions that stay with the user when a refill carries them again. */
  forwarded: Forwarded[];
  /**
   * What the go-ahead check passed on (AFK-10942), and its reading: no
   * forward, so the holder it went on to answers it as though the check had
   * not seen it, and the open question says it came from the check.
   */
  passedOn?: { questions: string[]; reading?: string };
}

/**
 * What the viewers render — the state with the machinery taken out. Null
 * rather than empty when there is nothing on offer, so a card cannot be drawn
 * around a question that is not there.
 */
export interface GrillView {
  current: AskQuestionSpec;
  upcoming: AskQuestionSpec[];
  settled: AskAnswer[];
  estimate: number;
  /** The origin answering the question on screen, while it is (AFK-178). */
  routedTo?: string;
  /**
   * Beside `routedTo` where the holder is a standing role (AFK-666): what it
   * calls itself, and its product where it is another's. A role has no plan
   * to answer from, and its options are not the user's to pick.
   */
  routedRole?: { role: string; product?: string };
  /** Beside `routedTo` where the go-ahead check holds it (AFK-10942): it answers as itself, as a role does. */
  routedCheck?: true;
  /**
   * Why the question on screen came back from the origin, where it said —
   * only while it is the user's. While it is out (`routedTo`), an origin's
   * forward is how it got there, so it reads as `sentOn` instead (AFK-666).
   */
  forwarded?: { by: string; why?: string };
  /** Who sent the question on screen on to `routedTo`, and why (AFK-666). */
  sentOn?: { by: string; why?: string };
  /**
   * On a card the user is holding, the questions behind the head that a
   * refill would put to the origin instead, and which origin (AFK-282). The
   * card says the fold is coming rather than performing it under someone who
   * is still reading.
   */
  upcomingRoutedTo?: { label: string; questions: string[] };
  /**
   * Who is in the session's turn, by person id (AFK-13842), as the session
   * sends the queue: a question naming nobody is theirs to answer too.
   * Absent where `grillView` is read in the process rather than sent.
   */
  inTurn?: string[];
}

export function emptyGrill(): GrillState {
  return {
    requestId: null,
    queue: [],
    records: [],
    settled: [],
    estimate: 0,
    abandonNext: false,
    routed: null,
    forwarded: [],
  };
}

/**
 * The run of `questions` that may go to the origin: from the first up to the
 * first that must stay with the user — one marked `for_user`, or one the
 * origin already sent back.
 *
 * `routable` takes it from the queue's head, to decide where an arriving call
 * parks. `grillView` takes it from one past the head, which is what the next
 * refill will carry, to say so on the card (AFK-282). One loop, so the card's
 * claim and the route cannot drift apart.
 */
function routablePrefix(
  questions: AskQuestionSpec[],
  forwarded: Forwarded[],
): AskQuestionSpec[] {
  const out: AskQuestionSpec[] = [];
  for (const q of questions) {
    if (q.for_user || forwarded.some((f) => f.question === q.question)) break;
    out.push(q);
  }
  return out;
}

/**
 * What of the queue its forwarder sent on, from its head: each question
 * whose latest forward has a sender — a session answering as a role
 * (AFK-665), or the todo's origin, an exploration, a Do or Chat that drew
 * the work, or a pass (AFK-2831). It was written for that sender, often as
 * a routing question only it could read ("mine, or the user's?"), so it is
 * never put to the user as it stands — the Do asks it again, marked
 * `for_user`, in words for the user. That holds where the origin did not
 * judge it too: a backstop, or the remainder past an answered head. A
 * `hand` question is written for the user already and keeps its route, as
 * does a routed command (AFK-7220), whose forward places it, a loose end
 * (AFK-311) and anything the Do has marked `for_user` itself. A question the user took back by answering first has no sender.
 */
export interface SentBack {
  question: string;
  /** Who sent it on: the origin's ref (its label), or the role's session. */
  by: string;
  /** What it calls itself, where it was answering as a standing role. */
  role?: string;
  why?: string;
}

export function sentBackToAsker(state: GrillState): SentBack[] {
  const out: SentBack[] = [];
  for (const q of state.queue) {
    if (q.for_user || q.hand || q.command || q.loose_end) break;
    const last = state.forwarded.findLast((f) => f.question === q.question && f.by);
    if (!last?.by || last.unanswered) break;
    out.push({
      question: q.question,
      by: last.by,
      ...(last.role ? { role: last.role } : {}),
      ...(last.why ? { why: last.why } : {}),
    });
  }
  return out;
}

/**
 * The questions a role or origin settled while no call was parked
 * (AFK-15354), so what came of each waits for the next `ask_questions`: an
 * answer past the one its call returned, or a forward that goes back to the
 * asker. The user's own answers are left out, and so is a forward another
 * holder has taken on.
 */
export function keptForNextCall(state: GrillState): string[] {
  if (state.requestId) return [];
  const answered = state.records.filter((r) => r.answeredBy).map((r) => r.question);
  const sentOn = state.routed ? [] : sentBackToAsker(state).map((q) => q.question);
  return [...answered, ...sentOn];
}

/** The public face of the state: null once there is nothing to answer. */
export function grillView(state: GrillState): GrillView | null {
  if (state.queue.length === 0) return null;
  const current = state.queue[0];
  const holder = state.routed?.questions.includes(current.question) ? state.routed.origin : undefined;
  const routedTo = holder?.label;
  // The latest forward of it: once a role the hop reached sends it on too,
  // it is the role that sent it to the user, not the origin before it.
  const sentBack = state.forwarded.findLast((f) => f.question === current.question && f.by);
  const note = sentBack?.by ? { by: sentBack.by, ...(sentBack.why ? { why: sentBack.why } : {}) } : passedOnNote(state, current, holder);
  // Where the questions behind the head are bound (AFK-282), and only while
  // the user is holding it: with the head out with the origin so is the run
  // behind it, and the card already says so.
  //
  // The label comes from a forward still in the queue rather than from
  // `routed`, which a forward nulls — and from *any* of them, not the head's:
  // an origin may forward a question further down and leave the head
  // unanswered, so the head can come back carrying no note at all.
  const label = routedTo
    ? undefined
    : state.forwarded.find((f) => f.by && state.queue.some((q) => q.question === f.question))?.by;
  const upcomingRouted = label ? routablePrefix(state.queue.slice(1), state.forwarded) : [];
  return {
    current,
    upcoming: state.queue.slice(1),
    settled: state.settled,
    estimate: state.estimate,
    ...(routedTo ? { routedTo } : {}),
    ...holderMarks(holder),
    // A forward on record says "to you" only while nobody else holds the
    // question: the hop may have taken it on to a role since (AFK-666).
    ...(note ? (routedTo ? { sentOn: note } : { forwarded: note }) : {}),
    ...(label && upcomingRouted.length > 0
      ? { upcomingRoutedTo: { label, questions: upcomingRouted.map((q) => q.question) } }
      : {}),
  };
}

/** How the view marks a holder that answers as itself: a standing role, by what it is (AFK-666), or afk's go-ahead check (AFK-10942). */
function holderMarks(holder: Origin | undefined): Pick<GrillView, "routedRole" | "routedCheck"> {
  if (!holder) return {};
  return {
    ...(holder.role ? { routedRole: { role: holder.role, ...(holder.product ? { product: holder.product } : {}) } } : {}),
    ...(holder.check ? { routedCheck: true as const } : {}),
  };
}

/** What the go-ahead check passed on reads as sent on by it (AFK-10942), while someone else holds it. */
function passedOnNote(state: GrillState, current: AskQuestionSpec, holder: Origin | undefined): { by: string; why?: string } | undefined {
  const passed = state.passedOn;
  if (!holder || holder.check) return undefined;
  if (!passed?.questions.includes(current.question)) return undefined;
  return { by: "The go-ahead check", ...(passed.reading ? { why: passed.reading } : {}) };
}

/** The answer text an option set + typed text produce — the extension's join. */
export function answerText(labels: string[], otherText?: string): string {
  const named = labels.filter((l) => l !== "Other");
  const typed = otherText?.trim();
  if (labels.includes("Other") && typed) named.push(typed);
  return named.join(", ");
}

/** How an answer an origin, a role or the go-ahead check gave is marked as theirs (AFK-178, AFK-439, AFK-10942). */
function answeredByMarks(by: { origin: Origin; why: string }): Pick<AskAnswer, "answeredBy" | "role" | "product" | "check" | "why"> {
  return {
    answeredBy: by.origin.label,
    ...(by.origin.role ? { role: by.origin.role } : {}),
    ...(by.origin.product ? { product: by.origin.product } : {}),
    ...(by.origin.check ? { check: true as const } : {}),
    why: by.why,
  };
}

/** An answer's marks as its resolution carries them: none where the person gave it. */
function resolvedMarks(r: Pick<GrillRecord, "answeredBy" | "role" | "product" | "check" | "why">): Partial<AskAnswer> {
  if (!r.answeredBy) return {};
  return { answeredBy: r.answeredBy, ...(r.role ? { role: r.role } : {}), ...(r.product ? { product: r.product } : {}), ...(r.check ? { check: r.check } : {}), ...(r.why ? { why: r.why } : {}) };
}

function resolutionOf(records: GrillRecord[]): AskResolution {
  const divergedAt = records.find((r) => r.diverged)?.question;
  return {
    answers: records.map(({ question, answer, answerId, recommended, typed, person, answerer, pressedBy, ...by }) => ({
      question,
      answer,
      ...(answerId ? { answerId } : {}),
      recommended,
      ...(typed ? { typed } : {}),
      ...(person ? { person } : {}),
      ...(answerer ? { answerer } : {}),
      ...(pressedBy ? { pressedBy } : {}),
      ...resolvedMarks(by),
    })),
    ...(divergedAt ? { divergedAt } : {}),
  };
}

/**
 * What a call should do the moment it arrives: resolve on the spot from
 * answers already given, park on the human, or be turned down flat.
 */
export type Arrival =
  | { act: "park" }
  | { act: "resolve"; resolution: AskResolution }
  | { act: "decline"; message?: string };

/**
 * A call arriving. Answers given from the held tail while it was in flight
 * resolve it on the spot — often before any card is drawn at all.
 */
export function arrive(
  state: GrillState,
  requestId: string,
  questions: AskQuestionSpec[],
  estimate: number,
): { state: GrillState; arrival: Arrival } {
  if (state.abandonNext) {
    // The user had already switched to words; any answers they gave on the
    // way out still reach the session, in the one channel a deny carries.
    const parting = state.records.map((r) => `"${r.question}" → "${r.answer}"`).join("; ");
    return {
      state: { ...emptyGrill(), settled: state.settled },
      arrival: {
        act: "decline",
        message: parting
          ? `Before replying in their own words, the user answered: ${parting}`
          : undefined,
      },
    };
  }
  const texts = new Set(questions.map((q) => q.question));
  const deliverable = state.records.filter((r) => texts.has(r.question));
  if (deliverable.length > 0) {
    // Undelivered answers to questions this call no longer carries are
    // answers to questions the session rephrased away — dropped, and the
    // rephrased question comes round again by the ordinary path.
    const answered = new Set(deliverable.map((r) => r.question));
    return {
      state: {
        ...state,
        requestId: null,
        records: [],
        queue: deliverable.some((r) => r.diverged)
          ? []
          : questions.filter((q) => !answered.has(q.question)),
        estimate,
        abandonNext: false,
      },
      arrival: { act: "resolve", resolution: resolutionOf(deliverable) },
    };
  }
  return {
    state: { ...state, requestId, records: [], queue: questions, estimate, abandonNext: false },
    arrival: { act: "park" },
  };
}

/**
 * An answer to the question on screen, from whichever surface gave it.
 *
 * The question text comes back with it and has to match the head: a second
 * surface pressing a card that has already moved on is answering a question
 * nobody is asking, and the first press wins.
 */
export function answer(
  state: GrillState,
  question: string,
  labels: string[],
  otherText?: string,
  /** The origin answering, and its one-line derivation (AFK-178). Absent: the user. */
  by?: { origin: Origin; why: string },
  /** Who the user is, as the sign-in gate saw them (AFK-651); recorded on the user's own answer. */
  person?: string,
  /** That person, as an act records them (AFK-1036): kept on the settled row. */
  answerer?: Actor,
  /** Where Proof session answered (AFK-9601): the ref of the session whose proof's steps pressed. */
  pressedBy?: string,
): { state: GrillState; resolve?: { requestId: string; resolution: AskResolution } } {
  const current = state.queue[0];
  if (!current || current.question !== question) return { state };
  const routed = state.routed;
  const wasRouted = !!routed?.questions.includes(question);
  // An origin answers only what was sent to it and is still out with it: the
  // user may have answered first, and a question never routed is not its.
  if (by && (!wasRouted || routed!.origin.sessionId !== by.origin.sessionId)) return { state };
  const recommendedLabel = current.options.find((o) => o.recommended)?.label;
  const picked = !current.multiSelect && labels.length === 1 && labels[0] === recommendedLabel;
  /**
   * A loose end is not a premise (AFK-311). What becomes of a finding its Do
   * happened to make is nothing the question behind it was premised on, so
   * answering one neither diverges nor ends the chain, whatever the card's own
   * shape. Without that, a batch of findings cannot be settled in one call at
   * all: `mine` reaches the queue through the typed-text path, so it spurns
   * the recommendation by construction and every answer after it found an
   * empty queue and came back `notApplied`, its why lost.
   */
  const independent = !!current.loose_end;
  // A question nothing can be premised on ends the chain whatever the
  // answer; only a spurned recommendation is a *divergence* the session
  // has to hear about.
  const diverged = !independent && !!recommendedLabel && !current.multiSelect && !picked;
  const terminal = !recommendedLabel || current.multiSelect;
  // Typed text is the one answer the session did not write the options for,
  // so it can hold a question back rather than a pick (AFK-152). An origin's
  // own words are not the user's, and the note that goes with `typed` says
  // they are.
  const typedText = labels.includes("Other") ? otherText?.trim() : undefined;
  const typed = !!typedText && !by;
  const marks = by ? answeredByMarks(by) : {};
  const record: GrillRecord = {
    question: current.question,
    answer: answerText(labels, otherText),
    recommended: picked,
    ...(typed ? { typed } : {}),
    ...marks,
    ...(person && !by ? { person } : {}),
    ...(answerer && !by ? { answerer } : {}),
    ...(pressedBy && !by ? { pressedBy } : {}),
    diverged,
  };
  const ends = !independent && (diverged || terminal);
  const rest = routed?.questions.filter((q) => q !== question) ?? [];
  const next: GrillState = {
    ...state,
    settled: [
      ...state.settled,
      { question: record.question, answer: record.answer, recommended: record.recommended, ...marks, ...(record.answerer ? { answerer: record.answerer } : {}) },
    ],
    queue: ends ? [] : state.queue.slice(1),
    // The origin's answer takes its question off what is out with it. The
    // user answering one first takes the whole batch back: the rest stays
    // with them, so a refill carrying it is not routed a second time.
    routed: !wasRouted ? routed : by && !ends && rest.length > 0 ? { ...routed!, questions: rest } : null,
    forwarded:
      wasRouted && !by && !ends
        ? [...state.forwarded, ...rest.map((q) => ({ question: q }))]
        : state.forwarded,
  };
  if (state.requestId) {
    return {
      state: { ...next, requestId: null, records: [] },
      resolve: { requestId: state.requestId, resolution: resolutionOf([record]) },
    };
  }
  return { state: { ...next, records: [...state.records, record] } };
}

/**
 * What of a parked call may go to the todo's origin (AFK-178): the queue from
 * its head up to the first question that must stay with the user — one marked
 * `for_user`, or one the origin already sent back. Empty when there is no
 * parked call, or when the head itself stays; then the call parks on the user.
 */
export function routable(state: GrillState): AskQuestionSpec[] {
  if (!state.requestId) return [];
  return routablePrefix(state.queue, state.forwarded);
}

/** Those questions went to the origin, and are out with it until settled — or to a role, by the hop. */
export function route(
  state: GrillState,
  origin: Origin,
  questions: AskQuestionSpec[],
  hop = false,
): GrillState {
  return {
    ...state,
    routed: { origin, questions: questions.map((q) => q.question), ...(hop ? { hop: true as const } : {}) },
  };
}

/**
 * Those questions were for the ops manager, which couldn't be reached, and
 * the asker has nothing to hold them on — an exploration or a pass
 * (AFK-824): they are the user's card, which says so.
 */
export function opsUnreached(state: GrillState, questions: AskQuestionSpec[]): GrillState {
  const texts = new Set(questions.map((q) => q.question));
  return { ...state, queue: state.queue.map((q) => (texts.has(q.question) ? { ...q, opsUnreached: true } : q)) };
}

/** What the card says of a holder that ended twice without settling a question (AFK-11024). */
export const UNANSWERED_WHY = "it ended twice without answering this, so it comes to you";

/**
 * Mark these questions as passed on by `by`, a holder that ended twice
 * without settling them (AFK-11024), so the card or the stored row names it
 * and says why.
 */
export function unanswered(state: GrillState, questions: AskQuestionSpec[], by: string): GrillState {
  return { ...state, forwarded: [...state.forwarded, ...questions.map((q) => ({ question: q.question, by, why: UNANSWERED_WHY, unanswered: true as const }))] };
}

/**
 * Everything still out with the origin comes back to the user: the origin
 * forwarded some of it, or stopped without settling it. What stays with the
 * user when a refill carries it again is `named` — the questions the origin
 * itself sent on, each with its own why (AFK-229) — or, when nothing is named,
 * all of it, with `why`. The rest was only past a forward the origin could
 * not answer beyond, so a refill carrying it goes to the origin again.
 * `kept` is what stays, each question with the why that stays with it — which
 * a loose end needs as well as the card does, since `settleLooseEnds` answers
 * it rather than showing it (AFK-311).
 */
export function forward(
  state: GrillState,
  by: string,
  why?: string,
  named?: { question: string; why?: string }[],
  role?: string,
): { state: GrillState; kept: { question: string; why?: string }[] } {
  const out = state.routed?.questions ?? [];
  const kept = named
    ? named.filter((n) => out.includes(n.question))
    : out.map((question) => ({ question, why }));
  return {
    state: {
      ...state,
      routed: null,
      forwarded: [
        ...state.forwarded,
        ...kept.map((k) => ({
          question: k.question,
          by,
          ...(k.why ? { why: k.why } : {}),
          ...(role ? { role } : {}),
        })),
      ],
    },
    kept,
  };
}

/**
 * The loose ends of a forward, settled here rather than put to the user
 * (AFK-311).
 *
 * A loose-end card's options are moves only an origin can make — take the
 * finding, or say where it already belongs — so it cannot be shown to the user
 * as written, and `LOOSE_END_MOVES` already promises it will not be: the Do
 * puts the finding to the user itself, on a card it writes. What reaches it
 * instead is `text`, the platform's own words for the third move, marked as
 * the origin's so nothing of it reaches the classifier as consent, and the
 * forward's `why` beside it — the origin's line where it judged, and the
 * reason it did not where the backstop fired.
 *
 * Each leaves the queue wherever it sits rather than only from its head: a
 * finding is independent of its neighbours, which is the same fact that keeps
 * it from ending the chain in `answer`, and the questions in front of it may
 * be work the origin deliberately sent to the user. One resolution carries
 * all of them, so the Do hears the whole forward at once.
 */
export function settleLooseEnds(
  state: GrillState,
  answers: { question: string; why?: string }[],
  by: Origin,
  text: string,
): { state: GrillState; resolve?: { requestId: string; resolution: AskResolution } } {
  const settling = state.queue.filter(
    (q) => q.loose_end && answers.some((a) => a.question === q.question),
  );
  if (settling.length === 0) return { state };
  const records: GrillRecord[] = settling.map((q) => {
    const why = answers.find((a) => a.question === q.question)?.why;
    return {
      question: q.question,
      answer: text,
      recommended: false,
      // `why` reaches the session only beside `answeredBy`, which is what
      // says the words are not the user's.
      answeredBy: by.label,
      ...(why ? { why } : {}),
      diverged: false,
    };
  });
  const gone = new Set(settling.map((q) => q.question));
  // What stays in `forwarded` stays: the origin did send these back, and a Do
  // that somehow asked one again should reach the user rather than an origin
  // that has already declined it. It cannot be drawn either way — it has left
  // the queue, and the queue is what a card is drawn from.
  const next: GrillState = {
    ...state,
    queue: state.queue.filter((q) => !gone.has(q.question)),
    settled: [
      ...state.settled,
      ...records.map(({ question, answer, recommended, answeredBy, why }) => ({
        question,
        answer,
        recommended,
        answeredBy,
        ...(why ? { why } : {}),
      })),
    ],
  };
  if (state.requestId) {
    return {
      state: { ...next, requestId: null, records: [] },
      resolve: { requestId: state.requestId, resolution: resolutionOf(records) },
    };
  }
  return { state: { ...next, records: [...state.records, ...records] } };
}

/** The user is replying in their own words: flush, and turn the call down. */
export function abandon(state: GrillState): {
  state: GrillState;
  decline?: { requestId: string };
} {
  if (state.requestId) {
    return {
      state: { ...emptyGrill(), settled: state.settled },
      decline: { requestId: state.requestId },
    };
  }
  return { ...{ state: { ...state, queue: [], estimate: 0, abandonNext: true } } };
}
