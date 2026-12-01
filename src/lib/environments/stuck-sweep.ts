import type { ClockSpec } from "../clock";
import { listEnvironments, updateEnvironment } from "../store/bound/environments";
import { listProducts } from "../store/bound/products";
import type { Product } from "../domain/products";
import type { ProductEnvironment } from "../domain/releases";
import type { EnvironmentTrouble } from "../cells/types";
import { nudge } from "../live";
import { log } from "../log";
import type { EnvironmentName } from "./spec";
import { TAKEN_DOWN, takenDown } from "./taken-down";

export type { EnvironmentTrouble };
export { TAKEN_DOWN, takenDown, takenDownWhy } from "./taken-down";

/**
 * A Do's own environment or a pinned copy that can never come up (AFK-4808).
 * One whose pods sit on an image that won't pull, or in a crash loop, holds
 * its place in the budget of its cell (`liveInCell`) and its disks on the
 * environments pool (`pool-room.ts`) until its Do ends, while other Dos are
 * refused a copy. So a clock asks the cell's agent of each one deployed or
 * failed (`env-status`, its `trouble`): one stuck past `STUCK_MS` has its
 * namespace taken down, and its row reads failed with the pod's reason after
 * `TAKEN_DOWN`, which neither the budget nor the pool counts. Its Do hears the
 * reason in its next `own_environment` or `pinned_copy` reply (`earlier`).
 *
 * One still deploying is never judged: the deploy's own rollout wait fails it
 * first, and the bound starts at the pod's, so a slow pull is never cut.
 */

/**
 * How long a pod may sit stuck before its environment is taken down: past the
 * deploy's own 10-minute rollout wait (`rollout status --timeout=10m`), so a
 * deploy still rolling out fails by its own word first, and a back-off that
 * lasts this long is no blip a retry clears.
 */
export const STUCK_MS = 15 * 60_000;

/** The first pod stuck for `STUCK_MS` or longer at `now`, or null. A pod that says no since is never judged. */
export function stuckPast(troubles: EnvironmentTrouble[], now: number): EnvironmentTrouble | null {
  return troubles.find((t) => t.since !== null && now - Date.parse(t.since) >= STUCK_MS) ?? null;
}

/** The reason a taken-down environment's row gives. */
export function stuckWords(t: EnvironmentTrouble, now: number): string {
  const minutes = t.since ? Math.round((now - Date.parse(t.since)) / 60_000) : null;
  return `pod ${t.pod}${t.container ? `, container ${t.container},` : ""} sat in ${t.reason}${minutes !== null ? ` for ${minutes} minutes` : ""}${t.message ? `: ${t.message}` : ""}`;
}

/** How the clock reaches the cells and the rows: swapped in a test. */
export interface StuckReach {
  products: () => Promise<Product[]>;
  rows: (productId: string) => Promise<ProductEnvironment[]>;
  troubles: (product: Product, env: EnvironmentName) => Promise<EnvironmentTrouble[] | null>;
  takeDown: (product: Product, env: EnvironmentName) => Promise<unknown>;
  fail: (rowId: string, output: string) => Promise<unknown>;
}

const realReach: StuckReach = {
  products: () => listProducts("active"),
  rows: (id) => listEnvironments(id),
  troubles: async (p, env) => (await import("./deploy")).environmentTroubles(p, env),
  takeDown: async (p, env) => (await import("./deploy")).takeDownEnvironment(p, env),
  fail: (id, output) => updateEnvironment(id, { state: "failed", step: null, output }),
};

/** Every Do's own environment and copy stuck past the bound, taken down. How many. */
export async function sweepStuckEnvironments(now: number = Date.now(), reach: StuckReach = realReach): Promise<number> {
  let n = 0;
  for (const product of await reach.products()) {
    for (const row of await reach.rows(product.id)) {
      if (!row.name.startsWith("do-") || !(row.state === "deployed" || row.state === "failed") || takenDown(row)) continue;
      const env = row.name as EnvironmentName;
      const troubles = await reach.troubles(product, env).catch((e: Error) => {
        log.warn("environments", `${product.slug} ${env}'s pods couldn't be read: ${e.message}`);
        return null;
      });
      const stuck = troubles && stuckPast(troubles, now);
      if (!stuck) continue;
      const why = stuckWords(stuck, now);
      try {
        await reach.takeDown(product, env);
        await reach.fail(row.id, `${row.output ? `${row.output.slice(-8_000)}\n` : ""}${TAKEN_DOWN}${why}`);
        log.info("environments", `${product.slug} ${env} taken down, its slot given back: ${why}`);
        n++;
      } catch (e) {
        log.warn("environments", `${product.slug} ${env} is stuck (${why}) but wasn't taken down: ${(e as Error).message}`);
      }
    }
  }
  if (n > 0) nudge();
  return n;
}

/** The stuck environments' clock: every two minutes, so a slot comes back within minutes of the bound. */
export const stuckEnvironmentsClock: ClockSpec = {
  name: "stuck environments sweep",
  everyMs: 2 * 60_000,
  first: 2 * 60_000,
  tick: () => sweepStuckEnvironments(),
};
