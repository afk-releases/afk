/* ---------- activity: the board ---------- */

import type { AmendedDocument } from "./amendments";
import { tickCount } from "./ask-ticks";
import type { AccountProvider } from "./clients";
import type { StoredCard } from "./cards";
import type { ApproverGroup, GateState, InboxGuardrail, InboxHeld, InboxKind } from "./delivery-chains";
import type { DemoCue, SlideJourney } from "./demo-deck";
import type { DocMeta } from "./documents";
import type { Actor, ReviewerRole, RoleScope, SessionJob } from "./jobs";
import type { PersonState } from "./person-state";
import type { Exploration, ExplorationPlace, ExplorationWake, JourneyVerifyRound, LaneReading, PairReading, PartReading, RestState, SessionAltitude, SessionRest, SessionStatus, SessionWake, StoredTodoMode, TodoSessionSummary } from "./sessions";
import type { ConsultationAsk, Relationship, RelationshipWrite } from "./relationships";
import type { TeamDraft, TeamProposal, TeamProposalState } from "./teams";
import type { ActivityCardState, ActivityColumn, ActivityWord, AskCheck, LandingWaitOutcome, ListedTodo, OpenActivityColumn, Todo, TodoAwait, TodoEpic, TodoFiledBySession, TodoHold, TodoNeed, TodoNeeds, TodoPlacing, VerificationOutcome, VerificationState } from "./todos";

/**
 * Which word a card in this state says, given its column, its live
 * session's status, and whether its Do resumes by itself once a slot frees
 * (`queued`, the standing's `resumes`).
 */
export function activityWord(
  state: ActivityCardState,
  column: ActivityColumn,
  liveStatus: SessionStatus | null,
  queued = false,
): ActivityWord | null {
  // Its wait over and nothing live (AFK-4932): queued, in whichever column it resumes into.
  if (queued && state === "parked") return "queued";
  // A card in Verifying says its round in the word's place, which the card
  // draws from its reading's `verify` (AFK-1747): nothing here would be true.
  if (column === "verifying" && (state === "parked" || state === "working")) return null;
  switch (state) {
    case "parked":
      return column === "blocked" || column === "landing" || column === "proving" ? "resting" : "parked";
    case "working":
      return liveStatus === "compacting" ? "compacting" : null;
    case "waiting":
    case "stalled":
    case "finished":
      return state;
    default:
      return null;
  }
}

/** What a todo off Activity waits on before anything starts it, in `standingOf`'s order (rules 3 to 5, AFK-2011). */
export type WaitingOn = "stopped" | "iced" | "scheduled" | "awaiting" | "needs";

/** Where an open todo stands: `standingOf`'s answer, naming no refs. */
export type Standing =
  | { kind: "closed" }
  /**
   * On Activity, in `column`, its card reading `card`. `resumes`: nothing
   * live, and its Do is revived by itself once a slot frees, its wait over
   * or its answers saved. `yours`: it waits on a person (Needs you).
   */
  | { kind: "activity"; column: OpenActivityColumn; card: ActivityCardState; resumes: boolean; yours: boolean }
  | { kind: "held"; hold: TodoHold; sentBack?: true }
  | { kind: "waiting"; on: WaitingOn }
  | { kind: "checking" }
  | { kind: "queued" }
  | { kind: "not_placed" };

export const TODO_AWAIT_KINDS = ["install", "colima_restart", "check", "written", "delivery", "occurrence"] as const satisfies readonly TodoAwait["kind"][];

/**
 * A row `listDueRests` returns (AFK-1921): a todo whose wait is over, and
 * whether an open need written since its card went on Activity still holds
 * its revive. The ready sweep, the board and Place's closure leave a held
 * one out; the kill switch's and a paused cell's rested lists keep it.
 */
export type DueRest = Todo & { heldByNeeds: boolean };

/* ---------------------------------------------------------------------------
 * The Inbox (AFK-685, part I3 of AFK-683's plan): everything that needs the
 * user, across every product, on one screen. Since AFK-760 (M1 of AFK-759's
 * plan) it reads like mail: one list, newest first, each row From · Subject ·
 * Time, one row per asker, unread until opened, and what was settled in the
 * last day struck through where it stood.
 * ------------------------------------------------------------------------- */

/* ---------------------------------------------------------------------------
 * A proposal (AFK-1951, P2 of AFK-1909's plan): the product manager's drawn
 * idea for an epic, kept as a record of its own rather than a deck's slide.
 * It holds its design, every version of it the user was shown with the
 * answer given on each, the conversation in its Inbox pane, and the epic it
 * led to. Its versions are its design's: version 5 is the design's version 5.
 * ------------------------------------------------------------------------- */

export const PROPOSAL_STATES = ["open", "accepted", "rejected", "withdrawn"] as const;
export type ProposalState = (typeof PROPOSAL_STATES)[number];

/** What a person answers on a proposal: Accept, Reject, or Redirect with their words. */
export const PROPOSAL_ANSWERS = ["accepted", "rejected", "redirected"] as const;
export type ProposalAnswer = (typeof PROPOSAL_ANSWERS)[number];

export interface ProposalVersion {
  /** The design's version this one shows. */
  version: number;
  /** What changed since the version before, in the product manager's points; empty on the first. */
  changed: string[];
  at: string;
  answer: ProposalAnswer | null;
  note: string | null;
  answeredAt: string | null;
  answeredBy: Actor | null;
}

/** One line of a proposal's conversation, besides the answers on its versions. */
export interface ProposalMessage {
  id: string;
  /** The version current when it was written. */
  version: number;
  /** A person's message from the box, or the product manager's reply. */
  from: "person" | "agent";
  body: string;
  at: string;
  by: Actor | null;
}

export interface Proposal {
  id: string;
  productId: string;
  title: string;
  line: string;
  points: string[];
  /** Its design; null on the architect's, which carries only its Architecture change (AFK-2434). */
  designId: string | null;
  /** Who sent it: the product manager, or the architect proposing a split or a merge (AFK-2434). */
  fromJob: ProposalSender;
  /** The figures the platform read for an architect's proposal; null on the product manager's. */
  figures: ShapeFigures | null;
  /** The newest version: the design's version it shows now, or the architect's redraft's count. */
  version: number;
  /** Oldest first. */
  versions: ProposalVersion[];
  messages: ProposalMessage[];
  state: ProposalState;
  /** Where *What to place next* put it in the order (AFK-1952), 1 the first; null where none listed it, and Accept puts it at the end. */
  placePosition: number | null;
  /** The epic its build was filed as, once accepted. */
  epicId: string | null;
  /**
   * The deck slide it was moved from, where the migration made it, or the
   * kick-off slide that shows it on the stage (AFK-1955).
   */
  slideId: string | null;
  /**
   * The trust todo of the Architecture change it carries (AFK-2432), where it
   * changes the product's shape: the architect's amendment on it is drawn in
   * the proposal's pane and accepted with it.
   */
  architectureTrustTodoId: string | null;
  createdAt: string;
  /** When the newest version, or the newest reply, arrived: the Inbox item is unread again from then. */
  updatedAt: string;
  settledAt: string | null;
  settledBy: Actor | null;
  settledNote: string | null;
}

/** Who may send a proposal (AFK-2434). */
export const PROPOSAL_SENDERS = ["product_manager", "architect"] as const;
export type ProposalSender = (typeof PROPOSAL_SENDERS)[number];

/** A step on the ladder a split climbs, cheapest first (AFK-2434): never a product of its own, which is proposed only where the intent separates. */
export const SPLIT_STEPS = ["repo", "chain", "runtime"] as const;
export type SplitStep = (typeof SPLIT_STEPS)[number];

/** The figures an architect's proposal carries (AFK-2434), as the platform read them. */
export type ShapeFigures =
  | { kind: "split"; step: SplitStep; at: string; lane: LaneReading; part: PartReading; changes: number }
  | { kind: "merge"; at: string; pair: PairReading; changes: number };

/** The Architecture change a proposal carries, as its Inbox pane draws it (AFK-2432). */
export interface ProposalArchitecture {
  /** The change's trust todo. */
  trust: { ref: string; title: string };
  /** Waiting with the proposal, written with its Accept, or settled otherwise: declined with its Reject, or closed by the architect. */
  state: "pending" | "accepted" | "settled";
  /** The Architecture as accepted before it and as it writes it, where both can be read. */
  views: { before: string; after: string } | null;
}

