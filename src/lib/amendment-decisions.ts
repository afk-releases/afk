import { getDeferredQuestion } from "./store/bound/deferred-questions";
import { getDoc } from "./store/bound/docs";
import { getProduct } from "./store/bound/products";
import { questionScope, scopeOfOwner } from "./scope-of";
import { type RoleScope } from "./domain/jobs";
import { type AmendmentDecision } from "./domain/policy-amendments";

/**
 * The earlier decision an amendment names (AFK-13045), checked as it is
 * filed: a plan or a person's answer this product may carry. Each sits at
 * a scope, a product's or a client's, which the Inbox's pane cuts it by for
 * a reader who can't see it there.
 */

/**
 * Why a decision can't be carried by an amendment on this product, or null:
 * a plan is a document marked as a plan, an answer a stored question a
 * person answered, and either sits at this product, another product of its
 * client, or the client itself, as a client exploration's does.
 */
export async function decisionRefusal(productId: string, decision: AmendmentDecision): Promise<string | null> {
  const found = decision.kind === "plan" ? await planOf(decision.id) : await answerOf(decision.id);
  if ("refusal" in found) return found.refusal;
  return (await withinClient(productId, found.scope)) ? null : `the ${decision.kind} ${decision.id} sits outside this product's client`;
}

/** A plan's scope, or why the id names no plan. */
async function planOf(id: string): Promise<{ scope: RoleScope | null } | { refusal: string }> {
  const doc = await getDoc(id).catch(() => null);
  if (!doc?.plan) return { refusal: `${id} is no plan: name a plan by its document id, as read_todo lists a filer's plans` };
  return { scope: await scopeOfOwner(doc) };
}

/** A person's answer's scope, or why the id names no such answer. */
async function answerOf(id: string): Promise<{ scope: RoleScope | null } | { refusal: string }> {
  const question = await getDeferredQuestion(id).catch(() => null);
  if (!question) return { refusal: `${id} is no stored question: name an answer by the whole id of the stored question` };
  if (question.answeredBy) return { scope: questionScope(question) };
  return { refusal: question.answeredAt ? `the question ${id} was answered by no person, so it carries no decision` : `the question ${id} is not answered yet` };
}

/** The scope a decision sits at, as its pane's cut reads it (AFK-13045); null where it can't be read. */
export async function decisionScope(decision: AmendmentDecision): Promise<RoleScope | null> {
  const found = decision.kind === "plan" ? await planOf(decision.id) : await answerOf(decision.id);
  return "scope" in found ? found.scope : null;
}

/** Whether a scope is this product, another of its client, or its client. */
async function withinClient(productId: string, scope: RoleScope | null): Promise<boolean> {
  if (!scope || scope.kind === "all") return false;
  const mine = await getProduct(productId);
  if (!mine) return false;
  if (scope.kind === "client") return scope.id === mine.clientId;
  return scope.id === productId || (await getProduct(scope.id))?.clientId === mine.clientId;
}
