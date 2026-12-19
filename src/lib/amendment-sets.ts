import { amendmentIdsFor, getAmendment, listPendingAmendments, markAmendmentSet, pendingAmendmentFor } from "./store/bound/amendments";
import { getTodo, todosByIds } from "./store/bound/products";
import { openProposalsCarrying } from "./store/bound/proposals";
import { waitingSetOf } from "./amendment-set-answers";
import { decisionRefusal } from "./amendment-decisions";
import { documentName } from "./amendments";
import { linkedSets, setLimit, type AmendmentDecision, type LicensedTool, type PolicyAmendment } from "./domain/policy-amendments";
import type { DeclaredToolSpec } from "./domain/declared-tools";
import { type AmendedDocument } from "./domain/amendments";
import { type Todo } from "./domain/todos";

/**
 * Amendments accepted together (AFK-13045). A role filing one names the
 * other trust todos whose amendments it must be accepted with (`with`), on
 * any signed document of its product, and the earlier decision it carries:
 * an exploration's plan, or a person's answer. Every waiting amendment linked
 * to another by `with`, whichever side named it, is one set, joined with the
 * others carrying the same decision where no set limit breaks (AFK-14538):
 * the Inbox draws it as one item, and one Accept writes every member or none
 * (`amendment-set-answers.ts`). This module checks what a filing names.
 */

/** What kind of amendment a filing makes: an edit, a rewrite of the whole document, or a first draft. */
export type AmendmentShape = "edit" | "rewrite" | "first";

/** What a role names when it files: refs of trust todos, and the decision as the tools take it. */
export interface SetNames {
  with?: string[];
  decision?: { plan?: string; answer?: string } | null;
  /** The tool declaration it licenses (AFK-13479), as `set_tool` will take it. */
  tool?: { name: string; spec: Record<string, unknown> } | null;
}

/** The decision a tool's `decision` names, or null for none; throws where it names both or neither. */
export function decisionOf(raw: SetNames["decision"]): AmendmentDecision | null | undefined {
  if (raw === undefined || raw === null) return raw;
  if (raw.plan && raw.answer) throw new Error("decision names a plan or an answer, never both");
  if (raw.plan) return { kind: "plan", id: raw.plan.trim() };
  if (raw.answer) return { kind: "answer", id: raw.answer.trim() };
  throw new Error("decision names a plan, by its document id, or an answer, by the id of the stored question");
}

/** `with`'s refs as trust todo ids, each an open trust todo of this product holding a waiting amendment, never `self`. */
export async function withTrusts(productId: string, refs: readonly string[], self: string | null): Promise<string[]> {
  const waiting = new Set((await listPendingAmendments(productId)).map((a) => a.trustTodoId));
  const ids: string[] = [];
  for (const ref of refs) {
    const todo = await getTodo(ref.trim());
    const refusal = withRefusal(ref, todo, { productId, self, waiting });
    if (refusal) throw new Error(`with names ${refusal}`);
    if (!ids.includes(todo!.id)) ids.push(todo!.id);
  }
  return ids;
}

/** Why `with` can't name this todo, after "with names ", or null. */
function withRefusal(ref: string, todo: Todo | null, { productId, self, waiting }: { productId: string; self: string | null; waiting: Set<string> }): string | null {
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
 * Why an amendment named so can't stand in the set its `with` would link it
 * into, or null (AFK-13045): the set breaks a limit `setLimit` reads. Read
 * against every amendment waiting on the product, this one in place of the
 * one its trust todo holds. Only `with` links count here: one that carries
 * the same decision as another, unlinked, never makes a filing refused, and
 * the Inbox joins it to that one's set only where no limit breaks
 * (AFK-14538).
 * Nor does an Architecture change an open proposal carries (AFK-13156),
 * this one's own included, since the proposal's answer settles it alone.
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
  const set = linkedSets([...waiting, me]).find((s) => s.includes(me))!;
  if (set.length === 1) return null;
  const refs = await refsOf(set.filter((a) => a !== me).map((a) => a.trustTodoId));
  return (await carriedRefusal(set.filter((a) => a.trustTodoId !== "the new trust todo"), refs)) ?? setShapeRefusal(set, refs);
}

/** Why a set can't hold an Architecture change an open proposal carries, naming the proposal, or null (AFK-13156). */
async function carriedRefusal(set: readonly Pick<PolicyAmendment, "trustTodoId" | "document">[], refs: string): Promise<string | null> {
  const carried = await openProposalsCarrying(set.filter((a) => a.document === "architect").map((a) => a.trustTodoId));
  const first = [...carried][0];
  if (!first) return null;
  const [trustId, proposal] = first;
  const ref = (await todosByIds([trustId])).get(trustId)?.ref ?? trustId;
  return `${ref}'s Architecture change is carried by proposal "${proposal.title}" (${proposal.id}), whose answer settles it alone, so it can't be in a set (${refs}): file it apart, or name the set once the proposal is answered`;
}

/**
 * Throws where a proposal can't take on this Architecture change
 * (AFK-13156): it is in a set, which one Accept answers all or none, while a
 * proposal's answer would settle it alone.
 */
