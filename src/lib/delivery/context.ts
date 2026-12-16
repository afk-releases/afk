import { mkdir, mkdtemp } from "node:fs/promises";
import path from "node:path";
import { lastDelivered } from "../store/bound/deliveries";
import type { Product } from "../domain/products";
import type { DeliveryTarget } from "../domain/releases";
import { bareRepoPath, prepareBare } from "../git-remote";
import { IMAGES_ROOT } from "../repo-path";
import { log as serverLog } from "../log";
import { removeTree } from "../remove-tree";
import { chainOf } from "./chain";
import { targetRepo } from "./target-repo";
import { run, tool } from "./exec";
import type { DeliveryContext } from "./types";
import { MAIN_UNREAD, MAIN_WORD, mainRefOf } from "../main-ref";

/**
 * A delivery call's context (AFK-6495): the version it takes a target to,
 * the directory of its own it works in, and the log its lines go to. Below
 * `deliver.ts`, so a tool that plans or applies on a step's last delivery
 * (`afk-tools/terraform.ts`) builds one without loading the delivery's
 * gates and adapters.
 */

/** Where every delivery call makes its own directory (AFK-4765). */
const DELIVERIES_ROOT = path.join(/*turbopackIgnore: true*/ IMAGES_ROOT, "deliveries");

/**
 * A directory of one call's own, which {@link endContext} removes when the call's work ends: nothing of a delivery is kept on afk-home between calls.
 * Made through `node:fs/promises`, since afk-home is a hub's shared volume, where a new leader's first calls wait seconds (AFK-14254).
 */
async function workDir(product: Product, target: string): Promise<string> {
  const dir = path.join(/*turbopackIgnore: true*/ DELIVERIES_ROOT, product.slug, target);
  await mkdir(/*turbopackIgnore: true*/ dir, { recursive: true });
  return mkdtemp(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ dir, "call-"));
}

/** Remove what a call's checkouts and rendered files left in its directory, once nothing of the call reads it again. */
export async function endContext(ctx: DeliveryContext): Promise<void> {
  await removeTree(ctx.work);
}

/** The repo a target's version is a commit of. */
export function versionRepo(product: Product, target: DeliveryTarget) {
  const name = targetRepo(target);
  const repo = product.repos.find((r) => r.name === name);
  if (!repo) throw new Error(`${product.name} has no repo ${name}, which ${target.name} delivers from`);
  return repo;
}

/**
 * The commit a delivery takes the target to: a commit or a ref of the
 * target's repo. `demo` and `integration` are refused, saying why: the demo
 * environment is retired (AFK-1869), and no product keeps an integration
 * (AFK-10070), so neither names a commit to take (AFK-10549).
 */
export async function resolveVersion(product: Product, target: DeliveryTarget, ref: string): Promise<string> {
  const repo = versionRepo(product, target);
  // afk's remote holds main as the checkout has it: what every phase reads the target's repo from.
  await prepareBare(bareRepoPath(product.slug, repo.name), repo.localPath);
  let commitish = ref.trim();
  if (commitish === MAIN_WORD) {
    const main = await mainRefOf(bareRepoPath(product.slug, repo.name));
    if (!main) throw new Error(`${repo.name}: ${MAIN_UNREAD}`);
    commitish = main;
  }
  if (commitish === "demo") throw new Error("there is no demo environment any more (AFK-1869): deliver a commit");
  if (commitish === "integration") throw new Error(`${product.name} keeps no integration environment (AFK-10070): deliver a commit`);
  for (const cwd of [bareRepoPath(product.slug, repo.name), repo.localPath]) {
    const r = await run(tool("git"), ["rev-parse", "--verify", `${commitish}^{commit}`], { cwd });
    if (r.ok && r.stdout.trim()) return r.stdout.trim();
  }
  throw new Error(`${ref} is not a commit of ${repo.name}`);
}

/**
 * Each delivery's latest log line while this process executes it (AFK-4610), for a panel that shows the step it is on.
 * On globalThis, since the routes that run a delivery (Install now, the deliver tool) and the status route that reads
 * the line are bundled apart (AFK-3100, Verification standard 2.15).
 */
const liveLines = ((globalThis as unknown as { __afkDeliveryLiveLines?: Map<string, string> }).__afkDeliveryLiveLines ??= new Map<string, string>());

/** Forget a delivery's latest line once this process has finished executing it. */
export function dropDeliveryLine(deliveryId: string): void {
  liveLines.delete(deliveryId);
}

/** The latest line a delivery under way in this process logged, or null. */
export function deliveryLine(deliveryId: string): string | null {
  return liveLines.get(deliveryId) ?? null;
}

export async function contextFor(product: Product, target: DeliveryTarget, version: string, log: string[], deliveryId?: string): Promise<DeliveryContext> {
  const prior = await lastDelivered(product.id, target.name);
  const place = await chainOf(product.id, target.name);
  return {
    product,
    target,
    version,
    prior,
    checksFrom: place ? (prior?.version ?? place.chain.baseline) : null,
    ...(deliveryId ? { deliveryId } : {}),
    work: await workDir(product, target.name),
    log: (line) => {
      log.push(line);
      if (deliveryId) liveLines.set(deliveryId, line.split("\n")[0]);
      serverLog.info("delivery", `delivery ${product.slug}/${target.name}: ${line.split("\n")[0]}`);
    },
  };
}
