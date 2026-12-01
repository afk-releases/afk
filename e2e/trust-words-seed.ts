/**
 * The e2e board's two trust todos (AFK-11181), for `trust-words.still.spec.ts`:
 * the product *Trust words*, where the ops manager has drafted an Ops policy
 * amendment on one trust todo and a Security standard amendment on the
 * other, and a plain todo whose body names both, so each ref in it opens its
 * hover card. Beside it, *Trust words API*, a product afk doesn't manage, whose
 * one trust todo carries the ops manager's amendment, so its document is the
 * Working agreement (AFK-11833).
 *
 * Only e2e/seed.mts runs it, on the e2e check's own board.
 */
import type { Store } from "../src/lib/store";
import { BY_HUMAN, BY_PLATFORM } from "../src/lib/domain/todos";

export const TRUST_WORDS_TODO = "Read both amendments before the cut-over";

export async function seedTrustWords(store: Store, clientId: string): Promise<{ ops: string; security: string; plain: string }> {
  const product = await store.createProduct("Trust words", { clientId, ask: "Holds a trust todo of the Ops policy and one of the Security standard (AFK-11181).", todoPrefix: "TRW" });
  // The todos before the session, whose ref comes from the same counter, so they are TRW-1, TRW-2 and TRW-3.
  const ops = await store.createTodo(product.id, "Let a Do restart staging's hub", BY_HUMAN);
  const security = await store.createTodo(product.id, "Require a signed image for every cell pod", BY_HUMAN);
  const plain = await store.createTodo(product.id, TRUST_WORDS_TODO, BY_HUMAN);
  const manager = await store.createSession("product", product.id, "Readiness", "ops_manager");
  for (const [todo, document] of [[ops, "ops_manager"], [security, "security_lead"]] as const) {
    await store.setTodoHold(todo.id, "trust", null, null);
    await store.draftAmendment({ productId: product.id, trustTodoId: todo.id, sessionId: manager.id, oldString: "a", newString: "b", replaceAll: false, document });
  }
  await store.updateTodo(BY_PLATFORM, plain.id, { body: `The cut-over waits on ${ops.ref} and ${security.ref}.` });
  return { ops: ops.ref, security: security.ref, plain: plain.ref };
}

/** The unmanaged product's trust todo, TWA-1, whose amendment edits its Working agreement (AFK-11833). */
export const AGREEMENT_TRUST_TODO = "Let afk file issues in the API component";

export async function seedAgreementTrust(store: Store, clientId: string): Promise<{ slug: string; ref: string }> {
  const product = await store.createProduct("Trust words API", { clientId, managed: false, todoPrefix: "TWA" });
  const trust = await store.createTodo(product.id, AGREEMENT_TRUST_TODO, BY_HUMAN);
  const manager = await store.createSession("product", product.id, "Readiness", "ops_manager");
  await store.setTodoHold(trust.id, "trust", null, null);
  await store.draftAmendment({ productId: product.id, trustTodoId: trust.id, sessionId: manager.id, oldString: "a", newString: "b", replaceAll: false, document: "ops_manager" });
  return { slug: product.slug, ref: trust.ref };
}
