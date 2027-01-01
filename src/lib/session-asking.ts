import { actorOf } from "./actor";
import { calledByCommand, noteStored, outsideCall } from "./call-via";
import { randomUUID } from "node:crypto";
import { type CardSlot, DENY_DEFAULT, DENY_REASON_PREFIX } from "./card-slot";
import type { PermissionResult } from "@anthropic-ai/claude-agent-sdk";
import { log } from "./log";
import { QUESTION_PUT_EVENT } from "./plan-hold";
import { answersKept, getSession, listOriginAnswerEvents, openGrill, stampCallTells, tellCall } from "./store/bound/sessions";
import { servingCallId } from "./call-id";
import { designPinLink } from "./domain/cards";
import { QUESTION_KIND_ROLE, isLiveStatus, isQuestionKind, isRoleJob } from "./domain/sessions";
import { PROOF_SESSION_NAME } from "./domain/proof-session";
import { overrideMessage } from "./wakes";
import type { SessionEvent } from "./domain/chrome-status";
import type { Actor, RoleJob } from "./domain/jobs";
import type { QuestionKind } from "./domain/sessions";
import {
  KIND_UNHEARD,
  NO_SEAT,
  NOBODY,
  forwardKinds,
  goAheadBatch,
  kindOf,
  kindsPayload,
  headOf,
  isRoleAsker,
  kindsUnheard,
  withKinds,
  nextHop,
  reached,
  routes,
  unreachable,
  type AcrossTarget,
  type Fell,
  type Hop,
  type PassedOn,
  type Reach,
  type RouteFacts,
  type RouteReach,
} from "./route-policy";
import type { AskQuestionsInput, AskQuestionSpec, AskResolution, OriginAnswerItem, StoreCheck } from "./question-types";
import { questionImages, readQuestionImage } from "./asset-ingest";
import { pinDesign } from "./design-cards";
import { formatAskAnswers, formatAskDeclined, validateAskOrder, validateDrafts, formatHandedOff, handsAsOps, NOT_MINE } from "./ask-results";
import { commandMoveOf, formatCommandOutcome, formatCommandRouted } from "./command-outcome";
import { commandQuestion, formatCommandStored } from "./command-card";
import type { RequestCommandCall } from "./session-channels";
import { behind, ENDED, NOT_OUT, notOnOffer, planSettle, type SettlePlan } from "./origin-settle";
import {
  abandon as abandonGrill,
  answer as answerGrill,
  answerText,
  arrive as arriveGrill,
  emptyGrill,
  forward as forwardGrill,
  GO_AHEAD_CHECK,
  keptForNextCall,
  sentBackToAsker,
  grillView,
  routable,
  route as routeGrill,
  opsUnreached as opsUnreachedGrill,
  unanswered as unansweredGrill,
  settleLooseEnds,
  type GrillState,
  type GrillView,
  type Origin,
} from "./grill";
import { liveSessions } from "./live-sessions";
import type { LiveSessionFace, LiveSessionInternals } from "./live-session-face";
import { QUESTIONS_TOOL, holderName } from "./transcript";
import { originRef } from "./session-rows";
import type { HeldRole, SessionSpec } from "./session-spec";
import { reachRun } from "./reach-run";
import { routeParkMs, type SessionCards } from "./session-cards";
import { settledFor } from "./settled-answers";
import { markDeferredTold } from "./store/bound/deferred-questions";

/**
 * A live session's questions and where they go (AFK-5221, SM4 of AFK-5132's
 * plan): the `ask_questions` queue, the route that puts it to an origin, a
 * role or the user, what is held, stored or sent back, and an origin's
 * answers applied to it. Each `LiveSession` holds one, as `asking`, handed
 * the session through the face below the manager, the internals it keeps,
 * and its cards, whose slot a question parks on.
 */

/** Where `climb` stopped (AFK-1105): what the leg does next. */
type Climbed =
  | { end: "result"; result: PermissionResult }
  | { end: "reached"; origin: Origin; hop: "across" | "goAhead" | "origin" | "role" | "looseEnd"; since?: number }
  | { end: "held" | "rejoin" | "card" | "done" };

/** A call parked on the route (AFK-178): resolved by whoever it is out with. */
type RoutedAsk = {
  requestId: string;
  input: AskQuestionsInput;
  resolve: (result: PermissionResult) => void;
};

/** What an origin's answer records of who gave it: a role's name, the role that filed the todo, afk's go-ahead check. */
function originMarks(origin: Origin): { role?: string; filedAs?: string; check?: true } {
  return {
    ...(origin.role ? { role: origin.role } : {}),
    ...(origin.filedAs ? { filedAs: origin.filedAs } : {}),
    ...(origin.check ? { check: true as const } : {}),
  };
}

/** What a reach carries past the batch: the go-ahead check's note on one it passed on (AFK-10942), else nothing, as every reach before it. */
function onward(passedOn: PassedOn | undefined): [] | [PassedOn] {
  return passedOn ? [passedOn] : [];
}

/** What the go-ahead rung reads of a batch (AFK-10942): only the one that lifts the plan hold. */
function goAheadFacts(questions: AskQuestionSpec[], liftsHold: boolean): Pick<RouteFacts, "goAhead"> {
  return liftsHold && questions.length > 0 ? { goAhead: goAheadBatch(questions) } : {};
}

/** Whether a reached rung is the hop past the origin (AFK-339): the origin's own rung and the go-ahead check's are not. */
const isHop = (hop: Extract<Climbed, { end: "reached" }>["hop"]): boolean => hop !== "origin" && hop !== "goAhead";

/**
 * Who an overridden answer names as having given it (AFK-10942): Proof
 * session's press, afk's go-ahead check, or the origin by its ref.
 */
async function answererOf(given: Pick<SessionEvent, "type" | "payload">): Promise<string | null> {
  if (given.type !== "origin_answered") return PROOF_SESSION_NAME;
  const p = given.payload as { check?: boolean; originSessionId: string };
  return p.check ? GO_AHEAD_CHECK : await originRef(await getSession(p.originSessionId));
}

/**
 * Whom a climb left a batch with, as a line names them (AFK-10942): the
 * holder it reached, as the open question names it, and otherwise the
 * person, on a card, held or stored.
 */
function climbedTo(climbed: Climbed): string {
  if (climbed.end !== "reached") return "you";
  const { origin } = climbed;
  return holderName(origin.label, origin.role ? { role: origin.role, ...(origin.product ? { product: origin.product } : {}) } : undefined);
}

/**
 * The `question_answered` event's payload (AFK-1323): one answer a person gave
 * on the live card, shaped as `answeredPayload` shapes each of a stored
 * batch's. `recommended` only where the one option picked on a pick-one
 * question was the recommended one, as `answerGrill` reads it.
 */
export function liveAnswerPayload(asked: AskQuestionSpec, labels: string[], otherText?: string, by?: Actor, pressedBy?: string) {
  const picks = labels.filter((l) => l !== "Other");
  const typed = labels.includes("Other") ? otherText?.trim() : undefined;
  const recommendedLabel = asked.options.find((o) => o.recommended)?.label;
  const recommended = !asked.multiSelect && labels.length === 1 && picks[0] === recommendedLabel;
  return {
    question: asked.question,
    ...(asked.header ? { header: asked.header } : {}),
    labels: picks,
    ...(typed ? { typed } : {}),
    ...(recommended ? { recommended: true } : {}),
    ...(by ? { by } : {}),
    // Proof session's answer (AFK-9601): the pressing session's ref, which the fold draws as a session's row by,
    // and the question's options, which that row's Override opens.
    ...(pressedBy ? { pressedBy, options: asked.options, ...(asked.multiSelect ? { multiSelect: true } : {}) } : {}),
  };
}

/**
 * The most answers told with no call parked that a session keeps to name by
 * the call that returns them (AFK-10649). It protects this session's memory,
 * held for its whole life, from answers no call ever returns. What is kept is
 * answers 2 to 4 of a batch (`ask_questions` takes four), until the next call
 * returns them, so a handful is held at once; 50 leaves room for a dozen
 * batches answered while the Do asks nothing, and one dropped past it keeps
 * the time rule rather than being lost.
 */
const UNSTAMPED_KEPT = 50;

export class SessionAsking {
  constructor(
    private readonly session: LiveSessionFace,
    private readonly inside: LiveSessionInternals<SessionSpec>,
    private readonly cards: SessionCards,
  ) {}

  private get id(): string {
    return this.session.id;
  }
  private get spec(): SessionSpec | null {
    return this.inside.spec();
  }
  private get turn(): { storedCard: boolean } {
    return this.inside.turn();
  }
  private get card(): CardSlot {
    return this.cards.card;
  }
  private emit(type: string, payload: unknown): Promise<SessionEvent> {
    return this.inside.emit(type, payload);
  }
  private restHoldingFinding(): Promise<boolean> {
    return this.inside.restHoldingFinding();
  }
  private resolvePermission(...args: Parameters<SessionCards["resolvePermission"]>): Promise<boolean> {
    return this.cards.resolvePermission(...args);
  }
  private sendPlatformMessage(...args: Parameters<LiveSessionFace["sendPlatformMessage"]>): Promise<void> {
    return this.session.sendPlatformMessage(...args);
  }

  /**
   * Whether this is no longer the session's live process (AFK-7558): its
   * runner was lost, and the call it routed went with it. A revive is a new
   * session under the same row, which asks the call again, so what this one
   * routed is neither parked, held nor forwarded: done here, it would hold
   * for a role, or start one, a batch the revived Do already settled or
   * moved past.
   */
  private get superseded(): boolean {
    return !isLiveStatus(this.session.status) || (liveSessions.get(this.id) ?? this.session) !== this.session;
  }

  /**
   * The `ask_questions` queue (AFK-111). One copy, here, because a grill has
   * to move between surfaces: pick up your phone mid-interview and it is on
   * the question you are on. Every viewer renders `grillView` of this and
   * answers arrive from whichever one you are holding — see `grill.ts`.
   *
   * In memory beside `model`, and for the same reason: it describes a turn
   * that is running. The durable record of what was asked and answered is the
   * transcript's own tool rows.
   */
  private grill: GrillState = emptyGrill();

  /**
   * An `ask_questions` call out with the todo's origin (AFK-178): parked here
   * rather than on the permission slot, because nothing is waiting on the user
   * yet — no bell, no push, and the session reads `running`. A forward moves it
   * onto the slot, which is when the push grace starts.
   */
  private routedAsk: RoutedAsk | null = null;

  /**
   * The CLI's id of each call parked here, by its request (AFK-10649): what
   * an answer told into that call names, heard once that call's result is
   * stored. Absent where the call named none.
   */
  private callIds = new Map<string, string>();