/**
 * A proposal rejected with no words whose why the product manager has asked
 * in its conversation, still unanswered (AFK-1951): the person is asked
 * back in the Inbox, and their answer is the Reject's words.
 */
export function proposalAsksWhy(p: Pick<Proposal, "state" | "settledNote" | "settledAt" | "messages">): boolean {
  if (p.state !== "rejected" || p.settledNote !== null || !p.settledAt) return false;
  const after = p.messages.filter((m) => m.at >= p.settledAt!);
  const asked = after.findLastIndex((m) => m.from === "agent");
  return asked !== -1 && !after.slice(asked + 1).some((m) => m.from === "person");
}

/* ---------------------------------------------------------------------------
 * What to place next (AFK-1952, P3 of AFK-1909's plan): the roadmap slide
 * and the reminder in one. The run-out sweep asks the product manager for it
 * once a product's placed order runs out within `PLACE_NEXT_WARNING_DAYS`;
 * the product manager lists the next epics in order, each ready or waiting
 * on its proposal, with the Roadmap as drawn. A person's Place in this order
 * places the ready rows and settles it; a Redirect keeps it open until the
 * product manager prepares it again.
 * ------------------------------------------------------------------------- */

/**
 * How many days ahead of the placed order's run-out the sweep asks for What
 * to place next (AFK-1952), every product alike. Chosen on 28 Oct 2026
 * against AFK-1946's projection: the one product then running a product
 * manager had an order running out in about 20.5 days at $150 a day, and an idea takes two to four redraw rounds
 * of a day or two each in the Inbox, so a week leaves room for them and the
 * filing before Dos run dry.
 */
export const PLACE_NEXT_WARNING_DAYS = 7;

/** The run-out sweep's wake (AFK-1952): its session's title names What to place next. */
export const PLACE_NEXT_LABEL = "What to place next";

export const PLACE_NEXT_STATES = ["preparing", "open", "placed", "withdrawn"] as const;
export type PlaceNextState = (typeof PLACE_NEXT_STATES)[number];

/** One row of the list: an epic ready to place, or the proposal it waits on. */
export interface PlaceNextRow {
  epicId: string | null;
  proposalId: string | null;
  /**
   * The milestone it belongs to: the Plan milestone's title as it stood when
   * the row was prepared, or the title of one of the item's `milestones` that
   * it adds. Free text on an item prepared before AFK-12526.
   */
  milestone: string;
  /** The open Plan milestone the row names, by its todo's id (AFK-12526); null or absent where it names one the item adds, or free text. */
  milestoneId?: string | null;
  /** Whether the row names a milestone the item adds, by its title (AFK-12526). */
  addsMilestone?: boolean;
  /** One sentence saying what it is. */
  line: string;
}

/**
 * A milestone What to place next adds, or changes by its ref (AFK-12526, P5
 * of AFK-12504's plan): stored on the item as the product manager prepared
 * it, and applied from there by a person's Place in this order alone.
 */
export interface PlaceNextMilestone {
  /** The Plan milestone it changes, by its todo's id and ref; both null on one it adds. */
  todoId: string | null;
  ref: string | null;
  title: string;
  /** What it delivers, for someone arriving cold: the milestone's body. */
  delivers: string;
  /** Its done-when, one criterion a line: the milestone's criteria. */
  doneWhen: string[];
  /** The journeys it brings, in a roadmap slide's shape. */
  journeys: SlideJourney[];
  /** Its place in the roadmap's order, where the product manager gave one. */
  roadmapPosition: number | null;
}

/** What Place in this order would leave out now (AFK-12526): added milestones whose title Plan holds, and new journeys whose title the product holds, each with the ref it holds. */
export interface PlaceNextHeld {
  milestones: { title: string; ref: string }[];
  journeys: { title: string; ref: string }[];
}

/** What Place in this order did beyond placing (AFK-12526), for History and the product manager. */
export interface PlaceNextApplied {
  /** Each milestone it filed (`added`) or rewrote, by ref and title. */
  milestones: { ref: string; title: string; added: boolean }[];
  /** The journeys it added and rewrote, by ref. */
  journeysAdded: string[];
  journeysRewritten: string[];
  /** What it left out, a line each: a milestone Plan already held under the title, a journey whose title the product held. */
  leftOut: string[];
  /** The Plan milestone each added one became, or the one Plan already held under its title, by todo id, keyed by the title its rows name. */
  milestoneOf: Record<string, string>;
}

export interface PlaceNextRedirect {
  note: string;
  at: string;
  /** The version it redirected. */
  version: number;
  by: Actor | null;
}

export interface PlaceNext {
  id: string;
  productId: string;
  state: PlaceNextState;
  requestedAt: string;
  /** The run-out read when it was last prepared (the sweep's, while preparing); null where the order no longer runs out. */
  runOutAt: string | null;
  perDay: number | null;
  /** How many times the product manager has prepared it: 0 while preparing. */
  version: number;
  preparedAt: string | null;
  rows: PlaceNextRow[];
  /** The milestones it adds or changes (AFK-12526); none on an item prepared before. */
  milestones: PlaceNextMilestone[];
  /** What Place in this order applied of them (AFK-12526); null until it is placed, and on one placed before. */
  applied: PlaceNextApplied | null;
  /** The roadmap as drawn, on an item prepared before AFK-12526 stopped the drawing; null on every other. */
  designId: string | null;
  designVersion: number | null;
  /** Oldest first. */
  redirects: PlaceNextRedirect[];
  /** What Place in this order placed, by epic ref, and the proposals' titles it left to take their places on Accept. */
  placed: string[];
  waiting: string[];
  /** The product manager session that first prepared it: what it adds is filed as that session's (AFK-12526). */
  creatorSessionId: string | null;
  createdAt: string;
  /** When it was last prepared: the Inbox item is unread again from then. */
  updatedAt: string;
  settledAt: string | null;
  settledBy: Actor | null;
  settledNote: string | null;
}

/** A Redirect on the version shown: the item waits on the product manager's redraw, not on you. */
export function placeNextRedrawing(p: Pick<PlaceNext, "state" | "redirects" | "version">): boolean {
  return p.state === "open" && p.redirects.at(-1)?.version === p.version;
}

/**
 * Why afk parked a Do from its rest, as its `session_ended` event's `parked`
 * says: ten minutes `stalled` or still `asking` you (AFK-892), `waiting`
 * an hour on a background task (AFK-2973), or its cell gateway having
 * `refused` its token, at once (AFK-4197).
 */
export type ParkedWhy = "stalled" | "asking" | "waiting" | "refused";

/**
 * What a park left ahead of main (AFK-7028), read once as afk parks a Do
 * and kept on its `session_ended` event: each branch under `s/<ref>/` whose
 * tip main lacks, and the documents the todo's sessions wrote since its
 * newest landing, which describe that work rather than main until it lands.
 */
export interface ParkedAhead {
  branches: { repo: string; branch: string; head: string }[];
  /** Newest version of each, newest first, at most `PARKED_AHEAD_DOCS`. */
  docs: { id: string; title: string; version: number }[];
  /** How many more documents than `docs` names. */
  moreDocs: number;
}

/**
 * How a parked Do's newest session ended, as the Inbox reads it in one
 * statement (`parkedEndsBySession`): its newest event's time, its newest
 * `session_ended`'s `parked` and `ahead`, and its newest `error` where no
 * `session_ended` came after it (AFK-6041), with that error's `lost` mark
 * and the session's newest `runner_lost` before it.
 */
export interface ParkedEnd {
  at: string;
  parked: string | null;
  ahead: ParkedAhead | null;
  error: { message: string; lost: boolean; at: string; revivedAt: string | null } | null;
}

/**
 * A parked Do whose session stopped on an error (AFK-6041): the error's
 * message, whether it was its runner or pod that went (`runner`), and, for
 * a runner, why afk didn't bring it back where the store shows it: it died
 * `again` this many seconds after its revive, or afk `gaveUp`, the revive's
 * 12 hours having passed with the error still its last word.
 */
export interface ParkedError {
  message: string;
  runner: boolean;
  again?: number;
  gaveUp?: boolean;
}

/** How many documents a park's line and its Inbox card name (AFK-7028). */
export const PARKED_AHEAD_DOCS = 8;

