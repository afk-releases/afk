import type { Actor } from "./domain/jobs";
import type { StoredCommand } from "./domain/cards";
import type { QuestionKind } from "./domain/sessions";
import type { AskWall } from "./walls";

/**
 * The question channel's types (AFK-5216): what `ask_questions` takes and
 * answers, declared below `tools/questions.ts` so the session code it serves
 * names them without reaching above itself. `tools/questions.ts` re-exports
 * them.
 */

/**
 * The mark on a question that hands the user an act (AFK-566, Decided 4 of
 * AFK-564's plan): the wall that makes it theirs, why it stands, and what
 * the session tried of the sourcing order's routes 1–3 — `file_ask`'s
 * working, on a running session's own card.
 */
export interface HandSpec {
  wall: AskWall;
  why: string;
  tried: string;
}

export interface AskOption {
  label: string;
  description?: string;
  /** The answer the session recommends — the premise its successors assume. */
  recommended?: boolean;
}

/** A loose end's drafted todo, as `ask_questions` takes it (AFK-1162). */
export interface DraftSpec {
  title: string;
  body?: string;
  /** Another product's id or exact name, where the loose end belongs on its list. */
  product_id?: string;
  /** The finding's tier under the Balance standard (AFK-4686): 6 or 7 files it closed, below upkeep's filing floor. */
  tier?: number;
  // No epic (AFK-2929): found work goes to upkeep, and only the origin's forward files a draft into one.
}

/**
 * A team a session proposes (AFK-14771), as `ask_questions`' `teams` takes
 * it: a team row's fields and where the session read it, never a product
 * and never a way to reach its people.
 */
export interface TeamSpec {
  name: string;
  people: { name: string; role?: string }[];
  /** Someone with a role under the client, by name as Who's who gives it; null or absent for nobody. */
  holder?: string | null;
  source: { where: string; doc_id?: string };
}

