/* ---------- the Inbox's cards ---------- */

import type { AskWall } from "../walls";
import type { Actor, RoleJob } from "./jobs";

/**
 * The questions and cards the Inbox stores and draws (AFK-1905), and the
 * design pin a card shares with a slide. Moved out of the deck's slice, which
 * carried them before every stored question became an Inbox card (AFK-5229).
 */

/**
 * An afk design a question card or a demo slide shows (AFK-848): the
 * design, the version current when it was asked or added, and the board
 * whose still it draws. Pinned, so the card goes on showing what the
 * question was asked about after a redraw. Written as a `design:` link it
 * is `design:<id>@<version>#<board>`.
 */
export interface DesignPin {
  id: string;
  version: number;
  board: string;
}

/** A pin read back from its three columns; null unless all three are there. */
export function designPinOf(id: string | null, version: number | string | null, board: string | null): DesignPin | null {
  return id && version !== null && board ? { id, version: Number(version), board } : null;
}

/** A pin as the `design:` link prose and `read_design` take. */
export function designPinLink(pin: DesignPin): string {
  return `design:${pin.id}@${pin.version}#${encodeURIComponent(pin.board)}`;
}

/**
 * One question a session asked that reaches the user off its own
 * conversation (AFK-528, part 4 of AFK-522's plan; AFK-588). Written when
 * the question would otherwise have carded a user who is not in the turn —
 * a role forwarded it, none took it, or it was marked `for_user` — and drawn
 * as a stored card in the Inbox, or, for a pass or a design role on a
 * product that holds a sitting, handed to the open deck, or the next, as a
 * question slide (AFK-687). `answeredAt` stamps the user's pick; `toldAt` its
 * delivery to the Do, live or revived; `withdrawnAt` a question whose todo
 * closed before it was answered.
 */
/** `DeferredQuestion.heldFor`'s marker for an origin that is not a role (AFK-589). */
export const HELD_FOR_ORIGIN = "origin";

export type HeldForOrigin = typeof HELD_FOR_ORIGIN;