/** A stuck session: why it is in the Inbox, which says what its pane offers. */
export type StuckWhy =
  /** A Do parked with nothing to wake it (`columnFor`'s fourth rule). */
  | "parked"
  /** Live, and its rest verdict is `stalled`. */
  | "stalled"
  /** Live, and its turn ended asking you in words, in a turn you did not start. */
  | "asking"
  /** Live, and holding a permission card. */
  | "permission"
  /**
   * Live, and in a conversation you opened from the Inbox (AFK-790): you
   * are talking to it, so it stays put while you have it on screen.
   */
  | "talking"
  /**
   * Not live, and holding a finding it took over with no card raised and
   * nothing filed since (AFK-304): ended by hand, or by any ending nobody
   * guards, before it settled what it took.
   */
  | "holding";

/**
 * Who an item is from, read like a sender's name (AFK-760, Decided 4): a Do
 * leads with its todo's ref and trails "<product> Do"; a role leads with
 * "<product> <role>" and has no trail; an exploration leads with "<product>
 * exploration" and trails its ref. The trail is drawn in grey.
 */
export interface InboxFrom {
  lead: string;
  trail: string | null;
}

/**
 * How a settled item was settled (AFK-760, Decided 9), as its row says it:
 * `how`, then " at <clock time>" where `at` is set, then `then` as written
 * (it carries its own punctuation): "Answered by you at 13:19 (Sitting
 * limit)", "Withdrawn by its asker at 13:46: overtaken by PLAT-89".
 */
export interface InboxSettled {
  how: string;
  at: string | null;
  then: string;
  /**
   * The person who settled it (AFK-1040), said after `how` as "by Sam
   * Okafor", or "by you" to them. Absent where no person did, or on a row
   * from before people, whose `how` says "by you" itself.
   */
  by?: Actor;
}

/** What a New team item carries (AFK-14771): the proposal, and what its pane and presses read. */
export interface NewTeamOf {
  id: string;
  /** The session that proposed it, and its todo where a Do did: whose owner it is addressed to. */
  sessionId: string;
  todoId: string | null;
  /** The product the session was on, whose people may own its work; null for a client's session. */
  productId: string | null;
  /** Its client's slug, for the team's record once added. */
  clientSlug: string;
  draft: TeamDraft;
  /** The holder's role as Add a team lists it, "Admin at Acme Ltd"; null where nobody holds it, or the holder holds no role under the client now. */
  holderRole: string | null;
  /** The document the session read it in: its title, and its id only to a reader who opens it, so it is a link for them alone; `owner` stays on the server. */
  doc: { id: string | null; title: string; owner?: RoleScope } | null;
  /** The ref of the session that proposed it, which its lines name. */
  by: string;
  /** Whether a team of its name is the client's already, which locks Add the team. */
  taken: boolean;
  state: TeamProposalState;
  /** The team it made, once added. */
  teamId: string | null;
  changes: string[];
  reason: string | null;
  /** Whether the reader steers at its client, so may press it: set for each reader. */
  steers?: boolean;
}

/** How a proposed team settled, as History and its pane say it: added as proposed, added as changed, or not added with the reason. */
export function newTeamSettled(p: Pick<TeamProposal, "state" | "settledBy" | "settledAt" | "reason">): InboxSettled {
  const by = p.settledBy ?? undefined;
  const who = by ? { by } : {};
  if (p.state === "added") return { how: "Added", ...who, at: p.settledAt, then: "" };
  if (p.state === "changed") return { how: "Added as changed", ...who, at: p.settledAt, then: "" };
  if (p.state === "not_added") return { how: "Not added", ...who, at: p.settledAt, then: p.reason ? `: ${p.reason}` : "" };
  return { how: "No longer open", at: null, then: "" };
}