  /**
   * Answers told while no call was parked (AFK-10649), each by its event
   * and place: they return through the next call that carries their
   * question, which names them as it returns them.
   */
  private unstamped: { question: string; eventSeq: number; place: number }[] = [];

  /** When this Do's questions were last routed on to a role (AFK-555); read against the role's `lastRestAt`. */
  private routedAt = 0;

  /**
   * The questions this Do had held for a role (AFK-555), and what the role is
   * called: a refill that resends them is told they are held again rather
   * than routed afresh. A text leaves once the store shows its hold
   * settled (AFK-10633). Gone with the process, as the hold's note is.
   */
  private held: { who: HeldRole; questions: Set<string>; stale?: boolean } | null = null;

  /** The hand-overs already recorded as put to the user (AFK-566), so a refill or a re-park writes none twice. */
  private handsPut = new Set<string>();

  /**
   * The batches this session was handed a store check on (AFK-1574), each
   * as its questions' texts joined: sent again unchanged, a batch is stored;
   * changed, it is checked once more. Gone with the process, so a revived
   * session checks again before storing.
   */
  private storeChecked = new Set<string>();

  /**
   * Who this Do's routed questions are out with, and since when (AFK-589):
   * the clock `ROUTE_PARK_MS` runs on. Restarted whenever they go to someone
   * new — a fresh route, or an origin's forward on to a role. `bound` is 0
   * where a call through `afk-tool` put it there (AFK-7504): held for its
   * holder at once, since a shell call can't wait on the route.
   */
  private routeOut: { holderId: string; since: number; bound?: number } | null = null;

  /**
   * Last broadcast queue, JSON, so an unchanged one is not written twice —
   * seeded as if an empty one had been sent, because most turns never grill
   * and a `null` event at the end of each of them is noise in the transcript.
   */
  private lastGrill = "null";

  /** The question queue as the viewers see it — null when there is none. */
  get grillState(): GrillView | null {
    return grillView(this.grill);
  }

  /**
   * Broadcast the queue. Deduped, because the answer path and the arrival
   * path both end here and a turn that never grills would otherwise write a
   * null event every time it came to rest.
   */
  /**
   * Record each hand-over as it reaches the user (AFK-566), once per
   * question: on the card, as a stored card, or at the sitting. Metrics
   * counts these by wall.
   */
  private async noteHandsPut(questions: AskQuestionSpec[], via: "card" | "stored" | "sitting"): Promise<void> {
    for (const q of questions) {
      if (!q.hand || this.handsPut.has(q.question)) continue;
      this.handsPut.add(q.question);
      await this.emit("hand_put", { question: q.question, wall: q.hand.wall, via });
    }
  }

  private async emitGrill() {
    // Who is in the turn beside the queue (AFK-13842): a question naming
    // nobody is theirs to answer, so each reader's footer reads it.
    const queue = grillView(this.grill);
    const view = JSON.stringify(queue ? { ...queue, inTurn: this.inside.presence().turnPeople } : null);
    if (view === this.lastGrill) return;
    this.lastGrill = view;
    await this.emit("grill", JSON.parse(view));
  }

  /** Who is in the turn moved (AFK-13842): the queue on screen is sent again with them, where it changed. */
  async turnMoved(): Promise<void> {
    await this.emitGrill();
  }

  /**
   * The queue goes when the turn does. Every held question was premised on a
   * conversation that is no longer running, and every held answer had a call
   * to reach that no longer exists.
   */
  async clearGrill() {
    this.grill = emptyGrill();
    await this.emitGrill();
  }

  /**
   * The question a process left on screen goes with it (AFK-13834): the
   * log's open grill is closed with the empty one, which a new process
   * never writes, since its queue starts empty and reads as already said.
   * Not where another life holds the id (a revive): that one's start clears
   * it, and a late write here would hide its live question for good. The
   * map is read after the store, so a revive landing during the read still
   * wins.
   */
  async closeDeadGrill(): Promise<void> {
    const another = () => (liveSessions.get(this.id) ?? this.session) !== this.session;
    if (!(await openGrill(this.id)) || another()) return;
    await this.emit("grill", null);
  }

  /**
   * This life's process is over (AFK-13834): its queue goes, so a press
   * reaching this life while the map still holds it finds nothing on
   * offer, and its question leaves the log.
   */
  async endWithProcess(): Promise<void> {
    this.grill = emptyGrill();
    this.lastGrill = "null";
    await this.closeDeadGrill();
  }

