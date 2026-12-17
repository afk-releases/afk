import type { Actor } from "./jobs";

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
}

/** What `GET /api/clients/<id>/teams/choices` answers, read as a dialog opens: who may hold a team, and, to an Admin, the client's unmanaged products. */
export interface TeamChoices {
  candidates: HolderCandidate[];
  unmanaged?: UnmanagedChoice[];
}
