import type { ClockSpec } from "../clock";
import { getEnvironment, listEnvironments, updateEnvironment } from "../store/bound/environments";
import { listProducts } from "../store/bound/products";
import type { Product } from "../domain/products";
import type { ProductEnvironment } from "../domain/releases";
import type { EnvironmentTrouble } from "../cells/types";
import type { EnvironmentStatus } from "./troubles";
import { nudge } from "../live";
import { log } from "../log";
import type { EnvironmentName } from "./spec";
import { TAKEN_DOWN, takenDown } from "./taken-down";

export type { EnvironmentTrouble };
export { TAKEN_DOWN, takenDown, takenDownWhy } from "./taken-down";

/**
 * A Do's own environment or a pinned copy that can never come up (AFK-4808),
 * or that a node drain emptied (AFK-13556). One whose pods sit on an image
 * that won't pull, or in a crash loop, holds its place in the budget of its
 * cell (`liveInCell`) and its disks on the environments pool (`pool-room.ts`)
 * until its Do ends, while other Dos are refused a copy; one whose virtual
 * cluster a drain restarted without the workloads it synced reads deployed
 * while nothing answers in it. So a clock asks the cell's agent of each one
 * deployed or failed (`env-status`): one with a pod stuck past `STUCK_MS`
 * (its `trouble`), or a deployed one that lists none of the Deployments and
 * StatefulSets its deploy rolled out (its `services`), has its namespace
 * taken down, and its row reads failed with why after `TAKEN_DOWN`, which
 * neither the budget nor the pool counts. `pinned_copy` asks the same of the
 * copy it would hand back (`takeDownIfStuck`), so its call makes the copy
 * afresh at the same commit. Its Do hears why in its next `own_environment`
 * or `pinned_copy` reply (`earlier`).
 *
 * One still deploying is never judged: the deploy's own rollout wait fails it
 * first, and the bound starts at the pod's, so a slow pull is never cut. One
 * whose deploy rolled out no Deployment or StatefulSet (bare Pods, a
 * DaemonSet) is never read as emptied.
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

/**
 * Whether its deploy rolled out a Deployment or a StatefulSet, as the lines
 * `kubectl rollout status` wrote into its output say (AFK-13556): only then is
 * a list of none read as emptied. A row whose output no longer holds them
 * reads false, so it is kept.
 */
export function rolledOutWorkloads(output: string | null): boolean {
  return /^(deployment "[^"\n]+" successfully rolled out|statefulset rolling update complete|partitioned roll out complete)/m.test(output ?? "");
}

/** The reason an emptied environment's row gives (AFK-13556). */
export const EMPTIED_WORDS =
  "it runs none of the Deployments and StatefulSets its deploy rolled out, as when a node drain or an eviction restarts its virtual cluster, and nothing recreates them";

/** Whether a deployed row's environment lists none of the workloads its deploy rolled out. */
function emptied(row: Pick<ProductEnvironment, "state" | "output">, status: EnvironmentStatus): boolean {
  return row.state === "deployed" && status.workloads === 0 && rolledOutWorkloads(row.output);
}

/** Why `row` is to be taken down at `now`, as `status` reads it, or null: emptied, where it is deployed, or a pod stuck past the bound. */
export function stuckWhy(row: Pick<ProductEnvironment, "state" | "output">, status: EnvironmentStatus, now: number): string | null {
  if (emptied(row, status)) return EMPTIED_WORDS;
  const stuck = status.troubles && stuckPast(status.troubles, now);
  return stuck ? stuckWords(stuck, now) : null;
}

/** How the clock reaches the cells and the rows: swapped in a test. */
export interface StuckReach {
  products: () => Promise<Product[]>;
  rows: (productId: string) => Promise<ProductEnvironment[]>;
  row: (productId: string, env: EnvironmentName) => Promise<ProductEnvironment | null>;
  status: (product: Product, env: EnvironmentName) => Promise<EnvironmentStatus | null>;
  takeDown: (product: Product, env: EnvironmentName) => Promise<unknown>;
  /** Writes only while the row still names `sha`, so a redeploy at another commit keeps it. */
  fail: (rowId: string, output: string, sha: string | null) => Promise<unknown>;
}

const realReach: StuckReach = {
  products: () => listProducts("active"),
  rows: (id) => listEnvironments(id),
  row: (id, env) => getEnvironment(id, env),
  status: async (p, env) => (await import("./deploy")).environmentStatus(p, env),
  takeDown: async (p, env) => (await import("./deploy")).takeDownEnvironment(p, env),
  fail: (id, output, sha) => updateEnvironment(id, { state: "failed", step: null, output }, sha === null ? {} : { onlyAt: sha }),
};

/** A Do's own environment or copy, deployed or failed, that the clock hasn't taken down yet: the rows it judges. */
function judged(row: ProductEnvironment): boolean {
  return row.name.startsWith("do-") && (row.state === "deployed" || row.state === "failed") && !takenDown(row);
}

/** Whether the row read again is still the one judged: the same state at the same commit, not taken down meanwhile. */
function unmoved(row: ProductEnvironment, still: ProductEnvironment | null): boolean {
  return !!still && still.id === row.id && still.state === row.state && still.sha === row.sha && !takenDown(still);
}

/** Its namespace taken down and its row failed with why. Whether the cell took it down. */
async function takeDownFor(product: Product, row: ProductEnvironment, why: string, reach: StuckReach): Promise<boolean> {
  const env = row.name as EnvironmentName;
  try {
    await reach.takeDown(product, env);
    await reach.fail(row.id, `${row.output ? `${row.output.slice(-8_000)}\n` : ""}${TAKEN_DOWN}${why}`, row.sha);
    log.info("environments", `${product.slug} ${env} taken down, its slot given back: ${why}`);
    return true;
  } catch (e) {
    log.warn("environments", `${product.slug} ${env} is stuck (${why}) but wasn't taken down: ${(e as Error).message}`);
    return false;
  }
}

/**
 * One Do's own environment or copy, deployed or failed, judged at `now` and
 * taken down where it is stuck or emptied, its row failed with why. Whether
 * it was. The cell's answer can take a minute, so the row is read again
 * before anything is taken down: one redeployed or ended meanwhile is kept.
 */
export async function takeDownIfStuck(product: Product, row: ProductEnvironment, now: number, reach: StuckReach = realReach): Promise<boolean> {
  if (!judged(row)) return false;
  const env = row.name as EnvironmentName;
  const status = await reach.status(product, env).catch((e: Error) => {
    log.warn("environments", `${product.slug} ${env}'s pods couldn't be read: ${e.message}`);
    return null;
  });
  const why = status && stuckWhy(row, status, now);
  if (!why) return false;
  return unmoved(row, await reach.row(product.id, env)) && takeDownFor(product, row, why, reach);
}

/** Every Do's own environment and copy stuck past the bound, or emptied, taken down. How many. */
export async function sweepStuckEnvironments(now: number = Date.now(), reach: StuckReach = realReach): Promise<number> {
  let n = 0;
  for (const product of await reach.products()) {
    for (const row of await reach.rows(product.id)) if (await takeDownIfStuck(product, row, now, reach)) n++;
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