  /**
   * `ask_questions`, from the tool handler's side: hand the batch to the
   * queue, park the call on the same pending slot a permission uses — same
   * card channel, same bell, same phone push — and format what comes back as
   * the tool result.
   *
   * The permission slot rather than a channel of its own because it already
   * is one: a question card is a tool call frozen on a human, and every
   * surface that answers "is something waiting on you?" already reads this
   * slot. What differs is only who consumes the resolution — a permission's
   * goes to the SDK's canUseTool, this one comes back here — so the deny
   * mapping is unpicked into the declined shape the agent can actually act
   * on rather than the STOP boilerplate the extension's deny strings carry.
   *
   * A refill often never reaches a card at all: answers given from the tail
   * while this call was in flight are already here, and `arrive` matches them
   * by verbatim question text and resolves on the spot.
   *
   * The order rule is checked here rather than in the tool handler because it
   * is the session, not the surface, that knows whether its questions route
   * at all (AFK-283). It throws before the batch is queued, so a refused call
   * leaves the queue and any answers held in it exactly as they were, and the
   * throw reaches the agent as a validator's does — the handler returns this.
   */
  async askQuestions(input: AskQuestionsInput): Promise<string> {
    // Where the product manager is on and the user is not in the turn, a
    // subject asker's batch names its subject (AFK-1231), refused before
    // anything is queued; every role's card is then stored (AFK-588,
    // AFK-1905).
    // A batch naming another product is checked first (AFK-595): its
    // refusal is the session's to fix, and a batch that goes there is no
    // card, so no card refusal applies to it.
    // Drafted loose ends are handed off rather than asked (AFK-1162): no
    // card, no queue, nothing the Do waits on.
    if (input.questions.some((q) => q.draft)) return await this.handOffDrafts(input);
    const across = await this.spec?.resolveAcross?.(input.questions) ?? null;
    const refusal = across ? null : await this.spec?.cardRefusal?.(input);
    if (refusal) throw new Error(refusal);
    // A picture that cannot be shown is refused now, while the session can
    // still fix the path, not at the sitting (AFK-535).
    for (const q of input.questions) {
      if (!q.image) continue;
      try {
        await readQuestionImage(q.image, this.id);
      } catch (e) {
        throw new Error(`"${q.header ?? q.question.slice(0, 40)}": ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    // A design is pinned as it arrives (AFK-848), to the version then current,
    // and refused now where there is no such design, version or board.
    if (input.questions.some((q) => q.design)) {
      const questions: AskQuestionSpec[] = [];
      for (const q of input.questions) {
        if (!q.design) {
          questions.push(q);
          continue;
        }
        try {
          questions.push({ ...q, design: designPinLink(await pinDesign(q.design, this.id)) });
        } catch (e) {
          throw new Error(`"${q.header ?? q.question.slice(0, 40)}": ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      input = { ...input, questions };
    }
    // A hand-over is kind ops (AFK-566), and where no ops manager is on, the
    // card says so beside the wall.
    input = handsAsOps(input);
    if (input.questions.some((q) => q.hand) && this.spec && !this.spec.opsManagerOn) {
      input = { ...input, questions: input.questions.map((q) => (q.hand ? { ...q, opsOff: true } : q)) };
    }
    if (routes(this.spec?.route ?? NO_SEAT) || across) validateAskOrder(input);
    // Read before this batch is put (AFK-10942): the batch that lifts the
    // plan hold is the one the go-ahead check takes.
    const liftsHold = await this.liftsPlanHold();
    // The question is on the todo now, which lifts a Do's plan hold (AFK-9117).
    await this.emit(QUESTION_PUT_EVENT, { questions: input.questions.length });
    const settled = await this.settleQuestions(input, liftsHold);
    if ("declined" in settled) return formatAskDeclined(settled.declined);
    return formatAskAnswers(input, settled.resolution, { parks: !!this.spec?.parkOnSitting, heldParks: !this.spec?.holdsOnlyByCommand });
  }

  /**
   * A command handed over off-turn (AFK-7220), put to the ops manager by the
   * hand question's route: one question carrying it, queued and routed as
   * any batch is, and what came of it said in the command's own words. Where
   * the ops manager forwards it, the store places it for the user.
   */
  async askCommand(call: RequestCommandCall): Promise<string> {
    const input: AskQuestionsInput = { questions: [commandQuestion(call)], remaining_estimate: 0 };
    await this.emit("command_routed", { title: call.title, to: "ops_manager" });
    const parks = !!this.spec?.parkOnSitting;
    const settled = await this.settleQuestions(input);
    if ("declined" in settled) return formatCommandOutcome({ ran: false, ...(settled.declined ? { note: settled.declined } : {}) });
    const r = settled.resolution;
    if (r.held && r.held.length > 0) return formatCommandRouted({ route: "with_ops" }, parks);
    if (r.deferred && r.deferred.length > 0) {
      return r.placed ? formatCommandRouted({ route: "placed" }, parks) : formatCommandStored(call.title, parks);
    }
    const answer = r.answers.find((a) => a.question === call.title);
    if (!answer) return formatCommandOutcome({ ran: false });
    return formatCommandRouted({ ...commandMoveOf(answer.answer), ...(answer.why ? { why: answer.why } : {}) }, parks);
  }

  /**
   * Whether no question is on this Do's todo yet (AFK-10942), where its
   * go-ahead check is wired; false where it isn't, or the read fails.
   */
  private async liftsPlanHold(): Promise<boolean> {
    if (!this.spec?.liftsPlanHold || !this.spec.reach?.goAhead) return false;
    try {
      return await this.spec.liftsPlanHold();
    } catch (e) {
      log.error("session-manager", `could not read whether ${this.id}'s batch lifts its plan hold`, e);
      return false;
    }
  }

  /**
   * Queue a checked batch, park it where it goes, and hand back what came of
   * it: the user's turning it down, or its resolution. `liftsHold` where it
   * is the batch that lifts a Do's plan hold (AFK-10942).
   */
  private async settleQuestions(input: AskQuestionsInput, liftsHold = false): Promise<{ declined: string } | { resolution: AskResolution }> {
    const requestId = randomUUID();
    const callId = servingCallId();
    const { state, arrival } = arriveGrill(
      this.grill,
      requestId,
      input.questions,
      input.remaining_estimate ?? 0,
    );
    this.grill = state;
    if (arrival.act !== "park") await this.emitGrill();
    if (arrival.act === "decline") return { declined: arrival.message ?? "" };
    if (arrival.act === "resolve") {
      // Answers 2 to n come back through this call (AFK-10649): heard at its result.
      if (callId) await this.stampReturned(arrival.resolution.answers.map((a) => a.question), callId);
      return { resolution: arrival.resolution };
    }
    if (callId) this.callIds.set(requestId, callId);
    // `parkAsk` announces the queue itself, once it knows who holds it.
    let result: PermissionResult;
    try {
      result = await this.parkAsk(requestId, input, liftsHold);
    } finally {
      this.callIds.delete(requestId);
    }
    if (result.behavior === "deny") {
      const reason = result.message.startsWith(DENY_REASON_PREFIX)
        ? result.message.slice(DENY_REASON_PREFIX.length)
        : "";
      return { declined: reason };
    }
    const u = (result.updatedInput ?? {}) as Partial<AskResolution>;
    const resolution: AskResolution = {
      answers: Array.isArray(u.answers) ? u.answers : [],
      divergedAt: typeof u.divergedAt === "string" ? u.divergedAt : undefined,
      deferred: Array.isArray(u.deferred) ? u.deferred : undefined,
      dropped: Array.isArray(u.dropped) ? u.dropped : undefined,
      held: Array.isArray(u.held) ? u.held : undefined,
      heldFor: typeof u.heldFor === "string" ? u.heldFor : undefined,
      heldForProduct: typeof u.heldForProduct === "string" ? u.heldForProduct : undefined,
      heldPool: u.heldPool && typeof u.heldPool === "object" ? u.heldPool : undefined,
      heldStale: u.heldStale === true ? true : undefined,
      heldWindow: typeof u.heldWindow === "string" ? u.heldWindow : undefined,
      sentBack: Array.isArray(u.sentBack) ? u.sentBack : undefined,
      storeCheck: u.storeCheck && typeof u.storeCheck === "object" ? u.storeCheck : undefined,
      steppedAway: u.steppedAway === true ? true : undefined,
      placed: u.placed === true ? true : undefined,
    };
    return { resolution };
  }

  /**
   * A batch of drafted loose ends (AFK-1162): handed to the platform, which
   * carries each on — to the session that drew this todo, or into the
   * user's Inbox — and returned at once, so the Do closes at landing rather
   * than parking on a question that cannot change what landed. The grill is
   * left exactly as it was: nothing is queued, and nothing comes back.
   */
  private async handOffDrafts(input: AskQuestionsInput): Promise<string> {
    validateDrafts(input);
    if (!this.spec?.handOffDrafts) {
      throw new Error(
        "a draft is for a Do's loose end on a product without the product manager, whose own route closes a loose end without holding you — ask it as a loose_end question without draft",
      );
    }
    const to = await this.spec.handOffDrafts(input.questions);
    const drafts = input.questions.map((q) => ({ question: q.question, title: q.draft!.title }));
    await this.emit("loose_ends_handed_off", { drafts, to: to ?? "filed" });
    return formatHandedOff(drafts, to);
  }

  /**
   * An answer, from whichever surface the human was holding. The question
   * text comes with it and has to match the one on offer: a second surface
   * pressing a card that has already moved on is answering a question nobody
   * is asking, and the first press wins.
   */
  async answerQuestion(question: string, labels: string[], otherText?: string, person?: string, pressedBy?: string): Promise<boolean> {
    // Who answered, as an act records them (AFK-1036), read before the card
    // moves on so the settled row carries it.
    const answerer = (await actorOf(person)) ?? undefined;
    const asked = this.grill.queue[0];
    const { state, resolve } = answerGrill(this.grill, question, labels, otherText, undefined, person, answerer, pressedBy);
    if (state === this.grill) return false;
    this.grill = state;
    // Whoever answered live is in the turn the answer goes on in (AFK-13834),
    // before the call returns and the turn asks its next question: by their
    // id, as every other act names them in the turn (AFK-13842).
    this.inside.presence().answeredLive(answerer?.id ?? null);
    // The person's answer as their own words in the transcript (AFK-1323),
    // in the shape `sitting_answered` gives each answer, so one fold draws
    // both: the result the asker reads joins picks and typed words into one
    // string, which is why the split is written here, as it is given.
    if (asked) {
      const answered = await this.emit("question_answered", liveAnswerPayload(asked, labels, otherText, answerer, pressedBy));
      // The asker hears which answer it was (AFK-3594), so an exploration can
      // name it to `place_item`: the event is the record a person gave it.
      const answerId = `event:${answered.seq}`;
      const mark = <T extends { question: string; answeredBy?: string; answerId?: string }>(r: T): T =>
        r.question === asked.question && !r.answeredBy && !r.answerId ? { ...r, answerId } : r;
      if (resolve) resolve.resolution.answers = resolve.resolution.answers.map(mark);
      else this.grill = { ...this.grill, records: this.grill.records.map(mark) };
    }
    if (resolve) {
      await this.settleAsk(
        resolve.requestId,
        true,
        resolve.resolution as unknown as Record<string, unknown>,
      );
    }
    await this.emitGrill();
    return true;
  }

  /**
   * The human is replying in their own words. A parked call is turned down
   * now; between calls there is nothing to turn down yet, so the refill takes
   * the decline when it lands — carrying any answers given on the way out.
   */
  async declineQuestions(): Promise<boolean> {
    if (!this.grill.requestId && this.grill.queue.length === 0) return false;
    const { state, decline } = abandonGrill(this.grill);
    this.grill = state;
    if (decline) await this.settleAsk(decline.requestId, false);
    await this.emitGrill();
    return true;
  }

  /**
   * Park a call that has something to answer. With the exploration that filed
   * this session's todo, when there is one and the head of the queue may go to
   * it (AFK-178); failing that, with a standing role on a product that has
   * one switched on (AFK-339) — the ordinary case of no origin at all is one
   * more reason `routeToRole` gets a look, exactly as an origin that could not
   * be reached is; on the permission slot otherwise, as every card was before.
   */
  private async parkAsk(requestId: string, input: AskQuestionsInput, liftsHold = false): Promise<PermissionResult> {
    // The route's first placement (AFK-1105): `nextHop` says each rung, in
    // adr/0022's order, and `climb` runs them. A refill is recognised first —
    // what is held hears so again (AFK-555), and what is out with whoever
    // `forwardRouted` last re-routed it to mid-batch (AFK-339) rejoins that
    // route rather than mis-parking on the user while the role still holds
    // it: a question forwarded once is out of `routable()` for good.
    const head = this.grill.queue[0];
    const already = this.grill.routed;
    const rejoin = !!(already && head && already.questions.includes(head.question));
    const held = !!(head && (await this.stillHeld(head.question)));
    // Asked again after its runner was lost (AFK-7558): what a holder
    // already settled of it comes back from the call, routed nowhere.
    if (!held && !rejoin) {
      const settled = await this.answerSettled(requestId, input);
      if (settled) return settled;
    }
    const questions = held || rejoin ? [] : await this.withForwardedKinds(routable(this.grill));
    const subjectFiled = await this.subjectFiled(questions);
    const facts: RouteFacts = {
      seat: this.spec?.route ?? NO_SEAT,
      leg: "place",
      held,
      rejoin,
      sentBack: sentBackToAsker(this.grill).length > 0,
      head: headOf(questions[0]),
      across: questions.length > 0 ? await this.acrossTarget(questions) : null,
      ownDoc: await this.namesOwnDoc(questions[0], subjectFiled),
      subjectFiled,
      forwarderJob: await this.passedBy(questions),
      ...goAheadFacts(questions, liftsHold),
    };
    // Routed twice to a holder that ended both times without settling it
    // (AFK-11024): not a third time, but on to the user, saying so.
    const unanswered = await this.unansweredBy(questions);
    if (unanswered) {
      facts.unanswered = true;
      this.grill = unansweredGrill(this.grill, questions, unanswered);
      log.info("session-manager", `${this.id}'s questions go to the user: ${unanswered} ended twice without settling them`);
    }
    const climbed = await this.climb(facts, questions, { store: () => this.grill.queue });
    await this.sayCheckFell(questions, climbed);
    if (climbed.end === "result") return climbed.result;
    if (climbed.end === "held") return await this.heldResult(this.held!.who, [], [], this.held!.stale);
    if (climbed.end === "rejoin") return await this.parkOnRoute(requestId, input, already!.origin, this.routedSpecs(already!.origin), false);
    if (climbed.end === "reached") return await this.parkOnRoute(requestId, input, climbed.origin, questions, isHop(climbed.hop), climbed.since);
    // Nobody here took it, and nothing stored it: the card.
    await this.noteHandsPut(this.grill.queue, "card");
    // The slot is taken synchronously inside `card.open`, so the queue is
    // not announced until there is something to answer it with.
    const carded = this.card.open(QUESTIONS_TOOL, input as unknown as Record<string, unknown>, { requestId });
    await this.emitGrill();
    return carded;
  }

  /**
   * Whether `question` is still held for whoever this session held it for
   * (AFK-555), as the store reads it (AFK-10633): a holder that settled it
   * since, told to this session in the same life, drops it from `held`, so
   * a re-ask routes afresh. Unread, what `held` says stands. One this life
   * never held is read from the store too (AFK-13163): a Do moved to
   * another pod lost `held`, and its re-ask of what its last life held is
   * a refill, never a second copy.
   */
  private async stillHeld(question: string): Promise<boolean> {
    if (!this.held?.questions.has(question)) return await this.heldInStore(question);
    if (!this.spec?.stillHeld) return true;
    let open: Set<string>;
    try {
      open = await this.spec.stillHeld([...this.held.questions]);
    } catch (e) {
      log.error("session-manager", `could not read what ${this.id} still has held`, e);
      return true;
    }
    for (const q of this.held.questions) if (!open.has(q)) this.held.questions.delete(q);
    if (this.held.questions.size === 0) this.held = null;
    return open.has(question);
  }

  /**
   * Whether the store holds `question` open for this session where `held`
   * doesn't (AFK-13163), taking into `held` its holder and every open
   * question held with it, as `heldResult` and the climb read them. Unread,
   * it routes as it would.
   */
  private async heldInStore(question: string): Promise<boolean> {
    if (!this.spec?.heldBy) return false;
    let found: Awaited<ReturnType<NonNullable<SessionSpec["heldBy"]>>>;
    try {
      found = await this.spec.heldBy(question);
    } catch (e) {
      log.error("session-manager", `could not read what ${this.id} has held in the store`, e);
      return false;
    }
    if (!found) return false;
    const kept = this.held?.who.role === found.who.role ? [...this.held.questions] : [];
    this.held = { who: found.who, questions: new Set([...kept, ...found.questions]), stale: found.stale };
    return true;
  }

  /**
   * What a holder already settled of the head of this call (AFK-7558),
   * applied as that holder's answer and returned by the call, with no route
   * and no role session woken or started: a Do whose runner was lost asks
   * the same batch again, and the role it was held for settled it while it
   * was away, or answered it into the Do's log (`origin_answer_kept`,
   * AFK-7438) and has ended since, or answered it live while the runner
   * was going, so the call it settled never returned (AFK-9958). A forward comes back as that holder's
   * forward would. The held rows it applies are claimed told, so no revive
   * tells them again. Null where nothing is settled, or nothing of it
   * applied, and the call routes as it would.
   */
  private async answerSettled(requestId: string, input: AskQuestionsInput): Promise<PermissionResult | null> {
    const questions = routable(this.grill);
    if (questions.length === 0) return null;
    let settled: Awaited<ReturnType<typeof settledFor>>;
    try {
      settled = await settledFor(this.id, questions, this.callIds.get(requestId) ?? null);
    } catch (e) {
      // Unread, the call routes as it would.
      log.error("session-manager", `could not read what ${this.id}'s holders already settled`, e);
      return null;
    }
    if (!settled) return null;
    const { origin, items, rows } = settled;
    const specs = questions.filter((q) => items.some((i) => i.question === q.question));
    this.grill = routeGrill(this.grill, origin, specs, !!origin.role);
    const answered = new Promise<PermissionResult>((resolve) => {
      this.routedAsk = { requestId, input, resolve };
    });
    const outcome = await this.answerFromOrigin(origin, items);
    const applied = [...outcome.answered, ...outcome.forwarded];
    if (applied.length === 0) {
      // Nothing of it applied: the call routes as it would.
      if (this.routedAsk?.requestId === requestId) this.routedAsk = null;
      if (this.grill.routed?.origin.sessionId === origin.sessionId) this.grill = { ...this.grill, routed: null };
      return null;
    }
    // Claimed told to this session, so no revive tells them again; the call's
    // own tell, written as each applies, spends them (AFK-9860).
    // Named by this call (AFK-10649): heard once its result is stored.
    const callId = this.callIds.get(requestId) ?? null;
    for (const row of rows) if (applied.includes(row.question)) await markDeferredTold(row.id, this.id, callId);
    await this.emit("settled_answers_returned", { origin: origin.label, originSessionId: origin.sessionId, questions: applied });
    return await answered;
  }

  /** The call parks on the route `origin` holds, until it answers or forwards. */
  private async parkOnRoute(
    requestId: string,
    input: AskQuestionsInput,
    origin: Origin,
    questions: AskQuestionSpec[],
    hop: boolean,
    since?: number,
  ): Promise<PermissionResult> {
    const already = this.grill.routed;
    const fresh = !already || already.origin.sessionId !== origin.sessionId;
    if (fresh) {
      this.grill = routeGrill(this.grill, origin, questions, hop);
      // Stamped for the origin rung too (AFK-5294): a role reached as the
      // todo's filer that dies before it rests never read the batch either.
      this.routedAt = Date.now();
    }
    const originId = origin.sessionId;
    const routed = new Promise<PermissionResult>((resolve) => {
      this.routedAsk = { requestId, input, resolve };
      this.armRoutePark(fresh, since);
      if (fresh) this.settleIfGone(originId);
    });
    // Announced only now the route is on the grill (AFK-694): every route
    // above awaits, so an announcement before this one would show the
    // question as the user's to answer until the holder answered it.
    await this.emitGrill();
    if (since !== undefined) {
      this.keptAt = { holderId: originId, since };
      await this.applyKept(origin, questions, since);
    }
    return routed;
  }

  /**
   * What the holder of a kept route answered while this session was away
   * (AFK-7438): its runner lost or moved, it asked the call again, and the
   * route stayed with the same holder (`keptRoute`). Applied as the holder's
   * answer would have been, in the order given; what one left out stays
   * with the holder, as a live answer's would.
   *
   * Run when the call parks, and again by the holder's own answer where it
   * was kept after the call parked (`keptFrom`), so it applies whichever
   * side writes last. One run at a time per session, each reading what is
   * spent afresh, so a kept answer applies once.
   */
  private applyKept(origin: Origin, questions: AskQuestionSpec[], since: number): Promise<void> {
    const run = this.keptRuns.then(() => this.applyKeptOnce(origin, questions, since));
    this.keptRuns = run.catch(() => undefined);
    return run;
  }
  private keptRuns: Promise<void> = Promise.resolve();
  /** The kept route this session last parked on (AFK-7438), and when the batch went to it. */
  private keptAt: { holderId: string; since: number } | null = null;

  /** A holder's answer kept after this session's call parked on it (AFK-7438): apply it now. */
  async keptFrom(holderId: string): Promise<void> {
    const routed = this.grill.routed;
    const kept = this.keptAt;
    if (routed?.origin.sessionId !== holderId || kept?.holderId !== holderId) return;
    await this.applyKept(routed.origin, this.routedSpecs(routed.origin), kept.since);
  }

  private async applyKeptOnce(origin: Origin, questions: AskQuestionSpec[], since: number): Promise<void> {
    let kept: OriginAnswerItem[][];
    try {
      kept = (await answersKept(this.id, origin.sessionId, questions.map((q) => q.question), since)) as unknown as OriginAnswerItem[][];
    } catch (e) {
      // Unread, the call waits on the holder as it would have.
      log.error("session-manager", `could not read what ${origin.label} answered while ${this.id} was away`, e);
      return;
    }
    for (const items of kept) {
      if (this.grill.routed?.origin.sessionId !== origin.sessionId) return;
      await this.answerFromOrigin(origin, items);
    }
  }

  /**
   * Run the route's rungs (AFK-1105) until one ends it, for either leg:
   * each `nextHop` names a rung, and what fell is fed back for the next.
   * Every reach answers with one `Reach`, and a transport that throws is
   * unreachable, so nothing here throws on a hop's behalf. Ends with what
   * the leg does next: a call result written already (a send-back, a hold,
   * a store), a holder reached, a refill recognised, the card, or nothing
   * more to do.
   *
   * `batch` is what a reach carries (place: the routable batch; forward:
   * the work questions); `findings` a forward's pure loose ends; `store`
   * what a store writes; `refresh` re-reads what a rung may have changed.
   */
  private async climb(
    facts: RouteFacts,
    batch: AskQuestionSpec[],
    leg: {
      store: () => AskQuestionSpec[];
      findings?: AskQuestionSpec[];
      settle?: () => Promise<void>;
      refresh?: (facts: RouteFacts) => void;
      /** What the go-ahead check said of a batch it passed on (AFK-10942), which the next holder reads. */
      passedOn?: PassedOn;
    },
  ): Promise<Climbed> {
    const tried: Fell[] = [];
    this.checkFell = false;
    for (;;) {
      leg.refresh?.(facts);
      const hop = nextHop(facts, tried);
      switch (hop.to) {
        case "held":
        case "rejoin":
        case "card":
        case "done":
          return { end: hop.to };
        case "sendBack": {
          const sent = await this.sendBackAsk();
          if (sent) return { end: "result", result: sent };
          break;
        }
        case "across":
        case "goAhead":
        case "origin":
        case "role":
        case "looseEnd": {
          const r = await this.reachHop(hop, hop.to === "looseEnd" ? leg.findings ?? [] : batch, leg.passedOn);
          if ("reached" in r) return { end: "reached", origin: r.reached, hop: hop.to, ...(r.since !== undefined ? { since: r.since } : {}) };
          this.noteFell(hop.to);
          tried.push({ to: hop.to, ...(r.fell === "unreachable" ? { unreachable: true, job: r.job ?? (hop.to === "role" ? hop.job : undefined) } : {}) });
          continue;
        }
        case "classify":
          facts.classified = await this.classifyHead(batch[0]);
          continue;
        case "classifyAll":
          await this.classifyAll(facts, batch);
          continue;
        case "hold": {
          const held = await this.holdAsk(hop.job, batch);
          if (held) return { end: "result", result: held };
          break;
        }
        case "opsUnreached":
          // Nothing to hold it on — an exploration or a pass (AFK-824): the
          // card says the ops manager couldn't be reached.
          this.grill = opsUnreachedGrill(this.grill, batch);
          break;
        case "settle":
          await leg.settle?.();
          break;
        case "store": {
          // Nobody here took it: what would card a user who is not in this
          // turn is stored as an Inbox card (AFK-528, AFK-588).
          const deferred = await this.deferAsk(leg.store());
          if (deferred) return { end: "result", result: deferred };
          break;
        }
      }
      tried.push({ to: hop.to });
    }
  }

  /** Whether the last `climb` tried the go-ahead check and it couldn't start (AFK-10942). */
  private checkFell = false;

  /** A rung that fell: the go-ahead check that couldn't start is said, once the climb knows where the batch went instead. */
  private noteFell(to: Hop["to"]): void {
    if (to === "goAhead") this.checkFell = true;
  }

  /** The line saying the go-ahead check couldn't start (AFK-10942), naming whom the batch went to, where the climb tried it. */
  private async sayCheckFell(questions: AskQuestionSpec[], climbed: Climbed): Promise<void> {
    if (this.checkFell) await this.emit("go_ahead_unstarted", { questions: questions.map((q) => q.question), to: climbedTo(climbed) });
  }

  /** One reach, by its transport, with the route's one failure contract (AFK-1105). */
  private async reachHop(
    hop: Extract<Hop, { to: "across" | "goAhead" | "origin" | "role" | "looseEnd" }>,
    batch: AskQuestionSpec[],
    passedOn?: PassedOn,
  ): Promise<Reach> {
    const reach: RouteReach = this.spec?.reach ?? {};
    if (batch.length === 0) return NOBODY;
    // A reach may wake or start the holder's session, which is never a calling
    // afk-tool call's own work (AFK-7504).
    const hopped = (): Promise<Reach | undefined> | undefined => {
      switch (hop.to) {
        case "across":
          return reach.across?.(batch, hop.target);
        case "goAhead":
          return reach.goAhead?.(batch);
        case "origin":
          return reach.origin?.(batch, ...onward(passedOn));
        case "role":
          return reach.role?.(hop.job, batch, ...onward(passedOn));
        case "looseEnd":
          return reach.looseEnd?.(batch);
      }
    };
    try {
      return (await outsideCall(hopped)) ?? NOBODY;
    } catch (e) {
      log.error("session-manager", `${this.id}'s questions could not be put to the ${hop.to === "role" ? hop.job : hop.to}`, e);
      return unreachable(hop.to === "role" ? hop.job : hop.to === "looseEnd" ? "product_manager" : undefined);
    }
  }

  /**
   * Every question's kind in a batch (AFK-10942): its mark where it carries
   * one, else the classifier's, null where it could not say. What the
   * go-ahead rung reads, so no unmarked question a role owns reaches the
   * check; an unmarked head's is kept for the role rung, asked once.
   */
  private async classifyAll(facts: RouteFacts, batch: AskQuestionSpec[]): Promise<void> {
    const kinds: (QuestionKind | null)[] = [];
    for (const q of batch) kinds.push(isQuestionKind(q.kind) ? q.kind : await this.classifyHead(q));
    facts.classifiedAll = kinds;
    if (!isQuestionKind(batch[0]?.kind)) facts.classified = kinds[0] ?? null;
  }

  /** An unmarked head's kind, asked of the classifier only once the role rung needs it; null where it could not say. */
  private async classifyHead(head: AskQuestionSpec | undefined): Promise<QuestionKind | null> {
    if (!head || !this.spec?.reach?.classify) return null;
    try {
      return await this.spec.reach.classify(head);
    } catch (e) {
      log.error("session-manager", `could not classify ${this.id}'s question`, e);
      return null;
    }
  }

  /**
   * A Do's questions with the kind its todo's filer gave each it sent on
   * (AFK-13476), while they were held for it or before an adoption cleared
   * the grill: asked again, the role rung looks where the filer said. As
   * they are where nothing was named, or it can't be read.
   */
  private async withForwardedKinds(questions: AskQuestionSpec[]): Promise<AskQuestionSpec[]> {
    const read = this.spec?.route?.asker === "do" ? this.spec.reach?.forwardedKinds : undefined;
    if (!read || questions.length === 0) return questions;
    try {
      return withKinds(questions, await read());
    } catch (e) {
      log.error("session-manager", `could not read whose call ${this.id}'s filer said its questions are`, e);
      return questions;
    }
  }

  /**
   * The role that filed a Do's todo and sent some of these on while they
   * were held for it (AFK-4718), asked again now: the role rung passes it
   * by, as a live forward's never goes back to who forwarded (AFK-392).
   * Null where none did, or it can't be read.
   */
  private async passedBy(questions: AskQuestionSpec[]): Promise<RoleJob | null> {
    const seat = this.spec?.route;
    if (questions.length === 0 || seat?.asker !== "do" || !seat.origin || !this.spec?.reach?.passedBy) return null;
    try {
      return await this.spec.reach.passedBy(questions);
    } catch (e) {
      log.error("session-manager", `could not read who sent ${this.id}'s questions on`, e);
      return null;
    }
  }

  /**
   * Who ended twice without settling a Do's head (AFK-11024), as the card
   * names them. Null where nobody did, or it can't be read, and the batch
   * routes as it would.
   */
  private async unansweredBy(questions: AskQuestionSpec[]): Promise<string | null> {
    if (questions.length === 0 || this.spec?.route?.asker !== "do" || !this.spec.reach?.unanswered) return null;
    try {
      return await this.spec.reach.unanswered(questions);
    } catch (e) {
      log.error("session-manager", `could not read who left ${this.id}'s questions unsettled`, e);
      return null;
    }
  }

  /**
   * Whether a role's batch is about a todo an exploration filed, which it
   * names as `subject` (AFK-8175): asked only of a role's seat, and false
   * where it can't be read, so the batch routes as it did before.
   */
  private async subjectFiled(questions: AskQuestionSpec[]): Promise<boolean> {
    if (questions.length === 0 || !this.spec?.reach?.subjectFiled) return false;
    try {
      return await this.spec.reach.subjectFiled(questions);
    } catch (e) {
      log.error("session-manager", `could not read who filed the todo ${this.id}'s questions name`, e);
      return false;
    }
  }

  /**
   * Whether a Do's head goes to its kind's role ahead of the filer
   * (AFK-7439): marked with a kind whose role is on, and naming a document
   * that role owns. Asked only of a Do with a filer, and false where it
   * can't be read. A role's batch about a todo an exploration filed
   * (`subjectFiled`) skips that exploration where its head names a
   * document the asking role owns (AFK-8175), marked or not.
   */
  private async namesOwnDoc(head: AskQuestionSpec | undefined, subjectFiled = false): Promise<boolean> {
    const seat = this.spec?.route;
    if (head && subjectFiled && seat && isRoleAsker(seat.asker) && this.spec?.reach?.ownDoc) {
      try {
        return await this.spec.reach.ownDoc(head, seat.asker);
      } catch (e) {
        log.error("session-manager", `could not read whose document ${this.id}'s question names`, e);
        return false;
      }
    }
    const kind = head && isQuestionKind(head.kind) ? head.kind : null;
    if (!head || !kind || seat?.asker !== "do" || !seat.origin || !this.spec?.reach?.ownDoc) return false;
    const job = QUESTION_KIND_ROLE[kind];
    if (!seat.rolesOn.includes(job)) return false;
    try {
      return await this.spec.reach.ownDoc(head, job);
    } catch (e) {
      log.error("session-manager", `could not read whose document ${this.id}'s question names`, e);
      return false;
    }
  }

  /**
   * The other product's role these questions name (AFK-595), or null. The
   * call already passed `resolveAcross` when it arrived, so a throw now —
   * the product renamed or its role switched off since — routes nothing.
   */
  private async acrossTarget(questions: AskQuestionSpec[]): Promise<AcrossTarget | null> {
    if (!this.spec?.resolveAcross || !this.spec.reach?.across) return null;
    try {
      return await this.spec.resolveAcross(questions);
    } catch {
      return null;
    }
  }

  /**
   * Start, or carry on, the clock on what is out (AFK-589): `fresh` where it
   * has just gone to someone new. A refill resent to the same holder keeps
   * the clock it had, so one that lands after the bound parks at once, and
   * so does a call asked again after a restart that stays with the session
   * already holding it (AFK-4499): `since` is when it went there.
   */
  private armRoutePark(fresh: boolean, since = Date.now()): void {
    const holderId = this.grill.routed?.origin.sessionId;
    if (!holderId || !this.spec?.holdWith) return;
    // A session that never parks waits on its route as it always has, but
    // for a call through afk-tool (AFK-7627).
    if (this.spec.holdsOnlyByCommand && !calledByCommand()) {
      this.routeOut = null;
      return;
    }
    const out = fresh || this.routeOut?.holderId !== holderId ? { holderId, since } : this.routeOut!;
    if (calledByCommand()) out.bound = 0;
    this.routeOut = out;
    this.parkWhenDue(holderId);
  }

  /**
   * `parkStaleRoute` once the bound has run on what is out with `holderId`.
   * A timer can fire a millisecond before `Date.now()` says its delay is up,
   * and a park that found the bound one millisecond short was never asked
   * again: so whatever is left is waited out afresh, for as long as the same
   * batch is out with the same holder.
   */
  private parkWhenDue(holderId: string): void {
    const out = this.routeOut;
    if (!out || out.holderId !== holderId) return;
    const left = out.since + (out.bound ?? routeParkMs()) - Date.now();
    if (left > 0) {
      setTimeout(() => this.parkWhenDue(holderId), left + 1).unref?.();
      return;
    }
    void this.parkStaleRoute(holderId);
  }

  /**
   * What has sat with `holderId` past `ROUTE_PARK_MS` unanswered is held for
   * it, and the call resolves `held` (AFK-589): the Do carries on with what
   * is not premised on it and parks, giving its slot back, while the holder
   * still answers as it would. False where nothing is out with that holder
   * any more, the bound has not run, or nothing could be written.
   */
  async parkStaleRoute(holderId: string, now = Date.now()): Promise<boolean> {
    const routed = this.grill.routed;
    const ask = this.routedAsk;
    if (!ask || !routed || routed.origin.sessionId !== holderId || this.superseded) return false;
    if (this.routeOut?.holderId !== holderId || now - this.routeOut.since < (this.routeOut.bound ?? routeParkMs())) return false;
    return await this.holdOut(holderId, routed, ask);
  }

  /**
   * Hold what is out with `holderId` for it, and resolve the call `held`
   * (AFK-589, AFK-1962), `window` being the rest line where it rests on its
   * account's usage window. The go-ahead check is never held for (AFK-10942):
   * one past the bound or resting has stalled, and its batch goes on. False
   * where nothing could be written, or the call moved on meanwhile.
   */
  private async holdOut(
    holderId: string,
    routed: NonNullable<GrillState["routed"]>,
    ask: RoutedAsk,
    window?: string,
  ): Promise<boolean> {
    if (routed.origin.check) return (await this.passOnFromCheck({ stalled: true })).length > 0;
    const specs = this.routedSpecs(routed.origin);
    const still = () => this.routedAsk === ask && this.grill.routed?.origin.sessionId === holderId;
    const held = await this.holdAsk({ holderId }, specs, still, window, undefined, !routed.hop);
    if (!held || this.routedAsk !== ask) return false;
    this.routedAsk = null;
    this.routeOut = null;
    ask.resolve(held);
    return true;
  }

  /**
   * What is out with `holderId`, which came to rest waiting on its account's
   * usage window (AFK-1962), is held for it at once, as a stale route is:
   * it was reached, and could not take a turn on them. The call resolves
   * `held` saying so, `window` being its rest line, and the holder answers
   * once the window resets and the ready sweep wakes it. False where nothing
   * is out with it any more, or nothing could be written — the backstop
   * then forwards as before.
   */
  async holdOnWindow(holderId: string, window: string): Promise<boolean> {
    const routed = this.grill.routed;
    const ask = this.routedAsk;
    if (!ask || !routed || routed.origin.sessionId !== holderId || this.superseded) return false;
    // Only what a call through afk-tool put out is held for a session that
    // never parks (AFK-7627): `armRoutePark` armed nothing for the rest.
    if (this.spec?.holdsOnlyByCommand && this.routeOut?.holderId !== holderId) return false;
    return await this.holdOut(holderId, routed, ask, window);
  }

  /**
   * Store these questions as a card in the Inbox rather than on a live card
   * (AFK-528, AFK-588), and say so as the call's result: everything else
   * still queued was premised on them, so it is dropped, to be asked again
   * once their answers come. Null where this session's questions may not be
   * stored — the user is in this conversation — and the card parks as it
   * always has.
   */
  private async deferAsk(questions: AskQuestionSpec[], away = false): Promise<PermissionResult | null> {
    const hook = this.spec?.storeQuestions;
    if (!hook || questions.length === 0) return null;
    // Checked before it is stored (AFK-1574), unless the user already saw
    // it on a live card they walked away from.
    // A command (AFK-7220) is stored unchecked, as one stored off-turn always
    // was: placed, it has had the ops manager's look already.
    const commands = questions.some((q) => q.command);
    const placed = questions.some((q) => q.command && this.grill.forwarded.some((f) => f.question === q.question && f.by));
    if (!away && !commands) {
      const checked = await this.checkBeforeStoring(questions);
      if (checked) return checked;
    }
    let deferred: string[] | null;
    try {
      // Ingested here, ahead of the store's synchronous writes (AFK-535).
      const images = await questionImages(questions, this.id);
      deferred = await hook(questions, this.grill.forwarded, images);
    } catch (e) {
      // A deferral that cannot be written is a card the user answers.
      log.error("session-manager", `could not store ${this.id}'s questions`, e);
      deferred = null;
    }
    if (!deferred || deferred.length === 0) return null;
    const dropped = this.grill.queue.map((q) => q.question).filter((q) => !deferred.includes(q));
    this.grill = { ...emptyGrill(), settled: this.grill.settled };
    // A stored card in the Inbox (AFK-588), whoever asked (AFK-1905).
    this.turn.storedCard = true;
    noteStored();
    await this.emit("questions_deferred", {
      questions: deferred,
      ...(dropped.length > 0 ? { dropped } : {}),
      card: true,
      ...(away ? { steppedAway: true } : {}),
    });
    await this.noteHandsPut(
      questions.filter((q) => deferred.includes(q.question)),
      "stored",
    );
    // A stored question is the card a taken loose end owes (AFK-530): it is
    // what gets the finding in front of the user, so the session is free to
    // end rather than held open until they answer.
    if (await this.restHoldingFinding()) await this.emit("finding_discharged", { tool: QUESTIONS_TOOL, deferred: true });
    await this.emitGrill();
    return {
      behavior: "allow",
      updatedInput: { answers: [], deferred, dropped, ...(away ? { steppedAway: true } : {}), ...(placed ? { placed: true } : {}) },
    };
  }

  /**
   * Hand the asker what a stored batch would meet in the Inbox (AFK-1574),
   * as the call's result, rather than storing it: the product's open asks,
   * the questions already waiting there, and the todos it names. Sent again
   * unchanged, the batch is stored; changed, it is checked once more — so a
   * reworded batch never loops. One check for the whole batch, so a
   * follow-on that opens later is never checked on its own. Null — store
   * it — where it was checked already, there is nothing to check with, or
   * the check could not be read.
   */
  private async checkBeforeStoring(questions: AskQuestionSpec[]): Promise<PermissionResult | null> {
    const hook = this.spec?.checkStore;
    if (!hook) return null;
    const key = questions.map((q) => q.question).join("\u0000");
    if (this.storeChecked.has(key)) {
      this.storeChecked.delete(key);
      return null;
    }
    let check: StoreCheck | null;
    try {
      check = await hook(questions);
    } catch (e) {
      // A check that cannot be read never holds a question back.
      log.error("session-manager", `could not check ${this.id}'s questions before storing them`, e);
      return null;
    }
    if (!check) return null;
    this.storeChecked.add(key);
    const texts = questions.map((q) => q.question);
    const dropped = this.grill.queue.map((q) => q.question).filter((q) => !texts.includes(q));
    this.grill = { ...emptyGrill(), settled: this.grill.settled, forwarded: this.grill.forwarded };
    await this.emit("questions_store_checked", { questions: texts, ...(dropped.length > 0 ? { dropped } : {}) });
    await this.emitGrill();
    return { behavior: "allow", updatedInput: { answers: [], storeCheck: { questions: texts, ...check }, dropped } };
  }

  /**
   * Give back to the Do what a role (AFK-665) or its todo's origin
   * (AFK-2831) sent on, as the call's result — `holdAsk`'s shape: everything
   * else still queued was premised on it, so it is dropped. The questions
   * were written for whoever sent them on, so the Do asks them again marked
   * `for_user`, in words for the user and carrying the forwarder's why, as a
   * held question's forward already does (AFK-555). What stays in
   * `forwarded` stays, so a resend without the mark is caught again here
   * rather than routed back to the forwarder. Null where the head is not a
   * forward.
   */
  private async sendBackAsk(): Promise<PermissionResult | null> {
    const sent = sentBackToAsker(this.grill);
    if (sent.length === 0) return null;
    const texts = sent.map((q) => q.question);
    const dropped = this.grill.queue.map((q) => q.question).filter((q) => !texts.includes(q));
    this.grill = { ...emptyGrill(), settled: this.grill.settled, forwarded: this.grill.forwarded };
    await this.emit("questions_sent_back", {
      questions: sent,
      ...(dropped.length > 0 ? { dropped } : {}),
    });
    await this.emitGrill();
    return { behavior: "allow", updatedInput: { answers: [], sentBack: sent, dropped } };
  }

  /**
   * Hold these questions for a role that couldn't be reached (AFK-555), and
   * say so as the call's result — `deferAsk`'s shape, for a role rather than
   * the sitting: everything else still queued was premised on them, so it is
   * dropped. Null where they could not be written, and the card parks as it
   * did before.
   */
  private async holdAsk(
    target: RoleJob | { holderId: string },
    questions: AskQuestionSpec[],
    // Re-read once the pictures are in (AFK-589): the holder may have
    // answered while they were read, and then there is nothing to hold.
    still: () => boolean = () => true,
    // The holder waits on its account's usage window (AFK-1962): its rest line.
    window?: string,
    // The product whose role it is (AFK-3605), where the route reached one.
    on?: string,
    // Held for the todo's filer, reached as its origin rather than by the
    // hop (AFK-4718): what it sends on goes on past it when asked again.
    origin = false,
  ): Promise<PermissionResult | null> {
    const stale = typeof target !== "string";
    const forRole = this.spec?.holdForRole;
    const withHolder = this.spec?.holdWith;
    if ((stale ? !withHolder : !forRole) || questions.length === 0) return null;
    let who: HeldRole | null;
    try {
      const images = await questionImages(questions, this.id);
      if (!still()) return null;
      if (stale) {
        const role = await withHolder!(questions, target.holderId, images, origin);
        who = role ? { role } : null;
      } else {
        who = await forRole!(questions, target, images, on, origin);
      }
    } catch (e) {
      log.error("session-manager", `could not hold ${this.id}'s questions for ${stale ? target.holderId : `the ${target}`}`, e);
      who = null;
    }
    if (!who) return null;
    const texts = questions.map((q) => q.question);
    const dropped = this.grill.queue.map((q) => q.question).filter((q) => !texts.includes(q));
    this.grill = { ...emptyGrill(), settled: this.grill.settled };
    this.held = { who, questions: new Set([...(this.held?.questions ?? []), ...texts]), stale };
    noteStored();
    await this.emit("questions_held", {
      role: who.role,
      ...(who.product ? { product: who.product } : {}),
      questions: texts,
      ...(dropped.length > 0 ? { dropped } : {}),
      ...(stale ? { stale: true } : {}),
      // Held at once for a call through afk-tool (AFK-7627), never after a while.
      ...(stale && calledByCommand() ? { command: true } : {}),
    });
    await this.emitGrill();
    return await this.heldResult(who, texts, dropped, stale, window);
  }

  private async heldResult(who: HeldRole, held: string[], dropped: string[] = [], stale = false, window?: string): Promise<PermissionResult> {
    if (held.length === 0) {
      // A refill of what is already held: the whole queue was held or premised on it.
      held = this.grill.queue.map((q) => q.question).filter((q) => this.held?.questions.has(q));
      dropped = this.grill.queue.map((q) => q.question).filter((q) => !held.includes(q));
      this.grill = { ...emptyGrill(), settled: this.grill.settled };
      await this.emitGrill();
    }
    return {
      behavior: "allow",
      updatedInput: {
        answers: [],
        held,
        heldFor: who.role,
        ...(who.product ? { heldForProduct: who.product } : {}),
        ...(who.pool ? { heldPool: who.pool } : {}),
        dropped,
        ...(stale ? { heldStale: true } : {}),
        ...(window ? { heldWindow: window } : {}),
      },
    };
  }

  /**
   * What is out with a role that died before it rested (AFK-555): it never
   * read them, so they are held for the role rather than forwarded to the
   * user as a role that stopped without settling them would be — the role
   * on whichever product the route reached (AFK-3605), never the asker's own
   * in its place. Whichever rung reached it (AFK-5294): a role reached as the
   * todo's filer is held for as one the hop reached, and an origin that is no
   * role session is not held for. False where there is nothing to hold, or it
   * could not be written — the caller forwards as before.
   */
  async holdRouted(): Promise<boolean> {
    const routed = this.grill.routed;
    if (!routed || this.superseded) return false;
    const role = await getSession(routed.origin.sessionId);
    if (!role?.job || !isRoleJob(role.job)) return false;
    const specs = this.routedSpecs(routed.origin);
    const held = await this.holdAsk(role.job, specs, undefined, undefined, role.altitude === "product" ? role.attachId : undefined, !routed.hop);
    if (!held) return false;
    const ask = this.routedAsk;
    if (ask) {
      this.routedAsk = null;
      ask.resolve(held);
    }
    return true;
  }

  /**
   * Settle a route to a role that is already gone by the time the route is
   * recorded (AFK-560). A spawn that fails fast errors while `routeToRole` is
   * still resolving, so `watchRoute`'s settle found nothing routed to it, and
   * no later status will ask again: without this the call waits forever. An
   * origin's revival can fail the same way now that it awaits the store
   * (AFK-655), so every fresh route is checked, not only a hop.
   */
  private settleIfGone(roleId: string) {
    const role = liveSessions.get(roleId);
    if (role && !isLiveStatus(role.status)) reachRun.settleRoutesTo(roleId);
  }

  /**
   * Whether something is out with this origin, by whichever rung (AFK-5294),
   * and the origin has not rested since it went (AFK-555) — read by
   * `settleRoutesTo` when the origin has died.
   */
  unreadBy(origin: LiveSessionFace): boolean {
    return !!this.grill.routed && origin.lastRestAt < this.routedAt;
  }

  /**
   * Name `callId` as the call returning the answers to `questions` told
   * while no call was parked (AFK-10649), so they are heard at its result.
   */
  private async stampReturned(questions: string[], callId: string): Promise<void> {
    const returned = this.unstamped.filter((u) => questions.includes(u.question));
    if (returned.length === 0) return;
    this.unstamped = this.unstamped.filter((u) => !returned.includes(u));
    await stampCallTells(this.id, returned, callId);
  }

  /** Resolve a parked call wherever it waits: out with the origin, or on the slot. */
  private async settleAsk(
    requestId: string,
    allow: boolean,
    updatedInput?: Record<string, unknown>,
  ): Promise<boolean> {
    const routed = this.routedAsk;
    if (routed?.requestId !== requestId) {
      return await this.resolvePermission(requestId, allow, undefined, updatedInput);
    }
    this.routedAsk = null;
    routed.resolve(
      allow
        ? {
            behavior: "allow",
            updatedInput: updatedInput ?? (routed.input as unknown as Record<string, unknown>),
          }
        : { behavior: "deny", message: DENY_DEFAULT, interrupt: false },
    );
    return true;
  }

  /** The origin this session's questions are out with, by session id (AFK-178). */
  get routedTo(): string | null {
    return this.grill.routed?.origin.sessionId ?? null;
  }

  /** The questions out with `routedTo`, head first: what the route-loop sweep times the route by (AFK-10277). */
  get routedQuestions(): readonly string[] {
    return this.grill.routed?.questions ?? [];
  }

  /** What a role or origin settled that this session's next `ask_questions` call returns (AFK-15354). */
  get keptForNextCall(): readonly string[] {
    return keptForNextCall(this.grill);
  }

  /**
   * The questions still out with this origin, as the specs the card was drawn
   * from — headers and all, which is what lets an answer name one by its chip
   * (AFK-271). Empty when nothing is out with *this* origin: a name is never
   * resolved against somebody else's batch.
   *
   * Routed questions are always a prefix of the queue (`routable`), and both
   * lose a question as it is answered, so the queue is where their specs are.
   */
  private routedSpecs(origin: Origin): AskQuestionSpec[] {
    const routed = this.grill.routed;
    if (routed?.origin.sessionId !== origin.sessionId) return [];
    return this.grill.queue.filter((q) => routed.questions.includes(q.question));
  }

  /**
   * The todo's origin settling what was routed to it (AFK-178), in the order it
   * gave. Each answer applies to the head of the queue as a press would, marked
   * as the origin's; a forward sends everything still out back to the user. It
   * settles a batch in one call, so once it has answered anything, what it left
   * out comes back to the user too.
   *
   * What applies, forwards or is refused is `planSettle`'s, in its live mode
   * (AFK-1106), which names each question by text or by header and checks
   * every label before anything applies (AFK-285). This writes the plan, and
   * rechecks only what an answer can change under it: the batch it ended.
   */
  async answerFromOrigin(
    origin: Origin,
    items: OriginAnswerItem[],
    onTaken?: (questions: string[]) => void | Promise<void>,
  ) {
    const outcome = {
      answered: [] as string[],
      forwarded: [] as string[],
      notApplied: [] as { question: string; reason: string }[],
      kindUnheard: undefined as { questions: string[]; why: string } | undefined,
    };
    /**
     * The subset of `answered` the origin took over (AFK-296) — the caller's
     * business rather than the origin's, which is why it goes back through
     * `onTaken` instead of joining the outcome the origin is handed. The
     * origin just said it; what it needs told is what applied.
     */
    const taken: string[] = [];
    // The route's own record of who holds the batch, where it is this one:
    // the caller knows the answerer by id alone, and only the route knows it
    // is a role, and whose (AFK-595) — which is what picks the answer's note.
    const routedOrigin = this.grill.routed?.origin;
    if (routedOrigin?.sessionId === origin.sessionId) origin = routedOrigin;
    const plan = planSettle(this.routedSpecs(origin), items, "live");
    const stillOut = (question: string | undefined) => {
      const routed = this.grill.routed;
      return !!question && routed?.origin.sessionId === origin.sessionId && routed.questions.includes(question);
    };
    const ended = () => (outcome.answered.length > 0 ? ENDED : NOT_OUT);
    // Where the plan stopped is rechecked too: an answer before it may have
    // ended the batch, and that is the reason the origin is told.
    let skipped = false;
    const skip = (from: number, reason: string) => {
      outcome.notApplied.push(...behind(from, reason, plan.named).map(({ question, reason }) => ({ question, reason })));
      skipped = true;
    };
    for (const a of plan.apply) {
      if (!stillOut(a.question)) {
        skip(a.at, ended());
        break;
      }
      const head = this.grill.queue[0];
      if (head?.question !== a.question) {
        skip(a.at, notOnOffer(head));
        break;
      }
      // `mine` is an answer in the platform's own words rather than the
      // origin's (AFK-296): it reaches the Do through the typed-text path, so
      // the Do reads exactly the phrase adr/0035 gave it and the count reads
      // the flag instead of the prose.
      const labels = a.typed ? [...a.labels, "Other"] : a.labels;
      const { state, resolve } = answerGrill(this.grill, a.question, labels, a.typed, {
        origin,
        why: a.why,
      });
      if (state === this.grill) {
        skip(a.at, "not the question on offer");
        break;
      }
      this.grill = state;
      const told = await this.emit("origin_answered", {
        origin: origin.label,
        originSessionId: origin.sessionId,
        // What a role calls itself, where one answered (AFK-2104): a Verify
        // ruling resolved from this event names who gave it. A role that
        // filed the todo, and afk's go-ahead check (AFK-10942), are marked too.
        ...originMarks(origin),
        question: head,
        answer: answerText(labels, a.typed),
        // The picks as given (AFK-9958), so a call cut off before its result
        // reached the CLI has them back when it is asked again.
        labels: a.labels,
        ...(a.typed ? { typed: a.typed } : {}),
        why: a.why,
        // Absent unless it was taken, the store's absent-rather-than-false
        // idiom: every `origin_answered` written before AFK-296 means the
        // same thing as one without it.
        ...(a.mine ? { mine: true } : {}),
      });
      // Told into the call (AFK-9860), heard at the result of the call that
      // returns it (AFK-10649): the parked one, or the next to carry it.
      const callId = resolve ? (this.callIds.get(resolve.requestId) ?? null) : null;
      await tellCall(this.id, told.seq, 1, callId);
      // Kept for a handful of calls: one that never returns it leaves it to the time rule.
      if (!resolve) this.unstamped = [...this.unstamped, { question: a.question, eventSeq: told.seq, place: 0 }].slice(-UNSTAMPED_KEPT);
      if (a.mine) taken.push(a.question);
      if (resolve) {
        await this.settleAsk(resolve.requestId, true, resolve.resolution as unknown as Record<string, unknown>);
      }
      outcome.answered.push(a.question);
    }
    const at = plan.stoppedAt;
    if (!skipped && at !== undefined && plan.questions[at] !== undefined && !stillOut(plan.questions[at])) {
      skip(at, ended());
    }
    if (!skipped) {
      // Answers stop at a forward: what follows assumed a pick the user
      // has yet to make.
      if (plan.forward.length > 0) await this.forwardFromOrigin(origin, plan, outcome);
      outcome.notApplied.push(...plan.notApplied.map(({ question, reason }) => ({ question, reason })));
    }
    if (outcome.answered.length > 0 && this.grill.routed?.origin.sessionId === origin.sessionId) {
      outcome.forwarded.push(...(await this.forwardRouted(`${origin.label} did not answer it`)));
    }
    await this.emitGrill();
    if (taken.length > 0) await onTaken?.(taken);
    return outcome;
  }

  /**
   * What an origin's answers sent on goes on (AFK-178): what it passed over
   * as not answered, each forward with its why and whose call it named
   * (AFK-13476), and the outcome says which named kinds no role will see.
   */
  private async forwardFromOrigin(
    origin: Origin,
    plan: Pick<SettlePlan, "forward" | "forwardWhy">,
    outcome: { forwarded: string[]; kindUnheard?: { questions: string[]; why: string } },
  ): Promise<void> {
    const named = plan.forward.map((f) =>
      f.passedOver ? { question: f.question, why: `${origin.label} did not answer it` } : { question: f.question, why: f.why, ...kindOf(f) },
    );
    const report = { unheard: [] as string[] };
    outcome.forwarded.push(...(await this.forwardRouted(plan.forwardWhy, false, named, false, report)));
    if (report.unheard.length > 0) outcome.kindUnheard = { questions: report.unheard, why: KIND_UNHEARD };
  }

  /**
   * Everything out with the origin comes back to the user (AFK-178) — unless
   * a role gets one more look first (AFK-339). It forwarded them, or stopped
   * without settling them. Of a forward, only the `named` questions stay with
   * the user after (AFK-229). A call still parked on the origin moves onto
   * the permission slot, so the bell, the push and its grace start now — when
   * something is first waiting on the user; a call the role picks up instead
   * stays parked exactly where it was, since nothing about the wait changed.
   *
   * `open` sends them on with the role rung open, as though the holder had
   * been the origin and no role had looked (AFK-10277): the route-loop
   * sweep's, whose holder never read them, since it waits on this session.
   * `report` is given, per call, the questions whose named kind no role will
   * see (AFK-13476), which `answer_questions` reports.
   */
  async forwardRouted(
    why?: string,
    backstop = false,
    named?: { question: string; why?: string; kind?: QuestionKind }[],
    open = false,
    report: { unheard: string[] } = { unheard: [] },
  ): Promise<string[]> {
    const routed = this.grill.routed;
    if (!routed || this.superseded) return [];
    // The go-ahead check forwards nothing (AFK-10942): what it sends on, or
    // stops without settling, goes on as though it had not seen it.
    if (routed.origin.check) return await this.passOnFromCheck(!backstop && why ? { reading: why } : { stalled: true });
    // A command its role rested on without settling (AFK-7220) is never placed
    // for the user by default: only the role's own forward places it, so it is
    // held for the role, as one it never read is.
    if (backstop && this.grill.queue.some((q) => q.command && routed.questions.includes(q.question)) && (await this.holdRouted())) return [];
    // Read off the specs before the forward takes them out of the queue
    // (AFK-296). The payload carries a count rather than the marked texts:
    // `questions` already names them all, and what the count is read for is
    // how much of this forward was findings and how much was the work.
    const marked = new Set(
      this.grill.queue.filter((q) => q.loose_end).map((q) => q.question),
    );
    const { state, kept } = forwardGrill(
      this.grill,
      routed.origin.label,
      why,
      named,
      routed.origin.role ?? routed.origin.filedAs,
    );
    why ??= named?.[0]?.why;
    // Whose call the origin said each is (AFK-13476): that role's kind, over
    // the Do's own mark, so the role rung gives it the look.
    const kinds = forwardKinds(named);
    this.grill = state;
    const questions = kept.map((k) => k.question);
    const looseEnds = questions.filter((q) => marked.has(q)).length;
    const told = await this.emit("origin_forwarded", {
      origin: routed.origin.label,
      originSessionId: routed.origin.sessionId,
      questions,
      ...(looseEnds > 0 ? { looseEnds } : {}),
      ...(why ? { why } : {}),
      ...(backstop ? { backstop: true } : {}),
      ...kindsPayload(kinds),
    });
    // Told into the call (AFK-9860), one row a question by its place, named
    // by the call parked, where one is (AFK-10649).
    await tellCall(this.id, told.seq, questions.length, this.grill.requestId ? (this.callIds.get(this.grill.requestId) ?? null) : null);
    // The findings in it never reach the slot (AFK-311): their options are
    // moves only an origin can make, so the user was being asked to answer as
    // the origin. On a product with the product manager on (AFK-343,
    // widening adr/0035's third move), a batch of *nothing but* findings gets
    // one more look from it first, through `this.grill.routed` the same way
    // the role rung routes an ordinary work question below — so a finding the
    // product manager takes reaches it through the very `answer_questions`
    // path an origin's own findings already use, `answer()`'s head-check
    // included. **Only ever a pure batch.** A finding mixed with a work
    // question this call also forwarded cannot go this way: `answer()`
    // requires the item being settled to be `state.queue[0]`, and a work
    // question ahead of the finding in the queue — left there for the
    // ordinary route below, or for the user — would sit at the head forever,
    // since nothing routed to the product manager is going to answer it. A
    // mixed batch falls straight to the old settle, exactly as one does off
    // a product with no product manager at all. A pure batch settles the old
    // way too (AFK-423) when routing fails outright — no role reachable — or
    // when the batch is already the product manager's own forward: the
    // forwarder's job is read off whoever currently holds it, so its own move
    // 3 ("not the product's work") cannot route to itself a second time and
    // falls straight through, attributed to it rather than to the drawn
    // origin. `originClause` reads that attribution to know whether anyone
    // has looked. The event above is unchanged either way, so AFK-296's
    // counts still read a forward as a forward however it is delivered.
    const findings = kept.filter((k) => marked.has(k.question));
    const findingSpecs = this.grill.queue.filter((q) => findings.some((f) => f.question === q.question));
    // The route's third reader (AFK-339): what the origin just declined —
    // the loose ends aside, which are always the origin's to settle — gets
    // one more look from a role before it reaches the user. Never from the
    // hop itself: adr/0022's route has only the one hop past the origin, so a
    // forward from a role the hop reached falls straight through — to the
    // Do, which asks the user itself (AFK-665). An *origin* that happens to
    // be a role — the product manager, filing most todos on a role product
    // (AFK-344) — still gets the hop (AFK-392), to any role but its own.
    // This runs eagerly, here, whether or not the settling left anything
    // parked (a mixed batch resolves its loose ends immediately and leaves
    // these to a refill) — `routable()` excludes a forwarded question
    // permanently, so this is the one chance a role gets at it; `parkAsk`
    // recognises the route this leaves in `this.grill.routed` rather than
    // re-deciding or falling through to the user on that refill.
    const work = kept.filter((k) => !marked.has(k.question));
    const workSpecs = withKinds(this.grill.queue.filter((q) => work.some((k) => k.question === q.question)), kinds);
    const facts: RouteFacts = {
      seat: this.spec?.route ?? NO_SEAT,
      leg: "forward",
      sentBack: false,
      head: headOf(workSpecs[0]),
      hopped: !open && !!routed.hop,
      forwarderJob: open ? null : ((await this.spec?.reach?.jobOf?.(routed.origin.sessionId)) ?? null),
      findings: findings.length === 0 ? "none" : findings.length === kept.length ? "pure" : "mixed",
    };
    report.unheard = kindsUnheard(facts, workSpecs, kinds);
    const climbed = await this.climb(facts, workSpecs, {
      findings: findingSpecs,
      // Not the product manager's, or no look to be had — off, the
      // forwarder's own move 3, or unreachable (AFK-1116; the backstop's
      // caller forgets this promise, so nothing here may throw): settled
      // `not mine` as adr/0035 always has, attributed to whoever holds it.
      settle: async () => {
        const settled = settleLooseEnds(this.grill, findings, routed.origin, NOT_MINE);
        this.grill = settled.state;
        if (settled.resolve) {
          await this.settleAsk(
            settled.resolve.requestId,
            true,
            settled.resolve.resolution as unknown as Record<string, unknown>,
          );
        }
      },
      // On a product that holds a sitting, what was forwarded goes there
      // rather than onto a card (AFK-528); what was premised on it is dropped.
      store: () => this.grill.queue.filter((q) => questions.includes(q.question) && !q.loose_end),
      // Only if the settling left it parked: a forward of nothing but
      // findings has already resolved the call, and re-parking it would put
      // the card it was drawn from on the slot after all. A forward goes
      // back to the Do, a role's (AFK-665) or the origin's (AFK-2831): it was
      // written for whoever sent it on.
      refresh: (f) => {
        f.parked = !!this.routedAsk;
        f.sentBack = sentBackToAsker(this.grill).length > 0;
      },
    });
    if (climbed.end === "reached" && climbed.hop === "looseEnd") {
      // Left parked: the call stays out with the product manager rather
      // than resolving, so no card goes up for a finding it just took.
      this.grill = routeGrill(this.grill, climbed.origin, findingSpecs, true);
      this.routedAt = Date.now();
      await this.emitGrill();
      return questions;
    }
    await this.goOn(climbed, workSpecs, true);
    return questions;
  }

  /**
   * What a parked call does once a climb past its holder ends (AFK-339,
   * AFK-10942): out with whoever it reached, its clock started afresh;
   * resolved with a result; or, where nobody took it, on the card.
   */
  private async goOn(climbed: Climbed, specs: AskQuestionSpec[], hop: boolean): Promise<void> {
    const ask = this.routedAsk;
    if (climbed.end === "reached") {
      this.grill = routeGrill(this.grill, climbed.origin, specs, hop);
      this.routedAt = Date.now();
      if (ask) this.armRoutePark(true, climbed.since);
      await this.emitGrill();
      this.settleIfGone(climbed.origin.sessionId);
      return;
    }
    if (climbed.end === "result") {
      this.routedAsk = null;
      ask?.resolve(climbed.result);
      return;
    }
    if (climbed.end === "card" && ask) {
      this.routedAsk = null;
      await this.noteHandsPut(this.grill.queue, "card");
      void this.card.open(QUESTIONS_TOOL, ask.input as unknown as Record<string, unknown>, { requestId: ask.requestId }).then(ask.resolve);
    }
    await this.emitGrill();
  }

  /**
   * The go-ahead check passing on what it holds (AFK-10942), by `pass_on`,
   * a forward, or its stall: the batch climbs the placement's rungs again
   * past the check, to the todo's filer and then the role rung, as though
   * the check had not seen it, and whoever it reaches reads `note` with it.
   * No hop is spent and nothing is forwarded, so each still gets its look.
   * The call stays parked where it goes on to someone; a card, a hold or a
   * store resolves it as a placement's would. Returns the questions passed
   * on, none where nothing is out with the check.
   */
  async passOnFromCheck(note: PassedOn): Promise<string[]> {
    const routed = this.grill.routed;
    if (!routed?.origin.check || this.superseded) return [];
    const specs = this.routedSpecs(routed.origin);
    const questions = specs.map((q) => q.question);
    const reading = "reading" in note ? note.reading : undefined;
    this.grill = { ...this.grill, routed: null, passedOn: { questions, ...(reading ? { reading } : {}) } };
    this.routeOut = null;
    const facts: RouteFacts = {
      seat: this.spec?.route ?? NO_SEAT,
      leg: "place",
      sentBack: false,
      head: headOf(specs[0]),
      across: null,
      ownDoc: await this.namesOwnDoc(specs[0]),
      forwarderJob: await this.passedBy(specs),
    };
    const climbed = await this.climb(facts, specs, { store: () => this.grill.queue, passedOn: note });
    await this.emit("go_ahead_passed_on", {
      originSessionId: routed.origin.sessionId,
      questions,
      ...(reading ? { reading } : { stalled: true }),
      to: climbedTo(climbed),
    });
    await this.goOn(climbed, specs, climbed.end === "reached" && isHop(climbed.hop));
    return questions;
  }

  /**
   * The user reversing an answer the origin gave (AFK-178). It goes onto the
   * input as a platform message, and reaches the CLI as a user turn whatever is
   * recorded — so it carries only the user's pick and its question, nothing the
   * origin wrote. Recorded as its own event, which is what the count reads.
   */
  async overrideOriginAnswer(question: string, labels: string[], otherText?: string, by: Actor | null = null): Promise<boolean> {
    const events = await listOriginAnswerEvents(this.id);
    // Proof session's answer on a fixture board (AFK-9601) is overridden as an origin's is: its card answers carry `pressedBy`.
    const pressed = (e: (typeof events)[number]) =>
      (e.type === "question_answered" && [e.payload as { question?: string; pressedBy?: string }]) ||
      (e.type === "sitting_answered" && ((e.payload as { answers?: { question?: string; pressedBy?: string }[] }).answers ?? [])) ||
      [];
    const given = events.findLast(
      (e) =>
        (e.type === "origin_answered" && (e.payload as { question?: { question?: string } }).question?.question === question) ||
        pressed(e).some((a) => a.question === question && !!a.pressedBy),
    );
    if (!given) return false;
    const already = events.some(
      (e) =>
        e.seq > given.seq &&
        e.type === "answer_overridden" &&
        (e.payload as { question?: string }).question === question,
    );
    const answer = answerText(labels, otherText);
    if (already || !answer) return false;
    const proof = given.type !== "origin_answered";
    const { origin, originSessionId } = proof ? { origin: PROOF_SESSION_NAME, originSessionId: null } : (given.payload as { origin: string; originSessionId: string });
    const typed = labels.includes("Other") ? otherText?.trim() : undefined;
    await this.sendPlatformMessage(
      overrideMessage(
        await answererOf(given),
        question,
        labels.filter((l) => l !== "Other"),
        typed || undefined,
      ),
      { type: "answer_overridden", payload: { origin, ...(originSessionId ? { originSessionId } : {}), question, answer, ...(by ? { byPerson: by } : {}) } },
    );
    return true;
  }

  /**
   * A question card the human walked away from mid-interrupt. A permission's
   * frozen call dies with the aborted turn inside the CLI, but an
   * `ask_questions` call is blocked in *this* process — resolving it as
   * declined is what lets the handler return at all. The CLI discards the
   * result of a tool the interrupt already cancelled, so the answer goes
   * nowhere; it exists to unpark the promise and clear the slot.
   *
   * A write to the Ops policy and a production action's declaration park in this process the same way, and an interrupt turns
   * any of them down on the same terms: nothing is written.
   */
  async cancelPendingAsk() {
    // A call out with the origin parks here too, off the slot (AFK-178).
    const routed = this.routedAsk;
    if (routed) {
      this.routedAsk = null;
      routed.resolve({ behavior: "deny", message: DENY_DEFAULT, interrupt: false });
      await this.clearGrill();
    }
    // A card parked in this process is turned down (its row says which); the
    // call is let go whatever the store says (AFK-817), so a Stop or an End
    // pressed while the store is down still frees the CLI.
    const pending = this.card.pending;
    if (pending && (await this.card.end(pending.requestId, { kind: "declined" })) && pending.toolName === QUESTIONS_TOOL) {
      await this.clearGrill();
    }
  }

  /**
   * A question card the user walked away from, stored (AFK-893): the card
   * slot's store for `ask_questions`, where the call on the slot is still
   * this queue's. Null where it is not, or nothing was stored.
   */
  async storeAway(requestId: string): Promise<PermissionResult | null> {
    return this.grill.requestId === requestId ? await this.deferAsk(this.grill.queue, true) : null;
  }
}