export interface AskQuestionSpec {
  question: string;
  header?: string;
  multiSelect?: boolean;
  options: AskOption[];
  /**
   * Only the user may answer it (AFK-178): a card asking consent to act. It
   * is never routed to the todo's origin, whose answer could authorise nothing
   * and would only have the session ask again — nor to a role. Where the ops
   * manager is on (AFK-439), consent its policy covers is the role's, so a
   * session marks only what is the user's alone.
   */
  for_user?: boolean;
  /**
   * This card carries a loose end rather than a question about the work
   * (AFK-296): something the Do found out about the code that its todo never
   * set out to change, going to the origin because adr/0035 says findings are
   * the origin's to own.
   *
   * A mark and nothing else — routing is identical either way, and adr/0035
   * deliberately changed no routing code. What it buys is a count: without
   * it `origin_answered` and `origin_forwarded` cannot tell a finding from
   * the question about the work beside it, so nothing can say how often the
   * route fired, which is the number adr/0035's cost has to be weighed
   * against.
   */
  loose_end?: boolean;
  /**
   * The todo this loose end would be (AFK-1162), drafted by the Do so that
   * nothing has to wait on it: a loose end that only asks whether to file
   * something cannot change what landed, so the call returns handed off at
   * once and the Do closes. The platform carries it on — to the session that
   * drew the todo first, where one did, and otherwise into the user's Inbox
   * as a card whose Accept files the draft as written. Only on a `loose_end`
   * question, never beside `for_user` or `hand`, and a batch carrying
   * one carries nothing else, since nothing is premised on a handed-off
   * finding and no answer comes back to the Do.
   */
  draft?: DraftSpec;
  /**
   * What this question is about, on a product with roles (AFK-339): the
   * route's third reader, between the origin and the user. The Do's own mark
   * wins; left unmarked, the question is classified (`question-kind.ts`)
   * rather than defaulting silently, and a failed classification goes to the
   * product manager, which forwards what is not its own.
   *
   * Off a product with no roles switched on, this is read by nobody — the
   * route is unchanged from adr/0022, and marking it costs nothing.
   *
   * On a role session (AFK-595) only a mark naming another role that is on
   * routes, to that role, one hop; unmarked is never classified there, so
   * the role's own card rules stand. Beside `product` it names the role on
   * that other product, and is required.
   */
  kind?: QuestionKind;
  /**
   * Another product whose role this question is for (AFK-595), by id or
   * exact name, beside `kind`, which then names the role. Read off the
   * batch's head as `kind` is — one batch, one target — and refused where
   * the batch names two, where the head carries no `kind`, or where no role
   * on that product takes it. It skips the todo's origin: the asker has
   * said whose question it is. The role answers for its own product under
   * its own Ops policy, and the asker gains no rights there.
   */
  product?: string;
  /**
   * A picture of what the question is about (AFK-535): an absolute path on
   * the machine, as `add_asset` takes (ADR 0010). A card links it beneath the
   * question; a stored question ingests it, downscaled (ADR 0009), and its
   * Inbox card shows it. Any asker may carry one.
   */
  image?: string;
  /**
   * The afk design the question is about (AFK-848): a design id or a
   * `design:` link, pinned as the call arrives to the version then current
   * and the board it names or the first, and carried from then on as
   * `design:<id>@<version>#<board>`. The card shows that board's still with
   * Open design.
   */
  design?: string;
  /** A design canvas the question is about (AFK-535): a link on the card. Kept for old callers; `design` replaces it (AFK-848). */
  canvas_url?: string;
  /**
   * This question hands the user an act (AFK-566): the gate is on the card,
   * not in the briefing. Refused without all three fields, beside `for_user`
   * or beside a `kind` other than ops, since the route is the mark's: the
   * ops manager first where the product has one, then the user. The
   * platform marks it kind ops on arrival (`handsAsOps`).
   */
  hand?: HandSpec;
  /**
   * What this question is about (AFK-1231): a todo or epic ref of this
   * product, and/or repo paths — on a product with several repos each
   * starting with its repo's directory. Required of a subject asker (a pass,
   * the tech lead, the UX manager, the product manager, on a product whose
   * product manager is on) when the user is not in its turn, so its card is
   * withdrawn once that todo closes or a path changes on main. Read by
   * nobody else. `proposal` names a proposal of this product instead
   * (AFK-3500), by its id or, before it is proposed, by its design's: its
   * card is withdrawn once that proposal is settled.
   */
  subject?: { ref?: string; paths?: string[]; proposal?: string };
  /**
   * The asker's product has no ops manager (AFK-566), copied onto a `hand`
   * question as it is queued so the card can say so beside the wall. Never
   * in the schema.
   */
  opsOff?: boolean;
  /**
   * Marked kind ops for the ops manager, which couldn't be reached, from an
   * asker with nothing to hold it on (AFK-824): its card says so. Never in
   * the schema.
   */
  opsUnreached?: boolean;
  /**
   * A command handed over off-turn by any session but the ops manager
   * (AFK-7220), carried to the ops manager on the hand question's route
   * rather than straight to the user's Inbox: what `request_command` was
   * called with, `whyYours` and `tried` among it. The route reads it as it
   * reads `hand`, and a forward of it places the command for the user.
   * Never in the schema.
   */
  command?: StoredCommand;
  /**
   * The person this question is for (AFK-13842), by their name as the
   * briefing's Who's who gives it: someone who steers at the session's
   * scope. Read where the question reaches a person, never by an origin or
   * a role: it goes live while that person is in the turn, and otherwise to
   * their Inbox, and they may answer it without owning the work. Every
   * question in one batch names the same person, or none.
   */
  to?: string;
  /**
   * Who `to` names, resolved as the call arrives (`personNamed` in
   * `owners.ts`), so the live card, the store and the answer gate read one
   * person. Never in the schema.
   */
  toPerson?: Actor;
}

