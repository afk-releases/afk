import { getDeferredQuestion } from "./store/bound/deferred-questions";
import { getDoc } from "./store/bound/docs";
import { getProduct, getTodo } from "./store/bound/products";
import { getSession } from "./store/bound/sessions";
import { type AmendmentDecision } from "./domain/policy-amendments";

/**
 * The earlier decision an amendment names (AFK-13045), checked as it is
 * filed: a plan or a person's answer this product may carry.
 */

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

