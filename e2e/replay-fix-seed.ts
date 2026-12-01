/**
 * The e2e board's refused round on staging (AFK-7101), for
 * `plan-replay-fix.still.spec.ts`: the product *Staging refusals*, whose
 * chain runs stg, on staging, then prd, which reads `journeys-replayed`.
 * Its journey *An idea explored and filed as a todo* stands in for
 * AFK-3530, and failed twice at one step in round 1 on stg. Its fix todo is
 * filed with the words the journey recorder writes (`journey-fixes.ts`):
 * tier 1, scored so by no session and first in upkeep, ahead of a todo a
 * person put there. Another open todo names the journey, so its item shows
 * on Plan without the fix todo. stg names no URL, so no round runs on it.
 *
 * Only e2e/seed.mts runs it, on the e2e check's own board: never a hub's
 * fixture board, which staging's board is.
 */
import type { openConnection } from "../src/lib/store";
import { storeOver } from "../src/lib/store";
import { BY_HUMAN, BY_PLATFORM } from "../src/lib/domain/todos";
import { judgeRounds } from "../src/lib/delivery/rounds";
import { replayFixFiling, replayHoldOf, roundLine } from "../src/lib/journey-fixes";

export const REFUSALS_PRODUCT = "Staging refusals";
export const REFUSED_JOURNEY = "An idea explored and filed as a todo";
export const UPKEEP_TODO = "Tidy the order form's labels";
export const NAMING_TODO = "Questions an exploration asks reach the Inbox";

const SHA = "3c39c2350a0a7e1f6b0c4d2a9e8f1b3c5d7e9f01";
const helm = { kind: "helm", repo: "app", script: "deploy/install.sh", context: "c", credential: null, health: null };

export async function seedReplayFix(connection: ReturnType<typeof openConnection>, clientId: string): Promise<{ productId: string; fixRef: string }> {
  const store = storeOver(connection);
  const product = await store.createProduct(REFUSALS_PRODUCT, { clientId, ask: "Holds a candidate a round on staging refused (AFK-7101).", todoPrefix: "SRF" });
  const journey = await store.addJourney({ productId: product.id, title: REFUSED_JOURNEY, roles: ["Admin"], why: "An idea becomes work." });
  await store.putDeliveryTarget(product.id, "stg", { ...helm, place: { installation: "Staging", rung: "staging", group: "afk", url: null } } as never);
  await store.putDeliveryTarget(product.id, "prd", { ...helm, place: { installation: "Production", rung: "production", group: "afk" } } as never);
  const chain = await store.putDeliveryChain(product.id, "app", { artefact: "app", steps: [{ target: "stg", gates: [] }, { target: "prd", gates: [{ gate: "journeys-replayed" }] }] }, "app", SHA);
  const d = await store.recordEvaluation({ productId: product.id, target: "stg", version: SHA, changes: [], changeText: "~ a change", pins: {}, sessionId: null, job: "ops_manager", evidence: [] });
  await store.updateDelivery(d.id, { state: "delivered", finishedAt: new Date().toISOString() });

  // Round 1 on stg: the journey fails twice at its second step.
  for (const attempt of [1, 2]) {
    await store.claimRoundReplay(product.id, { journeyId: journey.id, repoName: "app", sha: SHA, place: "Staging", target: "stg", round: 1, attempt });
    const running = (await store.roundRows("stg", [journey.id], [SHA])).find((r) => r.state === "running")!;
    await store.endJourneyReplay(running.id, { state: "failed", failedStep: "2. The exploration asks a question", error: "Error: expect(locator).toBeVisible() failed" });
  }
  const [round] = judgeRounds([{ journeyId: journey.id, ref: journey.ref, repo: "app", sha: SHA }], await store.roundRows("stg", [journey.id], [SHA]));
  const failures = round.journeys.map(({ journey: j, at }) => {
    const last = at.attempts.filter((a) => a.state === "failed").at(-1)!;
    return { ref: j.ref, refused: at.state === "refused", failedStep: last.failedStep, error: last.error };
  });

  // A person's upkeep todo first, then the fix todo, which the recorder puts ahead of it.
  const upkeep = await store.createTodo(product.id, UPKEEP_TODO, BY_HUMAN);
  await store.setUpkeepPosition(BY_PLATFORM, upkeep.id, "end");
  const hold = replayHoldOf(chain, "stg");
  const { prefix } = await store.todoPrefixFor(product.id);
  const filing = replayFixFiling({ staging: "stg", journey, hold, line: roundLine(new Date(), { staging: "stg", sha: SHA, round: round.round, hold, failures, onIt: [] }), prefix });
  const fix = await store.createTodo(product.id, filing.title, { creator: "agent", part: "journey_recorder" }, filing.body);
  await store.setTodoAcceptance(BY_PLATFORM, fix.id, filing.criteria);
  await store.recordUpkeepScores(product.id, null, [{ todoId: fix.id, tier: hold.tier, likelihood: "certain", belowFloorSince: null }]);
  await store.setUpkeepPosition(BY_PLATFORM, fix.id, "front");

  const naming = await store.createTodo(product.id, NAMING_TODO, BY_HUMAN);
  await store.setTodoAcceptance(BY_PLATFORM, naming.id, `1. A question an exploration asks reaches the Inbox.\nJourney: ${journey.ref}`);
  return { productId: product.id, fixRef: fix.ref };
}
