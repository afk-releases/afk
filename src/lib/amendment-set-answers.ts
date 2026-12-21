import { acceptAmendmentSet, getAmendment, listPendingAmendments, markAmendmentsOpened, settleAmendmentSet } from "./store/bound/amendments";
import { getProduct, todosByIds } from "./store/bound/products";
import { openProposalsCarrying } from "./store/bound/proposals";
import { agreementCheckFor } from "./working-agreement-places";
import { staleEditCheck, writeOf, type AmendmentAnswer } from "./amendments";
import { amendmentSets, SET_REFUSED, type PolicyAmendment } from "./domain/policy-amendments";
import { type Actor } from "./domain/jobs";
import { type Todo } from "./domain/todos";
import { may, type Sight } from "./sight";
import { onHub } from "./hub";

/**
 * A set of amendments answered once (AFK-13045): the set a waiting amendment
 * is answered in, as the Inbox draws it, and a person's answer to all of it.
 * What a filing may name is `amendment-sets.ts`'s.
 */

/**
 * The set this waiting amendment is answered in (AFK-13045), in filing
 * order: itself alone where it is in none. Only amendments on open trust
 * todos count, and no Architecture change an open proposal carries, which
 * the proposal answers alone (AFK-13156), as the Inbox draws them. `sets`
 * groups them, `amendmentSets` as the Inbox does by default, or
 * `linkedSets` for the members `with` alone holds to it.
 */
export async function waitingSetOf(amendment: PolicyAmendment, sets: (waiting: PolicyAmendment[]) => PolicyAmendment[][] = amendmentSets): Promise<PolicyAmendment[]> {
  const waiting = (await listPendingAmendments(amendment.productId)).filter((a) => !a.notice);
  const open = await answeredInItems(waiting, await todosByIds(waiting.map((a) => a.trustTodoId)));
  return sets(open).find((s) => s.some((a) => a.id === amendment.id)) ?? [amendment];
}

/**
 * The waiting amendments the Inbox answers as amendment items, alone or in
 * sets: those on an open trust todo, bar an Architecture change an open
 * proposal carries, which the proposal answers alone (AFK-2432, AFK-13156).
 * The one decider for the Inbox's items and `waitingSetOf`.
 */
export async function answeredInItems(pending: PolicyAmendment[], trusts: Map<string, Pick<Todo, "state">>): Promise<PolicyAmendment[]> {
  const carried = await openProposalsCarrying(pending.filter((a) => a.document === "architect").map((a) => a.trustTodoId));
  return pending.filter((a) => trusts.get(a.trustTodoId)?.state === "open" && !(a.document === "architect" && carried.has(a.trustTodoId)));
}

/**
 * A person's answer to a whole set (AFK-13045): Accept writes every member,
 * each on the text the one before left and each under its own guard, or
 * none, and then every member settles `refused`, the one that moved with its
 * own reason and the rest naming it; Decline and Change it… settle every
 * member with the person's line. Null where any member no longer waits.
 */
export async function settlePendingSet(set: readonly PolicyAmendment[], outcome: AmendmentAnswer, note: string | null, by: Actor | null): Promise<PolicyAmendment[] | null> {
  if (outcome !== "accepted") return await settleAmendmentSet(set.map((a) => a.id), outcome, note, by);
  const productId = set[0].productId;
  const managed = (await getProduct(productId))?.managed !== false;
  const documents = [...new Set(set.map((a) => a.document))];
  const checks = new Map(await Promise.all(documents.map(async (d) => [d, await agreementCheckFor(productId, d)] as const)));
  const stales = new Map(await Promise.all(documents.map(async (d) => [d, await staleEditCheck(productId, d)] as const)));
  const trusts = await todosByIds(set.map((a) => a.trustTodoId));
  return await acceptAmendmentSet(
    set.map((a) => a.id),
    (policy, pending) => writeOf(policy, pending, pending.document, managed, checks.get(pending.document)!),
    { note, by, stale: (document) => stales.get(document) ?? null },
    (member, refused, why) => (member.id === refused.id ? why : `${SET_REFUSED} ${trusts.get(refused.trustTodoId)?.ref ?? "another member"} could not be, as ${why}`),
  );
}

/**
 * A person opened a waiting amendment's Inbox item (AFK-14600): every
 * waiting member of the set it is answered in is stamped opened by them,
 * once. Only one who may answer it stamps, an Admin of its product, and on
 * a hub only a person, so nobody else's open stands in for theirs. How many
 * it stamped.
 */
export async function markAmendmentItemOpened(id: string, sight: Sight, personId: string | null): Promise<number> {
  const amendment = await getAmendment(id);
  if (!amendment) return 0;
  if (!may(sight, "admin", { kind: "product", id: amendment.productId })) return 0;
  if (personId === null && onHub()) return 0;
  const set = await waitingSetOf(amendment);
  return await markAmendmentsOpened(set.map((m) => m.id), personId);
}
