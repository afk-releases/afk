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

/** Filing order: oldest first, and by id where two were filed at once. */
const filingOrder = (a: Pick<PolicyAmendment, "id" | "createdAt">, b: Pick<PolicyAmendment, "id" | "createdAt">) =>
  a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);

/**
 * Waiting amendments grouped into the sets they are accepted in
 * (AFK-13045), and in which the Inbox draws them: the sets `with` links
 * (`linkedSets`), each joined with the others carrying the same decision
 * (AFK-14538), so one decision is one item whoever linked what. A linked set
 * that would break a set limit there (`setLimit`), such as one holding a
 * first draft, or a rewrite beside another change to its document, stays
 * apart, and the rest still join. Each set is in filing order, and the sets
 * in the order of their oldest member.
 */
export function amendmentSets<A extends Pick<PolicyAmendment, "id" | "trustTodoId" | "createdAt" | "with" | "decision" | "document" | "rewrites" | "creates">>(waiting: readonly A[]): A[][] {
  const linked = linkedSets(waiting);
  const joinedInto = new Map<A[], A[]>();
  for (const group of byDecision(linked)) {
    const joining = joinable(group);
    const joined = joining.flat().sort(filingOrder);
    for (const set of joining) joinedInto.set(set, joined);
  }
  // A joined set stands where its oldest linked set did.
  const sets = new Set(linked.map((s) => joinedInto.get(s) ?? s));
  return [...sets];
}

/** Linked sets grouped by the decision each carries, in the order of their oldest; a set carrying none is in no group. */
function byDecision<A extends Pick<PolicyAmendment, "decision">>(linked: A[][]): A[][][] {
  const groups = new Map<string, A[][]>();
  for (const set of linked) {
    const d = setDecision(set);
    const key = d && `${d.kind}:${d.id}`;
    if (key) groups.set(key, [...(groups.get(key) ?? []), set]);
  }
  return [...groups.values()];
}

/**
 * The linked sets of one decision's group that join (AFK-14538): each set
 * holding the member that breaks a limit leaves, until none breaks, and
 * none joins where a set carries a second decision, which filing refuses,
 * so nothing is guessed.
 */
function joinable<A extends Pick<PolicyAmendment, "decision" | "document" | "rewrites" | "creates">>(group: A[][]): A[][] {
  let joining = group;
  for (let limit = setLimit(joining.flat()); limit && joining.length > 1; limit = setLimit(joining.flat())) {
    if (limit.limit === "decisions") return [];
    const breaker = limit.member;
    joining = joining.filter((s) => !s.includes(breaker));
  }
  return joining;
}

/**
 * Waiting amendments grouped by `with` alone (AFK-13045): two are in one
 * set where either names the other's trust todo, and a set holds everything
 * linked to it so. What a filing names is checked against these. Each set
 * is in filing order, and the sets in the order of their oldest member. One
 * that names nothing, and nothing names, is a set of one.
 */
export function linkedSets<A extends Pick<PolicyAmendment, "id" | "trustTodoId" | "createdAt" | "with">>(waiting: readonly A[]): A[][] {
  const ordered = [...waiting].sort(filingOrder);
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

/** A set limit a set breaks (AFK-13045), with the member that breaks it where one does. */
export type SetLimit<M> = { limit: "decisions"; count: number } | { limit: "first"; member: M } | { limit: "rewrite"; member: M };

/**
 * The limit a set of two or more breaks, or null (AFK-13045): a set carries
 * one decision at most, a first draft stands in none, since it is reviewed
 * whole on a pane of its own, and a rewrite stands beside no other member on
 * its document, since its version guard can't hold once another member
 * writes there. The one decider for what a filing may join (`setRefusal`)
 * and for which amendments carrying one decision the Inbox draws together
 * (`amendmentSets`, AFK-14538).
 */
export function setLimit<M extends Pick<PolicyAmendment, "decision" | "document" | "rewrites" | "creates">>(set: readonly M[]): SetLimit<M> | null {
  if (set.length < 2) return null;
  const decisions = new Set(set.flatMap((a) => (a.decision ? [`${a.decision.kind}:${a.decision.id}`] : [])));
  if (decisions.size > 1) return { limit: "decisions", count: decisions.size };
  const first = set.find((a) => a.creates);
  if (first) return { limit: "first", member: first };
  const rewrite = set.find((a) => a.rewrites != null && set.some((b) => b !== a && b.document === a.document));
  return rewrite ? { limit: "rewrite", member: rewrite } : null;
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
