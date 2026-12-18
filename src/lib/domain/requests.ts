import type { TodoNeed } from "./todos";

/**
 * A request (AFK-14295, part B of AFK-14150's plan): what work needs from a
 * team outside afk, to know or to have done, and why. It is a fourth hold
 * beside the ask, the trust todo and the linked todo (`TodoHold`): a todo
 * on the list of the product whose work first needs it, never Do work,
 * which any open work on the client's products may need through
 * `todo_needs`. A session writes it with `file_request`, through a judge;
 * afk never writes the message, picks the channel or names the sender.
 */

/** To know: closes on an answer in words. To have done: closes on word that it is done. */
export type RequestKind = "know" | "have_done";

export const REQUEST_KINDS = ["know", "have_done"] as const satisfies readonly RequestKind[];

/** The pill's word for each kind. */
export const REQUEST_KIND_WORD: Record<RequestKind, string> = { know: "To know", have_done: "To have done" };

/** One thing we already know, with where it comes from: a document, a path in a repo, an earlier answer. */
export interface KnownLine {
  line: string;
  source: string;
}

/**
 * How a request closed: answered in full (done), the team's no (won't do,
 * with their reason), by itself once no open work needed it (won't do),
 * withdrawn by a session that closed the issue afk filed for it (won't do),
 * or merged into another request asking the same by a tidy before a
 * conversation (won't do, AFK-14298).
 */
export type RequestClosing = "answered" | "no" | "unneeded" | "withdrawn" | "merged";

/** A request another names: merged into it, or merged from it (AFK-14298). */
export interface RequestRef {
  id: string;
  ref: string;
  productId: string;
}

/**
 * A request another names, as a reader sees it (AFK-14298): its ref where
 * they open its product; its product's name alone to the team's holder, as
 * plain words; or neither. `productId` rides only on the whole form, before
 * a reader's cut.
 */
export interface RequestNamed {
  ref: string | null;
  productName: string | null;
  productId?: string;
}

/** The requests a tidy merged into one, as a reader sees them: those they may name, and how many more they can't. */
export interface MergedFrom {
  named: RequestNamed[];
  hidden: number;
}

/**
 * The order a tidy before a conversation gave a team's open requests
 * (AFK-14298): each request's place, from 1, and the conversation's date
 * it was made for, which it holds for until that day ends or the date moves.
 */
export interface TidyRank {
  rank: number;
  for: string;
}

/** What a request holds beside its todo, kept on the todo's `request` column. */
export interface TodoRequest {
  teamId: string;
  kind: RequestKind;
  need: string;
  why: string;
  known: KnownLine[];
  /** A hard date the team itself set, with where it was set; null where none, and Plan's schedule gives the date. */
  neededBy: { date: string; source: string } | null;
  /** The unmanaged product the request is about, where it names one the team runs. */
  about: string | null;
  /**
   * On the tracker route, the linked todo standing for the issue afk filed
   * in that product's tracker (`fileUpstream`): filing it raised the
   * request, and its close moves the request (`upstream/follow.ts`).
   */
  linkedTodoId: string | null;
  /**
   * How it closed, why in words where the team gave a reason or the answer
   * came from somewhere, and when; and, merged, the request it was merged
   * into and the conversation's date the tidy that merged it was for. Null
   * while open, and again once reopened.
   */
  closed: { how: RequestClosing; reason: string | null; at: string; into?: RequestRef; tidiedFor?: string } | null;
  /** The requests a tidy merged into this one, oldest merge first (AFK-14298). */
  mergedFrom?: RequestRef[];
  /** Its place in the order the last tidy gave its team's open requests (AFK-14298). */
  tidy?: TidyRank | null;
}

/** The most of each part of a request: a need is a sentence or two, not a brief. */
export const REQUEST_LIMITS = { title: 200, need: 1000, why: 2000, knownLine: 500, source: 300, known: 20, for: 20 } as const;

/** A request as its page draws it: the hold's own pieces, read for the reader. */
export interface RequestView {
  kind: RequestKind;
  need: string;
  why: string;
  known: KnownLine[];
  /**
   * Its team, with the path of the team's record and who holds it, by name
   * and id, and its client; null where the team has been removed. `holds`
   * says the reader holds it, cut for each reader (AFK-14296).
   */
  team: { id: string; name: string; href: string; holder: string | null; holderId?: string | null; clientId?: string; holds?: boolean; inboxHref?: string; apart?: boolean } | null;
  /** Its raises and answers, oldest first (AFK-14296); absent from a server before part C. */
  events?: RequestEvents;
  /** The daily check's stall line on it, in words, where there is one (AFK-14296). */
  stall?: string | null;
  /** The next conversation with its team, where its holder set one (AFK-14296). */
  nextConversationAt?: string | null;
  /**
   * When it is needed: now where a Do on waiting work is parked on it, else
   * a hard date the team set, else the earliest start Plan's schedule gives
   * the waiting work; null where none of those is known. `work` names the
   * waiting work only where it is on the request's own list.
   */
  neededBy: { now: true; work: string | null } | { date: string; set: "team"; source: string } | { date: string; set: "plan"; work: string | null } | null;
  /** On the tracker route, the linked todo as a need whose issue `IssueThread` draws, with when afk filed it. */
  tracker: { need: TodoNeed; filedAt: string } | null;
  closed: TodoRequest["closed"];
  /** The requests a tidy merged into this one (AFK-14298), cut for the reader. */
  mergedFrom?: MergedFrom;
  /** Merged by a tidy (AFK-14298): the request it was merged into, cut for the reader. */
  mergedInto?: RequestNamed | null;
}