export interface InboxItem {
  /**
   * Stable across polls: what `?item=` names. `<kind>:<id>`, except a stored
   * question's, which is its asker's: `questions:<todoId>` for a Do, whose
   * questions are its todo's, and `questions:<sessionId>` for anyone else.
   */
  key: string;
  kind: InboxKind;
  /** The todo it is about, where it is about one. */
  ref: string | null;
  title: string;
  product: { id: string; name: string } | null;
  /**
   * The client that owns it where no product does: a client session's
   * question (AFK-8606), stuck or holding row (AFK-2031), or a held setting
   * at a client; null on every other. Its scope, and the line its pane names.
   */
  client: { id: string; name: string } | null;
  /** Who it is from: the row's first column, and a single push's title. */
  from: InboxFrom;
  /** The row's subject: a question's header, an ask's title, "Demo ready". */
  subject: string;
  /** What carries on after the subject, in grey: the question, an ask's first step. */
  snippet: string;
  /** How many questions a question item stands for: its asker's open ones. 1 for every other kind. */
  count: number;
  /**
   * When it arrived: the row's time and its place in the list. A question
   * item's is its newest open question's, so a new batch moves it to the top.
   */
  at: string;
  /** An ask's lapse (AFK-684): a chip on its row. */
  due: string | null;
  /** The open todos that wait on it — its *unblocks N* chip. */
  unblocks: TodoNeed[];
  /**
   * How many open todos wait further down the needs graph, beyond `unblocks`,
   * iced ones left out (AFK-1021): the chip's *+M*. Many of them may wait on
   * other work too. A count, since on a chain of needs the list is the whole
   * chain below for every item (AFK-1774): the pane's *Behind it* reads the
   * list from `/api/todos/<ref>/needs?behind=1` when it opens.
   */
  behind: number;
  /** Not opened since it arrived (AFK-760): bold, with a dot. */
  unread: boolean;
  /** Settled within the last day, and how (AFK-760); null while it still needs you. Only open items count. */
  settled: InboxSettled | null;
  /**
   * An ask: its row and its reading, for I2's pane. A lean item
   * (`LeanInboxItem`) carries only when it was raised, and its pane reads
   * the todo from `GET /api/todos/[id]` (AFK-2116).
   */
  ask?: TodoReadingRow & { person?: PersonState };
  /**
   * A stored question (AFK-588): the asker's first open card, which the pane
   * answers, and who is waiting on it. Absent on a settled item.
   */
  question?: StoredCard & { sessionId: string; sessionHref: string | null; todoId: string | null };
  /**
   * A pending Ops policy amendment: the edit and its trust todo's why. A lean item
   * (`LeanInboxItem`) carries only its head, and its pane reads the rest
   * from `GET /api/products/[id]/amendments/[amendmentId]` (AFK-2116).
   */
  amendment?: AmendmentDetail;
  /**
   * A notice (AFK-7227): a Security standard change afk's judge found only
   * narrows, written at once. Only ever a History row, which never needs
   * anyone; its pane reads the amendment by this id as it opens.
   */
  notice?: { id: string };
  /** A stuck session: what it last said, and where to open it. */
  stuck?: {
    why: StuckWhy;
    /** The session to revive, open or end; null where a parked Do has none on record. */
    sessionId: string | null;
    todoId: string | null;
    live: boolean;
    href: string | null;
    lastSaid: string | null;
    /** Its rest verdict's line, where one landed. */
    line: string | null;
    /** For `parked`: why afk parked it from its rest, where afk did (AFK-2973). */
    parkedBy?: ParkedWhy;
    /** For `parked`: what that park left ahead of main, where it left anything (AFK-7028). */
    ahead?: ParkedAhead;
    /** For `parked`: the error its newest session stopped on, where it stopped on one (AFK-6041). */
    stopped?: ParkedError;
    /** A Do's: whether its todo has a place in the order, which End it's hint says (AFK-5675). Absent from a release before. */
    placed?: boolean;
    /** For `holding`: the todo whose Do it took the finding from, and the finding as asked. */
    finding?: { todo: string | null; text: string };
  };
  /** A ready demo (`demoCue`). */
  demo?: DemoCue;
  /**
   * A by-eye check the UX manager put to the Inbox (AFK-1953): only what its
   * row needs. Its pane reads the rest (`GET /api/by-eye/<id>`, a
   * `ByEyeItem`) as it opens, so every Inbox read pays nothing more for it.
   * `setUp` is where the UX manager's set-up stands (AFK-11897), absent on a
   * check whose steps set it up or nobody asked to set up.
   */
  byEye?: { id: string; environment: string; setUp?: ByEyeSetUpState };
  /**
   * A proposal (AFK-1951): what its row draws. The pane reads the rest —
   * versions, conversation, boards — from the proposal's own route.
   */
  proposal?: { id: string; version: number; versions: number; designId: string | null; state: ProposalState; fromJob?: ProposalSender };
  /**
   * A team's item (AFK-14296): one a team with an open request, its
   * client's own, addressed to its holder or, with none, to the client's
   * Admins. `places` are the client's products whose list holds one of its
   * open requests or whose open work needs one, where it lists too;
   * `under` every product of its client, whose readers read the team
   * (Laurence's answer 6). Its row's figures, and what its newest arrival
   * was, which a push says. The pane reads the brief from
   * `GET /api/teams/<id>/brief` as it opens.
   */
  team?: {
    id: string;
    holder: Actor | null;
    places: string[];
    under: string[];
    requests: number;
    /** The open Asks naming the team (AFK-14303), counted apart from its requests. */
    asks: number;
    waiting: number;
    oldestAt: string;
    lastMet: { at: string; title: string | null } | null;
    /** "a new request", or the newest stall line's words. */
    news: string;
  };
  /**
   * A team a session proposed (AFK-14771): one item per proposed team, its
   * client's own, addressed to the asking session's owner where they steer
   * there and otherwise to its Admins. Its pane draws all of it, so it reads
   * nothing more as it opens.
   */
  newTeam?: NewTeamOf;
  /** What to place next (AFK-1952): what its row draws. The pane reads its list from its own route. */
  placeNext?: { id: string; version: number; rows: number; runOutAt: string | null; state: PlaceNextState };
  /**
   * A changed journey to accept (AFK-1862): one item per journey, keyed by it
   * and dated by its newest recording, so each recording refreshes it in place.
   * The pane reads the rest from the journey's own route. A todo's recording
   * before it lands (AFK-5505) is an item of its own, keyed by the journey
   * and the todo, naming the todo in `todoRef`; its pane reads that recording.
   */
  journey?: { id: string; ref: string; recording: string; durationMs: number | null; todoRef?: string };
  /**
   * A todo's still to accept (AFK-1866): one item per still, keyed by it and
   * dated by when it was taken. The pane reads the rest from the still's own
   * route.
   */
  still?: { id: string; todoRef: string; line: string | null };
  /**
   * A Do's ask to let a failed recording or still through its todo's Accepts
   * (AFK-5870): one item per ask, keyed by it and dated by when the Do
   * asked. The pane reads the rest from the ask's own route.
   */
  letThrough?: { id: string; kind: "journey" | "still"; todoRef: string };
  /**
   * A platform alert (AFK-792): afk itself telling you something about the
   * machine it runs on, such as Colima's VM disk filling. `id` names which,
   * and `body` is its pane, a paragraph each. It leaves once the cause does.
   */
  alert?: { id: string; body: string[] };
  /**
   * A subscription out of usage (AFK-1230): one item per account while its
   * stamp's reset is ahead, and the sessions waiting on it, each resuming
   * at the reset. Its one press opens Settings › Claude accounts.
   */
  limit?: InboxLimit;
  /**
   * A subscription whose holder afk asks to use a Claude reset (AFK-10638):
   * now, while it is used up and the meter guard counting no resets would
   * hold, or today, the last day the reset can be used. Its one press opens
   * Settings › Model accounts.
   */
  reset?: InboxReset;
  /**
   * An account whose credential can't be read or was refused (AFK-1983):
   * one item per account while its stamp stands, holding its clients' work.
   * It is an `alert`, with `alert.body` saying it in words, so a tab on the
   * release before draws it as one; this release draws its own pane from
   * here, with its one press to Settings › Claude accounts.
   */
  credential?: InboxCredential;
  /**
   * The session a question's or a stuck item's pane is (AFK-763, Decided 6):
   * the asker, open or settled, with its title as the pane heads it — a Do's
   * todo's, anyone else's own. Absent where there is none on record.
   */
  session?: { id: string; title: string; href: string | null };
  /**
   * Who it waits on (AFK-1040): its work's owner, everyone who steers at its
   * scope while it is unowned, the scope's Admins, or an approver group, and
   * the people that reaches. Absent on a History row.
   */
  to?: InboxTo;
  /**
   * The tab a tab on the release before AFK-13843 lists it under (2.5): `you`
   * for an item in `place`'s Yours, `groups` for one in Unclaimed or Others'.
   * Set per reader on a hub; absent on a Mac.
   */
  tab?: "you" | "groups";
  /**
   * Which of the reader's tabs it is in (AFK-13843): `yours` where it is
   * assigned to them, theirs to own, or theirs alone; `unclaimed` where they
   * are one of several it waits on and nobody is assigned; `others` where it
   * waits on someone else. Set per reader on a hub; absent on a Mac, whose
   * one person has everything in Yours.
   */
  place?: InboxPlace;
  /** In Others' at a scope the reader reads but not addressed to them (AFK-13843): its pane is read-only to them. */
  onlyReads?: true;
  /** Why it is in that tab, naming who it waits on: "Waiting on you · you own AFK-12", "Waiting on Policy approvers: you, Jo Bell". */
  why?: string;
  /** A held setting waiting for a Guardrail approver other than its asker (AFK-1041). */
  held?: InboxHeld;
  /** A held guardrail change nothing can judge while its product's Security lead is off (AFK-2863). */
  guardrail?: InboxGuardrail;
  /**
   * An approval card's gate (AFK-1041): its group's approvals so far and
   * everyone who may approve, on a delivery, amendment or policy card.
   */
  gate?: GateState;
}

/**
 * A by-eye check (AFK-1953): one thing on the UX manager's list of what is
 * not yet verified by eye, put to the Inbox once its change has reached the
 * environment the check looks at. `item` is the UX manager's own name for
 * the list item, and at most one check waits per item. A settled one stays
 * as the record of what that answer found.
 */
export interface ByEyeCheck {
  id: string;
  productId: string;
  item: string;
  /** The row's subject: what the check is about. */
  title: string;
  /** What the person answers by eye. */
  question: string;
  /** What to bring: a device, a place, a light. */
  bring: string[];
  /** What to do, in order, once it is set up. */
  steps: string[];
  /** A picture of what you should see: an `asset:<id>` the UX manager stored. */
  picture: string | null;
  /** The todo that owns the surface, by ref, where one does. */
  surfaceRef: string | null;
  /** Where the change came from, as the pane's second line says it: "FIX-12 landed the confirm on 13 Oct". */
  line: string | null;
  /** The environment it looks at: `integration`, or the delivery target the product names (`by_eye`). */
  environment: string;
  /** How it is set up (AFK-11897): by its own first step, or by the UX manager on *Set it up*. */
  setUp: ByEyeSetUp;
  /** When a person last pressed *Set it up*, and when the UX manager last said it was set up, with its line. */
  setUpAskedAt: string | null;
  setUpAt: string | null;
  setUpNote: string | null;
  outcome: ByEyeOutcome | null;
  /** A Redirect's words, or why the UX manager withdrew it. */
  note: string | null;
  settledAt: string | null;
  settledBy: Actor | null;
  sessionId: string | null;
  createdAt: string;
}

export type ByEyeOutcome = "accepted" | "redirected" | "withdrawn";

/** How a device check is set up (AFK-11897): `steps`, its own first step, or `ux_manager`, the press that wakes it. */
export type ByEyeSetUp = "steps" | "ux_manager";
export const BY_EYE_SET_UPS = ["steps", "ux_manager"] as const satisfies readonly ByEyeSetUp[];

/**
 * Where the UX manager's set-up of a device check stands (AFK-11897):
 * being set up since the press, ready since its stamp, or not set up since
 * the turn on the press ended without one, or the bound passed.
 */
export type ByEyeSetUpState = { state: "being_set_up" | "ready" | "not_set_up"; at: string };

/** A by-eye check as its Inbox item carries it (AFK-1953). */
export interface ByEyeItem {
  check: ByEyeCheck;
  /** When the check's environment last received something, where afk knows: past `setUpAt`, it was redeployed since. */
  reachedAt: string | null;
  /** Earlier settled checks of the same item, newest first: the pane's *Before*. */
  before: Pick<ByEyeCheck, "id" | "outcome" | "note" | "settledAt" | "surfaceRef">[];
  /** The address the check's environment answers at, as its delivery target records it; null where none is recorded. */
  environmentUrl: string | null;
}

