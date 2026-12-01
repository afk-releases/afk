import { getDoc, signedDocFor } from "./store/bound/docs";
import { roleReferenceDoc } from "./role-reference";
import type { RoleJob } from "./domain/jobs";
import type { Product } from "./domain/products";

/**
 * A product's Architecture and whether it is accepted, and so which of its
 * roles take questions: below `architect.ts` and `relationships.ts`, which
 * both read them, so neither loads the other for them (AFK-5217).
 * `architect.ts` re-exports them.
 */

/** This product's Architecture, signed or not, found by its role, never by title. */
export async function architectureDoc(productId: string): Promise<{ id: string; content: string; acceptedAt: string | null } | null> {
  const meta = await signedDocFor(productId, "architect");
  if (!meta) return null;
  const doc = await getDoc(meta.id);
  return doc ? { id: doc.id, content: doc.content, acceptedAt: meta.acceptedAt } : null;
}

/**
 * The architect's Architecture reference (AFK-7225), as `roleReferenceDoc`
 * picks it, so the doc_id the architect's briefing names (AFK-7407), or
 * null: it holds evidence and the keys Counted, not drawn, and parks no
 * card, so it counts whether or not anyone accepted it.
 */
export async function architectureReference(productId: string): Promise<{ id: string; content: string } | null> {
  return await roleReferenceDoc(productId, "architect");
}

/** The accepted Architecture, or null: until one is, the architect gates nothing and is refused everything it gates. */
export async function acceptedArchitecture(productId: string): Promise<{ id: string; content: string; acceptedAt: string } | null> {
  const doc = await architectureDoc(productId);
  return doc?.acceptedAt ? { ...doc, acceptedAt: doc.acceptedAt } : null;
}

/**
 * The roles on a product that take the questions routed to them: those on,
 * less an architect with no accepted Architecture, which gates nothing until
 * then, so a kind architecture question falls past it as though it were
 * off. The one decider of it: the route's seat, `resolveAcross` and every
 * reach of a role read it.
 */
export async function rolesTakingQuestions(product: Pick<Product, "id" | "rolesOn">): Promise<RoleJob[]> {
  if (!product.rolesOn.includes("architect") || (await acceptedArchitecture(product.id))) return [...product.rolesOn];
  return product.rolesOn.filter((r) => r !== "architect");
}
