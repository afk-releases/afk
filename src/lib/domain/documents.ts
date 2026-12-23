/* ---------- documentation store ---------- */

import type { RoleJob, RoleScope } from "./jobs";
import type { Product } from "./products";
import type { TodoFiledBySession } from "./todos";

export interface DocMeta {
  id: string;
  /** The doc's owner: exactly one of these five is set — the altitude of its natural scope. */
  productId: string | null;
  clientId: string | null;
  /** Todo-owned docs are attachments: what a thinking pass settled about this one piece of intent. */
  todoId: string | null;
  /**
   * Session-owned docs are a session's own: a draft it is still working out
   * (AFK-234), its plan (AFK-1315, ADR 0089), or a record of the pass itself
   * (AFK-100). `plan` and `record` say which; neither is a draft.
   */
  sessionId: string | null;
  /**
   * A sixth owner, riding beside `productId` rather than replacing it (AFK-372's *Documents a
   * role owns*, AFK-374): set, this document is that role's own — excluded
   * from the tree's listing, writable only by a session doing that job on
   * this product. Null for every document the tree itself holds.
   */
  roleJob: RoleJob | null;
  /**
   * The session that wrote it (AFK-233) — provenance, not ownership, and
   * unbound, as `Todo.creatorSessionId` is. Null where a human wrote it or
   * it predates the column.
   */
  creatorSessionId: string | null;
  /**
   * Which of the two things a session-owned document is: a record — an account
   * of the pass, finished when written — rather than a draft (AFK-100, ADR
   * 0038). Always false at every other altitude, whose owner carries the tense
   * itself.
   */
  record: boolean;
  /**
   * A session-owned document its session made its plan (AFK-1315, ADR 0089):
   * what the todos it filed are worked from. Never true with `record`, and
   * always false at every other altitude.
   */
  plan: boolean;
  /**
   * An artefact (AFK-14482): a product's own document written for readers
   * outside afk, such as a client's high-level design, kept apart from the
   * product's tree. Every tree read leaves it out, and only a read naming
   * `artefact` lists it. Always false at every other altitude and on a
   * role's document.
   */
  artefact: boolean;
  title: string;
  /**
   * One line on what the document covers (AFK-1970): what a listing shows
   * beside the title, so a reader picks what to open without opening it.
   * "" where nobody has written one.
   */
  description: string;
  /** Slash-separated path within the owner ("" = owner's root). */
  folder: string;
  createdAt: string;
  updatedAt: string;
  /**
   * When the user accepted the body that now stands (AFK-437, adr/0046) —
   * set only on the ops manager's Ops policy, by the card every write to it
   * parks on, and null on every other document. Migration 65 stamped the two
   * policies that predate the card 2026-09-23, the day they were accepted.
   */
  acceptedAt: string | null;
  /**
   * Set on an artefact in the Docs page's list (AFK-14943) where a source its
   * newest version names has moved past the version it drew on, or been
   * deleted since: the row's *Sources changed* mark. Absent everywhere else.
   */
  sourcesChanged?: true;
}

/**
 * Whether a source has moved past the version an artefact's version drew on
 * (AFK-14943): the one decider of a source's `behind`, *Drawn from*'s
 * changed mark, the Docs page's mark and the artefact check. A deleted
 * source (`now` null) is no such move; `sourceChanged` takes both.
 */
export function sourceMovedOn(s: Pick<ArtefactSource, "version" | "now">): boolean {
  return s.now !== null && s.now > s.version;
}

/** Whether a source has moved on or been deleted since an artefact's version drew on it (AFK-14943). */
export function sourceChanged(s: Pick<ArtefactSource, "version" | "now">): boolean {
  return s.now === null || sourceMovedOn(s);
}

/** Whether any of an artefact version's sources has changed since it drew on it (AFK-14943): what marks it on the Docs page. */
export function sourcesChanged(sources: readonly Pick<ArtefactSource, "version" | "now">[]): boolean {
  return sources.some(sourceChanged);
}

/**
 * GET /api/docs/doc — a document with the session that wrote it named and
 * linked, as a page's byline says it (AFK-233).
 */
export interface DocWithWriter extends Doc {
  writtenBy: TodoFiledBySession | null;
  /** An artefact's sources at its newest version (AFK-14485); absent on any other document, and on an artefact that names none. */
  sources?: ArtefactSource[];
}

/**
 * Where an artefact goes in Confluence (AFK-14487): a space's key and the id
 * of the page it goes under, on the site its product's publish use names.
 * Never a URL or a host, so the connection's own check decides where afk
 * sends.
 */