/** An account at its usage limit, as its Inbox item carries it (AFK-1230). */
export interface InboxLimit {
  accountId: string;
  accountName: string;
  /** When its window resets: the line leaves then, and its sessions resume. */
  until: string;
  /** Its window is a Kiro seat's month of credits (AFK-6742). */
  credits?: true;
  /** Why it holds, where that isn't its window or credits (AFK-7095): a Kiro seat whose organization locks afk's briefing. */
  reason?: string;
  /** The sessions its window paused: a Do by its todo's ref and title, anything else by its own. */
  sessions: { id: string; ref: string | null; title: string; href: string | null }[];
}

/** A subscription's Claude reset to use, as its Inbox item carries it (AFK-10638, `reset-asks.ts`). */
export interface InboxReset {
  accountId: string;
  accountName: string;
  /** Who can sign in to claude.ai as it (AFK-1053), who alone hears; null where nobody holds it, and the Admins hear. */
  holder: Actor | null;
  /** `now`: its week is used up and the guard counting no resets would hold; `today`: the last day it can be used. */
  when: "now" | "today";
  /** When its own week resets, where a reading says. */
  weekResetsAt: string | null;
  /** Its week used now, whole points rounded down. */
  percent: number;
  /** How many it holds, and the last day they can be used (`YYYY-MM-DD`). */
  held: number;
  until: string | null;
  /** Use now: whether the guard holds even counting resets, so new work waits rather than starting on the bet. */
  holds: boolean;
  /** The work the guard holds even counting resets, each todo by its ref and title; empty where none is read waiting. */
  waiting: { ref: string; title: string; href: string }[];
}

/** An account whose own credential holds its work, as its Inbox item carries it (AFK-1983). */
/** The credential item's four whys (AFK-1983, AFK-8032), one for each credential stop (`credentialStop`). */
export type CredentialWhy = "unreadable" | "refused" | "signedOut" | "renewal";

export interface InboxCredential {
  accountId: string;
  accountName: string;
  provider: AccountProvider;
  /**
   * Why: a start couldn't read it, or its provider refused it; or since
   * AFK-8032 Identity Center ended its sign-in, or the renewal couldn't renew it.
   */
  why: CredentialWhy;
  /** *key*, *token* or *sign-in*, as the account holds it (AFK-8032). Absent from a tab on the release before. */
  noun?: string;
  /** Whether the account runs on a sign-in (AFK-8032). */
  signIn?: boolean;
  /** Who holds the account, where someone does: an ended sign-in waits on them (AFK-8032). */
  holder?: Actor | null;
  /**
   * What the failed start said, for an unreadable one: which file or path, and why; what Identity Center answered, for
   * a renewal's defect. Null otherwise.
   */
  detail: string | null;
  /** How many placed todos wait on it, across the products its clients run. */
  waiting: number;
}

/** Who an Inbox item is addressed to (AFK-1040), as `inbox-address.ts` works it out. */
export interface InboxTo {
  kind: "owner" | "steer" | "admins" | "group" | "holder" | "named";
  /** The account its holder alone can mend (AFK-8032), where it is addressed to one. */
  account?: string;
  /** The owner, where it is addressed to one, or to a named person on work someone owns. */
  owner: Actor | null;
  /** The person a stored question names (AFK-13842), where it is addressed to them. */
  to?: Actor;
  /** The approver group, where it is addressed to one. */
  group: ApproverGroup | null;
  /** The scope's name: a product's, a client's, or All clients. */
  scope: string;
  /** Unowned work, which the first to answer takes. */
  unowned: boolean;
  /** The people it reaches, by id. */
  people: string[];
  /**
   * Addressed to a group nobody at its scope holds (AFK-2912): `people` are
   * then the scope's Admins, who see it and can add a member on People, but
   * may not answer it until they hold the group themselves.
   */
  unheld?: boolean;
  /**
   * Addressed to an owner who holds no role at its scope (AFK-2031): `people`
   * are then the scope's Admins, who see it and can give it another owner.
   */
  ownerAway?: boolean;
  /**
   * Whom an approval or an ask is assigned to, and by whom (AFK-13841): it
   * waits in their own tab and pushed them, while anyone in `people` can
   * still press it. Absent where nobody assigned it.
   */
  assigned?: { person: Actor; by: Actor | null; at: string };
  /** The people in `people` by name, in its order (AFK-13843): who each row says it waits on. Absent from a server on the release before. */
  who?: Actor[];
  /**
   * Those of `people` it reaches as a Guest at its client (AFK-14304), whom
   * no role there lets read it: the team's holder or one of its people, the
   * Ask's assignee, the person a question names. Absent where none.
   */
  guests?: string[];
  /** On a team's item, those of `guests` who are its people rather than its holder (AFK-14304): each reads it in Yours, as one of its people. */
  members?: string[];
  /** The client a Guest reaches it at (AFK-14304), where `guests` names anyone: their Inbox lists it there, since no product of it is theirs. */
  guestClient?: string;
  /**
   * On an Ask blocked on one of our people (AFK-14300): that person, also in
   * `people` though it doesn't wait on them, who reads it in Yours, and the
   * name of whoever set the block.
   */
  blockedOn?: { id: string; by: string };
  /**
   * Who of `who` has opened it since it arrived (AFK-13843), on a shared item
   * nobody is assigned: its row's "seen by". Set per reader's read; absent
   * where it waits on one person, or is assigned.
   */
  seenBy?: Actor[];
}

/** The reader's three open tabs (AFK-13843). */
export type InboxPlace = "yours" | "unclaimed" | "others";

/**
 * The key an approval or an ask is assigned under (AFK-13841), from how it
 * is addressed, which its pane's Assign… sends; null on any other item,
 * whose Assign… changes its work's owner, or none. A stored card's key is
 * the card's own, so the next card its asker sends starts unassigned. The
 * server and the pane read it alike, so the Inbox sends nothing more.
 */
export function assignKeyOf(item: Pick<InboxItemBase, "kind" | "key" | "question">, addressed: InboxTo["kind"] | undefined): string | null {
  if (addressed === "group") return groupAssignKey(item);
  return addressed && ASSIGNED_WHEN[item.kind]?.has(addressed) ? item.key : null;
}

/** An approval's assign key: its own, or a stored card's question's. */
function groupAssignKey(item: Pick<InboxItemBase, "kind" | "key" | "question">): string | null {
  if (item.kind !== "question") return item.key;
  return item.question ? `card:${item.question.id}` : null;
}

/**
 * The kinds an assign only marks under their Inbox key (AFK-13843), beside
 * an approval and an ask: none of them has an owner to change. A question
 * and a stuck session change their work's owner instead.
 */
export const MARKED_KINDS: ReadonlySet<InboxKind> = new Set<InboxKind>(["demo", "by_eye", "alert", "guardrail", "limit", "reset", "proposal", "place_next", "journey", "still", "let_through", "new_team"]);

/**
 * How each kind assigned under its own key must be addressed for an assign
 * to mark it (AFK-13841, AFK-13843): an ask to the Admins, and a kind only
 * marked to them or to anyone who steers; one only its account's holder
 * can do, never.
 */
const ASSIGNED_WHEN: Partial<Record<InboxKind, ReadonlySet<InboxTo["kind"]>>> = {
  ask: new Set(["admins"]),
  ...Object.fromEntries([...MARKED_KINDS].map((k) => [k, new Set<InboxTo["kind"]>(["steer", "admins"])])),
};

/** Whose an approval or an ask is, where someone assigned it (AFK-13841), as the store keeps it. */
export interface InboxAssignment {
  /** The item's assign key (`assignOf` in `inbox-address.ts`). */
  key: string;
  person: Actor;
  /** Who assigned it, where a person did. */
  by: Actor | null;
  at: string;
}

export interface InboxPayload {
  /** One list, newest first: what needs you, and what was settled in the last day where it stood. */
  items: InboxItem[];
  /**
   * The notices nobody has opened yet (AFK-7227), by key and product: what
   * History's "N new" counts. Never items, so nothing that counts what needs
   * you counts them, and nothing pushes them. Absent from a release before.
   */
  notices?: { key: string; productId: string }[];
}

/** What every Inbox item carries, whole or lean: all but an ask's todo and an amendment's edit. */
export type InboxItemBase = Omit<InboxItem, "ask" | "amendment">;

