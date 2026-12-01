import { listAllDeliveryChains } from "../store/bound/chains";
import { listDeliveryTargets } from "../store/bound/deliveries";
import { claimRoundReplay } from "../store/bound/journey-replay-queue";
import { stampRoundTold, unclaimRoundTold } from "../store/bound/journey-replays";
import { getProduct } from "../store/bound/products";
import type { Product } from "../domain/products";
import { onHub } from "../hub";
import { copyPlace, runNext } from "../journey-replay";
import { nudge } from "../live";
import { log } from "../log";
import { settleRoundFix } from "../journey-fix-todos";
import { opsHeard, roleTeller, type OpsTell } from "../ops-tell";
import { withStamp } from "../told-stamp";
import { roundHeldOpsTask, type PlatformText } from "../wakes";
import { attemptReason, nextAttempt, repeatedHold, ROUND_GAP_MS, type Round, type RoundJourney } from "./rounds";
import { soakTick } from "./soak-runs";
import { candidateOn, stagingSteps, type StagingStep } from "./staging";
import { resoakDue, storeStagingTargetsWorld } from "./staging-targets";
import { recordResoak } from "../store/bound/resoaks";

/**
 * Rounds on a chain's staging place (AFK-5510, part 4 of AFK-5244's plan),
 * from the replays clock: each tick, for each staging step of each chain,
 * its candidate's next attempt is asked for, and a round held as couldn't
 * run is told to the ops manager once. What a round is, and when the next
 * attempt is due, is `rounds.ts`'s.
 *
 * - **The candidate** is the version the staging target's newest delivered
 *   delivery carries. While a delivery to it runs, the place is changing,
 *   and nothing is asked.
 * - **A re-soak** is recorded for the candidate once its soak crossed the
 *   register's targets and the soak's decider says one is due (AFK-12235,
 *   `resoakCandidate`), whether or not it declares journeys.
 * - **Rounds stop** once the step after staging has delivered the candidate,
 *   once it is refused (a journey's second failure at a step), or once
 *   another version is delivered to staging.
 * - **Nothing runs** where the place names no URL, or on a Mac's afk:
 *   `journeys-replayed` says so on the production step.
 * - **One attempt at a time per staging place** (AFK-8989): the claim
 *   writes nothing while another attempt on the same place is under way,
 *   since a failed attempt reads the board's room waits by time window
 *   across the whole board, and another attempt's sessions there would turn
 *   a real failure into lost. It holds no product's copy replays back, nor
 *   they it, and the product's runner runs it (`runNext`). An attempt for a
 *   journey marked `replay: copy` (AFK-10901) serves a copy at the
 *   candidate's commit in its own pod, so it names that copy as its place
 *   and waits on no other attempt.
 * - **A soak's load run and restart** (AFK-5515, `soak-runs.ts`) run
 *   between rounds, once a round ends, where the place's `soak:` line asks
 *   for them; while one runs no attempt is asked, so the next round starts
 *   once it has ended, however long after the round gap that is.
 * - **A refused or passed round settles the step's fix todo** (AFK-7101,
 *   `journey-fix-todos.ts`): a refusal adds its dated line to the step's one
 *   open fix todo or files one, and a round that passes every journey
 *   closes it. A claim on the attempt that ended the round keeps it once,
 *   however many ticks and attempt ends read it.
 * - **A held round tells the ops manager**, stamped on the attempt that held
 *   it (`told_at`), so a tick after tells nothing new; the stamp goes back
 *   where the words reached no session (`lost-tells.ts`) or the door refused
 *   them, and the next tick tells again (Verification standard 2.17).
 * - **A hold that repeats the last told one tells nobody** (AFK-6389,
 *   `repeatedHold`): same candidate, so the same place and commit, and
 *   exactly the same reasons, fewer than six rounds after it. It still
 *   holds and shows on Releases; a changed reason, a new candidate or the
 *   sixth round tells again. It is judged against a round whose stamp
 *   stands, so a tell put back as unheard leaves the next hold news.
 */

export { candidateOf } from "./staging";
export { candidateRounds, keepStepFix } from "./candidate-rounds";
import { candidateRounds } from "./candidate-rounds";

/** What one staging step's tick came to, for the log and the suite. */
export type StepTick = { target: string; version: string | null; did: "asked" | "nothing" | "stopped" | "unplaced" | "soaking"; round?: number; ref?: string };

/** Whether the candidate on a staging step was refused by its newest round: what frees staging for a new candidate (AFK-5516, `candidates.ts`). */
export async function roundsRefused(product: Product, step: Pick<StagingStep, "chain" | "staging" | "next">): Promise<boolean> {
  return (await candidateRounds(product, step))?.rounds.at(-1)?.state === "refused";
}

/** Tell the ops manager once of the candidate's newest round, where it is held as couldn't run and doesn't repeat the last told hold. */
async function tellHeld(product: Product, step: StagingStep, sha: string, rounds: Round[], tell: OpsTell): Promise<void> {
  const held = rounds.at(-1);
  if (!held || held.state !== "held" || !product.rolesOn.includes("ops_manager")) return;
  const why = held.journeys.find((e) => e.at.state === "held");
  const last = why?.at.attempts.at(-1);
  if (!why || !last || last.toldAt || repeatedHold(rounds)) return;
  const at = new Date().toISOString();
  if (!(await stampRoundTold(last.id, at))) return;
  const words = heldWords(product, step, { sha, held, why });
  const told = { kind: "replay-round" as const, replay: last.id, at };
  await tell(
    product.id,
    { key: `replay-round:${last.id}`, label: "Journeys couldn't run on staging" },
    async () => ({ message: words, event: withStamp("replay_round_held", { target: step.staging.name, sha, round: held.round, journey: why.journey.ref }, told) }),
    // A stamp stands only for words a session heard.
    async (r) => {
      if (!opsHeard(r)) await unclaimRoundTold(last.id, at);
    },
  ).catch(async (e) => {
    log.warn("journeys", `the ops manager wasn't told that round ${held.round} on ${step.staging.name} couldn't run`, e);
    await unclaimRoundTold(last.id, at);
  });
}