/**
 * How a request was raised, an answer came, or a conversation was had
 * (AFK-14296): at a meeting, on Teams, by email, on a call, or typed into
 * afk by the team itself. A tracker's answer comes through the linked
 * todo's route (AFK-14295), never as one of these.
 */
export type ConversationHow = "meeting" | "teams" | "email" | "call" | "typed";

export const CONVERSATION_HOWS = ["meeting", "teams", "email", "call", "typed"] as const satisfies readonly ConversationHow[];

/** The ways a holder raises a request: never typed into afk, which only the team itself does. */
export const RAISE_HOWS = ["meeting", "teams", "email", "call"] as const satisfies readonly ConversationHow[];

/** Each how as a pill and a History row say it: "at a meeting", "on Teams". */
export const HOW_WORDS: Record<ConversationHow, string> = { meeting: "at a meeting", teams: "on Teams", email: "by email", call: "on a call", typed: "typed in afk" };

/** Each how as a press's segment names it. */
export const HOW_LABEL: Record<ConversationHow, string> = { meeting: "Meeting", teams: "Teams", email: "Email", call: "Call", typed: "Typed in afk" };

/** Whether an answer answers the request: in full closes it done, in part keeps it open, a no closes it won't do. */
export type AnswerFullness = "full" | "part" | "no";

export const ANSWER_FULLNESS = ["full", "part", "no"] as const satisfies readonly AnswerFullness[];

/** A raise of a request: when, how and by whom; the conversation it was part of, where it was one. */
export interface RequestRaise {
  id: string;
  at: string;
  how: ConversationHow;
  by: { id: string | null; name: string } | null;
  conversationId: string | null;
}

/**
 * How an answer came: one of the ways a conversation is had, or found
 * elsewhere, in a document or another todo, by a tidy before a conversation
 * (AFK-14298), which is no conversation with the team.
 */
export type AnswerHow = ConversationHow | "elsewhere";

/**
 * Where an answer found elsewhere was found (AFK-14298): a document, or a
 * todo, with the conversation's date the tidy was for. Whole, as the store
 * keeps it; a reader's cut leaves `docId` and `title`, or `ref`, null where
 * they can't open it, and keeps a product's name only for the team's holder.
 */
export type AnswerSource =
  | { kind: "doc"; docId: string | null; title: string | null; productId: string | null; clientId: string | null; tidiedFor: string }
  | { kind: "todo"; todoId: string | null; ref: string | null; productId: string | null; productName: string | null; tidiedFor: string };

/**
 * An answer to a request, in the team's words: who said them, when, how,
 * whether it answers in full, in part or is a no, who recorded it, the
 * conversation it was, and the earlier answer it corrects, if any. One a
 * tidy found elsewhere names where (`source`).
 */
export interface RequestAnswer extends Omit<RequestRaise, "how"> {
  how: AnswerHow;
  source?: AnswerSource | null;
  words: string;
  saidBy: string;
  fullness: AnswerFullness;
  corrects: string | null;
  recordedAt: string;
}

/** A request's raises and answers, oldest first: what its position, its page and its History read. */
export interface RequestEvents {
  raises: RequestRaise[];
  answers: RequestAnswer[];
}

/**
 * The longest an answer in the team's words may be, and who said it. Every
 * answer standing on a request is sent whole in the team's brief and on the
 * request's page, so the words are a note's few paragraphs, 2,000
 * characters, as `TEAM_NOTE_MAX` holds a team's note: the brief's folded
 * answers (`BRIEF_ANSWERED_MAX` of them) then stay near 100 KB at most.
 * Who said it is a team person's name and role, two `TEAM_PERSON_MAX`s.
 */
export const ANSWER_LIMITS = { words: 2000, saidBy: 160 } as const;

/**
 * The most requests one Mark raised… takes: each costs the press about four
 * statements in its one transaction (the lock, the insert, joining the day's
 * conversation, Audit's row), so 50 keeps a press near 200 statements while
 * holding every request a team has open at once, which runs to a dozen or so.
 */
export const RAISE_BATCH_MAX = 50;

export type { RequestPlace, RequestSignal } from "./request-signal";
