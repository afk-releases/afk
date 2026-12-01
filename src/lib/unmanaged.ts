import type { RoleJob } from "./domain/jobs";
import type { Product } from "./domain/products";

/**
 * A product afk doesn't manage (AFK-2647, ADR 0106): another team runs it,
 * and afk reads it. This is the one place that says what such a product
 * refuses. Each refusal is in the function every route to the act passes
 * through (the store's write, the lander's queue, the session manager's
 * start), never only in the tool a session calls, so an HTTP route and a
 * sweep meet it too.
 */

/**
 * The roles an unmanaged product can have, in the order its sidebar lists
 * them. The product manager, UX manager and Delivery lead each run work afk
 * builds, which an unmanaged product has none of.
 */
export const UNMANAGED_ROLES: readonly RoleJob[] = ["architect", "security_lead", "tech_lead", "ops_manager"];

/** Whether an unmanaged product can have this role switched on. */
export function roleFitsUnmanaged(role: RoleJob): boolean {
  return UNMANAGED_ROLES.includes(role);
}

/**
 * The refusal an unmanaged product gives the act `never` names ("lands into
 * its repos", "runs its work"), or null on a managed product. Read as
 * "<name> is unmanaged: another team runs it, and afk reads it and never
 * <never>. Nothing was done."
 */
export function unmanagedRefusal(product: Pick<Product, "name" | "managed">, never: string): string | null {
  if (product.managed !== false) return null;
  return `${product.name} is unmanaged: another team runs it, and afk reads it and never ${never}. Nothing was done.`;
}

/** Throws {@link unmanagedRefusal}'s sentence where there is one. */
export function refuseUnmanaged(product: Pick<Product, "name" | "managed">, never: string): void {
  const refusal = unmanagedRefusal(product, never);
  if (refusal) throw new UnmanagedRefused(refusal);
}

/** The error an unmanaged product's refusal throws, so a route can answer 409 rather than 400. */
export class UnmanagedRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnmanagedRefused";
  }
}