/** The ops manager's words on a round held as couldn't run, by the journey whose attempts held it. */
function heldWords(product: Product, step: StagingStep, { sha, held, why }: { sha: string; held: Round; why: Round["journeys"][number] }): PlatformText {
  return roundHeldOpsTask({
    productName: product.name,
    target: step.staging.name,
    url: step.staging.spec.place?.url ?? "no URL",
    sha,
    round: held.round,
    ref: why.journey.ref,
    reasons: why.at.attempts.map((a) => attemptReason(a.error) ?? "no reason recorded"),
    nextAt: new Date(Date.parse(held.endedAt!) + ROUND_GAP_MS).toISOString().slice(0, 16).replace("T", " ") + " UTC",
    ...(why.journey.onCopy ? { copy: attemptPlace(step, why.journey) } : {}),
  });
}

/** Where an attempt of a round on `step` runs: the staging place, or a copy at the candidate's commit for a journey marked `replay: copy` (AFK-10901). */
function attemptPlace(step: StagingStep, journey: RoundJourney): string {
  if (journey.onCopy) return copyPlace(journey.sha);
  return step.staging.spec.place?.installation ?? step.staging.name;
}

/** One staging step's tick: tell a held round, then ask the candidate's next attempt where one is due. */
export async function tickStagingStep(product: Product, step: StagingStep, now = Date.now(), tell: OpsTell = roleTeller("ops_manager")): Promise<StepTick> {
  const target = step.staging.name;
  if (!onHub() || !step.staging.spec.place?.url) return { target, version: null, did: "unplaced" };
  await resoakCandidate(product, step, now).catch((e) => log.warn("soak", `${target}'s re-soak wasn't recorded`, e));
  const at = await candidateRounds(product, step);
  if (!at) return { target, version: null, did: "nothing" };
  const { candidate, journeys, rounds, moved } = at;
  if (journeys.length === 0) return { target, version: candidate.version, did: "nothing" };
  await tellHeld(product, step, journeys[0].sha, rounds, tell);
  await settleRoundFix(product, step, candidate, rounds).catch((e) => log.warn("journeys", `${target}'s replay fix todo wasn't settled`, e));
  if (moved) return { target, version: candidate.version, did: "stopped" };
  // A soak's load run or restart between rounds: no attempt is asked while one runs (AFK-5515).
  if ((await soakTick(product, step, candidate, rounds)) === "busy") return { target, version: candidate.version, did: "soaking" };
  const next = nextAttempt(journeys, rounds, now);
  if (next.kind === "refused") return { target, version: candidate.version, did: "stopped" };
  if (next.kind !== "attempt") return { target, version: candidate.version, did: "nothing" };
  const asked = await claimRoundReplay(product.id, {
    journeyId: next.journey.journeyId,
    repoName: next.journey.repo,
    sha: next.journey.sha,
    place: attemptPlace(step, next.journey),
    target,
    round: next.round,
    attempt: next.attempt,
  });
  if (!asked) return { target, version: candidate.version, did: "nothing" };
  log.info("journeys", `replaying ${next.journey.ref} of ${product.slug} on ${target} against ${next.journey.sha.slice(0, 7)}: round ${next.round}, attempt ${next.attempt}`);
  nudge();
  void runNext(product.id);
  return { target, version: candidate.version, did: "asked", round: next.round, ref: next.journey.ref };
}

/**
 * Record the re-soak the staging candidate has earned (AFK-12235), where its
 * soak crossed the register's targets and the soak's decider says one is due
 * (`resoakDue`): no delivery, restart or press, only the row the soak's
 * lines and staging's hold read from then. The key holds one of each, so a
 * tick on a standby or a second tick writes nothing more.
 */
export async function resoakCandidate(product: Product, step: StagingStep, now: number): Promise<void> {
  const candidate = await candidateOn(product.id, step.staging.name);
  if (!candidate) return;
  const due = await resoakDue({ product, step, candidate, at: new Date(now) }, await storeStagingTargetsWorld());
  if (!due) return;
  if (await recordResoak({ productId: product.id, target: step.staging.name, version: candidate.version, ...due })) {
    log.info("soak", `soaking ${candidate.version.slice(0, 7)} of ${product.slug} again on ${step.staging.name} from ${due.startedAt}, after a spell crossed its targets`);
    nudge();
  }
}

/** One tick over every product whose chains have a staging step. Never throws. */
export async function advanceStagingRounds(now = Date.now()): Promise<StepTick[]> {
  const out: StepTick[] = [];
  try {
    const byProduct = new Map<string, Awaited<ReturnType<typeof listAllDeliveryChains>>>();
    for (const c of await listAllDeliveryChains()) byProduct.set(c.productId, [...(byProduct.get(c.productId) ?? []), c]);
    for (const [productId, chains] of byProduct) {
      try {
        const targets = await listDeliveryTargets(productId);
        const steps = stagingSteps(chains, targets);
        if (steps.length === 0) continue;
        const product = await getProduct(productId);
        if (!product) continue;
        for (const step of steps) out.push(await tickStagingStep(product, step, now));
      } catch (e) {
        log.warn("journeys", `product ${productId}'s rounds on staging weren't asked for`, e);
      }
    }
  } catch (e) {
    log.warn("journeys", "rounds on staging weren't asked for", e);
  }
  return out;
}
