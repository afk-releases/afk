import { amendmentIdsFor, getAmendment, listPendingAmendments, markAmendmentSet, pendingAmendmentFor } from "./store/bound/amendments";
import { getDeferredQuestion } from "./store/bound/deferred-questions";
import { getDoc } from "./store/bound/docs";
import { getProduct, getTodo, todosByIds } from "./store/bound/products";
import { getSession } from "./store/bound/sessions";
import { documentName } from "./amendments";
import { amendmentSets, type AmendmentDecision, type PolicyAmendment } from "./domain/policy-amendments";
import { type AmendedDocument } from "./domain/amendments";
import { type Todo } from "./domain/todos";

/**
 * Amendments accepted together (AFK-13045). A role filing one names the
 * other trust todos whose amendments it must be accepted with (`with`), on
 * any signed document of its product, and the earlier decision it carries:
 * an exploration's plan, or a person's answer. Every waiting amendment linked
 * to another by `with`, whichever side named it, is one set: the Inbox draws
 * it as one item, and one Accept writes every member or none
 * (`amendment-set-answers.ts`). This module checks what a filing names.
 */

/** What kind of amendment a filing makes: an edit, a rewrite of the whole document, or a first draft. */
export type AmendmentShape = "edit" | "rewrite" | "first";

/** What a role names when it files: refs of trust todos, and the decision as the tools take it. */
export interface SetNames {
  with?: string[];
  decision?: { plan?: string; answer?: string } | null;
}

/** The decision a tool's `decision` names, or null for none; throws where it names both or neither. */
export function decisionOf(raw: SetNames["decision"]): AmendmentDecision | null | undefined {
  if (raw === undefined || raw === null) return raw;
  if (raw.plan && raw.answer) throw new Error("decision names a plan or an answer, never both");
  if (raw.plan) return { kind: "plan", id: raw.plan.trim() };
  if (raw.answer) return { kind: "answer", id: raw.answer.trim() };
  throw new Error("decision names a plan, by its document id, or an answer, by the id of the stored question");
}

/**
 * Why a decision can't be carried by an amendment on this product, or null:
 * a plan is a document marked as a plan, drawn on this product or another of
 * its client; an answer is a stored question of this product or another of
 * its client that a person answered.
 */
export async function decisionRefusal(productId: string, decision: AmendmentDecision): Promise<string | null> {
  return decision.kind === "plan" ? await planRefusal(productId, decision.id) : await answerRefusal(productId, decision.id);
}

async function planRefusal(productId: string, id: string): Promise<string | null> {
  const doc = await getDoc(id).catch(() => null);
  if (!doc?.plan) return `${id} is no plan: name a plan by its document id, as read_todo lists a filer's plans`;
  const drawnOn = doc.productId ?? (doc.sessionId ? await sessionProduct(doc.sessionId) : null);
  return (await sameClient(productId, drawnOn)) ? null : `the plan ${id} was drawn on a product outside this one's client`;
}

async function answerRefusal(productId: string, id: string): Promise<string | null> {
  const question = await getDeferredQuestion(id).catch(() => null);
  if (!question) return `${id} is no stored question: name an answer by the whole id of the stored question`;
  if (!question.answeredBy) {
    return question.answeredAt ? `the question ${id} was answered by no person, so it carries no decision` : `the question ${id} is not answered yet`;
  }
  return (await sameClient(productId, question.productId)) ? null : `the question ${id} was asked on a product outside this one's client`;
}

/** Whether another product is this one, or another of its client. */
async function sameClient(productId: string, other: string | null): Promise<boolean> {
  if (!other) return false;
  if (other === productId) return true;
  const [mine, theirs] = await Promise.all([getProduct(productId), getProduct(other)]);
  return !!mine && theirs?.clientId === mine.clientId;
}

/** The product a session works on: its own, or its todo's; null for a client session's. */
async function sessionProduct(sessionId: string): Promise<string | null> {
  const session = await getSession(sessionId);
  if (session?.altitude === "product") return session.attachId;
  if (session?.altitude === "todo") return (await getTodo(session.attachId))?.productId ?? null;
  return null;
}