export interface AskQuestionsInput {
  questions: AskQuestionSpec[];
  /** Questions the session expects to ask AFTER this batch, happy path. */
  remaining_estimate?: number;
}

/** One answer as the panel delivers it back through the permission resolve. */
export interface AskAnswer {
  question: string;
  answer: string;
  /**
   * Which answer this was (AFK-3594), on a person's own: `event:<seq>`, the
   * `question_answered` event a live card wrote on the asker's session. A
   * stored card's answer names its question's id in its message instead.
   * What `place_item` takes to show the person answered.
   */
  answerId?: string;
  /** Whether the pick was the option flagged `recommended`. */
  recommended: boolean;
  /** Present when the answer carries text typed into "Other" (AFK-152). */
  typed?: boolean;
  /**
   * Present when the todo's origin gave this answer rather than the user
   * (AFK-178): the exploration's ref, or its title where it has none.
   */
  answeredBy?: string;
  /**
   * Beside `answeredBy` where a standing role gave the answer (AFK-439): what
   * it calls itself, e.g. "ops manager". It picks the note the answer gets.
   */
  role?: string;
  /** Beside `answeredBy` where afk's go-ahead check gave the answer (AFK-10942): it picks the note the answer gets. */
  check?: true;
  /** The origin's one-line derivation, beside `answeredBy`. */
  why?: string;
  /**
   * Who gave the user's own answer, as the sign-in gate saw them (AFK-651):
   * since AFK-1036 `person:<id>`, before it a tailnet login or `loopback`.
   * Never on an origin's or a role's answer, which `answeredBy` names
   * instead.
   */
  person?: string;
  /**
   * The person who gave the user's own answer, and their name then
   * (AFK-1036): kept on the card's settled rows, so the session's `grill`
   * event records who answered each.
   */
  answerer?: Actor;
  /**
   * Where Proof session gave the answer on a fixture board (AFK-9601): the
   * ref of the session whose proof's steps pressed, so the asker is told it
   * as a session's answer, never the user's. Beside `person` and `answerer`.
   */
  pressedBy?: string;
  /**
   * Beside `role` where that role is another product's (AFK-595): that
   * product's name. Its answer is about its own product, and authorises
   * nothing on the asker's.
   */
  product?: string;
}

/** What the panel puts in `updatedInput` when it resolves the call. */
export interface AskResolution {
  answers: AskAnswer[];
  /** The first answered question whose recommended option was not taken. */
  divergedAt?: string;
  /**
   * The questions stored instead of a card (AFK-528, AFK-588) — a stored
   * card in the Inbox: the Do parks and their answers revive it. With `dropped`, what was premised on
   * them, discarded unseen.
   */
  deferred?: string[];
  dropped?: string[];
  /**
   * They were stored because the user walked away from their live card
   * (AFK-893), not because the turn was not theirs: the note says so, since
   * it is not a decline.
   */
  steppedAway?: boolean;
  /**
   * The questions held for a role that couldn't be reached (AFK-555), and
   * what the role is called: the Do parks and the role's answer revives it.
   * With `dropped`, as a deferral.
   */
  held?: string[];
  heldFor?: string;
  /** The other product whose role they are held for (AFK-3605), by name, where it is not the asker's own. */
  heldForProduct?: string;
  /**
   * Every Claude account in that role's pool is held (AFK-3605), so no
   * session of it could start: `backAt` is when the first frees, null where
   * nothing says. No session has them until one starts.
   */
  heldPool?: { backAt: string | null };
  /**
   * They were held because they sat unanswered with whoever they were routed
   * to past `ROUTE_PARK_MS` (AFK-589), not because it couldn't be reached:
   * it still has them, and answers them as it would.
   */
  heldStale?: boolean;
  /**
   * They were held because whoever they were routed to waits on its
   * account's usage window (AFK-1962): its rest line, naming the account and
   * when the window resets. It still has them, and answers once it opens.
   */
  heldWindow?: string;
  /**
   * The questions a role (AFK-665) or the todo's origin (AFK-2831) sent on
   * rather than settle, each with who sent it on — `by`, and `role` where it
   * answered as a standing role — and its why. They were written for that
   * sender, so they come back to the Do rather than reaching the user as
   * written, and the Do asks them again marked `for_user`. With `dropped`,
   * as a deferral.
   */
  sentBack?: { question: string; by: string; role?: string; why?: string }[];
  /**
   * The batch was about to be stored for the user, and was handed back
   * first (AFK-1574) with what it would meet in the Inbox: nothing was
   * stored. Sent again unchanged, it is. With `dropped`, as a deferral.
   */
  storeCheck?: StoreCheck & { questions: string[] };
  /** The stored question is a command the ops manager placed for the user (AFK-7220), by forwarding it. */
  placed?: boolean;
}

