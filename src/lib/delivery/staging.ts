import { listDeliveryChains } from "../store/bound/chains";
import { listDeliveries, listDeliveryTargets } from "../store/bound/deliveries";
import type { Delivery } from "../domain/declared-tools";
import type { DeliveryChain, DeliveryChainSpec } from "../domain/delivery-chains";
import type { Product } from "../domain/products";
import type { DeliveryTarget } from "../domain/releases";
import { bareRepoPath } from "../git-remote";
import { isAncestor } from "./verdicts";

/**
 * A chain's staging step (AFK-5510, part 4 of AFK-5244's plan): where a step
 * of a chain follows a target whose place stands on staging, its journeys
 * are replayed in rounds on that place (`staging-rounds.ts`) rather than
 * against a copy built from source, and its `journeys-replayed` reads those
 * rounds. A chain with no staging step replays as before.
 */

/**
 * The candidate on a staging target (AFK-5510): the version its newest
 * delivered delivery carries, newest first; null while a delivery to it
 * runs, or none has delivered. The rounds and the staging hold
 * (`candidates.ts`, AFK-5516) read it from here alone.
 */
export function candidateOf(deliveries: readonly Delivery[]): Delivery | null {
  for (const d of deliveries) {
    if (d.state === "running") return null;
    if (d.state === "delivered") return d;
  }
  return null;
}

/** The store's candidate on a staging target (`candidateOf`): its newest delivery that runs or delivered, asked for alone (AFK-8983). */
export async function candidateOn(productId: string, target: string): Promise<Delivery | null> {
  return candidateOf(await listDeliveries(productId, { target, state: ["running", "delivered"], limit: 1 }));
}

/** Whether `a` is `b` or an ancestor of it in the chain's repo: the one ancestry reading a candidate's climb takes (AFK-6590). */
export function descendsIn(product: Pick<Product, "slug">, chain: Pick<DeliveryChain, "repo">): (a: string, b: string) => Promise<boolean> {
  const git = bareRepoPath(product.slug, chain.repo);
  return (a, b) => isAncestor(git, a, b);
}

/**
 * Whether a step runs `version` or a commit descended from it, by its newest
 * delivered delivery, asked for alone (AFK-8983): a step that runs past what
 * the step before ran has taken it, and has nothing to climb to (AFK-6590).
 * `descends` is `descendsIn`'s.
 */
export async function runsPast(productId: string, target: string, version: string, descends: (a: string, b: string) => Promise<boolean>): Promise<boolean> {
  const [runs] = await listDeliveries(productId, { target, state: "delivered", limit: 1 });
  return !!runs && (await descends(version, runs.version));
}

/** Whether the step after staging, `next`, has taken the candidate: delivered that version at any time, or runs past it (`runsPast`). */
export async function takenBy(productId: string, next: string, candidate: Pick<Delivery, "version">, descends: (a: string, b: string) => Promise<boolean>): Promise<boolean> {
  return (await listDeliveries(productId, { target: next, state: "delivered", version: candidate.version, limit: 1 })).length > 0 || (await runsPast(productId, next, candidate.version, descends));
}

/** Whether a target's place stands on staging. */
export const onStaging = (t: Pick<DeliveryTarget, "spec">): boolean => t.spec.place?.rung === "staging";

/** The nearest step before `index` whose target stands on staging, or null. */
export function stagingStepOf<T extends Pick<DeliveryTarget, "name" | "spec">>(spec: Pick<DeliveryChainSpec, "steps">, index: number, targets: readonly T[]): T | null {
  for (let i = index - 1; i >= 0; i--) {
    const t = targets.find((x) => x.name === spec.steps[i].target);
    if (t && onStaging(t)) return t;
  }
  return null;
}

/** The staging target the product's `target` follows in its chain, read from the store; null where its chain has none before it, or it is in no chain. */
export async function stagingFor(productId: string, target: string): Promise<DeliveryTarget | null> {
  const chains = await listDeliveryChains(productId);
  const of = chains.find((c) => c.spec.steps.some((s) => s.target === target));
  if (!of) return null;
  return stagingStepOf(of.spec, of.spec.steps.findIndex((s) => s.target === target), await listDeliveryTargets(productId));
}

/** One staging step of one of a product's chains: its target and the step after it, where there is one. */
export interface StagingStep {
  chain: DeliveryChain;
  staging: DeliveryTarget;
  next: string | null;
}

/** Every staging step in the product's chains, each staging target once: what rounds run on. */
export function stagingSteps(chains: readonly DeliveryChain[], targets: readonly DeliveryTarget[]): StagingStep[] {
  const out: StagingStep[] = [];
  for (const chain of chains) {
    chain.spec.steps.forEach((step, i) => {
      const t = targets.find((x) => x.name === step.target);
      if (!t || !onStaging(t) || out.some((o) => o.staging.name === t.name)) return;
      out.push({ chain, staging: t, next: chain.spec.steps[i + 1]?.target ?? null });
    });
  }
  return out;
}