/** `with`'s refs as trust todo ids, each an open trust todo of this product holding a waiting amendment, never `self`. */
export async function withTrusts(productId: string, refs: readonly string[], self: string | null): Promise<string[]> {
  const waiting = new Set((await listPendingAmendments(productId)).map((a) => a.trustTodoId));
  const ids: string[] = [];
  for (const ref of refs) {
    const todo = await getTodo(ref.trim());
    const refusal = withRefusal(ref, todo, productId, self, waiting);
    if (refusal) throw new Error(`with names ${refusal}`);
    if (!ids.includes(todo!.id)) ids.push(todo!.id);
  }
  return ids;
}

/** Why `with` can't name this todo, after "with names ", or null. */
function withRefusal(ref: string, todo: Todo | null, productId: string, self: string | null, waiting: Set<string>): string | null {
  if (!todo || todo.productId !== productId) return `${ref}, which is no todo on this product`;
  if (todo.hold !== "trust") return `${todo.ref}, which is no trust todo`;
  if (todo.state !== "open") return `${todo.ref}, which is closed`;
  if (todo.id === self) return `${todo.ref}, the trust todo this amendment is on`;
  return waiting.has(todo.id) ? null : `${todo.ref}, which holds no amendment waiting for an answer`;
}

/** An amendment named so, as `setRefusal` reads it beside the ones already waiting. */
export interface SetCandidate {
  trustTodoId: string | null;
  with: string[];
  decision: AmendmentDecision | null;
  document: AmendedDocument;
  shape: AmendmentShape;
}

/**
 * Why an amendment named so can't stand in the set it would join, or null
 * (AFK-13045): a set carries one decision at most, a rewrite stands beside
 * no other member on its document, since its version guard can't hold once
 * another member writes there, and a first draft stands in none, since it
 * is reviewed whole on a pane of its own. Read against every amendment
 * waiting on the product, this one in place of the one its trust todo holds.
 */
export async function setRefusal(productId: string, candidate: SetCandidate): Promise<string | null> {
  const self = candidate.trustTodoId ?? "the new trust todo";
  const waiting = (await listPendingAmendments(productId)).filter((a) => a.trustTodoId !== self && !a.notice);
  const me = {
    id: "candidate",
    trustTodoId: self,
    createdAt: "~",
    with: candidate.with,
    decision: candidate.decision,
    document: candidate.document,
    rewrites: candidate.shape === "rewrite" ? 0 : null,
    creates: candidate.shape === "first",
  };
  const set = amendmentSets([...waiting, me]).find((s) => s.includes(me))!;
  if (set.length === 1) return null;
  return setShapeRefusal(set, await refsOf(set.filter((a) => a !== me).map((a) => a.trustTodoId)));
}

/** Why a set of two or more can't be answered together, naming its other members' refs, or null. */
function setShapeRefusal(set: readonly Pick<PolicyAmendment, "decision" | "document" | "rewrites" | "creates">[], refs: string): string | null {
  const decisions = new Set(set.flatMap((a) => (a.decision ? [`${a.decision.kind}:${a.decision.id}`] : [])));
  if (decisions.size > 1) return `the set it would join (${refs}) would carry ${decisions.size} decisions, and a set carries one: name the same decision, or file it apart`;
  if (set.some((a) => a.creates)) return `a first draft is accepted alone, so it can't be in a set (${refs}): name the set once the document is accepted`;
  const rewrite = set.find((a) => a.rewrites != null && set.some((b) => b !== a && b.document === a.document));
  if (rewrite) {
    return `a rewrite of the ${documentName(rewrite.document)} can't be accepted beside another change to it in the set (${refs}), since its version guard holds only while nothing else writes there`;
  }
  return null;
}

async function refsOf(trustIds: string[]): Promise<string> {
  const todos = await todosByIds(trustIds);
  return trustIds.map((id) => todos.get(id)?.ref ?? id).join(", ");
}