/** What an amendment's Inbox row, pane head and Accept need: which it is, and whose document it edits. */
export interface AmendmentHead {
  id: string;
  /** Whose signed document it edits (AFK-1004): the ops manager's Ops policy, the security lead's Security standard, the tech lead's Quality register (AFK-2051), or the Delivery lead's Balance standard (AFK-2421). */
  document: AmendedDocument;
  /** A first draft, which creates its document (AFK-3547); absent on a change. */
  creates?: true;
  /** A rewrite, which replaces its document whole (AFK-6983); absent on an edit and a first draft. */
  rewrite?: true;
  /** It edits an unmanaged product's Working agreement (AFK-2654), the ops manager's document there; absent elsewhere. */
  agreement?: true;
  /**
   * Every amendment answered with it, itself first, in filing order, where
   * it is answered with others (AFK-13045): what one Accept writes, and the
   * ids that Accept is held to. Absent on an amendment answered alone.
   */
  set?: { id: string; document: AmendedDocument }[];
  /** It, or its set, names no earlier decision (AFK-13045): the New decision chip. Absent where one is named. */
  newDecision?: true;
}

/**
 * The earlier decision an amendment carries, as its pane links it
 * (AFK-13045): a plan by its title, or a person's answer by their first name
 * and the question's header.
 */
export type AmendmentDecisionView =
  | { kind: "plan"; title: string; href: string; scope: RoleScope | null }
  | { kind: "answer"; by: string; header: string; href: string | null; scope: RoleScope | null }
  /** One at a scope the reader can't see (AFK-13045): which kind it is and where it sits, with no title, name, header or link. */
  | { kind: "plan" | "answer"; hidden: "product" | "client" };

/**
 * A Working agreement's amendment or first draft as its card draws it
 * (board 2 of AFK-2418's design): the terms in words, one row per field, as
 * Accept would leave them and, on a change, as they stand; the sections
 * beneath; and the first line of its why, which says what it was drafted
 * from.
 */
export interface AgreementCard {
  /** "Drafted from …": the why's first line, where it opens so. */
  read: string | null;
  terms: { label: string; words: string }[];
  /** The terms as accepted, on a change; absent on a first draft. */
  before?: { label: string; words: string }[];
  sections: { heading: string; body: string }[];
  /** What Accept does, in words, as the card's last line says it. */
  accept: string;
}

/**
 * A pending amendment as its pane draws it: the edit and its trust todo's why.
 */
export interface AmendmentDetail extends AmendmentHead {
  oldString: string;
  newString: string;
  replaceAll: boolean;
  /**
   * A rewrite's versions (AFK-6983): the document, the accepted version it
   * replaces, and the version its Accept wrote, null until then. Absent on
   * an edit and a first draft.
   */
  rewrites?: { docId: string; version: number; wrote: number | null };
  why: string;
  /** The held changes waiting on a Security standard widening (AFK-2863) or its first draft (AFK-5356): each todo's ref and the change in words. */
  held: { ref: string; change: string }[];
  /** An Architecture change's document whole, as accepted and as Accept would write it (AFK-2427), so the card draws each view before and after; absent where it no longer applies. */
  views?: { before: string; after: string };
  /** Why a waiting Architecture change no longer applies to the Architecture as it stands (AFK-10265), so its views can't be drawn; absent where they can. */
  stale?: string;
  /**
   * An Architecture change's relationship writes (AFK-2428), each end by
   * name, with the record as it stands where one does, and whether the
   * provider has an architect to record it; absent on every other document.
   */
  relationships?: {
    write: RelationshipWrite;
    provider: string;
    consumer: string;
    current: Relationship | null;
    providerHasArchitect: boolean;
  }[];
  /** Who was asked about its relationships before it reached the user (AFK-2429), each role's answer, in the order asked (the pane puts an objection first); absent where none was. */
  consulted?: ConsultationAsk[];
  /** A Working agreement's terms in words (AFK-2654), on the pane's own read; absent on every other document. */
  agreementCard?: AgreementCard;
  /** A notice's record (AFK-7227), on the pane's own read; absent on every other amendment. */
  notice?: NoticeDetail;
  /** Its trust todo's ref and title (AFK-13045), on the pane's own read: what a set's member is drawn under. */
  trust?: { ref: string; title: string };
  /** The earlier decision it, or its set, carries (AFK-13045), on the pane's own read; null where none is named, and absent where it couldn't be read. */
  decision?: AmendmentDecisionView | null;
  /** Each member of its set, itself included, in filing order (AFK-13045), on the pane's own read; absent where it is answered alone. */
  members?: AmendmentDetail[];
  /**
   * The tool declaration it licenses (AFK-13479), on the pane's own read:
   * its name and its lines as set_tool's own Question draws them, or the
   * spec as written where this server can't read it yet. Absent where it
   * carries none.
   */
  tool?: { name: string; lines: string[] };
}

/** A notice as its pane draws it (AFK-7227): when it was written, the judge's line, and whether Undo still stands. */
export interface NoticeDetail {
  at: string;
  judged: string;
  /** `available` while the standard holds its lines as it wrote them, once; `gone` once they changed again; `undone` once a person undid it. */
  undo: "available" | "gone" | "undone";
  /** Who may Undo it (AFK-7550): everyone who may vote on its Policy approvers gate, as the gate reads them now. */
  approvers: { id: string; name: string }[];
  /** The person's Undo, where one was given. */
  undone?: { at: string; by: Actor | null };
}

/**
 * An Inbox item as `GET /api/inbox?items=lean` sends it (AFK-2116): what its
 * row and pane head draw. An amendment keeps its head and an ask when it was
 * raised; each pane reads the rest as it opens. A tab on the release before
 * asks without `items=lean` and reads every field (Verification standard 2.5).
 */
export interface LeanInboxItem extends InboxItemBase {
  /**
   * `clickOp` where the ask carries one (AFK-10219), so its row wears the
   * click op's glyph and word; `ticked` once a step of the open ask is
   * ticked (AFK-10866), the row's *N of M done*; `person`, where its
   * person stands on it once one is set (AFK-14300). Each absent from a
   * release before.
   */
  ask?: { raisedAt: string | null; clickOp?: true; ticked?: { done: number; of: number }; person?: PersonState };
  amendment?: AmendmentHead;
}

export interface LeanInboxPayload {
  items: LeanInboxItem[];
  notices?: InboxPayload["notices"];
}

/**
 * Whose an item is, as a reader's sight is read against it: its product's,
 * a client session's question's client's (AFK-8606), or nobody's, which
 * only All clients sees. The live Inbox and History cut by it alike.
 */
export function ownerScopeOf(item: { product?: { id: string } | null; client?: { id: string } | null }): RoleScope | null {
  return ownerOfIds(item.product?.id ?? null, item.client?.id ?? null);
}

/** `ownerScopeOf` from the ids alone, as the chrome's summary keeps them (AFK-2031). */
export function ownerOfIds(productId: string | null | undefined, clientId: string | null | undefined): RoleScope | null {
  if (productId) return { kind: "product", id: productId };
  return clientId ? { kind: "client", id: clientId } : null;
}

/** An open ask's count of ticked steps, where any is ticked (AFK-10866): its Inbox row's chip. */
function tickedOf(todo: ListedTodo): { ticked?: { done: number; of: number } } {
  if (todo.state !== "open") return {};
  const ticked = tickCount(todo);
  return ticked.done > 0 ? { ticked } : {};
}

/** An item as the lean Inbox sends it: an ask's todo and an amendment's edit left off. */
export function leanInboxItem<T extends Pick<InboxItem, "ask" | "amendment">>(item: T): Omit<T, "ask" | "amendment"> & Pick<LeanInboxItem, "ask" | "amendment"> {
  const { ask, amendment, ...rest } = item;
  return {
    ...rest,
    ...(ask ? { ask: { raisedAt: ask.todo.askRaisedAt, ...(ask.todo.clickOp ? { clickOp: true as const } : {}), ...tickedOf(ask.todo), ...(ask.person ? { person: ask.person } : {}) } } : {}),
    ...(amendment ? { amendment: amendmentHead(amendment) } : {}),
  };
}

/** An amendment's head, as the lean Inbox sends it: which it is, its kind's marks, its set and whether it is a new decision (AFK-13045). */
function amendmentHead(a: AmendmentDetail): AmendmentHead {
  return {
    id: a.id,
    document: a.document,
    ...(a.creates ? { creates: true as const } : {}),
    ...(a.rewrite ? { rewrite: true as const } : {}),
    ...(a.agreement ? { agreement: true as const } : {}),
    ...(a.set ? { set: a.set } : {}),
    ...(a.newDecision ? { newDecision: true as const } : {}),
  };
}

/**
 * How long an item that left the Inbox stays listed, settled (AFK-760,
 * Decided 9): a day, as long as its push record is kept.
 */