export interface DeferredQuestion {
  id: string;
  /** The product it was asked on; null for a client session's question (AFK-8606), which names `clientId` instead. */
  productId: string | null;
  /** The client a client session asked it at (AFK-8606); null on every product's question. Exactly one of the two is set. */
  clientId: string | null;
  /** The Do's todo; null for an exploration's question (AFK-530), which is keyed on its session alone. */
  todoId: string | null;
  /** The session that asked it — a Do, or an exploration — the one its answer revives. */
  sessionId: string;
  question: string;
  header: string | null;
  multiSelect: boolean;
  options: { label: string; description?: string; recommended?: boolean }[];
  forwardedBy: string | null;
  why: string | null;
  /** The design canvas the asker linked (AFK-535): the slide's canvas link. */
  canvasUrl: string | null;
  /** The afk design it is about, pinned when it was asked (AFK-848): the card's and the slide's still. */
  design: DesignPin | null;
  /** Whether the asker attached a picture (AFK-535): the slide's still. Its bytes are read by `deferredQuestionImage`. */
  hasImage: boolean;
  createdAt: string;
  /** When a sitting's deck took it as a question slide (AFK-528): null on everything stored since AFK-1905. */
  handedAt: string | null;
  /** The option labels the user picked, "Other" excluded. */
  labels: string[] | null;
  /** The words the user typed into Other. */
  typed: string | null;
  answeredAt: string | null;
  /**
   * Who answered it, as the sign-in gate saw them (AFK-651): before AFK-1036
   * a tailnet login or `loopback`, since then `person:<id>`. Null before,
   * and on a role's or origin's answer.
   */
  person: string | null;
  /** Where Proof session answered on a fixture board (AFK-9601): the ref of the session whose proof's steps pressed. */
  pressedBy?: string;
  /** The person who answered it, and their name then (AFK-1036); null where no person did. */
  answeredBy: Actor | null;
  toldAt: string | null;
  /**
   * The session it was told to, and when that session's runner began a
   * request after the tell (AFK-9860): it heard it. `heardAt` is null while
   * it is untold, or told and not yet heard; a runner lost before it heard
   * puts the row back untold. A row told before AFK-9860 names no session.
   * Absent on a row built outside the store.
   */
  toldTo?: string | null;
  heardAt?: string | null;
  withdrawnAt: string | null;
  /**
   * The role it is held for (AFK-555): a question routed to a standing role
   * that couldn't be reached waits for that role, never for the sitting. Null
   * on a sitting's question. On a held row `answeredAt` stamps the role's
   * answer or forward, `forwardedBy` names the role and `why` is its why.
   *
   * `"origin"` (AFK-589) is a question held for the session that filed the
   * todo, where that is not a role: it sat with it past `ROUTE_PARK_MS`, so
   * the Do parked. It is always delivered — `deliveredTo` is that session —
   * and never re-held for another, since no other session is that origin.
   */
  heldFor: RoleJob | HeldForOrigin | null;
  /**
   * The product whose role it is held for (AFK-2383), where that is not
   * `productId`, the asking Do's: a batch that sat with another product's
   * role (`routeAcross`) waits for that product's role again if it dies
   * unread. Null where the role is the Do's own product's.
   */
  heldOn: string | null;
  /**
   * Held for a role that filed the todo, which the route reached as the
   * origin rather than by the hop past it (AFK-4718): what it sends on goes
   * past it when the Do asks again, as `HELD_FOR_ORIGIN`'s does, and never
   * to the user unasked. False for a hop's, and for every row from before.
   */
  heldOrigin: boolean;
  /** The session it was delivered to, once one was reached; null while it waits. */
  deliveredTo: string | null;
  deliveredAt: string | null;
  /** The role sent it on rather than answered it: the Do asks the user. */
  roleForwarded: boolean;
  /**
   * The ops manager's named interruption (AFK-588): stored like any other,
   * but never put on a deck — it is carded at once, on every product.
   */
  interrupt: InterruptKind | null;
  /** The act it hands the user (AFK-566): its wall, why, and what was tried. Null on a question that hands nothing. */
  hand: { wall: AskWall; why: string; tried: string } | null;
  /**
   * The `ask_questions` batch it was stored with (AFK-761), and its place
   * there from 0: each question after the first assumed the recommended
   * answer to the one before. Null on a row stored before batches, which is
   * a batch of one.
   */
  batchId: string | null;
  position: number | null;
  /**
   * Held behind an unanswered question earlier in its batch (AFK-1581): it
   * assumed that one's recommended answer, so it is not listed, counted,
   * staged or answered until it holds. Derived from the batch on every read.
   */
  awaitsPremise: boolean;
  /** Why it was withdrawn, as the withdrawal said (AFK-761); null while open, and on a row withdrawn before the column. */
  withdrawnReason: string | null;
  /**
   * A command handed over rather than a question asked (AFK-890): a
   * `request_command` raised in a turn the user did not start, stored as a
   * card rather than holding the session. Its `question` is the command's
   * title, its options `COMMAND_ANSWERS`, and `typed` the note sent with
   * Done or Didn't. Null on every question.
   */
  command: StoredCommand | null;
  /**
   * A card's proposal rather than a question (AFK-891): a delivery, a
   * delivery target or a production action put to a user who is not in the
   * turn (an auto-mode entry's, until AFK-1010), stored rather than holding the session.
   * Its `question` is the proposal's one line, its options `CARD_ANSWERS`,
   * and `typed` the reason sent with Decline. Null on every question.
   */
  card: StoredProposal | null;
  /**
   * When a call took the acceptance (AFK-891): the session's identical
   * call, or afk's own on an accepted Delivery item (AFK-11137). An Accept
   * is good for one call, so it is spent here: stamped as the call holds it
   * (`cardClaim`), kept once the write it licensed clears the claim, and
   * cleared again where the call ends without writing. Also stamped where a
   * call that no longer matched voided it, or a lapsed approval spent it as
   * a refusal. Null until then.
   */
  cardUsedAt: string | null;
  /**
   * The server holding its Accept for the call that took it (AFK-2452),
   * leader.ts's `HOLDER`, with `cardUsedAt` stamped: cleared in the
   * transaction of the write it licensed, or with `cardUsedAt` where that
   * call ends without writing or its server is gone. Null otherwise.
   */
  cardClaim: string | null;
  /**
   * The repo whose landing it certifies to DCO 1.1 (AFK-1042): a question
   * `land` put to the work's owner, *Certify DCO 1.1 for this contribution*,
   * whose yes becomes their `Signed-off-by`. Null on every other question.
   */
  certifies: string | null;
  /**
   * What a subject asker's question is about (AFK-1231, `SUBJECT_ASKER_JOBS`):
   * the todo or epic it concerns and the repo paths, each with main's commit
   * when it was asked. The sweep withdraws it once that todo closes or a path
   * changes on main (`withdrawMovedSubjects`). Null on anyone else's
   * question, and on one asked before these questions named a subject.
   */
  subject: StagedSubject | null;
  /**
   * The session told this subjectless question to name a subject or
   * take it back (AFK-1231): once that session has ended, the sweep withdraws
   * whatever it left without one. Null until a session of its asker's role
   * is told.
   */
  subjectAskedOf: string | null;
  /**
   * The person the question is for (AFK-13842), as `ask_questions`' `to`
   * named them: they may answer it without owning the work, and it reaches
   * their Inbox rather than the owner's. Null where it names nobody.
   */
  toPerson: Actor | null;
  /**
   * The Inbox item it sits in where that is not its asker's own (AFK-14540):
   * the item of a question another session of the same role withdrew naming
   * this one as its re-placing, while that item still listed another.
   * Null, or absent, on every other question; `askerKey` reads it.
   */
  itemKey?: string | null;
}