/** A filing or a redraft, as `namedSet` checks it: where the trust todo is still to be filed, `trust` is null. */
export interface Naming {
  productId: string;
  trust: { id: string } | null;
  names: SetNames;
  document: AmendedDocument;
  shape: AmendmentShape;
}

/**
 * What a filing or a redraft names, checked (AFK-13045): `with` as trust todo
 * ids and `decision` as the store takes it, each left out where the call
 * named it not, so a redraft keeps what its trust todo named. Throws where a
 * ref, the decision or the set it would join is refused.
 */
export async function namedSet(n: Naming): Promise<{ with?: string[]; decision?: AmendmentDecision | null }> {
  const decision = decisionOf(n.names.decision);
  const withIds = n.names.with === undefined ? undefined : await withTrusts(n.productId, n.names.with, n.trust?.id ?? null);
  const refusal = (decision ? await decisionRefusal(n.productId, decision) : null) ?? (await setRefusal(n.productId, await candidateOf(n, withIds, decision)));
  if (refusal) throw new Error(refusal);
  return { ...(withIds !== undefined ? { with: withIds } : {}), ...(decision !== undefined ? { decision } : {}) };
}

/** The amendment a naming would leave: what it names, and what the trust todo's newest amendment named where it names nothing. */
async function candidateOf(n: Naming, withIds: string[] | undefined, decision: AmendmentDecision | null | undefined): Promise<SetCandidate> {
  const newest = n.trust ? (await amendmentIdsFor(n.trust.id))[0] : undefined;
  const kept = newest ? await getAmendment(newest) : null;
  return {
    trustTodoId: n.trust?.id ?? null,
    with: withIds ?? kept?.with ?? [],
    decision: decision !== undefined ? decision : (kept?.decision ?? null),
    document: n.document,
    shape: n.shape,
  };
}

/**
 * Name a waiting amendment's set and decision again without redrafting its
 * text (AFK-13045): `draft_amendment` with only `with` or `decision`, so the
 * first of two can name the second once it is filed.
 */
export async function renameSet(productId: string, trust: Todo, names: SetNames): Promise<PolicyAmendment> {
  const pending = await pendingAmendmentFor(trust.id);
  if (!pending) throw new Error(`${trust.ref} holds no amendment waiting for an answer, so there is nothing to name a set or decision on: redraft it with its text`);
  const shape: AmendmentShape = pending.creates ? "first" : pending.rewrites != null ? "rewrite" : "edit";
  const named = await namedSet({ productId, trust, names, document: pending.document, shape });
  const marked = await markAmendmentSet(pending.id, named.with ?? pending.with, named.decision !== undefined ? named.decision : pending.decision);
  if (!marked) throw new Error(`${trust.ref}'s amendment was answered meanwhile`);
  return marked;
}

/** The tools' words for `with` and `decision` (AFK-13045), shared by every role's file_trust and draft_amendment. */
export const SET_WITH_WORDS =
  "The refs of the other trust todos on this product, each holding a waiting amendment to any signed document, that this amendment must be accepted with, where the change only holds if they all go in, such as a Security standard citation of a section the Ops policy amendment adds. The Inbox shows every amendment linked this way, whichever side named it, as one item with one Accept, which writes all of them or none; Decline and Change it… answer them all alike. Name them whenever a body would otherwise say \"accept both or neither\". A redraft that leaves it out keeps what the trust todo named. Never beside a rewrite on the same document.";

export const SET_DECISION_WORDS =
  "The earlier decision this amendment carries, where a person already made it: { plan: <document id> } for an exploration's plan (read_todo lists a filer's plans), or { answer: <id> } for a person's answer to a stored question, by the whole id of the question. The Inbox item leads with it as a link, so the person accepting checks the words against it. Leave it out only where this amendment is itself the decision: the Inbox marks it New decision. Every amendment in one set names the same decision, or none. null clears it; a redraft that leaves it out keeps what the trust todo named.";
