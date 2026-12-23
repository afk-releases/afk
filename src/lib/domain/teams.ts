import type { Actor, RoleScope } from "./jobs";
import type { ConversationHow, KnownLine, MergedFrom, RequestEvents, RequestKind, RequestView, TodoRequest } from "./requests";
import type { LinkedIssue } from "./todos";

/**
 * A client's teams (AFK-14294, part A of AFK-14150's plan): the teams
 * outside afk that a client's work waits on, each a record at client level
 * and never work. afk keeps a team's people by name and role alone, since it
 * never contacts them; the person on the client's side who holds the
 * relationship is the team's holder.
 */

/** One of a team's people: a name and a role, and nothing that reaches them. */
export interface TeamPerson {
  name: string;
  role: string;
}

/** A note on how a team works, by whom and when. */
export interface TeamNote {
  id: string;
  text: string;
  by: Actor | null;
  at: string;
  /** The conversation it was learnt from, by id and when it was, where a `conversation` session noted it (AFK-14297). */
  from?: { id: string; at: string; how: ConversationHow };
}

/**
 * An unmanaged product a team runs, as a reader of the team sees it: by
 * name, and `opens` only where a role of theirs reaches the product, so the
 * record draws it and its Working agreement as links only for them. For
 * anyone else its `id` and `slug` are null: its name alone, as plain words.
 */
export interface TeamProduct {
  id: string | null;
  name: string;
  slug: string | null;
  opens: boolean;
  /** The accepted Working agreement's document, where there is one and the reader opens the product. */
  agreement?: { docId: string; acceptedAt: string | null } | null;
}

/** A team as its record and the Teams page draw it. */
export interface Team {
  id: string;
  clientId: string;
  name: string;
  people: TeamPerson[];
  /** The person who holds the relationship; null for nobody. */
  holder: Actor | null;
  /** Set where the holder no longer holds any role under the client (AFK-14780): the gate admits them to nothing as holder, so the team needs a new one. */
  holderHoldsNoRole?: true;
  products: TeamProduct[];
  /**
   * Where the client keeps its products apart (`clients.products_apart`),
   * the products it runs that the reader can't open, counted rather than
   * named; absent otherwise.
   */
  hiddenProducts?: number;
  /** The next conversation's date, where its holder has set one. */
  nextConversationAt: string | null;
  createdAt: string;
}

/** A team as its record draws it: a page of its notes too, and how many are older than the page. */
export interface TeamRecordView extends Team {
  /** A page of `TEAM_NOTES_SHOWN` notes, oldest first: the newest, or those before the note a read named (`?before=`). */
  notes: TeamNote[];
  /** How many notes are older than the page, so the record says how many it doesn't show. */
  notesOlder: number;
  /** Its newest `TEAM_CONVERSATIONS_SHOWN` conversations, newest first (AFK-14296); the first is when it was last heard from. */
  conversations?: TeamConversation[];
  /** Its Guest seats (AFK-14304): who holds or belongs to it as a Guest, and who an Admin named for it before their first sign-in. */
  seats?: TeamSeat[];
}

/**
 * A Guest seat on a team (AFK-14304): a person who holds Guest at the
 * team's client as one of its people, or someone an Admin named for it
 * before their first sign-in, as its holder or one of its people. By name
 * alone: the address an Admin entered stays on People.
 */
export interface TeamSeat {
  name: string;
  /** The team's person row it stands for, where it was made from one. */
  rowName: string | null;
  /** The Guest's person, once they have signed in; null while pending. */
  personId: string | null;
  /** The entry, while they haven't signed in yet; null once they have. */
  pendingId: string | null;
  /** Named as the team's holder, before their first sign-in. */
  asHolder: boolean;
}

/**
 * The longest a team's name may be: a product's own, 80, as New product
 * holds it (`POST /api/products`), since a team made for an unmanaged
 * product takes its name, and the name heads a row on Teams and a push's title.
 */
export const TEAM_NAME_MAX = 80;
/** The longest one of a team's people's name or role may be: a team's own name's, since each sits on one row of the record beside the other. */
export const TEAM_PERSON_MAX = TEAM_NAME_MAX;
/**
 * The most people a team keeps: the list sends each team's people whole on
 * every look, so at most 50 rows of two fields of 80, about 8 KB a team,
 * where a team's people are the few who speak for it.
 */
export const TEAM_PEOPLE_MAX = 50;
/**
 * The longest a note may be: a few paragraphs on how a team works, 2,000
 * characters, so a record's page of `TEAM_NOTES_SHOWN` notes stays under
 * 40 KB however long a team's history grows.
 */