export const INBOX_SETTLED_MS = 24 * 60 * 60_000;

/**
 * An Inbox item back within this long of leaving is the one that left
 * (AFK-686): a live session's status blinking. It keeps its record, its
 * place in time (AFK-791) and its push.
 */
export const INBOX_RETURN_MS = 10 * 60_000;

/**
 * How soon a redraft, or a question asked again, must follow what it
 * replaces to stand in its Inbox item rather than arrive as another
 * (AFK-13479).
 */
export const INBOX_REPLACE_MS = 60_000;

/**
 * How long an item must stay stuck, without a break, before it is listed or
 * pushed (AFK-791, Decided 19). A session the user is not talking to reads
 * as asking from the end of its turn until its rest verdict lands, 10 to 45
 * seconds later (`rest-verdict.ts`); a Do reads so between its last word and
 * closing its todo, and a role until the platform ends it. Two minutes is
 * over twice the verdict's worst case; the real board's `inbox_pushes` was
 * out of a session's reach to size it from (AFK-791).
 */
export const INBOX_STUCK_COOL_MS = 2 * 60_000;

/** One list, newest first, ties by key (AFK-760, Decided 2): the server's order, kept by an item the page holds (AFK-790). */
export function newestFirstItems<T extends Pick<InboxItem, "at" | "key">>(items: T[]): T[] {
  return [...items].sort((a, b) => b.at.localeCompare(a.at) || a.key.localeCompare(b.key));
}

/** What still needs you: every item but the settled. What the counts and the push read. */
export function openInboxItems<T extends Pick<InboxItem, "settled">>(inbox: { items: T[] }): T[] {
  return inbox.items.filter((item) => item.settled === null);
}

/**
 * Whether an open item waits on someone else just now (AFK-11897): a device
 * check the UX manager is setting up. It stays listed, under *Being set up*,
 * and no count or push takes it.
 */
export function beingSetUp(item: { byEye?: { setUp?: ByEyeSetUpState } }): boolean {
  return item.byEye?.setUp?.state === "being_set_up";
}

/** The open items waiting on the reader: what every count and the push read (AFK-11897). */
export function countedInboxItems<T extends Pick<InboxItem, "settled"> & { byEye?: { setUp?: ByEyeSetUpState } }>(inbox: { items: T[] }): T[] {
  return openInboxItems(inbox).filter((item) => !beingSetUp(item));
}

/**
 * Why a stuck item is stuck, as one string its push record keeps
 * (AFK-3127): its word and what it is stuck on — the held loose end, or
 * else the moment its source says it got stuck, which is one park, one
 * turn's end or one stall. An item back under its key for the same cause
 * is the stay it left, not a new arrival: a session that wakes and ends
 * again holding the same loose end is one stay, and pushes once.
 */
export function stuckCause(item: Pick<InboxItem, "at" | "stuck">): string | undefined {
  const stuck = item.stuck;
  if (!stuck) return undefined;
  if (stuck.why === "holding" && stuck.finding) return `holding:${stuck.finding.todo ?? ""}:${stuck.finding.text}`;
  return `${stuck.why}:${item.at}`;
}

/** What `explorationWakes` reads of one session: its newest wake or person's turn, its newest routed wake, and its newest rest's seq. */
export interface ExplorationWakeRead {
  latest: (SessionWake & { seq: number }) | null;
  routed: SessionWake | null;
  restSeq: number;
}

/**
 * What a row on Explorations shows of an exploration's events, as
 * `exploration_latest` keeps it (AFK-8839): its newest event's moment, its
 * wakes and its first prompt, each null where it has none.
 */
export interface ExplorationLatest {
  lastEventAt: string | null;
  prompt: string | null;
  wakes: ExplorationWakeRead;
}

/** The events `explorationWakeOf` reads: a person's turn ends a wake, so `user_input` is read beside them. */
export const WAKE_EVENTS = [
  "user_input",
  "questions_routed",
  "work_review",
  "turn_woken",
  "peer_message_revived",
  "peer_message_relayed",
] as const;

/** The ref in a peer's name, as afk names sessions: `afk/do/AFK-1173` → `AFK-1173`. */
function refInName(name: string): string | null {
  return /\b[A-Z][A-Z0-9]*-\d+\b/.exec(name)?.[0] ?? null;
}

/**
 * The wake one event records, or null for one that is no wake: a person's
 * turn, a background task's, a session waking itself.
 */
export function explorationWakeOf(type: string, payload: Record<string, unknown> | null, at: string): ExplorationWake | null {
  const p = payload ?? {};
  const text = (v: unknown) => (typeof v === "string" && v ? v : null);
  switch (type) {
    case "questions_routed":
      return { kind: p.looseEnd === true ? "loose_end" : "question", ref: text(p.todo), at };
    case "work_review":
      return { kind: "review", ref: text(p.delivered), at };
    case "turn_woken":
    case "peer_message_revived":
    case "peer_message_relayed": {
      const from = text(p.from);
      return from ? { kind: "message", ref: refInName(from), from, at } : null;
    }
    default:
      return null;
  }
}

/** The line under a woken row's title while its wake runs (AFK-1593). */
export function wakeLine(wake: ExplorationWake): string {
  const who = wake.ref ?? wake.from ?? "a Do";
  switch (wake.kind) {
    case "question":
      return `Answering a question from ${who}`;
    case "loose_end":
      return `Weighing a loose end from ${who}`;
    case "review":
      return wake.ref ? `${wake.ref} delivered: reviewing what it filed` : "Every todo it filed is done: reviewing them";
    case "message":
      return `Reading a message from ${who}`;
  }
}

/** Details' *Woken by*, before its time (AFK-1593): who, in a few words. */
export function wokenByWords(wake: ExplorationWake): string {
  if (wake.kind === "review") return wake.ref ? `${wake.ref} delivered` : "Todos done";
  return wake.ref ? `${wake.ref}'s Do` : "A Do";
}

/**
 * What the where-picker and the filter that mirrors it are drawn from
 * (AFK-323): every active product, grouped under the client that owns it.
 *
 * Nothing here is per-use: a product's `meta` is a word the caller chooses,
 * and a caller that wants none sends none.
 */
export interface WhereClient {
  id: string;
  name: string;
  products: WhereProduct[];
}

export interface WhereProduct {
  id: string;
  name: string;
  /** A word at the row's far end — an open count, say. Absent draws nothing. */
  meta?: string;
}

/** GET /api/explorations — the global screen's one poll (AFK-323). */
export interface ExplorationsPayload {
  /**
   * Every exploration in Open at the places the filter names, and the latest
   * page of Delivering and of Done there (AFK-724, AFK-1591), newest first by
   * birth, with the one `?session=` names.
   */
  sessions: Exploration[];
  /** Where one can be started: the picker's rows and the filter's. */
  places: WhereClient[];
  /** The token for each paged list's page before this one, or null where there is none. */
  more: Record<Exclude<ExplorationPlace, "open">, string | null>;
  /**
   * How many explorations each list holds at each place the filter names,
   * keyed `altitude:id` (AFK-724, AFK-1591): the chips and the header sum
   * them, and a person on a hub is sent only the places they read.
   */
  counts: Record<string, Record<ExplorationPlace, number>>;
  /**
   * Under a search (`?q=`, AFK-1594), how many of each list match, keyed as
   * `counts` is; null with no search. The chips count these, the header
   * `counts`.
   */
  found?: Record<string, Record<ExplorationPlace, number>> | null;
  /** Under a search, the Open rows sent that it does not match: Open comes whole. */
  unmatched?: string[];
}

/**
 * A browser that asked to be told when a session needs a human — one row per
 * installed app, keyed by the push service endpoint the browser handed us.
 * The keys are the browser's half of the RFC 8291 payload encryption.
 */
/**
 * The store's record of one Inbox item's push (AFK-686), for its current
 * appearance: when it arrived, whether it was pushed (and under which
 * notification tag) or seen, and when it left the Inbox.
 */
/**
 * One stay an item made in Needs you (AFK-790): from when it arrived to when
 * it left, with the row History shows written onto it as it left. An item
 * that needed you three separate times has three. `row` is the item as it
 * stood when it arrived, until it leaves.
 */
export interface InboxStay {
  id: string;
  key: string;
  arrivedAt: string;
  goneAt: string | null;
  row: InboxStayRow | null;
}

