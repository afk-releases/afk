/* ---------- the signed documents' amendments, as drafted and answered ---------- */

import type { AmendedDocument } from "./amendments";
import type { Actor } from "./jobs";
import type { RelationshipWrite } from "./sessions";

/**
 * An amendment's record, above the sessions slice whose relationship writes
 * it carries; which document it edits sits below, in `amendments.ts`, for the
 * todos that name it (AFK-5229).
 */

/**
 * One Ops policy amendment the ops manager drafted on a trust todo (AFK-526,
 * part 2 of AFK-522's plan): an exact edit of the accepted policy, waiting
 * for the sitting instead of on the user's card. `outcome` is null while it
 * is pending; `refused` is an Accept that found the policy had moved, or a
 * rewrite settled once its document moved (AFK-6983), or an edit another
 * write left no longer applying (AFK-10265), so nothing was written, and
 * `superseded` a redraft or a trust todo closed under it.
 */
export const AMENDMENT_OUTCOMES = ["accepted", "rejected", "redirected", "refused", "superseded"] as const;

export type AmendmentOutcome = (typeof AMENDMENT_OUTCOMES)[number];

export interface PolicyAmendment {
  id: string;
  productId: string;
  trustTodoId: string;
  /** The ops manager session that drafted it — the writer the accepted edit is recorded under. */
  sessionId: string | null;
  oldString: string;
  newString: string;
  replaceAll: boolean;
  outcome: AmendmentOutcome | null;
  /** The user's line, or why it was refused or superseded. */
  note: string | null;
  createdAt: string;
  handedAt: string | null;
  answeredAt: string | null;
  /** The person who accepted or declined it, and their name then (AFK-1036); null where no person did. */
  answeredBy: Actor | null;
  toldAt: string | null;
  /** The signed document it edits (AFK-1004): the Ops policy, the Security standard, the Quality register (AFK-2051), or the Balance standard (AFK-2421). */
  document: AmendedDocument;
  /** The relationship writes an Architecture change carries (AFK-2428), applied by its Accept; empty on every other amendment. */
  relationships: RelationshipWrite[];
  /**
   * A first draft (AFK-3547): it creates its document rather than editing
   * one, its `oldString` empty and its `newString` the whole draft, and its
   * Accept inserts the document, refused where one was accepted meanwhile.
   */
  creates: boolean;
  /**
   * A rewrite (AFK-6983): the accepted version of its document that its
   * whole new text replaces, its `oldString` empty and its `newString` the
   * whole text. Its Accept writes only while that version is still the
   * accepted one; once another is accepted first, it settles at once as
   * `refused`. Null on an edit and a first draft.
   */
  rewrites: number | null;
  /**
   * The version its Accept wrote, a rewrite's (AFK-6983), an edit's or a first
   * draft's (AFK-10238), or a notice's write (AFK-7227); null until then, and
   * on an Accept from before AFK-10238 that its backfill couldn't match.
   */
  wrote: number | null;
  /**
   * A notice (AFK-7227): a Security standard change filed as narrowing that
   * afk's judge found only narrows, written at once with no Accept, its
   * `outcome` `accepted` and `answeredBy` null. Null on every other amendment.
   */
  notice: AmendmentNotice | null;
}

/** How a notice was written, and whether a person undid it (AFK-7227). */
export interface AmendmentNotice {
  /** When it was written. */
  at: string;
  /** The judge's line on why it only narrows. */
  judged: string;
  /**
   * The lines it changed, with one line either side, as they read before and
   * after: Undo puts `before` back in place of `after`, while the standard
   * still holds `after` exactly once.
   */
  before: string;
  after: string;
  /** When anyone first opened it: History reads "1 new" until then. */
  openedAt: string | null;
  /** A person's Undo, where one was given. */
  undone: { at: string; by: Actor | null; note: string; version: number | null } | null;
}

/**
 * Whether a waiting edit still applies to its document as written: why not,
 * or null. `applyAmendment`'s own test, line labels and a Working
 * agreement's check included, handed to the store by its caller
 * (AFK-10265), since the store can't read it.
 */
export type StaleEditCheck = (content: string, edit: { oldString: string; newString: string; replaceAll: boolean }) => string | null;