export const TEAM_NOTE_MAX = 2000;
/** How many of a team's notes one read of its record sends: the newest, and Show older reads as many before the oldest shown. */
export const TEAM_NOTES_SHOWN = 20;

/**
 * A team a session proposed (AFK-14771, part M of AFK-14150's plan): a
 * team row's fields and where the session read them, never a product and
 * never a way to reach its people. A person adds it, as proposed or
 * changed, or doesn't; a session never adds one.
 */
export interface TeamDraft {
  name: string;
  people: TeamPerson[];
  /** Someone with a role at the client or at one of its products as the session named them; null for nobody. */
  holder: Actor | null;
  /** Where the session read it: words, and the document they are in where it named one, by title and whose tree holds it as it proposed. */
  source: { where: string; doc: { id: string; title: string; owner: RoleScope } | null };
}

/** Where a proposed team stands: waiting, added as proposed, added as changed, or not added. */
export type TeamProposalState = "open" | "added" | "changed" | "not_added";

/** A proposed team as the store keeps it, with who proposed it and how it settled. */
export interface TeamProposal {
  id: string;
  clientId: string;
  /** The session that proposed it. */
  sessionId: string;
  /** Its todo, where a Do proposed it. */
  todoId: string | null;
  /** The product the session was on, where it was on one. */
  productId: string | null;
  draft: TeamDraft;
  state: TeamProposalState;
  /** The team it made, once added. */
  teamId: string | null;
  settledBy: Actor | null;
  settledAt: string | null;
  /** Why it wasn't added, where the person said. */
  reason: string | null;
  /** What the person changed before adding it, a line each. */
  changes: string[];
  createdAt: string;
}

/** How many teams one `ask_questions` call proposes at most: the four questions a call asks, since each is an Inbox item of its own. */
export const TEAM_PROPOSALS_MAX = 4;
/** The longest `where` a proposal says it read a team: a line under its facts, as a question's header and a document's row would say it. */
export const TEAM_SOURCE_MAX = 200;
/** The longest reason a person gives for not adding a proposed team: a few sentences, as a loose end's No takes. */
export const TEAM_REASON_MAX = 1000;

/** Someone who may hold a team: their name, and the role that lets them, as the add dialog lists them. */
export interface HolderCandidate extends Actor {
  /** "Member at acme-shop", "Admin at Acme Ltd": their role and where it is held. */
  role: string;
}

/** A client's unmanaged product, with the team it runs under, as an Admin ties one to a team. */
export interface UnmanagedChoice {
  id: string;
  name: string;
  teamId: string | null;
}

/** What `GET /api/clients/<id>/teams` answers: the Teams page, read on every nudge. */
export interface TeamsPayload {
  client: { id: string; slug: string; name: string };
  teams: Team[];
  /** Whether the client keeps its products apart, which the cut reads. */
  apart: boolean;
  /** Whether the reader steers at the client, so adds a team and names holders. */
  steers: boolean;
  /** Whether the reader is an Admin there, so ties products to a team and removes one. */
  admin: boolean;
}

/** What `GET /api/teams/<id>` answers: a team's record. */
export interface TeamPayload extends Omit<TeamsPayload, "teams"> {
  team: TeamRecordView;
  /** Whether the reader may edit the record: whoever steers at the client, or the team's holder (`addressed`). */
  edits: boolean;
  /** Whether the reader holds the team. */
  holds: boolean;
  /** Whether the reader opens the client's documents, so a filed conversation's transcript is a link for them (AFK-14297). */
  readsDocs?: boolean;
}

/** What `GET /api/clients/<id>/teams/choices` answers, read as a dialog opens: who may hold a team, and, to an Admin, the client's unmanaged products. */
export interface TeamChoices {
  candidates: HolderCandidate[];
  unmanaged?: UnmanagedChoice[];
  /** To an Admin of the client (AFK-14304): who holds Guest there, whom an Admin alone names as a holder or links to a person row. */
  guests?: HolderCandidate[];
  /** Whether the reader may name someone not in afk yet: an Admin of the client while *Roles from ⟨provider⟩ only* is off. */
  namesPending?: boolean;
}

/**
 * A conversation with one or more of a client's teams (AFK-14296): when,
 * how, the teams there, a title and notes where there are any, whether it
 * was typed into afk or filed from a transcript or notes (part D), who
 * recorded it, and how many answers and raises it gave.
 */
