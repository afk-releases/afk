import { getProduct, setProductRole, updateProduct } from "./store/bound/products";
import type { RoleJob } from "./domain/jobs";
import { log } from "./log";

/**
 * The roles a product gets once one of its repos lands through afk's lander
 * (AFK-3330 and AFK-3331, R1 and R2 of AFK-3284's plan): the tech lead,
 * which owns what a landing is held to, and the architect, whose views mark
 * the edges a product's tests pay to reach. The one decider of which roles
 * come with a lander.
 */
export const LANDER_ROLES: readonly RoleJob[] = ["tech_lead", "architect"];

/** A new tech lead's codebase pass runs weekly, where the product sets no schedule of its own, as the migration gives every product with a lander. */
export const LANDER_ARCH_PASS_DAYS = 7;

/**
 * Switch on each of `LANDER_ROLES` a product lacks, once its first repo gets
 * a lander. `landed` names the repos this write put on the lander, each off
 * it before; where another unarchived repo of the product was already on
 * it, nothing changes, so a second lander never undoes a person's switching
 * a role off (AFK-3284's ruling on AFK-3331). Called by the surfaces that set
 * one (PATCH /api/products/<id>/repos, update_repo, and on a hub the
 * workspace's new repos), never by the store's bare `updateProductRepo`,
 * which fixtures and seeds call: a throwaway brings no passes. A role
 * already on keeps its own switch-on time and schedule, and a lander
 * switched off later leaves the role on.
 *
 * A role switched on here is dated now (`product_roles.enabled_at`), so its
 * first pass comes at the next tick of the pass sweep. Its codebase pass
 * runs every `LANDER_ARCH_PASS_DAYS` where the product has neither a days nor
 * a commits schedule, since a pass with neither never comes due. An
 * architect switched on here is kicked off at once, from the act that set
 * the lander, so it draws the product on the integration tier too, where a
 * clock's wake starts nothing: `kickOff` is `kickOffArchitect`, handed in by
 * the surface that set the lander, so this module loads no architect. A
 * caller that hands in none, as a test's fixture, leaves the architect to the
 * pass sweep's first tick.
 */
export type ArchitectKickOff = (productId: string, now: Date) => Promise<unknown>;

export async function switchOnLanderRoles(productId: string, landed: readonly string[], kickOff: ArchitectKickOff | undefined): Promise<RoleJob[]> {
  if (landed.length === 0) return [];
  const product = await getProduct(productId);
  if (!product) return [];
  if (product.repos.some((repo) => repo.lander && !landed.includes(repo.name))) return [];
  const missing = LANDER_ROLES.filter((role) => !product.rolesOn.includes(role));
  for (const role of missing) await setProductRole(productId, role, true);
  if (missing.includes("tech_lead") && product.archPassIntervalDays === null && product.archPassIntervalCommits === null) {
    await updateProduct(productId, { archPassIntervalDays: LANDER_ARCH_PASS_DAYS });
  }
  if (kickOff && missing.includes("architect")) {
    void kickOff(productId, new Date()).catch((e) => log.error("lander-roles", `the architect's kick-off on ${productId} failed: ${e instanceof Error ? e.message : String(e)}`));
  }
  return missing;
}