/**
 * One question settled by the todo's origin (AFK-178): an answer, as option
 * labels or its own words, or a forward to the user — always with its why.
 */
export interface OriginAnswerItem {
  question: string;
  labels?: string[];
  other?: string;
  forward?: boolean;
  /**
   * The second of adr/0035's three moves, taken structurally (AFK-296): this
   * loose end is about my work, so I take it over, and its Do is free to
   * close. It answers the question — `MINE_NOW` is what reaches the Do — and
   * it is what the count reads for `taken` and what the guard reads to see
   * that a finding is being held.
   *
   * A field rather than a match on the answer text, because the routed
   * message invites "mine now" followed by a reason, and a count that breaks
   * on the first honest answer measures nothing.
   */
  mine?: boolean;
  /**
   * The epic a drafted loose end is filed into once the origin sends it on
   * (AFK-1337): its ref, or null for none. Since AFK-2929 a draft carries no
   * epic of its Do's, and only an exploration or the product manager may
   * name one here; any other origin's is refused. Only with `forward` on a draft row:
   * an answer or `mine` files nothing, and any other question's Do files
   * its own todo, told the epic in the answer's words.
   */
  epic?: string | null;
  /**
   * Whose call a forward is (AFK-13476): the kind of the role it goes to
   * for its one look, over the Do's own mark, so a filer that reads a
   * question as the tech lead's sends it there rather than to the user.
   * Only with `forward`, never on a loose end.
   */
  kind?: QuestionKind;
  why: string;
}

/**
 * How `ask_questions` reaches the human: the session manager parks the call
 * on the session's pending-permission slot and the panel answers it. Injected
 * like a session's hooks and for the same reason — the session lives on the
 * manager, which imports the tool modules. The returned string is the tool
 * result, already formatted for the agent (this module owns the format).
 */
export type AskQuestions = (input: AskQuestionsInput) => Promise<string>;

/**
 * What an asker is handed before its question is stored for the user
 * (AFK-1574). AFK-1232 read the Inbox's first week: 14 of its 452 stored
 * questions a look would have avoided — an ask already raised, a fix
 * already on main, a todo's own criteria — and about 19 more were
 * overtaken and left standing. So the first time a batch would be stored,
 * it is not: the call returns this instead, and the asker sends the same
 * questions again once it has checked they still stand. Only then do they
 * reach the Inbox, and its push.
 *
 * What it carries is what the store can say: the product's open asks, the
 * questions already waiting there, and every todo the batch names by ref.
 * The current state and the todo's criteria are the asker's to read, so
 * the note names them rather than this fetching them.
 */
export interface StoreCheck {
  /** The product's open asks: holds whose next step is the user's (AFK-525). */
  asks: { ref: string; title: string }[];
  /** Questions already waiting for the user on this product, newest first, at most `STORED_SHOWN`. */
  stored: { header: string | null; question: string; asker: string | null; yours: boolean }[];
  /** How many waiting questions `stored` left out. */
  storedMore: number;
  /** Each todo the batch names by ref, as it stands now. */
  named: { ref: string; title: string; state: string; outcome: string | null }[];
}
