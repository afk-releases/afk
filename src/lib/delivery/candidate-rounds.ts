import { listDeliveryChains } from "../store/bound/chains";
import { listDeliveries, listDeliveryTargets } from "../store/bound/deliveries";
import { roundRows } from "../store/bound/journey-replays";
import type { Delivery } from "../domain/declared-tools";
import type { Product } from "../domain/products";
import { settleRoundFix } from "../journey-fix-todos";
import { judgeRounds, type Round, type RoundJourney } from "./rounds";
import { journeysOf } from "./soak-reads";
import { candidateOn, descendsIn, stagingSteps, takenBy, type StagingStep } from "./staging";

/**
 * A staging step's candidate and its rounds as they stand (AFK-5510), below
 * both the rounds' tick (`staging-rounds.ts`) and the replay runner
 * (`journey-replay.ts`), which settles the step's fix todo as an attempt
 * ends (AFK-7101) and is itself loaded by the tick.
 */

/** The candidate's rounds as they stand, with the journeys they judge; null where there is no candidate, or its build can't be read yet. */
export async function candidateRounds(product: Product, step: Pick<StagingStep, "chain" | "staging" | "next">): Promise<{ candidate: Delivery; journeys: RoundJourney[]; rounds: Round[]; moved: boolean } | null> {
  const candidate = await candidateOn(product.id, step.staging.name);
  if (!candidate) return null;
  const journeys = await journeysOf(product, step.staging, candidate.version);
  if (!journeys) return null;
  const rows = await roundRows(step.staging.name, journeys.map((j) => j.journeyId), [...new Set(journeys.map((j) => j.sha))]);
  const moved = step.next ? await takenBy(product.id, step.next, candidate, descendsIn(product, step.chain)) : false;
  return { candidate, journeys, rounds: judgeRounds(journeys, rows), moved };
}

/** Whether the candidate on a staging step was refused by its newest round: what frees staging for a new candidate (AFK-5516, `candidates.ts`). */
export async function roundsRefused(product: Product, step: Pick<StagingStep, "chain" | "staging" | "next">): Promise<boolean> {
  return (await candidateRounds(product, step))?.rounds.at(-1)?.state === "refused";
}

/**
 * Settle the fix todo of the staging step on `target` by its candidate's
 * newest ended round (AFK-7101, `settleRoundFix`), as an attempt there
 * ends: the ref written, or null.
 */
export async function keepStepFix(product: Product, target: string): Promise<string | null> {
  const step = stagingSteps(await listDeliveryChains(product.id), await listDeliveryTargets(product.id)).find((s) => s.staging.name === target);
  const at = step ? await candidateRounds(product, step) : null;
  return step && at ? await settleRoundFix(product, step, at.candidate, at.rounds) : null;
}