/**
 * What a History row shows, kept on its stay: the item's words, its session, and how it settled.
 * `toPeople` is a held setting's addressees, by person id (AFK-2032): kept for History's cut
 * alone, and never sent.
 */
export type InboxStayRow = Pick<InboxItem, "kind" | "ref" | "title" | "product" | "from" | "subject" | "snippet" | "count" | "settled" | "session"> & {
  /** Its client where a client owns it and no product does (AFK-8606, AFK-2031); absent on a row with neither, and on one from before. */
  client?: InboxItem["client"];
  toPeople?: string[];
  /** A team's item's places and its client's products (AFK-14296), which History lists and cuts its row by, as the live Inbox does. */
  places?: string[];
  under?: string[];
  /** Who it reached as a Guest at its client (AFK-14304), and the client they reached it at, kept for History's cut alone, and never sent. */
  guests?: string[];
  guestClient?: string;
};

export interface InboxPush {
  /** The item's Inbox key, `<kind>:<id>`. */
  key: string;
  /** What makes a later item under the same key a new one: a demo's preparation. */
  appearance: string | null;
  arrivedAt: string;
  pushedAt: string | null;
  seenAt: string | null;
  /** When the user last opened it in the Inbox (AFK-760): unread while this is null or older than the item's `at`. */
  openedAt: string | null;
  /** The notification it went out under: its own, or a coalesced push's. */
  tag: string | null;
  goneAt: string | null;
  /** When its notification was closed on every device that can be told. */
  clearedAt: string | null;
}

export interface PushDevice {
  endpoint: string;
  p256dh: string;
  auth: string;
  /** The subscribing browser's user agent — the only clue to which device. */
  label: string;
  createdAt: string;
  /**
   * The person who turned pushes on in it (AFK-1040), so a push reaches only
   * its addressees; null for a device from before, the Mac's one person's.
   */
  personId: string | null;
}

/** What a push was for (AFK-456), as `push_log.kind` records it. */
export type PushKind =
  | "session_blocked"
  | "session_waiting"
  | "todo_surfaced"
  | "teams_made"
  | "demo"
  | "token_refused"
  | "budget_spent"
  | "provider_stop"
  | "inbox"
  | "inbox_close"
  | "test";

/**
 * Why a push was not sent (AFK-456). A session's, when its grace is up:
 * it moved on, a viewer has it, the user is not in its turn (an Inbox item
 * pushes instead), a `waiting` verdict, a `finished` report already read,
 * every addressee is watching it or has read it, nobody is addressed, or
 * the session is gone. An Inbox item's, when it leaves never pushed: seen
 * first, or gone before its window closed; and on a hub, each addressee a
 * pushed window leaves out (AFK-13420): `seen` where they had seen it, or
 * `viewer` where they had its session on screen.
 */
export type PushWithheld =
  | "moved_on"
  | "viewer"
  | "not_your_turn"
  | "waiting"
  | "finished_read"
  | "all_watching"
  | "no_addressees"
  | "session_gone"
  | "seen"
  | "gone";

/** What one device made of a push (AFK-456): the push service's status, or the error. */
export interface PushDeviceOutcome {
  /** The device's label: its browser's user agent. */
  label: string;
  personId: string | null;
  /** The push service's host; the endpoint itself is a capability, and is never kept. */
  service: string;
  status: number | null;
  error: string | null;
}

/** One push sent or withheld (AFK-456), as `push_log` keeps it. */
export interface PushLogEntry {
  id: string;
  at: string;
  kind: PushKind;
  sent: boolean;
  reason: PushWithheld | null;
  tag: string | null;
  title: string | null;
  url: string | null;
  sessionId: string | null;
  /** The person a withheld push was kept from, on a hub's Inbox push (AFK-13420); null on every other row. */
  personId: string | null;
  /** The Inbox items it carried, or withheld. */
  keys: string[] | null;
  coalesced: boolean;
  devices: PushDeviceOutcome[];
  /** Why a send failed before any device was tried. */
  error: string | null;
}

/**
 * The reader `inbox_reads` keeps the board's own sight under (AFK-2806): a
 * Mac's, or one no person on a hub made. No person's id is ever `*`.
 */
export const INBOX_BOARD_READER = "*";

/** What one person has seen and opened of one Inbox item (AFK-1040). */
export interface InboxRead {
  seenAt: string | null;
  openedAt: string | null;
}

/**
 * What is true of a todo beside its own row (AFK-1098): what its pane draws
 * and its row wears, declared once for every surface that sends one. A
 * Backlog row, an Activity card, an Inbox ask and a todo's own pane are each
 * a todo with this reading, assembled by one batch read (`todoReadingsFor`),
 * so no surface can spell a field its own way.
 */
export interface TodoReading {
  /** The session on it, whatever mode — null when nothing is live. */
  session: TodoSessionSummary | null;
  /** Documents attached to it — an earlier pass's output. */
  attachments: DocMeta[];
  /** The session that filed it, where an agent did and the row survives. */
  filedBy: TodoFiledBySession | null;
  /** The epic it is in, where it is in one (AFK-208). */
  epic: TodoEpic | null;
  /** In an epic homed on a product the reader holds no role on (AFK-1131): `epic` is cut, and the pane says only that. */
  epicHidden?: true;
  /** Its needs edges both ways — the row's mark, and the pane's needs line. */
  needs: TodoNeeds;
  /**
   * Its placing (AFK-1184): where its row stands, what Place meets, whether
   * it is stalled. `NO_PLACING` for a todo outside every order — a started
   * or closed todo, or a hold.
   */
  placing: TodoPlacing;
  /** A classifier is answering for it right now — the pane's chip. */
  classifying: boolean;
  /** Its Verify (AFK-1747): its newest round, and how many rounds ran — null where none was asked. */
  verify: TodoVerify | null;
  /** On a trust todo, the document its newest amendment edits (AFK-2064): what its hold line names. */
  amends?: AmendedDocument;
  /** On a trust todo amending a Working agreement, as an ops manager's does on an unmanaged product (AFK-11833): only a todo's pane reads it (`todoPaneFor`), and a list's reading never carries it. */
  agreement?: true;
  /** What its Start would revive (AFK-11146): absent where Start begins a fresh Do. */
  revive?: TodoRevive;
}

/**
 * A todo's newest Do as Revive reads it (AFK-11146, `newestDoEnds`): its
 * row's resume handle, and how its newest `session_ended` ended it, `by`
 * whom (`you` for a person's End, `afk`, `kill_switch`…), the person's name
 * and afk's park mark, where it has one; `errored` where an `error` came
 * after it, or after the row's start where it has none.
 */
export interface NewestDoEnd {
  sessionId: string;
  cliSessionId: string | null;
  ended: boolean;
  by: string | null;
  byPerson: string | null;
  parked: string | null;
  errored: boolean;
}

/**
 * Why Start on a todo on Activity, nothing running, would revive its newest
 * Do (AFK-11146), which the Revive press's title says: its wait or its rest
 * (the todo's own `waitOn` and `restAt` say which), afk's park and why, a
 * person's End and whose, a restart afk didn't bring it back from, or any
 * other end.
 */
export type TodoRevive =
  | { why: "wait" }
  | { why: "rest" }
  | { why: "parked"; parked: ParkedWhy }
  | { why: "ended"; by: string | null }
  | { why: "restart" }
  | { why: "other" };

/**
 * A todo's Verify as its card, its pane's link and its spend line read it
 * (AFK-1747): the newest round asked, whether its session is live, and how
 * many rounds a Verify session ran. Every round, for the journey's popover,
 * is `TodoJourney.verify`'s.
 */
export interface TodoVerify {
  round: number;
  state: VerificationState;
  /** The round's Verify session, once started. */
  sessionId: string | null;
  /** Running, and its session live: what puts the working wash on the card. */
  live: boolean;
  startedAt: string | null;
  endedAt: string | null;
  /** How many findings the round sent back, where it sent them back. */
  findings: number;
  /** How many rounds a Verify session ran, lapsed ones included: the spend line's count. */
  sessions: number;
  /** When the newest round's last start failed, and how many have (AFK-4781): the backoff its next try waits on. */
  startFailedAt: string | null;
  startFailures: number;
}

/**
 * A todo row with its whole reading: what an Inbox ask's pane draws (I2),
 * where the item carries one todo rather than a list of them.
 */
export interface TodoReadingRow extends TodoReading {
  todo: ListedTodo;
  product: { id: string; name: string };
}