/**
 * A staged question's subject (AFK-1231), as stored: the todo or epic it
 * concerns, by ref and row, and the paths it is about, each in its repo with
 * the commit main was at on afk's remote when it was asked (null where the
 * repo had no main there yet). A proposal it concerns (AFK-3500) is named by
 * its id, or, asked before it was proposed, by the design it will be
 * proposed from; absent on one stored before then.
 */
export interface StagedSubject {
  ref: string | null;
  todoId: string | null;
  paths: { repo: string; path: string; base: string | null }[];
  proposalId?: string | null;
  designId?: string | null;
}

/**
 * A stored card's proposal (AFK-891): the permission slot's tool name the
 * live card is drawn by, and the proposal exactly as the call put it, which
 * the session's identical call after an Accept must match.
 */
export interface StoredProposal {
  tool: string;
  proposal: Record<string, unknown>;
}

/**
 * A loose end's drafted todo (AFK-1162), as a stored card's proposal carries
 * it under `DRAFTED_TODO_CARD`: what the Do drafted, where it would be filed,
 * the finding it came from, and the todo whose Do drafted it. The user's
 * Accept files it as written, with no session revived.
 */
export interface DraftedTodo {
  title: string;
  body: string;
  productId: string;
  /** The product's name when it was drafted, for the card. */
  product: string;
  /**
   * The epic it joins, by ref, only where the loose end is part of that work:
   * the Do's guess, until the origin's forward names one (AFK-1337).
   */
  epic: string | null;
  /** That epic's title when it was set, for the card's line naming it. */
  epicTitle?: string | null;
  /** The finding, as the Do's card put it. */
  finding: string;
  /** The ref of the todo whose Do drafted it. */
  from: string;
  /** The Do's tier for it under the Balance standard (AFK-4686): 6 or 7 files it closed, below upkeep's filing floor. */
  tier?: number | null;
  /**
   * Made by the platform from a held question's own words (AFK-5298), whose
   * todo closed before the role answered it, rather than drafted by its Do:
   * a forward puts it to the user, and nothing files it unasked.
   */
  made?: boolean;
}