export async function refuseSetForProposal(trust: Todo, pending: PolicyAmendment): Promise<void> {
  // Only a `with` link holds it: a set it joins by its decision alone lets it go once a proposal carries it, as the Inbox does (AFK-14538).
  const set = await waitingSetOf(pending, linkedSets);
  if (set.length === 1) return;
  const refs = await refsOf(set.filter((a) => a.id !== pending.id).map((a) => a.trustTodoId));
  throw new Error(`${trust.ref}'s Architecture change is in a set with ${refs}, which one Accept answers all or none, so a proposal can't carry it: ask the architect to drop the set (draft_amendment with an empty with, on each side that names it), or propose without architecture`);
}

/** Why a set of two or more can't be answered together, naming its other members' refs, or null: `setLimit`'s reading, in words. */
function setShapeRefusal(set: readonly Pick<PolicyAmendment, "decision" | "document" | "rewrites" | "creates">[], refs: string): string | null {
  const limit = setLimit(set);
  if (limit?.limit === "decisions") return `the set it would join (${refs}) would carry ${limit.count} decisions, and a set carries one: name the same decision, or file it apart`;
  if (limit?.limit === "first") return `a first draft is accepted alone, so it can't be in a set (${refs}): name the set once the document is accepted`;
  if (limit?.limit === "rewrite") {
    return `a rewrite of the ${documentName(limit.member.document)} can't be accepted beside another change to it in the set (${refs}), since its version guard holds only while nothing else writes there`;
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
export async function namedSet(n: Naming): Promise<{ with?: string[]; decision?: AmendmentDecision | null; tool?: LicensedTool | null }> {
  const decision = decisionOf(n.names.decision);
  const withIds = n.names.with === undefined ? undefined : await withTrusts(n.productId, n.names.with, n.trust?.id ?? null);
  const refusal = (decision ? await decisionRefusal(n.productId, decision) : null) ?? (await setRefusal(n.productId, await candidateOf(n, withIds, decision)));
  if (refusal) throw new Error(refusal);
  return namedOnly({ with: withIds, decision, tool: toolOf(n.names.tool) });
}

/** What a naming names, each left out where the call named it not, so a redraft keeps what its trust todo named. */
function namedOnly<T extends Record<string, unknown>>(named: T): Partial<{ [K in keyof T]: Exclude<T[K], undefined> }> {
  return Object.fromEntries(Object.entries(named).filter(([, v]) => v !== undefined)) as Partial<{ [K in keyof T]: Exclude<T[K], undefined> }>;
}

/**
 * The tool declaration a filing names (AFK-13479), as the store keeps it, or
 * null to clear it; undefined where it names none. Its spec is kept as
 * written, never parsed here: an afk tool's code may reach the server only
 * after the amendment, and `set_tool` reads both sides through the same
 * schema when it matches them.
 */
function toolOf(raw: SetNames["tool"]): LicensedTool | null | undefined {
  if (raw === undefined || raw === null) return raw;
  return { name: raw.name.trim(), spec: raw.spec as unknown as DeclaredToolSpec };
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
  const marked = await markAmendmentSet(pending.id, {
    with: named.with ?? pending.with,
    decision: named.decision !== undefined ? named.decision : pending.decision,
    tool: named.tool !== undefined ? named.tool : pending.tool,
  });
  if (!marked) throw new Error(`${trust.ref}'s amendment was answered meanwhile`);
  return marked;
}

/** The tools' words for `with` and `decision` (AFK-13045), shared by every role's file_trust and draft_amendment. */
export const SET_WITH_WORDS =
  "The refs of the other trust todos on this product, each holding a waiting amendment to any signed document, that this amendment must be accepted with, where the change only holds if they all go in, such as a Security standard citation of a section the Ops policy amendment adds. The Inbox shows every amendment linked this way, whichever side named it, as one item with one Accept, which writes all of them or none; Decline and Change it… answer them all alike. Name them here in place of saying so in the body: the body says nothing of how to answer the set, such as accepting both or neither, since the Inbox already holds them together. A redraft that leaves it out keeps what the trust todo named. Never beside a rewrite on the same document.";

export const SET_TOOL_WORDS =
  "The tool declaration this amendment licenses, where the change lets a job use a declared tool: { name, spec }, word for word as you or a Do will pass them to set_tool, the spec whole, even where the tool's code has yet to reach the server. The Amendment item shows it in full, and the person's Accept then declares it too: a set_tool with exactly this name and spec, by the ops manager or the session that filed the amendment, within 14 days of the Accept, writes it once with no Question of its own. Any other spec, or a call past those terms, gets its own Question as now. null clears it; a redraft that leaves it out keeps what the trust todo carried.";

export const SET_DECISION_WORDS =
  "The earlier decision this amendment carries, where a person already made it: { plan: <document id> } for an exploration's plan (read_todo lists a filer's plans), or { answer: <id> } for a person's answer to a stored question, by the whole id of the question. The Inbox item leads with it as a link, so the person accepting checks the words against it. Leave it out only where this amendment is itself the decision: the Inbox marks it New decision. Every amendment in one set names the same decision, or none. null clears it; a redraft that leaves it out keeps what the trust todo named.";