export interface TeamConversation {
  id: string;
  at: string;
  how: ConversationHow;
  title: string | null;
  notes: string | null;
  recorded: "typed" | "filed";
  /** A filed conversation's transcript or notes, a document in the client's tree under `conversations/` (AFK-14297); null on a typed one. */
  transcriptDocId?: string | null;
  /** How far a filed conversation has been read (AFK-14297): afk reading it, read, or not read yet, its reader having ended without recording; absent on a typed one. */
  read?: ConversationRead;
  by: Actor | null;
  teams: { id: string; name: string }[];
  /** The answers and raises it gave, each with the request's title, oldest first. */
  gave: { kind: "answer" | "raise"; requestId: string; requestTitle: string; productId: string; words: string | null; saidBy: string | null }[];
}

/** How far a filed conversation has been read (AFK-14297). */
export type ConversationRead = "reading" | "read" | "not_read";

/**
 * How many of a team's conversations its record lists: the newest 20, as
 * `TEAM_NOTES_SHOWN` takes notes, since the record is read on every nudge.
 * Each carries what it gave, a day's raises and answers with the answers'
 * words, so a page of 20 stays bounded however long the team's history.
 */
export const TEAM_CONVERSATIONS_SHOWN = 20;

/** The stall lines the daily check puts on a team's item (AFK-14296, Laurence's answer 4): their kinds. */
export type StallKind = "not_raised" | "unanswered" | "quiet" | "kickoff";

/** A stall line as the store keeps it: its key (the kind, and the request's id for a request's line) and since when. */
export interface StoredStall {
  key: string;
  since: string;
}

/**
 * A piece of work waiting on a team's request, as one reader sees it
 * (AFK-14296; the Security standard's *Scopes*, Security lead AFK-14302's
 * bounds): its ref and link where a role of theirs opens it; for the team's
 * holder, its title and product as plain words, only on the products of the
 * team's own client and never where that client keeps them apart; and
 * otherwise nothing but the count `hidden` gives.
 */
export interface BriefWork {
  ref: string | null;
  title: string;
  product: string;
}

/** A request as the team's item draws it, cut for one reader. */
export interface BriefRequest {
  id: string;
  /** Its ref, and whether the reader opens its page. */
  ref: string;
  opens: boolean;
  title: string;
  kind: RequestKind;
  need: string;
  known: KnownLine[];
  /** Raises and answers, oldest first. */
  events: RequestEvents;
  /** Its stall line's words, where the daily check put one on it. */
  stall: string | null;
  neededBy: RequestView["neededBy"];
  /** The open work waiting on it, as the reader sees it, and how many more they can't. */
  unblocks: BriefWork[];
  hidden: number;
  /** On the tracker route: the issue's key and the tracker's name. */
  tracker: { key: string; tool: string } | null;
  state: "open" | "closed";
  closed: TodoRequest["closed"];
  /** The requests a tidy merged into this one (AFK-14298), cut for the reader; absent where none. */
  merged?: MergedFrom;
}

/**
 * An open linked issue on an unmanaged product a team runs (AFK-14305, part
 * J of AFK-14150's plan): a request raised through the team's tracker, read
 * beside the team's requests. One a request raised is that request's, and
 * isn't read as one of these.
 */
export interface StoredTeamIssue {
  id: string;
  ref: string;
  title: string;
  productId: string;
  productName: string;
  teamId: string;
  createdAt: string;
  issue: LinkedIssue;
  /** When the team last replied on it, where it has. */
  lastTeamReplyAt: string | null;
}

/** A Working agreement the team paused with its stop label, on a product it runs (AFK-14305): since when. */
export interface StoredTeamPause {
  teamId: string;
  productId: string;
  productName: string;
  pausedAt: string;
}

/** A linked issue as the team's item draws it, cut for one reader (AFK-14305). */
export interface BriefIssue {
  id: string;
  /** Its ref, and whether the reader opens its page. */
  ref: string;
  opens: boolean;
  title: string;
  /** PAY-1482, the tracker's name, and the issue's page: null on a restricted issue, as the todo pane keeps it. */
  key: string;
  tool: string;
  url: string | null;
  restricted: boolean;
  /** The tracker's own word for its state, where the issue sweep has read one. */
  raw: string | null;
  filedAt: string;
  lastReplyAt: string | null;
  /** Why afk can't follow it any more, where the hourly look found it gone. */
  gone: string | null;
  /** The No reply line, once afk's one follow-up drew no reply either. */
  silence: string | null;
  unblocks: BriefWork[];
  hidden: number;
}