/** A stored card's two answers (AFK-891), as its buttons say them. */
export const CARD_ANSWERS = { accept: "Accept", decline: "Decline" } as const;

/**
 * A stored command (AFK-890): what the live card's call carried, so the card
 * places it at a prompt as the live one does — the call's input, and the
 * product and ref the surface added.
 */
export interface StoredCommand {
  title: string;
  why: string;
  command: string;
  repo?: string;
  cursor?: number;
  productId: string;
  ref: string | null;
  /**
   * Why the act is the user's own (AFK-7220): the line of the accepted Ops
   * policy that keeps it for their hand, or the wall that stands. Absent on
   * a command stored before it, and on the ops manager's own.
   */
  whyYours?: string;
  /** What the session found of routes 1 to 3 of the sourcing order (AFK-7220); absent as `whyYours` is. */
  tried?: string;
  /** The step after the run (AFK-6414), drawn as the card's footer's first row; absent where the session gave none. */
  then?: string;
  /** The session asked for what the command printed (AFK-6414): the note box reads *What it printed*. */
  pasteBack?: boolean;
}

/**
 * A stored command's two answers (AFK-890), as its card's buttons say them:
 * Done is `ran: true`, anything else is not.
 */
export const COMMAND_ANSWERS = { ran: "Done", notRun: "Didn't run it" } as const;

/**
 * A stored card as a session's view draws it (AFK-588): the question its
 * card had, waiting for the user off the session. Answered by id.
 */
export type StoredCard = Pick<
  DeferredQuestion,
  "id" | "question" | "header" | "multiSelect" | "options" | "forwardedBy" | "why" | "canvasUrl" | "design" | "hasImage" | "hand"
> & {
  /** The person it is for (AFK-13842); absent or null where it names nobody. */
  toPerson?: Actor | null;
  /** A stored command (AFK-890), drawn as the command card rather than a question. */
  command?: StoredCommand | null;
  /** A stored proposal (AFK-891), drawn as the live permission card is. */
  card?: StoredProposal | null;
  /** The asker's product has no ops manager (AFK-566): a hand question's card says so beside its wall. */
  opsOff?: boolean;
  /** Who resumes once the batch is answered (AFK-761): a Do's todo ref, or the asker's own. */
  asker?: string;
  /**
   * Its place in the batch it was stored with (AFK-761): `at` of `of`,
   * counted from 1 over what was not withdrawn, and the answers already
   * given above it. Absent on a row stored before batches.
   */
  batch?: { id: string; at: number; of: number; settled: SettledAnswer[] };
};

/** An answered question of a stored batch, as its card's line above the next one shows it (AFK-761). */
export interface SettledAnswer {
  title: string;
  answer: string;
  /** It took the recommended option. */
  recommended: boolean;
  /** Who answered it, where a person did (AFK-1038). */
  by?: Actor;
}

/**
 * The two kinds of interruption the ops manager could once mark (AFK-528),
 * kept for the rows that carry one: AFK-687 retired the mark, since every
 * Inbox item pushes.
 */
export const INTERRUPT_KINDS = ["harm", "deadline"] as const;

export type InterruptKind = (typeof INTERRUPT_KINDS)[number];

/**
 * A stored command or hand-over the ops manager placed for its asker
 * (AFK-7220): one that went to it first and that it forwarded, so its
 * sender is the ops manager.
 */
export function placedCommand(q: { command?: unknown; hand?: unknown; forwardedBy?: string | null }): boolean {
  return (!!q.command || !!q.hand) && !!q.forwardedBy;
}
