import { acceptAmendmentSet, amendmentIdsFor, getAmendment, listPendingAmendments, markAmendmentSet, pendingAmendmentFor, settleAmendmentSet } from "./store/bound/amendments";
import { getDeferredQuestion } from "./store/bound/deferred-questions";
import { getDoc } from "./store/bound/docs";
import { getProduct, getTodo, todosByIds } from "./store/bound/products";
import { getSession } from "./store/bound/sessions";
import { agreementCheckFor } from "./working-agreement-places";
import { documentName, staleEditCheck, writeOf, type AmendmentAnswer } from "./amendments";
import { amendmentSets, SET_REFUSED, setDecision, type AmendmentDecision, type PolicyAmendment } from "./domain/policy-amendments";
import { type AmendedDocument } from "./domain/amendments";
import { type Actor } from "./domain/jobs";
import { type Todo } from "./domain/todos";

/**
 * Amendments accepted together (AFK-13045). A role filing one names the
 * other trust todos whose amendments it must be accepted with (`with`), on
 * any signed document of its product, and the earlier decision it carries:
 * an exploration's plan, or a person's answer. Every waiting amendment linked
 * to another by `with`, whichever side named it, is one set: the Inbox draws
 * it as one item, and one Accept writes every member or none.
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
  if (raw === undefined) return undefined;
  if (raw === null) return null;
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
  const product = await getProduct(productId);
  const ours = async (otherProductId: string | null): Promise<boolean> =>
    otherProductId === productId || (!!otherProductId && (await getProduct(otherProductId))?.clientId === product?.clientId);
  if (decision.kind === "plan") {
    const doc = await getDoc(decision.id).catch(() => null);
    if (!doc?.plan) return `${decision.id} is no plan: name a plan by its document id, as read_todo lists a filer's plans`;
    if (!(await ours(doc.productId ?? (doc.sessionId ? await sessionProduct(doc.sessionId) : null)))) return `the plan ${decision.id} was drawn on a product outside this one's client`;
    return null;
  }
  const question = await getDeferredQuestion(decision.id).catch(() => null);
  if (!question) return `${decision.id} is no stored question: name an answer by the whole id of the stored question`;
  if (!question.answeredAt) return `the question ${decision.id} is not answered yet`;
  if (!question.answeredBy) return `the question ${decision.id} was answered by no person, so it carries no decision`;
  if (!(await ours(question.productId))) return `the question ${decision.id} was asked on a product outside this one's client`;
  return null;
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
  const waiting = await listPendingAmendments(productId);
  const ids: string[] = [];
  for (const ref of refs) {
    const todo = await getTodo(ref.trim());
    if (!todo || todo.productId !== productId) throw new Error(`with names ${ref}, which is no todo on this product`);
    if (todo.hold !== "trust") throw new Error(`with names ${todo.ref}, which is no trust todo`);
    if (todo.state !== "open") throw new Error(`with names ${todo.ref}, which is closed`);
    if (todo.id === self) throw new Error(`with names ${todo.ref}, the trust todo this amendment is on`);
    if (!waiting.some((a) => a.trustTodoId === todo.id)) throw new Error(`with names ${todo.ref}, which holds no amendment waiting for an answer`);
    if (!ids.includes(todo.id)) ids.push(todo.id);
  }
  return ids;
}

/**
 * Why an amendment named so can't stand in the set it would join, or null
 * (AFK-13045): a set carries one decision at most, and a rewrite stands
 * beside no other member on its document, since its version guard can't
 * hold once another member writes there, and a first draft stands in none,
 * since it is reviewed whole on a pane of its own. Read against every amendment
 * waiting on the product, this one in place of the one its trust todo holds.
 */
export async function setRefusal(
  productId: string,
  candidate: { trustTodoId: string | null; with: string[]; decision: AmendmentDecision | null; document: AmendedDocument; shape: AmendmentShape },
): Promise<string | null> {
  const self = candidate.trustTodoId ?? "the new trust todo";
  const waiting = (await listPendingAmendments(productId)).filter((a) => a.trustTodoId !== self && !a.notice);
  const me = { id: "candidate", trustTodoId: self, createdAt: "~", with: candidate.with, decision: candidate.decision, document: candidate.document, rewrites: candidate.shape === "rewrite" ? 0 : null, creates: candidate.shape === "first" };
  const set = amendmentSets([...waiting, me]).find((s) => s.includes(me))!;
  if (set.length === 1) return null;
  const refs = await refsOf(set.filter((a) => a !== me).map((a) => a.trustTodoId));
  const decisions = new Set(set.flatMap((a) => (a.decision ? [`${a.decision.kind}:${a.decision.id}`] : [])));
  if (decisions.size > 1) return `the set it would join (${refs}) would carry ${decisions.size} decisions, and a set carries one: name the same decision, or file it apart`;
  // A first draft makes its document, and is reviewed whole on its own pane.
  if (set.some((a) => a.creates)) return `a first draft is accepted alone, so it can't be in a set (${refs}): name the set once the document is accepted`;
  for (const a of set) {
    const beside = set.filter((b) => b !== a && b.document === a.document);
    if (a.rewrites != null && beside.length > 0) {
      return `a rewrite of the ${documentName(a.document)} can't be accepted beside another change to it in the set (${refs}), since its version guard holds only while nothing else writes there`;
    }
  }
  return null;
}

async function refsOf(trustIds: string[]): Promise<string> {
  const todos = await todosByIds(trustIds);
  return trustIds.map((id) => todos.get(id)?.ref ?? id).join(", ");
}