export interface ArtefactPlace {
  space: string;
  parent: string;
  /** The id of a page someone made by hand there that the artefact takes over, where it names one (AFK-14937). */
  page?: string;
}

/**
 * A tree document an artefact's version drew on (AFK-14485): the version it
 * stood at when the artefact's write named it, and the version it stands at
 * now, null where it was deleted since, when `title` is the one its last
 * version had. It is behind where `now` is past `version`.
 */
export interface ArtefactSource {
  id: string;
  title: string;
  version: number;
  now: number | null;
  productId: string | null;
  clientId: string | null;
  /** Set where the reader holds no role at the client whose tree it is in: its id and title are taken out. */
  hidden?: boolean;
}

/** What a session did to a document after writing it (AFK-233). */
export type DocEditKind = "edit" | "move";

/**
 * One version of a document (AFK-1969): the document as it stood after one
 * write, with the owner it had then, which is the reach it is read under.
 * `kind` is the write: create, edit, move, accept, unaccept or delete, or
 * `found`, the text a write found where no version held it. A reader takes
 * a kind it doesn't know as it comes.
 */
export interface DocVersionMeta {
  documentId: string;
  version: number;
  kind: string;
  title: string;
  description: string;
  folder: string;
  /** Characters the write put in and took out of the text. */
  added: number;
  removed: number;
  /** The session that wrote it, where one did. */
  writerSessionId: string | null;
  /** The person whose yes an accept carries. */
  personId: string | null;
  personName: string | null;
  productId: string | null;
  clientId: string | null;
  todoId: string | null;
  sessionId: string | null;
  roleJob: string | null;
  record: boolean;
  plan: boolean;
  /** Whether the document was an artefact at this write (AFK-14482). */
  artefact: boolean;
  at: string;
}

/**
 * One row of a document's History on screen (AFK-1974), from
 * GET /api/docs/history: who wrote it, by the session's ref and title, or
 * the person whose yes an accept carries. `scope` is where the version was
 * written, which the reader's sight is checked against, and the route takes
 * it out before the row is sent.
 */
export interface DocHistoryRow {
  version: number;
  kind: string;
  at: string;
  title: string;
  folder: string;
  added: number;
  removed: number;
  writtenBy: TodoFiledBySession | null;
  acceptedBy: { id: string | null; name: string } | null;
  scope?: RoleScope | null;
}

/** GET /api/docs/history: a page of a document's versions, newest first. */
export interface DocHistoryPage {
  /** How many versions the document has: its newest version's number, 0 before its first write since versions. */
  count: number;
  versions: DocHistoryRow[];
  /** The version number to ask `before` for the page before, where there is one. */
  next: number | null;
}

/** One line of a diff's hunk (AFK-1974): kept, taken out or put in, with the changed stretch of a rewritten line marked as [start, end). */
export interface DiffLine {
  kind: "same" | "del" | "add";
  text: string;
  mark?: [number, number];
}

/** A run of lines around a change, under the headings it sits beneath; or a folded run of unchanged lines (`doc-diff.ts`). */
export type DiffPart =
  | { kind: "hunk"; heading: string | null; lines: DiffLine[] }
  /** `count` unchanged lines, and the lines themselves where they are short enough to send. */
  | { kind: "fold"; count: number; lines?: string[] };

/**
 * GET /api/docs/version: one version, redacted, with its diff against
 * `from` (the version before, by default), or, with `read`, its text whole.
 */
export interface DocVersionView {
  /** Set alone where the reader can't see where the version, or the one it is compared with, was written. */
  hidden?: true;
  version: DocHistoryRow;
  from: DocHistoryRow | null;
  parts?: DiffPart[];
  /** The diff was cut at `DIFF_SHOWN`: Read this version shows the whole text. */
  cut?: true;
  content?: string;
  /** The title and folder as they were at `from`, where the version changed them. */
  titleWas?: string;
  folderWas?: string;
}

/** A version with its text, rebuilt. */
export interface DocVersion extends DocVersionMeta {
  content: string;
}

/** One document a session wrote, edited or moved, and how many times each. */
export interface DocTouch {
  doc: DocMeta;
  written: boolean;
  edits: number;
  moves: number;
  /** The session's latest touch. */
  lastAt: string;
}

export interface DocSearchHit extends DocMeta {
  /** FTS snippet with «match» markers. */
  snippet: string;
}

/** A document: markdown stored in the database, rendered Confluence-style. */
export interface Doc extends DocMeta {
  content: string;
}

export interface ProductWithDocs extends Product {
  docs: DocMeta[];
}
