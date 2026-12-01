import { byEyeSweeps, markByEyeSwept } from "./store/bound/by-eye";
import { listProducts } from "./store/bound/products";
import { byEyeReachedAt } from "./by-eye";
import { roleWakes } from "./role-wakes";
import type { Product } from "./domain/products";
import type { RoleWakeResult } from "./domain/sessions";
import type { ClockSpec } from "./clock";
import type { PlatformText } from "./platform-text";
import { byEyeSweepTask } from "./wakes";
import { log } from "./log";

/**
 * The daily by-eye sweep (AFK-1953, P4 of AFK-1909's plan). It wakes each
 * product's UX manager, one ask, at most once a day, and only where
 * something has reached the environment its by-eye checks look at since
 * its last run: a landing redeployed to integration, or, for a product
 * naming a target in `by_eye`, a delivery to it, read from afk's delivery
 * record. The wake puts to the Inbox each item on the UX manager's list
 * whose change is there now (`byEyeSweepTask`).
 *
 * Stamped once the wake starts, so a wake that runs long is not started
 * again. One refused (the UX manager already live, adopting after a
 * restart, a paused cell) stamps nothing, so the next tick tries again.
 * The wake is `scheduled`, and waits for money by AFK-1948's rule: a
 * refusal for either stamps nothing, so it stays due. A person's press on a
 * check (`by-eye.ts`) never waits.
 */

/** An hour: the day is what bounds it, and nobody waits on the minute. */
export const BY_EYE_SWEEP_MS = 60 * 60 * 1000;

/** At most one sweep wake a day on each product. */
export const BY_EYE_SWEEP_EVERY_MS = 24 * 60 * 60 * 1000;

export const BY_EYE_SWEEP_LABEL = "Device-check sweep";

/** What a tick needs of the world beyond the store — the suite scripts it. */
export interface ByEyeSweepWorld {
  wake: (productId: string, task: PlatformText) => Promise<RoleWakeResult>;
}

const managerWorld: ByEyeSweepWorld = {
  wake: (productId, task) =>
    roleWakes.wakeRole({ altitude: "product", id: productId }, "ux_manager", {
      label: BY_EYE_SWEEP_LABEL,
      task,
      attended: false,
      scheduled: true,
      waitsForMoney: true,
    }),
};

/**
 * Whether a product's sweep is due: its UX manager on, a day since its last
 * run, and its environment's newest arrival after that run (any arrival, on
 * a product never swept).
 */
export function byEyeSweepDue(product: Pick<Product, "rolesOn">, sweptAt: string | null, reachedAt: string | null, now: Date): boolean {
  if (!product.rolesOn.includes("ux_manager")) return false;
  if (!reachedAt) return false;
  if (!sweptAt) return true;
  if (now.getTime() - Date.parse(sweptAt) < BY_EYE_SWEEP_EVERY_MS) return false;
  return Date.parse(reachedAt) > Date.parse(sweptAt);
}

/** One tick: wake each due product's UX manager. */
export async function sweepByEye(
  now: Date = new Date(),
  world: ByEyeSweepWorld = managerWorld,
  log: (msg: string) => void = () => {},
): Promise<number> {
  const products = (await listProducts("active")).filter((p) => p.rolesOn.includes("ux_manager"));
  if (products.length === 0) return 0;
  const [swept, reached] = await Promise.all([byEyeSweeps(), byEyeReachedAt(products)]);
  let woken = 0;
  for (const product of products) {
    const sweptAt = swept.get(product.id) ?? null;
    const at = reached.get(product.id);
    if (!at || !byEyeSweepDue(product, sweptAt, at.at, now)) continue;
    const result = await world.wake(product.id, byEyeSweepTask(at.environment, sweptAt, at.at!));
    if (!result.ok) continue;
    await markByEyeSwept(product.id, now.toISOString());
    woken += 1;
    log(`by-eye sweep: woke the UX manager on ${product.name}`);
  }
  return woken;
}

export const byEyeSweepClock: ClockSpec = {
  name: "by-eye sweep",
  everyMs: BY_EYE_SWEEP_MS,
  tick: (now) => sweepByEye(now, managerWorld, log.said("by-eye-sweep")),
};