/**
 * An open Ask naming the team (AFK-14303), as the team's item draws it
 * beside the requests, cut for one reader as a request is: a form or ticket
 * the team's process requires, which the Ask's owner submits.
 */
export interface BriefAsk {
  id: string;
  ref: string;
  opens: boolean;
  title: string;
  /** Its steps ticked, of all its steps. */
  ticked: { done: number; of: number };
  neededBy: RequestView["neededBy"];
  unblocks: BriefWork[];
  hidden: number;
}

/** A filed conversation not read yet, as the team's item lists it (AFK-14460): afk reading it, or not read yet. */
export interface BriefUnread {
  id: string;
  at: string;
  how: ConversationHow;
  title: string | null;
  read: Exclude<ConversationRead, "read">;
}

/** What `GET /api/teams/<id>/brief` answers: the team's item's pane, the brief that is always current. */
export interface TeamBrief {
  client: { id: string; slug: string; name: string };
  team: Team;
  lastMet: { at: string; how: ConversationHow; title: string | null } | null;
  /** The holder an Admin named before their first sign-in (AFK-14304), by `holderKey`'s id: whom the foot names and Assign… holds to while nobody holds it in afk (AFK-14974). */
  named?: Actor | null;
  /** The team's own stall lines: no conversation for a while, never met, or a Working agreement it paused (AFK-14305). */
  stalls: { key: string; words: string }[];
  /** Its open requests: in a tidy's order while it holds, then the soonest needed first. */
  requests: BriefRequest[];
  /** Its open linked issues, requests raised through a tracker, oldest first (AFK-14305). */
  issues: BriefIssue[];
  /**
   * Where a tidy's order holds (AFK-14298): the conversation's date it was
   * made for, and whether requests filed since follow it, needed soonest
   * first. Null where the list is needed soonest first alone.
   */
  order?: { for: string; later: boolean } | null;
  /** The open Asks naming it (AFK-14303), the soonest needed first. */
  asks: BriefAsk[];
  /** Its requests answered or refused in the last 30 days, newest first. */
  answered: BriefRequest[];
  /** Its filed conversations not read yet, among its newest `TEAM_CONVERSATIONS_SHOWN`, newest first (AFK-14460): the item lists each, with Read it again where afk isn't reading it. */
  unread: BriefUnread[];
  /** Where the client keeps its products apart, the open requests, linked issues and Asks on products the reader can't open, counted. */
  hiddenRequests: number;
  /** Whether the reader may press: the holder, or the client's Admins while nobody holds it (the routes admit Admins always). */
  presses: boolean;
  /** Whether the reader is one of the team's people who holds Guest (AFK-14304): they record answers typed in afk, and press nothing else. */
  answersTyped?: boolean;
  holds: boolean;
  /** Whether the reader is an Admin of the client: who names a new holder with Assign…, beside anyone who steers there. */
  admin: boolean;
  steers: boolean;
  /** Whether the reader steers at the client or at any of its products: a reader who doesn't reads as a Viewer there. */
  steersUnder: boolean;
}

/**
 * How long an answered request stays in its team's item, folded under
 * Answered: 30 days, twice the 14 days with no conversation that the daily
 * check flags, so an answer that ended a stall still reads there while the
 * holder prepares the next conversation. The design draws Answered folded
 * and names no figure.
 */
export const BRIEF_ANSWERED_DAYS = 30;

/**
 * The most answered requests the brief folds, newest first: each is sent
 * with its answers whole (`ANSWER_LIMITS`), so 50 keeps the brief's
 * answered part near 100 KB, read on every nudge while the pane is open.
 */
export const BRIEF_ANSWERED_MAX = 50;

/** Whom a team is with (AFK-14974): its holder, or a holder named before sign-in under `holderKey`'s id; null for nobody. */
export type HolderNow = Actor | null;

/** A holder named before sign-in, by the id an assign's `from` names it with: `pending:<entry id>`. */
export const holderKey = (named: { pendingId: string }): string => `pending:${named.pendingId}`;

/** Whether a holder's id is `holderKey`'s: one named before sign-in, who has no face in afk yet. */
export const isNamedKey = (id: string): boolean => id.startsWith("pending:");

/** A press on a team's holder made on a read that no longer stands (AFK-14974): whom the team is with now. */
export class HolderMoved extends Error {
  readonly now: HolderNow;
  constructor(now: HolderNow) {
    super("The team's holder changed since it was read.");
    this.now = now;
  }
}
