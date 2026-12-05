import { acceptAmendmentSet, listPendingAmendments, settleAmendmentSet } from "./store/bound/amendments";
import { getProduct, todosByIds } from "./store/bound/products";
import { openProposalsCarrying } from "./store/bound/proposals";
import { agreementCheckFor } from "./working-agreement-places";
import { staleEditCheck, writeOf, type AmendmentAnswer } from "./amendments";
import { amendmentSets, SET_REFUSED, type PolicyAmendment } from "./domain/policy-amendments";
import { type Actor } from "./domain/jobs";

/**
 * A set of amendments answered once (AFK-13045): the set a waiting amendment
 * is answered in, as the Inbox draws it, and a person's answer to all of it.
 * What a filing may name is `amendment-sets.ts`'s.
 */

/**
 * The set this waiting amendment is answered in (AFK-13045), in filing
 * order: itself alone where it is in none. Only amendments on open trust
 * todos count, and no Architecture change an open proposal carries, which
 * the proposal answers alone (AFK-13156), as the Inbox draws them.
 */
export async function waitingSetOf(amendment: PolicyAmendment): Promise<PolicyAmendment[]> {
  const waiting = (await listPendingAmendments(amendment.productId)).filter((a) => !a.notice);
  const trusts = await todosByIds(waiting.map((a) => a.trustTodoId));
  const carried = await openProposalsCarrying(waiting.filter((a) => a.document === "architect").map((a) => a.trustTodoId));
  const open = waiting.filter((a) => trusts.get(a.trustTodoId)?.state === "open" && !(a.document === "architect" && carried.has(a.trustTodoId)));
  return amendmentSets(open).find((s) => s.some((a) => a.id === amendment.id)) ?? [amendment];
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
