import type { DeliveryTarget } from "../domain/releases";

/**
 * A target's repo: the one its version is a commit of, where a landing
 * proposes it and holds it. A kubernetes target's is its pointer's repo,
 * any other's its own `repo`. The one statement of the rule (AFK-2827),
 * below `chain.ts`, so the gate, the holds and the version rows read it
 * without loading the chain (AFK-8853).
 */
export function targetRepo(target: Pick<DeliveryTarget, "spec">): string {
  return target.spec.kind === "kubernetes" ? target.spec.pointer.repo : target.spec.repo;
}
