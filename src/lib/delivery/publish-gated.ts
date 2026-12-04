import type { DeliveryChain, DeliveryChainSpec, LiveChainGate } from "../domain/delivery-chains";
import type { DeliveryTarget } from "../domain/releases";

/**
 * A step's gates as they are judged: a stored `verdicts`, retired with
 * per-commit review (AFK-1751), reads as `verified` and `range`, since
 * `verified` leaves what no Verify read at its Do to the range review.
 */
export function liveGates(gates: DeliveryChainSpec["steps"][number]["gates"]): LiveChainGate[] {
  const out = gates.filter((g): g is LiveChainGate => g.gate !== "verdicts");
  if (out.length === gates.length) return out;
  if (!out.some((g) => g.gate === "verified")) out.push({ gate: "verified" });
  if (!out.some((g) => g.gate === "range")) out.push({ gate: "range" });
  return out;
}

/**
 * Why a `publish` target may receive no version as its product's chains
 * stand (AFK-12702), or null where it may: a step of a chain, found as
 * `chainOf` finds it, whose gates as `liveGates` reads them hold both
 * `verified` and `range`. What a publish target pushes reaches everyone and
 * can't be taken back, so a target in no chain, judged with no gates, never
 * publishes. Null for every other kind of target. The one decider for
 * `deliver`'s phases (`gate.ts`) and the Publication wake
 * (`release-review-sweep.ts`).
 */
export function publishUngated(target: Pick<DeliveryTarget, "name" | "spec">, chains: readonly Pick<DeliveryChain, "name" | "spec">[]): string | null {
  if (target.spec.kind !== "publish") return null;
  const chain = chains.find((c) => c.spec.steps.some((s) => s.target === target.name));
  const fix = `set_chain a chain whose step ${target.name} names verified and range`;
  if (!chain) {
    return `${target.name} publishes ${target.spec.repo} to ${target.spec.to}, and no delivery chain has it as a step, so no verified or range gate holds what it publishes: ${fix} first`;
  }
  const gates = liveGates(chain.spec.steps.find((s) => s.target === target.name)!.gates);
  const missing = (["verified", "range"] as const).filter((n) => !gates.some((g) => g.gate === n));
  if (missing.length === 0) return null;
  return `${target.name} publishes ${target.spec.repo} to ${target.spec.to}, and its step in chain ${chain.name} names no ${missing.join(" or ")}, so nothing holds what it publishes to a release Verify of the range: ${fix} first`;
}