/**
 * The set this waiting amendment is answered in (AFK-13045), in filing
 * order: itself alone where it is in none. Only amendments on open trust
 * todos count, as the Inbox draws them.
 */
export async function waitingSetOf(amendment: PolicyAmendment): Promise<PolicyAmendment[]> {
  const waiting = (await listPendingAmendments(amendment.productId)).filter((a) => !a.notice);
  const trusts = await todosByIds(waiting.map((a) => a.trustTodoId));
  const open = waiting.filter((a) => trusts.get(a.trustTodoId)?.state === "open");
  return amendmentSets(open).find((s) => s.some((a) => a.id === amendment.id)) ?? [amendment];
}

/** The set's one decision, as `setDecision` reads it. */
export { setDecision };

/**
 * A person's answer to a whole set (AFK-13045): Accept writes every member,
 * each on the text the one before left and each under its own guard, or
 * none, and then every member settles `refused`, its note naming the member
 * that moved; Decline and Change it… settle every member with the person's
 * line. Null where any member no longer waits.
 */
export async function settlePendingSet(set: readonly PolicyAmendment[], outcome: AmendmentAnswer, note: string | null, by: Actor | null): Promise<PolicyAmendment[] | null> {
  if (outcome !== "accepted") return await settleAmendmentSet(set.map((a) => a.id), outcome, note, by);
  const product = await getProduct(set[0].productId);
  const managed = product?.managed !== false;
  const documents = [...new Set(set.map((a) => a.document))];
  const checks = new Map(await Promise.all(documents.map(async (d) => [d, await agreementCheckFor(set[0].productId, d)] as const)));
  const stales = new Map(await Promise.all(documents.map(async (d) => [d, await staleEditCheck(set[0].productId, d)] as const)));
  const trusts = await todosByIds(set.map((a) => a.trustTodoId));
  return await acceptAmendmentSet(
    set.map((a) => a.id),
    note,
    (policy, pending) => writeOf(policy, pending, pending.document, managed, checks.get(pending.document)!),
    by,
    (document) => stales.get(document) ?? null,
    (member, refused, why) => (member.id === refused.id ? why : `${SET_REFUSED} ${trusts.get(refused.trustTodoId)?.ref ?? "another member"} could not be, as ${why}`),
  );
}

/**
 * What a filing or a redraft names, checked (AFK-13045): `with` as trust todo
 * ids and `decision` as the store takes it, each left out where the call
 * named it not, so a redraft keeps what its trust todo named. Throws where a
 * ref, the decision or the set it would join is refused. `trust` is null
 * where the trust todo is still to be filed.
 */
export async function namedSet(
  productId: string,
  trust: { id: string } | null,
  names: SetNames,
  document: AmendedDocument,
  shape: AmendmentShape,
): Promise<{ with?: string[]; decision?: AmendmentDecision | null }> {
  const decision = decisionOf(names.decision);
  const withIds = names.with === undefined ? undefined : await withTrusts(productId, names.with, trust?.id ?? null);
  if (decision) {
    const refusal = await decisionRefusal(productId, decision);
    if (refusal) throw new Error(refusal);
  }
  const newest = trust ? (await amendmentIdsFor(trust.id))[0] : undefined;
  const kept = newest ? await getAmendment(newest) : null;
  const refusal = await setRefusal(productId, {
    trustTodoId: trust?.id ?? null,
    with: withIds ?? kept?.with ?? [],
    decision: decision !== undefined ? decision : (kept?.decision ?? null),
    document,
    shape,
  });
  if (refusal) throw new Error(refusal);
  return { ...(withIds !== undefined ? { with: withIds } : {}), ...(decision !== undefined ? { decision } : {}) };
}

/**
 * Name a waiting amendment's set and decision again without redrafting its
 * text (AFK-13045): `draft_amendment` with only `with` or `decision`, so the
 * first of two can name the second once it is filed.
 */
export async function renameSet(productId: string, trust: Todo, names: SetNames): Promise<PolicyAmendment> {
  const pending = await pendingAmendmentFor(trust.id);
  if (!pending) throw new Error(`${trust.ref} holds no amendment waiting for an answer, so there is nothing to name a set or decision on: redraft it with its text`);
  const named = await namedSet(productId, trust, names, pending.document, pending.creates ? "first" : pending.rewrites != null ? "rewrite" : "edit");
  const marked = await markAmendmentSet(pending.id, named.with ?? pending.with, named.decision !== undefined ? named.decision : pending.decision);
  if (!marked) throw new Error(`${trust.ref}'s amendment was answered meanwhile`);
  return marked;
}

/** The tools' words for `with` and `decision` (AFK-13045), shared by every role's file_trust and draft_amendment. */
export const SET_WITH_WORDS =
  "The refs of the other trust todos on this product, each holding a waiting amendment to any signed document, that this amendment must be accepted with, where the change only holds if they all go in, such as a Security standard citation of a section the Ops policy amendment adds. The Inbox shows every amendment linked this way, whichever side named it, as one item with one Accept, which writes all of them or none; Decline and Change it… answer them all alike. Name them whenever a body would otherwise say \"accept both or neither\". A redraft that leaves it out keeps what the trust todo named. Never beside a rewrite on the same document.";

export const SET_DECISION_WORDS =
  "The earlier decision this amendment carries, where a person already made it: { plan: <document id> } for an exploration's plan (read_todo lists a filer's plans), or { answer: <id> } for a person's answer to a stored question, by the whole id of the question. The Inbox item leads with it as a link, so the person accepting checks the words against it. Leave it out only where this amendment is itself the decision: the Inbox marks it New decision. Every amendment in one set names the same decision, or none. null clears it; a redraft that leaves it out keeps what the trust todo named.";
