/* ---------- the signed documents' amendments, as drafted and answered ---------- */

import type { AmendedDocument } from "./amendments";
import type { Actor } from "./jobs";
import type { RelationshipWrite } from "./relationships";
import type { DeclaredToolSpec } from "./declared-tools";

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
  /**
   * The other trust todos, by id, whose waiting amendments this one is
   * accepted with (AFK-13045): every waiting amendment linked to another
   * this way, whichever side named it, is one set, answered once. A redraft
   * keeps them. Empty on an amendment that names none.
   */
  with: string[];
  /** The earlier decision it carries (AFK-13045), or null where it names none: a new decision. */
  decision: AmendmentDecision | null;
  /** The other amendments answered with it, by id, once its set was answered (AFK-13045); empty where it was answered alone, or not yet. */
  answeredWith: string[];
  /**
   * The tool declaration it licenses (AFK-13479), shown in full on its
   * Amendment item, or null where it carries none. A person's Accept of it
   * covers one later `set_tool` that matches it word for word, on the
   * Security standard's *Card answers* terms (`tool-licence.ts`). A redraft
   * keeps it.
   */
  tool: LicensedTool | null;
  /** Once a `set_tool` spent its Accept (AFK-13479): when, and the session that called it; null until then. */
  toolSpent: { at: string; sessionId: string } | null;
}

/** A tool declaration an amendment carries (AFK-13479): its name and spec, word for word as `set_tool` takes them. */
export interface LicensedTool {
  name: string;
  spec: DeclaredToolSpec;
}

/** A decision an amendment carries (AFK-13045): an exploration's plan, by its document id, or a person's answer, by its stored question's id. */
export type AmendmentDecision = { kind: "plan"; id: string } | { kind: "answer"; id: string };

/**
 * Waiting amendments grouped into the sets they are accepted in
 * (AFK-13045): two are in one set where either names the other's trust todo
 * in `with`, and a set holds everything linked to it so. Each set is in
 * filing order, and the sets in the order of their oldest member. One that
 * names nothing, and nothing names, is a set of one.
 */
export function amendmentSets<A extends Pick<PolicyAmendment, "id" | "trustTodoId" | "createdAt" | "with">>(waiting: readonly A[]): A[][] {
  const ordered = [...waiting].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const byTrust = new Map(ordered.map((a) => [a.trustTodoId, a]));
  const root = new Map(ordered.map((a) => [a.id, a.id]));
  const find = (id: string): string => {
    let r = id;
    while (root.get(r) !== r) r = root.get(r)!;
    root.set(id, r);
    return r;
  };
  // Each link to a waiting amendment joins the two sets; a link to one not waiting joins nothing.
  const links = ordered.flatMap((a) => a.with.flatMap((trust) => (byTrust.has(trust) ? [[a.id, byTrust.get(trust)!.id] as const] : [])));
  for (const [a, b] of links) root.set(find(a), find(b));
  // Read in filing order, so each set's first member, and the sets' order, follow the oldest.
  const sets = new Map<string, A[]>();
  for (const a of ordered) {
    const r = find(a.id);
    if (!sets.has(r)) sets.set(r, []);
    sets.get(r)!.push(a);
  }
  return [...sets.values()];
}

/** How a member's note opens where another member's refusal kept its set unwritten (AFK-13045): the refused member's note is its own reason. */
export const SET_REFUSED = "nothing in the set was written:";

/** The one decision a set carries (AFK-13045): the first its members name, since filing refuses a set naming two. */
export function setDecision(set: readonly Pick<PolicyAmendment, "decision">[]): AmendmentDecision | null {
  return set.find((a) => a.decision)?.decision ?? null;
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
