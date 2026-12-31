import { rename } from "node:fs/promises";
import { killSwitchRefusal } from "../kill-switch";
import { KillSwitchRefused } from "../kill-switch-refused";
import { commandHold, currentCall, inCall, outsideCall } from "../call-via";
import path from "node:path";
import { deliveredVersions, getDelivery, getDeliveryTarget, lastDelivered, listDeliveries, recordEvaluation, runningDeliveries, updateDelivery, markDeliveryHeld, evaluatedDeliveries, setEvaluatedLine, addEvaluatedLine } from "../store/bound/deliveries";
import { listDeliveryChains } from "../store/bound/chains";
import { getProduct } from "../store/bound/products";
import { listAlertSources } from "../store/bound/alert-poll";
import { watchedBy } from "../watched-places";
import { listToolCalls } from "../store/bound/tools";
import type { RangeReview } from "../domain/chrome-status";
import type { ChangeItem, Delivery, EvidenceItem } from "../domain/declared-tools";
import type { Product } from "../domain/products";
import type { DeliveryChain } from "../domain/delivery-chains";
import type { DeliveryTarget } from "../domain/releases";
import { bareRepoPath } from "../git-remote";
import { nudgeClock } from "../clock";
import { nudge } from "../live";
import type { OpsSchedule } from "../ops-schedule-types";
import { ACCEPT_REUSE_MS, deliveryGate, heldByMateCard, judgeDelivery, keptLine, migrationRefusal, onJudgedPath, personsReasons, provable, proveOnStaging, reviewedMainRefusal, rollbackFactsOf, shownLine, stagingSoaked, stepPatterns, storeCardReasons, storeLines, type DeliveryAsker, type DeliveryCard, type DeliveryGo, type DeliveryMoved, type DeliveryRecord, type DeliveryRefusal, type DeliveryRule, type DeliveryVerdictWait, type PassedCall, type RollbackFacts, type StagingProof } from "./gate";
import { platformOpsWorld, readOpsPolicy, type OpsWorld } from "../ops-wakes";
import type { OpsPolicyReading } from "../ops-wakes-types";
import { IMAGES_ROOT } from "../repo-path";
import { changeText, sameChangeSet } from "./change-set";
import { chainOf, crossedFloors, deliveredOn, judgeChain, ranOn, rollbackRead, unmetEvidence, type ChainJudgement } from "./chain";
import { fenceRollbackRefusal, helmRenderRefusal, isCellFence, renderedChart } from "./fence-rollback";
import { platformSoakWorld } from "./soak-world";
import { onStaging, stagingFor } from "./staging";
import { freeDeliveredCopies } from "./retention";
import { judgeHosted } from "./hosted";
import { askAfterEnd, askRangeReview, type EndedReview } from "../range-review";
import { rangeLine } from "./range-gate";
import { checkKey } from "./release-check";
import { evaluationAsks, replaysAsked } from "./evaluation-asks";
import { runningLine } from "./release-check-lines";
import { startReleaseRun } from "./release-check-run";
import { run, tool } from "./exec";
import { blobsAt, targetSource } from "./source";
import { storeSteps } from "./store-steps";
import { releaseJsonPath } from "./release-json";
import { isHubInstall } from "./targets";
import { commitsBetween, isAncestor } from "./verdicts";
import { askVerdicts, verdictStandings } from "./verdict-holds";
import { withdrawDeliveryVerdicts } from "../store/bound/delivery-verdicts";
import { sameAsker } from "../asker";
import { AFK_PROMOTION_JOB } from "../afk-jobs";
import { appStoreTarget } from "./app-store";
import { kubernetesTarget } from "./kubernetes";
import { helmTarget } from "./helm";
import { publishTarget } from "./publish";
import { registryTarget } from "./registry-copy";
import { terraformTarget } from "./terraform";
import { terraformJobTarget } from "./terraform-job";
import { vercelTarget } from "./vercel";
import { NeverRan, Refusal, type DeliveryContext, type Evaluation, type TargetAdapter } from "./types";
import { contextFor, dropDeliveryLine, endContext, resolveVersion, versionRepo } from "./context";
import { withHeld, type CardVerdict, type CardWait } from "../stored-card";
import type { InFlightKind } from "../takeover-types";
import { waitersMetBy } from "../proposed-deliveries";
import { clusterOf, holdScope, holds } from "../target-holds";
import { dropLiveItems, liveItemOn, openLiveItem, type LiveItem } from "../live-delivery-items";
import type { Hold } from "../target-holds-types";
import { log as serverLog } from "../log";
import { redactText } from "../redaction";
import { currentRules } from "../redaction-rules";
import { removeLeftAside } from "../remove-tree";
import { tail as tailOf } from "../output-tail";
import { JOB_FAILED_LINES } from "./delivery-job";
import type { DeliveryApproval } from "../session-channels";
export type { DeliveryApproval } from "../session-channels";
export { contextFor, deliveryLine, endContext, resolveVersion } from "./context";

export { deliveryGate, onJudgedPath };

/**
 * A delivery (AFK-636, ADR 0064): the one way a delivered environment
 * changes. One act in four phases.
 *
 * 1. **Evaluate**: the target's adapter computes the complete change set for
 *    the version, which is recorded and handed back.
 * 2. **Judge**: the confirming call carries that change set back. Code
 *    refuses it unless the product's accepted Ops policy names the target in
 *    its ops-schedule block with this session's job (`deliver: stg by do`),
 *    the change set is exactly the one evaluated, the target still reads the
 *    same, and a destructive migration has its backup and rehearsal on
 *    record. A target the policy reserves (`, ask`) waits on the user's card
 *    showing the change set, and so does a destructive change set to a target
 *    it reserves only for those (`, ask-destructive`), unless it would ask
 *    nothing new: an empty change set, recorded with nothing executed, or a
 *    retry of exactly one the user accepted that then failed or was
 *    interrupted (AFK-3125). Only under `ask` is an empty change set recorded
 *    so: on any other line it goes, executing nothing, and verify still runs,
 *    a target's check mode included (`helm.ts`, AFK-4115). Beside all of that,
 *    the safety check judges the confirming call as written, against the
 *    policy's prose. Every one of those refusals, cards and goes is decided
 *    by `gate.ts`'s `judgeDelivery`, phase by phase (AFK-2038): this file
 *    gathers the facts and carries the verdict out.
 * 3. **Execute** exactly what was judged: the pinned run, the pinned digests.
 *    A target that moved since evaluation is evaluated again instead, and the
 *    fresh change set goes back for a confirming call of its own.
 * 4. **Verify**, and record how it ended. A rollback is another delivery.
 *
 * Where the target is a step of a delivery chain (AFK-1002, `chain.ts`), the
 * evaluation also records the step's evidence, and the confirming call reads
 * it afresh and refuses while a line of it is unmet; the target's checks run
 * from what it runs rather than from the candidate. A target in no chain is
 * judged exactly as before. A target that hosts other products' targets
 * (AFK-1141, `hosted.ts`) reads their chains too, chain or none of its own.
 */

/**
 * Who asks: a session, or a person's own press rather than a session's
 * (AFK-638): Install now promoting afk's release, which is their card. Only
 * to a target whose line reserves it, or its destructive deliveries, to the
 * user (`ask` or `ask-destructive`, `deliveryGate`, AFK-9119).
 */
export type Requester = DeliveryAsker;

/** A getter read once however often it is asked, so a phase's fact is the value the judge read. */
function once<T>(read: () => Promise<T>): () => Promise<T> {
  let p: Promise<T> | null = null;
  return () => (p ??= read());
}

export type ApproveDelivery = (card: DeliveryApproval, wait?: CardWait) => Promise<CardVerdict>;

const ADAPTERS: Record<DeliveryTarget["spec"]["kind"], TargetAdapter> = {
  kubernetes: kubernetesTarget,
  terraform: terraformTarget,
  "terraform-job": terraformJobTarget,
  helm: helmTarget,
  "app-store": appStoreTarget,
  publish: publishTarget,
  registry: registryTarget,
  vercel: vercelTarget,
};

/** Whether afk's promotion runs the evaluation of `targetName` past its sweep's tick (`evaluatesOffTick`, AFK-13895). */
export async function evaluatesOffTick(product: Product, targetName: string): Promise<boolean> {
  const t = await getDeliveryTarget(product.id, targetName);
  return !!t && !!ADAPTERS[t.spec.kind].evaluatesOffTick;
}

/** How long the confirming call waits for executing and verifying, before handing back a delivery still running. */
export const CONFIRM_WAIT_MS = 20 * 60_000;

/** How often a call waiting on a live card reads whether its delivery is still evaluated, and drops the card once it isn't (AFK-7403). */
const LIVE_ITEM_WATCH_MS = 5_000;


/**
 * At the leader's takeover, before a delivery resumes (AFK-4765): what a
 * previous lifetime, or a release older than AFK-4765, left under
 * deliveries/ is moved aside with one rename and deleted off the takeover's
 * path. Both of a hub's replicas mount afk-home, and a standby boots while the
 * leader still serves, so this is the new leader's, once its predecessor has
 * exited and before anything reaches it; a directory a resumed delivery makes
 * after the rename is its own. The rename goes through `node:fs/promises`,
 * since the directory is on a hub's shared volume (AFK-14248), and resolves
 * once it is done, with the delete still running in `deleting`.
 */
export async function clearDeliveryWork(root = IMAGES_ROOT): Promise<{ deleting: Promise<void> }> {
  const deliveries = path.join(/*turbopackIgnore: true*/ root, "deliveries");
  try {
    await rename(deliveries, path.join(/*turbopackIgnore: true*/ root, `.removing-deliveries-${Date.now().toString(36)}`));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") serverLog.warn("deliveries", `what earlier deliveries left in ${deliveries} wasn't moved aside`, e);
  }
  // Also what a takeover before this one moved aside and was cut short deleting.
  return { deleting: removeLeftAside(root) };
}


async function targetOf(product: Product, name: string): Promise<DeliveryTarget> {
  const target = await getDeliveryTarget(product.id, name);
  if (!target) throw new Error(`${product.name} has no delivery target named ${name}; set_target declares one, on the user's card`);
  return target;
}

/**
 * Evaluate: the change set for taking `targetName` to `versionRef`, recorded
 * and handed back. Refused before anything is computed where the policy
 * would refuse the confirming call anyway.
 */
export async function evaluateDelivery(
  product: Product,
  targetName: string,
  versionRef: string,
  who: Requester,
  world: Pick<OpsWorld, "opsPolicyFor" | "getDoc"> = platformOpsWorld,
): Promise<Delivery> {
  const target = once(() => targetOf(product, targetName));
  const version = once(async () => resolveVersion(product, await target(), versionRef));
  const verdict = await judgeDelivery({
    phase: "evaluate",
    product,
    who,
    killSwitch: killSwitchRefusal,
    target,
    policy: () => readOpsPolicy(product.id, world),
    reviewedMain: async () => reviewedMainRefusal(product, await target(), await version()),
    chains: () => listDeliveryChains(product.id),
    holds: () => holds(product, targetName),
  });
  if (verdict.verdict === "refuse") throw verdict.killSwitch ? new KillSwitchRefused(verdict.why) : new Error(verdict.why);
  return evaluateJudged(product, await target(), await version(), who, world);
}

/** Evaluate a delivery the evaluate phase let through: compute its change set and record it. */
async function evaluateJudged(product: Product, target: DeliveryTarget, version: string, who: Requester, world: Pick<OpsWorld, "opsPolicyFor" | "getDoc">): Promise<Delivery> {
  const log: string[] = [];
  let evaluation: Evaluation;
  const ctx = await contextFor(product, target, version, log);
  try {
    try {
      evaluation = await ADAPTERS[target.spec.kind].evaluate(ctx);
    } catch (e) {
      // A failed evaluation is recorded too, with what it said, so list_deliveries shows it and the error carries it.
      const why = await failureWhy(e);
      // A cell fence's rollback Helm won't render is refused, naming the way back (AFK-7419): no retry renders it.
      const refusal = e instanceof Refusal ? e.message : await fenceRenderRefusal(product, target, version, ctx.prior, e);
      if (refusal) {
        const changeText = e instanceof Refusal ? `(not evaluated: ${target.name} refused ${version.slice(0, 7)})` : "(not evaluated: Helm refused to render it under the chart the live hub names)";
        const refused = await recordEvaluation({ productId: product.id, target: target.name, version, changes: [], changeText, pins: {}, sessionId: who.sessionId, job: who.job });
        await updateDelivery(refused.id, { state: "refused", judgement: refusal, output: tail([...log, `✗ ${why}`]), finishedAt: new Date().toISOString() });
        nudge();
        throw Object.assign(new Error(`${target.name} at ${version.slice(0, 7)} is refused (delivery ${refused.id}): ${refusal}`), { deliveryId: refused.id });
      }
      const failed = await recordEvaluation({ productId: product.id, target: target.name, version, changes: [], changeText: "(evaluation failed: nothing was judged)", pins: {}, sessionId: who.sessionId, job: who.job });
      await updateDelivery(failed.id, { state: "failed", output: tail([...log, `✗ ${why}`]), finishedAt: new Date().toISOString() });
      nudge();
      throw Object.assign(new Error(`evaluating ${target.name} at ${version.slice(0, 7)} failed (delivery ${failed.id}): ${why}`), { deliveryId: failed.id, failure: why });
    }
    const { evidence } = await judgeStep(product, ctx, evaluation, world, who.sessionId);
    const d = await recordEvaluation({
      productId: product.id,
      target: target.name,
      version,
      changes: evaluation.items,
      changeText: changeText(evaluation.items),
      pins: evaluation.pins,
      sessionId: who.sessionId,
      job: who.job,
      evidence,
    });
    // What evaluate did on the target, such as a run it discarded (AFK-9317), on the row too.
    const out = log.length ? await updateDelivery(d.id, { output: tail(log) }) : null;
    nudge();
    return out ?? d;
  } finally {
    await endContext(ctx);
  }
}

/**
 * Why a delivery's evidence is unmet now, or null where every line is met
 * (AFK-1925): its chain step and hosted targets judged afresh, read only, so
 * no release Verify is asked for. The ops wake sweep reads it to wake the
 * ops manager to confirm only once the confirming call would pass it.
 */
export async function evidenceNow(product: Product, d: Delivery, world: Pick<OpsWorld, "opsPolicyFor" | "getDoc"> = platformOpsWorld): Promise<string | null> {
  const now = await evidenceItemsNow(product, d, world);
  return typeof now === "string" ? now : unmetEvidence(d.target, now.evidence, now.chained);
}

/**
 * A delivery's evidence judged afresh, read only, line by line: what
 * `evidenceNow` words, for a caller that names each unmet line (Install now
 * on a hub, AFK-4353), and a step's at a version nobody has evaluated yet,
 * which the Promote wake reads (AFK-5516). An overridden line reads as met.
 * A string where the target is gone.
 */
export async function evidenceItemsNow(
  product: Product,
  d: Pick<Delivery, "target" | "version">,
  world: Pick<OpsWorld, "opsPolicyFor" | "getDoc"> = platformOpsWorld,
): Promise<{ evidence: EvidenceItem[]; chained: boolean } | string> {
  const now = await judgedNow(product, d, world);
  return typeof now === "string" ? now : { evidence: now.evidence, chained: now.chained };
}

/** A delivery's chain step and hosted targets judged afresh, read only, with the chain's judgement and the target; a string where the target is gone. */
async function judgedNow(product: Product, d: Pick<Delivery, "target" | "version">, world: Pick<OpsWorld, "opsPolicyFor" | "getDoc">) {
  const target = await getDeliveryTarget(product.id, d.target);
  if (!target) return `${product.name} has no target ${d.target}`;
  const { judged, git, prior } = await chainNow(product, target, d, world);
  const hosted = await judgeHosted({ product, target, version: d.version, prior, git, world });
  return { target, judged, evidence: [...(judged?.evidence ?? []), ...hosted], chained: !!judged };
}

/**
 * A delivery's evidence judged afresh, read only, for afk's promotion
 * (AFK-12481): `unmet`, as `evidenceNow` words it, and, while it is unmet,
 * `asks`, the line of something only an evaluating call starts and that
 * nothing has started yet (`evaluationAsks`), which afk evaluates again
 * for. One judgement for both.
 */
export async function evidenceAsksNow(product: Product, d: Pick<Delivery, "target" | "version">, world: Pick<OpsWorld, "opsPolicyFor" | "getDoc"> = platformOpsWorld): Promise<{ unmet: string | null; asks: string | null }> {
  const now = await judgedNow(product, d, world);
  if (typeof now === "string") return { unmet: now, asks: null };
  const unmet = unmetEvidence(d.target, now.evidence, now.chained);
  if (unmet === null) return { unmet, asks: null };
  return { unmet, asks: evaluationAsks(now.judged, now.judged?.evidence.some(replaysAsked) ? !!(await stagingFor(product.id, now.target.name)) : true) };
}


/**
 * Whether an unmet line stands until something other than a wait lifts it
 * (AFK-6580): a gate no override lifts, the chain step not passed among
 * them, or a line only a new evaluation lifts. A range review reading or a
 * soak counting is lifted by time, or by a person's override; these never.
 */
export function noWaitLifts(e: EvidenceItem): boolean {
  return !e.met && (!e.overridable || !!e.untilReevaluated);
}

/**
 * A delivery's unmet lines judged afresh, read only (AFK-6580): `stuck`,
 * those no wait lifts (`noWaitLifts`), and `waiting`, the rest, each a
 * line's label. A string where the target is gone.
 */
export async function unmetNow(
  product: Product,
  d: Pick<Delivery, "target" | "version">,
  world: Pick<OpsWorld, "opsPolicyFor" | "getDoc"> = platformOpsWorld,
): Promise<{ stuck: string[]; waiting: string[] } | string> {
  const now = await evidenceItemsNow(product, d, world);
  if (typeof now === "string") return now;
  const unmet = now.evidence.filter((e) => !e.met);
  return { stuck: unmet.filter(noWaitLifts).map((e) => e.label), waiting: unmet.filter((e) => !noWaitLifts(e)).map((e) => e.label) };
}

/**
 * What the turn would put to a person in an evaluation, read only, as the
 * turn reads it (`personsReasons`): whether it rolls the target back, and on
 * an `ask-data` line what staging proved of it. afk's promotion reads this
 * before its confirming call (AFK-9440), so it never confirms what the turn
 * would put on a card. A string where the target is gone.
 */
export async function personsReasonsNow(
  product: Product,
  d: Pick<Delivery, "target" | "version" | "changes">,
  rule: DeliveryRule,
  who: DeliveryAsker | null = null,
  world: Pick<OpsWorld, "opsPolicyFor" | "getDoc"> = platformOpsWorld,
): Promise<ReturnType<typeof personsReasons> | string> {
  const target = await getDeliveryTarget(product.id, d.target);
  if (!target) return `${product.name} has no target ${d.target}`;
  const { judged, git, prior } = await chainNow(product, target, d, world);
  const proof = rule.askData ? await stagingProof(product, rule, { target, version: d.version, prior }, d.changes, judged, git) : null;
  const back = await rollbackFacts(product, target, d.version);
  const reasons = personsReasons(rule, target, d.changes, !!back, proof, who, stepPatterns(judged, target.name));
  // On production a release too old for the store is the user's, as the turn reads it (AFK-2607).
  // And past a floor its chain step declares (AFK-11123).
  return { ...reasons, rollback: [...reasons.rollback, ...storeCardReasons(target, await storeRead(product, target, d.version, prior)), ...crossedFloors(judged?.evidence).map((f) => f.label)] };
}

/** A delivery's chain step judged afresh, read only: no release Verify is asked for. */
async function chainNow(product: Product, target: DeliveryTarget, d: Pick<Delivery, "version">, world: Pick<OpsWorld, "opsPolicyFor" | "getDoc">) {
  const policy = await readOpsPolicy(product.id, world);
  const prior = await lastDelivered(product.id, target.name);
  const git = bareRepoPath(product.slug, versionRepo(product, target).name);
  const judged = await judgeChain({ product, target, version: d.version, prior, schedule: policy.status === "accepted" ? policy.schedule : null, git, soakWorld: platformSoakWorld });
  return { judged, git, prior };
}

/**
 * Re-read the `range` line of each of a product's evaluated deliveries that
 * isn't met (AFK-2496). An evaluation writes the line as the review then
 * stood, "starting" for the one it asked for, and nothing else rewrote it
 * before the confirming call, so a delivery whose review had since passed
 * still read as waiting on it. A release Verify recording its verdict or
 * lapsing calls this, with how it `ended`, so the line follows the review;
 * where no review covers the range any more, as after a lapse, it asks for
 * one as the evaluation did, within `askAfterEnd`'s bound (AFK-4518). Only
 * that line changes, written alone so another line's writer meanwhile keeps
 * its write, and only while the delivery is still evaluated. Returns the
 * deliveries rewritten.
 */
export async function refreshRangeLines(productId: string, world: Pick<OpsWorld, "opsPolicyFor" | "getDoc"> = platformOpsWorld, ended: EndedReview | null = null): Promise<string[]> {
  const product = await getProduct(productId);
  if (!product) return [];
  const rewritten: string[] = [];
  for (const d of await evaluatedDeliveries(productId)) {
    const at = d.evidence.findIndex((e) => e.key === "range");
    if (at < 0 || d.evidence[at].met) continue;
    try {
      const target = await getDeliveryTarget(product.id, d.target);
      if (!target) continue;
      const judged = (await chainNow(product, target, d, world)).judged;
      let fresh = judged?.evidence.find((e) => e.key === "range");
      if (!fresh) continue;
      // Ahead of the unchanged-line skip, so a line that already read no review, its evaluation's ask having thrown, is asked for too.
      if (judged?.askRange && ended) {
        const ask = judged.askRange;
        const review = await askAfterEnd(product, d, ask, gitsOf(product, ask.ranges), ended);
        if (review) fresh = withReview(fresh, review, ask.counted);
      }
      if (fresh.label === d.evidence[at].label && fresh.met === d.evidence[at].met) continue;
      if (await setEvaluatedLine(d.id, fresh)) rewritten.push(d.id);
    } catch (e) {
      serverLog.error("delivery", `re-reading the range line of ${product.slug}/${d.target}'s delivery ${d.id}`, e);
    }
  }
  if (rewritten.length) nudge();
  return rewritten;
}

/**
 * Re-read the `check` lines of each of a product's evaluated deliveries that
 * aren't met (AFK-11878), as `refreshRangeLines` reads the range's: a
 * release run's end, or the release gate's sweep, calls it, so the line
 * follows the run. Where the fresh judgement asks a run, one the line lost
 * or one a restart took, it starts it, as the evaluation did. A delivery
 * evaluated before its chain step named a `check` gate is read too
 * (AFK-12481): its run starts, and the gate's line is added to it. Only
 * those lines change, each written alone, and only while the delivery is
 * still evaluated. Returns the deliveries rewritten.
 */
export async function refreshCheckLines(productId: string, world: Pick<OpsWorld, "opsPolicyFor" | "getDoc"> = platformOpsWorld): Promise<string[]> {
  const product = await getProduct(productId);
  if (!product) return [];
  const rewritten: string[] = [];
  const named = checksNamed(await listDeliveryChains(productId));
  for (const d of await evaluatedDeliveries(productId)) {
    if (!checksToRead(d, named)) continue;
    try {
      if (await refreshChecksOf(product, d, world)) rewritten.push(d.id);
    } catch (e) {
      serverLog.error("delivery", `re-reading the check lines of ${product.slug}/${d.target}'s delivery ${d.id}`, e);
    }
  }
  if (rewritten.length) nudge();
  return rewritten;
}

/** A `check` line not met. */
const unmetCheck = (e: EvidenceItem): boolean => e.key.startsWith("check:") && !e.met;

/** Whether a delivery's `check` lines are read again: one unmet, or one its chain step names that its evidence lacks (AFK-12481). */
function checksToRead(d: Pick<Delivery, "target" | "evidence">, named: ReadonlyMap<string, string[]>): boolean {
  return d.evidence.some(unmetCheck) || (named.get(d.target) ?? []).some((key) => !d.evidence.some((e) => e.key === key));
}

/** The `check` lines each chain step names, by its target. */
function checksNamed(chains: readonly Pick<DeliveryChain, "spec">[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const step of chains.flatMap((c) => c.spec.steps)) {
    const keys = step.gates.flatMap((g) => (g.gate === "check" ? [checkKey(g)] : []));
    if (keys.length) out.set(step.target, [...(out.get(step.target) ?? []), ...keys]);
  }
  return out;
}

/** One evaluated delivery's `check` lines judged again, each that moved written alone: whether any was. */
async function refreshChecksOf(product: Product, d: Delivery, world: Pick<OpsWorld, "opsPolicyFor" | "getDoc">): Promise<boolean> {
  const target = await getDeliveryTarget(product.id, d.target);
  const judged = target ? (await chainNow(product, target, d, world)).judged : null;
  startAskedChecks(product, judged);
  let wrote = false;
  for (const fresh of judged?.evidence.filter((e) => e.key.startsWith("check:")) ?? []) {
    const was = d.evidence.find((e) => e.key === fresh.key);
    // A gate the step gained after the evaluation adds its line (AFK-12481).
    if (!was ? await addEvaluatedLine(d.id, fresh) : moved(was, fresh) && (await setEvaluatedLine(d.id, fresh))) wrote = true;
  }
  return wrote;
}

/** Whether an unmet line reads otherwise now: a met one stays as it was. */
function moved(was: EvidenceItem, fresh: EvidenceItem): boolean {
  if (was.met) return false;
  return fresh.label !== was.label || fresh.met !== was.met;
}

/**
 * Start the release runs a judgement's `check` gates ask for (AFK-11878),
 * and word each line whose every unmet commit now runs as running at the
 * first, as the range line reads its review once asked. A run this server
 * already has under way at a commit isn't started twice.
 */
function startAskedChecks(product: Product, judged: ChainJudgement | null): void {
  if (!judged) return;
  for (const c of judged.checks ?? []) {
    if (!c.ask.length) continue;
    for (const sha of c.ask) startReleaseRun(product, { repo: c.repo, check: c.check }, sha);
    const at = judged.evidence.findIndex((e) => e.key === checkKey(c));
    if (asking(judged.evidence[at])) judged.evidence[at] = { ...withoutAsk(judged.evidence[at]), label: runningLine(c, c.ask[0], new Date().toISOString()) };
  }
}

/** Whether a line still asks its run and no override stands on it. */
function asking(line: EvidenceItem | undefined): line is EvidenceItem {
  if (!line?.untilReevaluated) return false;
  return !line.override;
}

/** A line without its ask, once the run it asked is under way. */
function withoutAsk(line: EvidenceItem): EvidenceItem {
  const { untilReevaluated: _asked, ...rest } = line;
  return rest;
}

/** The bare repos a range's review reads. */
const gitsOf = (product: Product, ranges: { repo: string }[]) => new Map(ranges.map((r) => [r.repo, bareRepoPath(product.slug, r.repo)]));

/**
 * The `range` line once a review is asked for it: the line the chain read
 * before asking carries no-review's mark, and the review it now names
 * replaces it whole (AFK-4489). An overridden line stays as it is.
 */
function withReview(line: EvidenceItem, review: RangeReview, counted: string): EvidenceItem {
  if (line.override) return line;
  const { untilReevaluated, ...fresh } = rangeLine(review, counted);
  const out: EvidenceItem = { ...line, ...fresh };
  if (untilReevaluated) out.untilReevaluated = true;
  else delete out.untilReevaluated;
  return out;
}

/**
 * The target's chain step judged against this version (AFK-1002), null for
 * a target in no chain, and the targets of other products it hosts
 * (AFK-1141), and the evidence of both. Where its `range`
 * gate found no release Verify of the range, one is asked for now
 * (AFK-1749), told `askedBy` should it fail; where `journeys-replayed`
 * found no replay against the build, those are asked for (AFK-3636).
 * Staging's proof of the change set (AFK-9439) comes with it, and its
 * `shown on` line among the evidence.
 */
async function judgeStep(
  product: Product,
  ctx: DeliveryContext,
  evaluation: Evaluation,
  world: Pick<OpsWorld, "opsPolicyFor" | "getDoc">,
  askedBy: string | null = null,
): Promise<{ chain: ChainJudgement | null; evidence: EvidenceItem[]; proof: StagingProof | null }> {
  const policy = await readOpsPolicy(product.id, world);
  const git = bareRepoPath(product.slug, versionRepo(product, ctx.target).name);
  const judged = await judgeChain({
    product,
    target: ctx.target,
    version: ctx.version,
    prior: ctx.prior,
    schedule: policy.status === "accepted" ? policy.schedule : null,
    git,
    soakWorld: platformSoakWorld,
  });
  if (judged?.askRange) {
    const ask = judged.askRange;
    const at = judged.evidence.findIndex((e) => e.key === "range");
    try {
      const review = await askRangeReview(product, ctx.target.name, ask, gitsOf(product, ask.ranges), askedBy);
      if (at >= 0) judged.evidence[at] = withReview(judged.evidence[at], review, ask.counted);
    } catch (e) {
      serverLog.error("delivery", `asking for the release Verify of ${product.slug}/${ctx.target.name}'s range`, e);
    }
  }
  // A step waiting on journeys replayed against this build asks for them (AFK-3636), as `range` asks for its review.
  const replayed = judged?.evidence.find((e) => e.key === "journeys-replayed" && !e.met && !e.override);
  // After a staging step, the place's rounds replay it (AFK-5510): nothing is asked of a copy.
  if (replayed && !(await stagingFor(product.id, ctx.target.name))) {
    const { askReplays } = await import("../journey-replay");
    const asked = await askReplays({ product, repo: versionRepo(product, ctx.target).name, git, version: ctx.version, target: ctx.target });
    if (asked.length) replayed.label = `journeys replayed: ${asked.join(", ")} replaying against this build`;
  }
  // A step whose check gate found no whole run at a commit the version runs starts one (AFK-11878), as `range` asks for its review.
  startAskedChecks(product, judged);
  const hosted = await judgeHosted({ product, target: ctx.target, version: ctx.version, prior: ctx.prior, git, world });
  const rule = policy.status === "accepted" ? policy.schedule?.deliveries.find((r) => r.target === ctx.target.name) : undefined;
  const proof = rule ? await stagingProof(product, rule, ctx, evaluation.items, judged, git) : null;
  const shown = proof ? shownLine(proof) : null;
  const store = await storeRead(product, ctx.target, ctx.version, ctx.prior);
  // What the step's `changes` patterns keep for the user (AFK-9593), read against the change set.
  const kept = keptLine(stepPatterns(judged, ctx.target.name), evaluation.items);
  return { chain: judged, evidence: [...(judged?.evidence ?? []), ...hosted, ...(shown ? [shown] : []), ...store, ...(kept ? [kept] : [])], proof };
}

/**
 * A hub delivery's `store` lines (AFK-2607), the reads alone: gate.ts's
 * `storeLines` words them. The afk commit each release runs is what
 * `<hub>/release.json#commit` names at its version, read by one git for
 * every version the hub delivered (`deliveredVersions`), the one it runs
 * and this one; a version whose release.json names none is passed over,
 * but this one's or the running one's missing reads as unread. Empty for a
 * target that is no hub.
 */
async function storeRead(product: Product, target: DeliveryTarget, version: string, prior: Pick<Delivery, "version"> | null): Promise<EvidenceItem[]> {
  const file = target.spec.kind === "helm" && isHubInstall(target.spec.script) ? releaseJsonPath(target.spec.script) : null;
  if (!file) return [];
  const afk = targetSource(target)?.repo ?? "afk";
  if (!product.repos.some((r) => r.name === afk)) return storeLines(target.name, { unread: `${product.name} has no repo ${afk}, whose commit ${file} names` });
  const versions = [...new Set([...(await deliveredVersions(product.id, target.name)), ...(prior ? [prior.version] : []), version])];
  const texts = await blobsAt(bareRepoPath(product.slug, versionRepo(product, target).name), versions.map((commit) => ({ path: file, commit })));
  const commitAt = (v: string): string | null => {
    try {
      const commit = (JSON.parse(texts.get(`${v}:${file}`) ?? "null") as { commit?: unknown } | null)?.commit;
      return typeof commit === "string" && /^[0-9a-f]{40}$/.test(commit) ? commit : null;
    } catch {
      return null;
    }
  };
  const to = commitAt(version);
  if (!to) return storeLines(target.name, { unread: `${file} at ${version.slice(0, 7)} names no afk commit` });
  const from = prior ? commitAt(prior.version) : null;
  if (prior && !from) return storeLines(target.name, { unread: `${file} at ${prior.version.slice(0, 7)}, which ${target.name} runs, names no afk commit` });
  const ran = versions.map(commitAt).filter((c): c is string => !!c);
  return storeLines(target.name, await storeSteps(bareRepoPath(product.slug, afk), to, from, ran));
}

/**
 * How many of the staging step's delivered deliveries the proof reads back
 * from the promoted version's (AFK-9439): one page, so a judgement's read
 * stays one statement however long staging's record grows. The range it
 * needs is staging's deliveries since production's last promotion: stg-hub
 * took about 40 in the week to 23 Nov 2026, while hub was promoted several
 * times a day, so 100 covers two weeks of staging with no promotion. A
 * delivery past the page reads as not shown, so its item asks someone rather
 * than passing: the bound fails closed, and a slower promotion cadence costs
 * asks, never a wrong pass.
 */
const STAGING_READ = 100;

/**
 * Staging's proof of a production change set (AFK-9439), from records afk
 * wrote alone: read only where something in it is provable under the
 * target's line (`provable`, AFK-9443), so a change set that asks nobody
 * reads nothing more. The staging step is
 * the one just before the target in its chain; the deliveries it reads are
 * that step's delivered ones whose version lies after what the target runs,
 * up to its delivery of this version, newest first (AFK-9415's answer, 23
 * Nov 2026): one git log of the range, and one page of the step's record.
 * The soak or watch after it is read from the step's own evidence. Null
 * where nothing is provable.
 */
async function stagingProof(product: Product, rule: DeliveryRule, ctx: Pick<DeliveryContext, "target" | "version" | "prior">, items: ChangeItem[], judged: ChainJudgement | null, git: string): Promise<StagingProof | null> {
  const asking = provable(rule, ctx.target, items);
  if (asking.length === 0) return null;
  const index = judged ? judged.chain.spec.steps.findIndex((s) => s.target === ctx.target.name) : -1;
  const before = judged && index > 0 ? await getDeliveryTarget(product.id, judged.chain.spec.steps[index - 1].target) : null;
  if (!judged || !before || !onStaging(before)) return proveOnStaging(asking, null);
  const [at] = await ranOn(product.id, before.name, ctx.version);
  const soaked = stagingSoaked(judged.evidence);
  if (!at) return proveOnStaging(asking, { staging: before.name, deliveries: [], ...soaked });
  const from = ctx.prior && (await isAncestor(git, ctx.prior.version, ctx.version)) ? ctx.prior.version : null;
  const range = new Set((await commitsBetween(git, from, ctx.version, null)).map((c) => c.sha));
  const earlier = await listDeliveries(product.id, { target: before.name, state: "delivered", before: at.createdAt, limit: STAGING_READ });
  const deliveries = [at, ...earlier.filter((d) => range.has(d.version))].map((d) => ({ id: d.id, version: d.version, changes: d.changes }));
  return proveOnStaging(asking, { staging: before.name, deliveries, ...soaked });
}

/**
 * Where taking `target` to `version` rolls it back (AFK-5511), read from the
 * target's own delivery record: its newest delivered delivery ran another
 * version, the target ran this one before, and this one is an ancestor of
 * what it runs, as a chain reads a rollback. `before` is the version it ran
 * just before that newest delivery. Null where it isn't a rollback.
 */
export async function rollbackFacts(product: Product, target: DeliveryTarget, version: string): Promise<RollbackFacts | null> {
  // The reads alone: gate.ts's rollbackFactsOf decides from them.
  const git = bareRepoPath(product.slug, versionRepo(product, target).name);
  return rollbackFactsOf(deliveredOn(product.id, target.name), version, (a, b) => isAncestor(git, a, b));
}

/**
 * What `acceptedEarlier` reads of a target's record (AFK-8983): its
 * deliveries since its newest delivered one, at this delivery's version,
 * failed or interrupted, whose card a person accepted inside
 * `ACCEPT_REUSE_MS`, newest first, this one left out. Only those can cover
 * a retry, so the read asks for them alone.
 */
export async function acceptedRetries(productId: string, target: string, d: Pick<Delivery, "id" | "version">, at: Date): Promise<Delivery[]> {
  const [last] = await listDeliveries(productId, { target, state: "delivered", limit: 1 });
  const since = last && last.createdAt;
  const rows = await listDeliveries(productId, {
    target,
    version: d.version,
    state: ["failed", "interrupted"],
    acceptedSince: new Date(at.getTime() - ACCEPT_REUSE_MS).toISOString(),
    ...(since ? { since } : {}),
    limit: null,
  });
  return rows.filter((e) => e.id !== d.id);
}

/**
 * Why a cell fence's failed evaluation is a refusal (AFK-7419), or null: the
 * target installs a cell's fence, the version is a rollback to one it ran
 * before as its chain reads one (`rollbackRead`), and the script died on Helm
 * refusing the chart's render. The way back names each step before the
 * target in its chain.
 */
async function fenceRenderRefusal(product: Product, target: DeliveryTarget, version: string, prior: Delivery | null, e: unknown): Promise<string | null> {
  if (!isCellFence(target) || !prior) return null;
  const failure = e as { output?: string; releases?: string };
  const helm = helmRenderRefusal(failure.output ?? "");
  if (!helm) return null;
  const git = bareRepoPath(product.slug, versionRepo(product, target).name);
  const back = await rollbackRead(prior, await ranOn(product.id, target.name, version), version, (a, b) => isAncestor(git, a, b));
  if (!back?.ranBefore) return null;
  const place = await chainOf(product.id, target.name);
  const before = place ? place.chain.spec.steps.slice(0, place.index).map((s) => s.target) : [];
  const chart = renderedChart(failure.releases ?? "") ?? renderedChart(failure.output ?? "");
  return fenceRollbackRefusal({ target: target.name, version, runs: prior.version, chart, helm, before });
}

/** The declared tools' calls a destructive migration's backup and rehearsal are judged by (AFK-991): the one that passed, asked for alone (AFK-8983). */
const toolCallsOf =
  (product: Product): PassedCall =>
  async (tool, step, since) =>
    (await listToolCalls(product.id, { tool, step, state: "ok", endedSince: since.toISOString(), limit: 1 }))[0] ?? null;

/** Why a change set with destructive migrations may not go yet, or null where its evidence is on record (AFK-636): `gate.ts`'s `migrationRefusal`, on the store's tool calls. */
export async function migrationEvidence(product: Product, target: DeliveryTarget, judged: Evaluation, schedule: OpsSchedule, at = new Date()): Promise<string | null> {
  return migrationRefusal(target, judged.items, schedule, toolCallsOf(product), at);
}

export type ConfirmOutcome =
  | { state: "delivered" | "failed" | "interrupted" | "running" | "refused" | "declined" | "withdrawn"; delivery: Delivery }
  | { state: "drifted"; delivery: Delivery; fresh: Delivery }
  /** Its card was stored for a user not in the turn (AFK-891): nothing ran, and the delivery is still evaluated. */
  | { state: "stored"; delivery: Delivery; note: string }
  /** A card on a mate in its cluster holds it (AFK-2419), at the call or at its turn, or only lines a wait lifts are unmet (`holdOnWaits`, AFK-6580): nothing ran, and the delivery is still evaluated. */
  | { state: "held"; delivery: Delivery; note: string };

const g = globalThis as unknown as { __afkDeliveryQueues?: Map<string, Promise<unknown>> };
const queues = (g.__afkDeliveryQueues ??= new Map());

const tail = (lines: string[]) => tailOf(lines.join("\n"));

/**
 * A delivery that left `evaluated` without executing lets go of what its
 * evaluation holds on the target (AFK-9317), such as a Terraform Cloud run
 * waiting for confirmation, which holds that workspace's queue: what it did
 * goes on the delivery's output. Never a reason to fail what the delivery
 * became; a later evaluation of the target discards what this leaves.
 */
async function letGo(product: Product, target: () => Promise<DeliveryTarget>, d: Delivery): Promise<Delivery> {
  const log = d.output ? [d.output] : [];
  const before = log.length;
  let ctx: DeliveryContext | null = null;
  try {
    const t = await target();
    const adapter = ADAPTERS[t.spec.kind];
    if (!adapter.abandon) return d;
    ctx = await contextFor(product, t, d.version, log, d.id);
    await adapter.abandon(ctx, { items: d.changes, pins: d.pins });
  } catch (e) {
    log.push(`letting go of what the evaluation holds failed: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    if (ctx) await endContext(ctx);
  }
  if (log.length === before) return d;
  return (await updateDelivery(d.id, { output: tail(log) })) ?? d;
}

/**
 * Why a step failed, in the one text its row, a panel, a log line and a
 * wake all show (AFK-5422): the error's message and the last 30 lines of the
 * output it carries, redacted by afk's rules as it is cut.
 */
export async function failureWhy(e: unknown): Promise<string> {
  const output = (e as { output?: string } | null)?.output?.trim();
  const why = `${e instanceof Error ? e.message : String(e)}${output ? `\n${output.split("\n").slice(-JOB_FAILED_LINES).join("\n")}` : ""}`;
  return redactText(why, await currentRules()).text;
}

/** A failure a confirming call kept on its delivery's row: that row, and the text it keeps. */
export interface KeptFailure {
  deliveryId: string;
  failure: string;
}

/** The failure an error carries, where the row it names keeps it (AFK-5422). */
export function keptFailure(e: unknown): KeptFailure | null {
  const f = e as Partial<KeptFailure> | null;
  return typeof f?.deliveryId === "string" && typeof f.failure === "string" ? { deliveryId: f.deliveryId, failure: f.failure } : null;
}

/**
 * A confirming call that failed before anything ran (AFK-5422): the
 * delivery stays evaluated, since nothing changed, and its row keeps what
 * the call said under a `✗` line, as a failed evaluation's row does, so a
 * panel reads it after a restart and the ops wake sweep finds it. The error
 * comes back carrying that row and text; one some other row already keeps,
 * such as a fresh evaluation's that failed, comes back as it was.
 */
export async function keepConfirmFailure(deliveryId: string, log: string[], e: unknown): Promise<unknown> {
  if (keptFailure(e)) return e;
  const why = await failureWhy(e);
  const now = await getDelivery(deliveryId);
  if (now?.state !== "evaluated") return e;
  await updateDelivery(deliveryId, { output: tail([...log, `✗ ${why}`]) });
  nudge();
  return Object.assign(e instanceof Error ? e : new Error(String(e)), { deliveryId, failure: why });
}

/**
 * Execute and verify a judged delivery, and record how it ended. `remaining`
 * is what is left to execute: the judged set itself, or, resuming after a
 * restart, what of it the target still reads. An execute that hands back
 * `again` (AFK-9174) ran a step ahead of the version: it ends superseded,
 * unverified, and the caller evaluates the version afresh.
 */
async function executeJudged(
  product: Product,
  target: DeliveryTarget,
  deliveryId: string,
  version: string,
  ctx: DeliveryContext,
  adapter: TargetAdapter,
  judged: Evaluation,
  remaining: Evaluation,
  log: string[],
): Promise<{ state: "delivered" | "failed" | "interrupted" | "superseded"; delivery: Delivery }> {
  try {
    const again = await adapter.execute(ctx, remaining);
    if (again) {
      ctx.log(again.again);
      const ahead = await updateDelivery(deliveryId, { state: "superseded", output: tail(log), finishedAt: new Date().toISOString() });
      return { state: "superseded", delivery: ahead! };
    }
    await adapter.verify(ctx, judged);
    ctx.log(`✓ ${target.name} runs ${version.slice(0, 7)}`);
    let done = await updateDelivery(deliveryId, { state: "delivered", output: tail(log), finishedAt: new Date().toISOString() });
    // Verified, so its copies on afk's Zot are freed but for what the chain keeps (AFK-1144); never a reason to fail it.
    try {
      if (await freeDeliveredCopies(product, target, ctx.log)) done = await updateDelivery(deliveryId, { output: tail(log) });
    } catch (e) {
      ctx.log(`retention: freed nothing: ${e instanceof Error ? e.message : String(e)}`);
      done = await updateDelivery(deliveryId, { output: tail(log) });
    }
    meetDeliveryWaits();
    return { state: "delivered", delivery: done! };
  } catch (e) {
    // With what it said, such as a Job's log's tail, as a failed evaluation keeps it.
    const output = (e as { output?: string }).output?.trim();
    ctx.log(`✗ ${e instanceof Error ? e.message : String(e)}${output ? `\n${output.split("\n").slice(-JOB_FAILED_LINES).join("\n")}` : ""}`);
    // Nothing of it ran on the target (AFK-8886): interrupted, so a retry reuses the Accept, never failed.
    const state = e instanceof NeverRan ? "interrupted" : "failed";
    const ended = await updateDelivery(deliveryId, { state, output: tail(log), finishedAt: new Date().toISOString() });
    return { state, delivery: ended! };
  } finally {
    dropDeliveryLine(deliveryId);
    nudge();
  }
}

/**
 * A delivery wait (AFK-1650) is met when its delivery finishes, not at the
 * sweeps' next tick: both clocks are nudged now (AFK-1724), so each runs
 * under its own single-flight guard and is recorded where its ticks are.
 * The sweeps read the delivery afresh, so nothing is lost where neither is
 * started.
 */
function meetDeliveryWaits(): void {
  nudgeClock("park sweep");
  nudgeClock("await sweep");
}

/**
 * Judge, execute and verify a delivery whose change set the confirming call
 * carries back. One delivery at a time per target, or per cluster where the
 * target names one (`holdScope`, AFK-2419): a second waits for the first,
 * and then finds the target moved under it. A card standing on a mate in
 * its cluster holds it, at the call and again at its turn, leaving it
 * evaluated (`heldByMateCard`), bar a terraform-job's that waits on a
 * person's answer beside a helm or kubernetes target (`personsWaitHolds`).
 */
export async function confirmDelivery(
  product: Product,
  deliveryId: string,
  carried: { changeSet: string; what: string },
  who: Requester,
  approve: ApproveDelivery | undefined,
  opts: ConfirmOptions = {},
): Promise<ConfirmOutcome> {
  const mark = beginConfirming(deliveryId);
  try {
    return await confirmMarked({ product, deliveryId, carried, who, approve, opts, mark });
  } finally {
    mark.end();
  }
}

/**
 * `holdOnWaits`: a session's call through `deliver` (AFK-6580), held rather
 * than refused where every unmet line is one a wait lifts, so a stored card's
 * Accept stays for the identical call once they're met. Install now and
 * afk's rollback judge their own way.
 */
type ConfirmOptions = {
  waitMs?: number;
  world?: Pick<OpsWorld, "opsPolicyFor" | "getDoc">;
  onStep?: (step: string) => void;
  holdOnWaits?: boolean;
  /** afk's call on an accepted Delivery item (AFK-11137), its id: the judgement names afk, the item and the person, and the row the item as `madeOnItem`, with no `confirmedBy` (AFK-11872). */
  item?: string;
};

/** A confirming call under way, from its start until its queued work ends (AFK-5809). */
export interface Confirming {
  since: string;
  step: string;
}

const confirmingCalls = ((globalThis as unknown as { __afkConfirming?: Map<string, Confirming[]> }).__afkConfirming ??= new Map<string, Confirming[]>());

/**
 * The confirming call under way on a delivery in this process, the earliest
 * where two are, or null (AFK-5809). Its delivery still reads `evaluated`
 * while the call waits in its target's queue, reads the target for drift,
 * judges the chain step or waits on a card, which for a Terraform plan
 * takes minutes. The leader serves every call, so its process is the whole
 * of what is under way.
 */
export function confirmingNow(deliveryId: string): Confirming | null {
  return confirmingCalls.get(deliveryId)?.[0] ?? null;
}

/** Mark a confirming call from its start: `step` names what it is on, and `end` lets it go once its queued work, if any, has ended. */
function beginConfirming(deliveryId: string) {
  const call: Confirming = { since: new Date().toISOString(), step: "judging the confirming call" };
  confirmingCalls.set(deliveryId, [...(confirmingCalls.get(deliveryId) ?? []), call]);
  let work: Promise<unknown> | null = null;
  const drop = () => {
    const left = (confirmingCalls.get(deliveryId) ?? []).filter((c) => c !== call);
    if (left.length) confirmingCalls.set(deliveryId, left);
    else confirmingCalls.delete(deliveryId);
  };
  return {
    step: (step: string) => void (call.step = step),
    queued: (w: Promise<unknown>) => void (work = w),
    // A call that hands back `running` leaves its work going, and the mark with it.
    end: () => (work ? void work.then(drop, drop) : drop()),
  };
}

/** Who made a confirming call, as its row records it: afk's own call on a stored item's Accept (AFK-11872) names the item and no session, any other call the session that made it. */
const makerOf = (item: string | undefined, who: Requester) => (item ? { confirmedBy: null, madeOnItem: item } : { confirmedBy: who.sessionId });

/** A confirming call as `confirmDelivery` takes it, with its mark (AFK-8753). */
interface ConfirmCall {
  product: Product;
  deliveryId: string;
  carried: { changeSet: string; what: string };
  who: Requester;
  approve: ApproveDelivery | undefined;
  opts: ConfirmOptions;
  mark: ReturnType<typeof beginConfirming>;
}

/** The delivery a confirming call read, and its target read once, which a refusal lets go of. */
interface ConfirmRead {
  d: Delivery;
  target: () => Promise<DeliveryTarget>;
}

/**
 * A confirming call's verdict (AFK-8753), from reading the delivery: refuse,
 * held, or go on the rule, the target and the hold scope it went on. `stands`
 * is a delivery another call already took on, handed back as it stands.
 */
type ConfirmVerdict =
  | { verdict: "stands" | "held"; outcome: ConfirmOutcome }
  | ({ verdict: "refuse"; why: string } & ConfirmRead)
  | ({ verdict: "go"; rule: DeliveryRule; t: DeliveryTarget; schedule: OpsSchedule; standing: Hold[]; key: string; world: Pick<OpsWorld, "opsPolicyFor" | "getDoc"> } & ConfirmRead);

/** A confirming call its verdict let through, as its queued run reads it: the turn sets `ctx`, `parked` and `joined` as it goes. */
interface ConfirmRun extends ConfirmCall, Omit<Extract<ConfirmVerdict, { verdict: "go" }>, "verdict"> {
  pressed: { id: string; name: string } | null;
  log: string[];
  inLine: string;
  via: ReturnType<typeof currentCall>;
  item: LiveItem;
  ctx: DeliveryContext | null;
  parked: { asked: Promise<CardVerdict>; went: (verdict: CardVerdict) => Promise<ConfirmOutcome> } | null;
  joined: LiveItem | null;
}

/** The target as the turn read it, and the change set it judged. */
interface TurnRead {
  c: DeliveryContext;
  judged: Evaluation;
  moved: () => Promise<boolean>;
}

/** A turn that put the user's card. */
type CardTurn = TurnRead & { turn: DeliveryCard };

/** Which judging the call is on (AFK-4610), for a panel that shows the press's step before the delivery runs. */
function sayStep(call: Pick<ConfirmCall, "mark" | "opts">, step: string): void {
  call.mark.step(step);
  call.opts.onStep?.(step);
}

/** A person's own press is their sign-off, recorded as who accepted it whether or not a card was put (AFK-9669). */
const pressedBy = (who: Requester) => (who.person && who.personId ? { id: who.personId, name: who.person } : null);

async function confirmMarked(call: ConfirmCall): Promise<ConfirmOutcome> {
  const v = await confirmVerdict(call);
  if (v.verdict === "refuse") return refuseDelivery(call, v, v.why);
  if (v.verdict !== "go") return v.outcome;
  const { mark, opts } = call;
  const { d, t } = v;
  // What its evaluation did on the target, such as a run it discarded (AFK-9317), stays at the head of its output.
  const log: string[] = d.output ? [d.output] : [];
  const inLine = lineBehind(t, v.standing);
  // The press's panel shows it too (AFK-7403).
  sayStep(call, inLine);
  // The queued work is the target's, never the call's (AFK-7504): a call
  // through afk-tool takes only its card back into the call, as its own step.
  const via = currentCall();
  const item: LiveItem = { stop: new AbortController(), done: Promise.resolve() };
  const run: ConfirmRun = { ...call, ...v, pressed: pressedBy(call.who), log, inLine, via, item, ctx: null, parked: null, joined: null };
  const work: Promise<ConfirmOutcome> = outsideCall(() => confirmWork(run)).catch(async (e: unknown) => {
    // Kept on its row while the delivery is still evaluated (AFK-5422), whichever turn, or the wait between them, failed.
    throw await keepConfirmFailure(d.id, log, e);
  });
  item.done = work;
  mark.queued(work);
  // A call through afk-tool holds no longer than a shell call may (AFK-7504): its work goes on, and it hands back `running`.
  const waited = await Promise.race([work, new Promise<null>((r) => setTimeout(() => r(null), commandHold(opts.waitMs ?? CONFIRM_WAIT_MS)).unref?.())]);
  if (waited) return waited;
  return { state: "running", delivery: (await getDelivery(d.id))! };
}

/** The confirming call's verdict (AFK-8753): everything it reads and judges before its target's queue. */
async function confirmVerdict(call: ConfirmCall): Promise<ConfirmVerdict> {
  const { product, carried, who, opts } = call;
  const said = (step: string) => sayStep(call, step);
  const read = await readConfirmed(call);
  if ("stands" in read) return { verdict: "stands", outcome: read.stands };
  const { d } = read;
  if (!carried.what.trim()) throw new Error("say in `what` what the delivery is");
  const world = opts.world ?? platformOpsWorld;
  const target = once(() => targetOf(product, d.target));
  const policy = once(() => readOpsPolicy(product.id, world));
  said("judging the confirming call");
  const confirmed = await judgeDelivery({
    phase: "confirm",
    product,
    who,
    carriedMatches: sameChangeSet(carried.changeSet, d.changeText),
    killSwitch: killSwitchRefusal,
    target,
    policy,
    reviewedMain: async () => reviewedMainRefusal(product, await target(), d.version),
    chains: () => listDeliveryChains(product.id),
  });
  if (confirmed.verdict === "refuse") return { verdict: "refuse", why: confirmed.why, d, target };
  const waits = opts.holdOnWaits ? await heldOnWaits(call, d, world) : null;
  if (waits) return { verdict: "held", outcome: waits };
  const rule = confirmed.rule;
  const t = await target();
  const schedule = (await policy()).schedule!;
  const standing = await holds(product, t.name);
  const mate = heldByMateCard(standing, who, t.name, d.id);
  if (mate) return { verdict: "held", outcome: await heldOn(d, mate) };

  const key = holdScope(product.id, t);
  return { verdict: "go", rule, t, schedule, standing, key, world, d, target };
}

/** The delivery a confirming call is on, still evaluated, or what became of it where the call is a session's posted again. */
async function readConfirmed(call: ConfirmCall): Promise<{ d: Delivery } | { stands: ConfirmOutcome }> {
  const { product, deliveryId, carried, who } = call;
  const d = await getDelivery(deliveryId);
  if (!d || d.productId !== product.id) throw new Error(`${product.name} has no delivery ${deliveryId}`);
  // A session's call that outlived the leader serving it, such as a hub install's, is posted again to the next (AFK-9185): one carrying the
  // delivery's own change set reads what its first post started. afk's own callers carry it every time, so theirs keep the error.
  const postedAgain = !!who.sessionId && sameChangeSet(carried.changeSet, d.changeText);
  if (d.state !== "evaluated" && postedAgain) return { stands: asItStands(d) };
  if (d.state !== "evaluated") throw new Error(`delivery ${deliveryId} is ${d.state}, not waiting on a confirming call; deliver again to evaluate afresh`);
  return { d };
}

/** Only lines a wait lifts unmet, such as a range review reading (AFK-6580): held, where the turn would refuse it and spend its card's Accept. */
async function heldOnWaits(call: ConfirmCall, d: Delivery, world: Pick<OpsWorld, "opsPolicyFor" | "getDoc">): Promise<ConfirmOutcome | null> {
  sayStep(call, "reading the evidence as it stands");
  const now = await unmetNow(call.product, d, world);
  if (typeof now === "string") return null;
  if (now.stuck.length === 0 && now.waiting.length > 0) {
    // Recorded, so the ops manager is woken once more for the identical call once they read met (AFK-8400).
    const marked = await markDeliveryHeld(d.id);
    return {
      state: "held",
      delivery: marked ?? d,
      note: `Nothing ran, and delivery ${d.id} stays evaluated: ${d.target}'s evidence waits on ${now.waiting.join("; ")}. Confirm it again, with the same change set, once that is met; an Accept on its card stays for that call.`,
    };
  }
  return null;
}

/** Left evaluated, not refused, so the identical call goes once the card is answered (AFK-2419). */
async function heldOn(d: Delivery, h: Hold): Promise<ConfirmOutcome> {
  return {
    state: "held",
    delivery: (await getDelivery(d.id))!,
    note: `Nothing ran, and delivery ${d.id} stays evaluated: ${h.says}. Confirm it again, with the same change set, once that card is answered.`,
  };
}

/** Refuse the delivery on `why`, at the call or at its turn, letting go of what its evaluation holds on the target. */
async function refuseDelivery(call: ConfirmCall, read: ConfirmRead, why: string): Promise<ConfirmOutcome> {
  const { product, carried } = call;
  const { d, target } = read;
  const refused = await updateDelivery(d.id, { state: "refused", judgement: why, what: carried.what, finishedAt: new Date().toISOString() }, { from: "evaluated" });
  if (!refused) return asItStands((await getDelivery(d.id))!);
  dropLiveItems(d.id);
  const freed = await letGo(product, target, refused);
  nudge();
  return { state: "refused", delivery: freed };
}

/** What a call waits behind in its target's queue, as the press's panel says it. */
function lineBehind(t: DeliveryTarget, standing: Hold[]): string {
  const cluster = clusterOf(t);
  const ahead = standing.find((h) => h.why === "delivery");
  const behind = ahead ? `the delivery to ${ahead.target} at ${ahead.version?.slice(0, 7)}` : `any other delivery${cluster ? "" : ` to ${t.name}`}`;
  return `in line behind ${behind}${cluster ? ` in cluster ${cluster}` : ""}`;
}

/** Work at this call's turn in its target's queue, holding the queue until it ends. */
function atTurn<T>(call: Pick<ConfirmRun, "key">, fn: () => Promise<T>): Promise<T> {
  const { key } = call;
  const turn = (queues.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
  queues.set(key, turn.catch(() => {}));
  return turn;
}

/** Move the delivery on from `evaluated`, and drop any live card another call has open on it (AFK-7403); null where something moved it first. */
async function leave(call: ConfirmRun, patch: Parameters<typeof updateDelivery>[1]) {
  const { d, item } = call;
  const moved = await updateDelivery(d.id, patch, { from: "evaluated" });
  if (moved) dropLiveItems(d.id, item);
  return moved;
}

/** Anything that moved the delivery on before this call could: handed back as it stands. */
const stood = async (d: Delivery) => asItStands((await getDelivery(d.id))!);

/** The patch a delivery goes running with. */
function running(call: ConfirmRun) {
  const { carried, opts, who, pressed } = call;
  return { state: "running" as const, what: carried.what, confirmedAt: new Date().toISOString(), ...makerOf(opts.item, who), ...(pressed ? { acceptedBy: pressed } : {}) };
}

/** The call's queued work: its turn, and any card it then waits on off the queue (AFK-7403). */
async function confirmWork(call: ConfirmRun): Promise<ConfirmOutcome> {
  try {
    const first = await atTurn(call, () => firstTurn(call));
    if (first) return first;
    // Joined the card another call has open on this delivery: its outcome is this call's.
    if (call.joined) return (await call.joined.done) as ConfirmOutcome;
    if (!call.parked) throw new Error(`delivery ${call.d.id}'s confirming call ended its turn with nothing to wait on`);
    return await waitOnCard(call, call.parked);
  } finally {
    // At the end of the queued work, not of the call: a call that hands back `running` leaves its work going.
    if (call.ctx) await endContext(call.ctx);
  }
}

/** The call's turn in its target's queue: null where it joined another call's card, or parked its own off the queue. */
async function firstTurn(call: ConfirmRun): Promise<ConfirmOutcome | null> {
  const { product, d, t, who, mark } = call;
  const said = (step: string) => sayStep(call, step);
  // A call queued behind another on this target may find this delivery
  // already confirmed by it (AFK-2452): the same confirming call twice,
  // or one a restart cut off and the CLI sent again. That outcome is this
  // call's too, with no card and nothing run again.
  const now = (await getDelivery(d.id))!;
  if (now.state !== "evaluated") return asItStands(now);
  // A session's second call on a delivery whose card is live joins it rather than raising another (AFK-7403): a session has one slot, and a second card would strand the first call.
  call.joined = who.sessionId ? liveItemOn(d.id) : null;
  if (call.joined) {
    mark.step("waiting on the user's card");
    return null;
  }
  // The delivery ahead of it in the cluster may have stored a card at its own turn (AFK-2419).
  const mateAtTurn = heldByMateCard(await holds(product, t.name), who, t.name, d.id);
  if (mateAtTurn) return heldOn(d, mateAtTurn);
  said(`reading ${t.name} as it stands`);
  const read = await readTurn(call);
  const turn = await judgeTurn(call, read);
  if (turn.verdict === "card") return askCard(call, { ...read, turn });
  return settleTurn(call, read, turn);
}

/** Read the target as it stands at the turn, opening the context the queued work ends. */
async function readTurn(call: ConfirmRun): Promise<TurnRead> {
  const { product, d, t, log } = call;
  const c = (call.ctx = await contextFor(product, t, d.version, log, d.id));
  const adapter = ADAPTERS[t.spec.kind];
  // The target as it reads now, with nothing new started: drift is a change set that reads differently.
  const moved = async () => !sameChangeSet(changeText((await adapter.evaluate(c, d.pins)).items), d.changeText);
  const judged: Evaluation = { items: d.changes, pins: d.pins };
  return { c, judged, moved };
}

/** The turn's verdict on the call, judged afresh at its place in the queue. */
async function judgeTurn(call: ConfirmRun, read: TurnRead) {
  const { product, d, t, who, rule, schedule, approve, world } = call;
  const said = (step: string) => sayStep(call, step);
  const { c, judged, moved } = read;
  return judgeDelivery({
    phase: "turn",
    product,
    who,
    rule,
    target: t,
    schedule,
    items: judged.items,
    cardSurface: !!approve,
    version: d.version,
    earlier: () => acceptedRetries(product.id, t.name, d, new Date()),
    killSwitch: killSwitchRefusal,
    moved,
    toolCalls: toolCallsOf(product),
    rollback: () => rollbackFacts(product, t, d.version),
    verdicts: (asks) => verdictStandings(product.id, d, asks),
    // afk's promotion stays afk's act when the ops manager confirms it held (AFK-9440, AFK-9443).
    ...(d.job === AFK_PROMOTION_JOB && !who.person ? { asker: { job: AFK_PROMOTION_JOB } } : {}),
    step: async () => {
      said("judging the chain step");
      const step = await judgeStep(product, c, judged, world, who.sessionId);
      if (step.evidence.length) await updateDelivery(d.id, { evidence: step.evidence });
      return step;
    },
  });
}

/** Carry out a turn's verdict that needs no card. */
async function settleTurn(call: ConfirmRun, read: TurnRead, turn: DeliveryRefusal | DeliveryMoved | DeliveryVerdictWait | DeliveryRecord | DeliveryGo): Promise<ConfirmOutcome> {
  if (turn.verdict === "refuse") return refuseDelivery(call, call, turn.why);
  if (turn.verdict === "moved") return drifted(call, turn.judgement);
  if (turn.verdict === "record") return recordUnchanged(call, turn);
  if (turn.verdict === "verdict") return heldOnVerdicts(call, turn);
  return goNow(call, read, turn.judgement);
}

/** A go needing nobody's yes: running on the turn's judgement, then executed. */
async function goNow(call: ConfirmRun, read: TurnRead, judgement: string): Promise<ConfirmOutcome> {
  if (!(await leave(call, { ...running(call), judgement }))) return stood(call.d);
  return await execute(call, read);
}

/** The target moved since it was judged: superseded, and the version evaluated afresh. */
async function drifted(call: ConfirmRun, judgement: string): Promise<ConfirmOutcome> {
  const { product, d, t, who, carried, opts } = call;
  if (!(await leave(call, { state: "superseded", what: carried.what, judgement, finishedAt: new Date().toISOString() }))) return asItStands((await getDelivery(d.id))!);
  const fresh = await evaluateDelivery(product, t.name, d.version, who, opts.world);
  return { state: "drifted", delivery: (await getDelivery(d.id))!, fresh };
}

/** Execute exactly what was judged, once the delivery is running. */
async function execute(call: ConfirmRun, read: TurnRead): Promise<ConfirmOutcome> {
  const { product, d, t, who, opts, log } = call;
  const { c, judged } = read;
  const adapter = ADAPTERS[t.spec.kind];
  nudge();
  const out = await executeJudged(product, t, d.id, d.version, c, adapter, judged, judged, log);
  if (out.state !== "superseded") return { state: out.state, delivery: out.delivery };
  // A step ahead of the version ran (AFK-9174): the version itself is evaluated afresh, for a confirming call of its own.
  const fresh = await evaluateDelivery(product, t.name, d.version, who, opts.world);
  return { state: "drifted", delivery: out.delivery, fresh };
}

/** Nothing changes (AFK-3125): recorded as delivered, with nothing executed, so it needs nobody's yes. */
async function recordUnchanged(call: ConfirmRun, turn: DeliveryRecord): Promise<ConfirmOutcome> {
  const { product, d, t, who, carried, opts, pressed, target } = call;
  const at = new Date().toISOString();
  const recorded = await leave(call, { state: "delivered", what: carried.what, judgement: turn.judgement, output: `${t.name} already runs ${d.version.slice(0, 7)}: nothing changes, so nothing was executed`, confirmedAt: at, ...makerOf(opts.item, who), ...(pressed ? { acceptedBy: pressed } : {}), finishedAt: at });
  if (!recorded) return stood(d);
  // An empty change set over a plan that still waits for confirmation, such as one changing only outputs.
  const freed = await letGo(product, target, recorded);
  meetDeliveryWaits();
  nudge();
  return { state: "delivered", delivery: freed };
}

/** A role's verdict first (AFK-9443): asked for now, and the delivery stays evaluated until each approves. */
async function heldOnVerdicts(call: ConfirmRun, turn: DeliveryVerdictWait): Promise<ConfirmOutcome> {
  const { product, d, who } = call;
  const note = await askVerdicts(product, d, turn.asks, who);
  // On the evaluation too, so Releases names whose verdict it waits on (row W5).
  await updateDelivery(d.id, { judgement: note }, { from: "evaluated" });
  nudge();
  return { state: "held", delivery: (await getDelivery(d.id))!, note };
}

/** The lists a card shows from its turn's verdict, each only where it holds something. */
const CARD_LISTS = ["dangers", "rollback", "destructive", "restarts", "deletes", "requests", "kept"] as const;
function cardLists(turn: DeliveryCard): Partial<Pick<DeliveryApproval, (typeof CARD_LISTS)[number]>> {
  return Object.fromEntries(CARD_LISTS.filter((k) => turn[k].length).map((k) => [k, turn[k]]));
}

/** Put the user's card: a yes given at once runs at this turn; otherwise the call parks it, to wait off the queue. */
async function askCard(call: ConfirmRun, card: CardTurn): Promise<ConfirmOutcome | null> {
  const { product, d, t, carried, approve, schedule, via, item, mark } = call;
  const { turn } = card;
  mark.step("waiting on the user's card");
  const waiting = (await waitersMetBy(product, t, d.version).catch(() => [])).map((w) => ({ ref: w.ref, title: w.title }));
  // What watches the place, where the policy says it serves people (AFK-2879): a card that can't read it says nothing rather than "nothing watches".
  const watched = schedule.serves.includes(t.name) ? await listAlertSources(product.id).then((sources) => watchedBy(schedule, t.name, sources)).catch(() => null) : null;
  // The pinned list the saved plan matched, where the target names one (AFK-7276).
  const pinned = d.pins.expected ? { file: d.pins.expected, lines: Number(d.pins.expectedLines ?? 0) } : null;
  let onSlot!: () => void;
  const parks = new Promise<"parked">((r) => (onSlot = () => r("parked")));
  const asked = inCall(via, () =>
    approve!(
      { kind: "delivery", product: product.name, target: t.name, version: d.version, changeSet: d.changeText, what: carried.what, ...(waiting.length ? { waiting } : {}), ...(watched ? { watched } : {}), ...(pinned ? { pinned } : {}), ...cardLists(turn) },
      { signal: item.stop.signal, parked: onSlot },
    ),
  );
  /** The person's answer, read once the card ends: run at this call's turn, or hand back what became of the delivery. */
  const went = (verdict: CardVerdict) => cardWent(call, card, verdict);
  // A yes given at once (Install now's own, or an Accept taken from a stored card) keeps this call's place in the queue (AFK-7403).
  const answered = await Promise.race([asked.then((verdict) => ({ verdict })), parks]);
  if (answered !== "parked") return went(answered.verdict);
  call.parked = { asked, went };
  return null;
}

/** Wait off the queue on the card the turn parked, then take the person's answer at a turn of its own. */
async function waitOnCard(call: ConfirmRun, parked: NonNullable<ConfirmRun["parked"]>): Promise<ConfirmOutcome> {
  const { d, item, inLine } = call;
  const { asked, went } = parked;
  const close = openLiveItem(d.id, item);
  // Anything else that moves the delivery on (a re-prepare, a refusal, a rollback) drops the card too.
  const watch = setInterval(() => {
    void getDelivery(d.id)
      .then((now) => {
        if (now && now.state !== "evaluated") item.stop.abort();
      })
      .catch(() => {});
  }, LIVE_ITEM_WATCH_MS);
  watch.unref?.();
  let verdict: CardVerdict;
  try {
    verdict = await asked;
  } finally {
    clearInterval(watch);
    close();
  }
  const settled = !!verdict.stored || !verdict.approved;
  if (settled || item.stop.signal.aborted) return went(verdict);
  sayStep(call, inLine);
  return await atTurn(call, () => went(verdict));
}

/** The person's answer to the card: run at this call's turn, or hand back what became of the delivery. */
async function cardWent(call: ConfirmRun, card: CardTurn, verdict: CardVerdict): Promise<ConfirmOutcome> {
  const unrun = await cardUnrun(call, verdict);
  if (unrun) return unrun;
  // A stored card's Accept is spent only as the delivery goes running
  // (AFK-2452); anything before that puts it back for the identical call.
  const out = await withHeld(verdict, (spend) => spendAccept(call, card, verdict, spend));
  if (typeof out === "string") return drifted(call, out);
  if (out) return out;
  return await execute(call, card);
}

/** A card that runs nothing: stored for later, dropped from the slot, or declined. */
async function cardUnrun(call: ConfirmRun, verdict: CardVerdict): Promise<ConfirmOutcome | null> {
  const { product, d, carried, item, target } = call;
  if (verdict.stored) return { state: "stored", delivery: (await getDelivery(d.id))!, note: verdict.stored };
  // A card dropped from the slot is not a Decline (AFK-7403): another call took the delivery on, or it left `evaluated` meanwhile.
  if (item.stop.signal.aborted) {
    await verdict.held?.release();
    return stood(d);
  }
  if (!verdict.approved) {
    const declined = await leave(call, { state: "declined", what: carried.what, judgement: `the user declined${verdict.reason ? `: ${verdict.reason}` : ""}`, finishedAt: new Date().toISOString() });
    if (!declined) return stood(d);
    const freed = await letGo(product, target, declined);
    nudge();
    return { state: "declined", delivery: freed };
  }
  return null;
}

/** Spend the person's Accept as the delivery goes running: the fresh judgement where the target moved, an outcome where nothing runs, null to execute. */
async function spendAccept(call: ConfirmRun, card: CardTurn, verdict: CardVerdict, spend: <W>(write: () => Promise<W>) => Promise<W>): Promise<ConfirmOutcome | string | null> {
  const { d, t, rule, opts, pressed } = call;
  const said = (step: string) => sayStep(call, step);
  const { judged, turn, moved } = card;
  // When the person said yes (AFK-3125): a stored card's answer time, or now for a live card's.
  const acceptedAt = verdict.acceptedAt ?? new Date().toISOString();
  // Who said it (AFK-9669): the stored card's answerer, the live card's, or Install now's presser.
  const acceptedBy = verdict.by ?? pressed;
  if ((await getDelivery(d.id))!.state !== "evaluated") return stood(d);
  said(`checking ${t.name} hasn't moved since it was judged`);
  const carded = await judgeDelivery({ phase: "carded", rule, items: judged.items, judgement: turn.judgement, moved });
  if (carded.verdict === "moved") {
    // The fresh evaluation has another change set, and its own card.
    await verdict.held?.void();
    return carded.judgement;
  }
  // afk's own call on the person's Accept (AFK-11137) says so, naming the item and the person (AFK-11872), beside the session it was judged as.
  const judgement = opts.item ? `${carded.judgement}; afk made the confirming call on ${acceptedBy?.name || "a person"}'s Accept of stored Delivery item ${opts.item}, judged as the session that stored it` : carded.judgement;
  // Withdrawn or taken on meanwhile (AFK-12493): nothing runs, and the call hands back what it became.
  if (!(await spend(() => leave(call, { ...running(call), judgement, acceptedAt, acceptedBy })))) return stood(d);
  return null;
}

/** The states a confirming call hands back as it stands, once another call or a withdrawal (AFK-12493) moved the delivery there. */
const STOOD = new Set<Delivery["state"]>(["delivered", "failed", "interrupted", "running", "refused", "declined", "withdrawn"]);

/** A delivery some other confirming call already took on, as this call reports it (AFK-2452). */
function asItStands(d: Delivery): ConfirmOutcome {
  if (STOOD.has(d.state)) return { state: d.state, delivery: d } as ConfirmOutcome;
  throw new Error(`delivery ${d.id} is ${d.state}, not waiting on a confirming call; deliver again to evaluate afresh`);
}

/** What withdrawing an evaluation takes (AFK-12493): why it is wrong, and whether Install now's press is under way on a delivery. */
export interface Withdrawal {
  why: string;
  underWay?: (deliveryId: string) => boolean;
}

/**
 * Take back an evaluation nobody has confirmed (AFK-12493): its asker, the
 * session that evaluated it or any other session of its role (`sameAsker`),
 * ends it `withdrawn`, the why and the withdrawing session on its judgement.
 * Refused while a confirming call is under way on it, here or as Install
 * now's press (`underWay`), since that call may already be past its card.
 * Its open role verdicts are settled, a live Delivery item on it is dropped
 * and the park sweep nudged to take a stored one off, and what the
 * evaluation holds on the target, such as a Terraform run waiting for
 * confirmation, is let go as a decline lets it go (AFK-9317).
 */
export async function withdrawDelivery(product: Product, deliveryId: string, who: Requester, ask: Withdrawal): Promise<Delivery> {
  const why = ask.why.trim();
  if (!why) throw new Error("say in `withdraw` why the evaluation is withdrawn");
  const d = await getDelivery(deliveryId);
  if (!d || d.productId !== product.id) throw new Error(`${product.name} has no delivery ${deliveryId}`);
  const refused = withdrawRefusal(d, who, ask.underWay ?? (() => false));
  if (refused) throw new Error(refused);
  const withdrawn = await updateDelivery(d.id, { state: "withdrawn", judgement: `withdrawn by ${who.job} session ${who.sessionId}: ${why}`, finishedAt: new Date().toISOString() }, { from: "evaluated" });
  if (!withdrawn) throw new Error(`delivery ${d.id} moved on from evaluated while it was being withdrawn: read it again with deliver`);
  dropLiveItems(d.id);
  await withdrawDeliveryVerdicts(d.id, `its delivery was withdrawn: ${why}`);
  const freed = await letGo(product, () => targetOf(product, d.target), withdrawn);
  nudgeClock("park sweep");
  nudge();
  return freed;
}

/** Why this asker can't withdraw this delivery now, or null where it can. */
function withdrawRefusal(d: Delivery, who: Requester, underWay: (deliveryId: string) => boolean): string | null {
  if (d.state !== "evaluated") return `delivery ${d.id} is ${d.state}, so there is no evaluation to withdraw`;
  if (!sameAsker({ sessionId: d.sessionId, job: d.job }, who)) return `delivery ${d.id} was asked for by ${askerWords(d)}: only the session that asked for it, or another session of its role, may withdraw it`;
  const confirming = confirmingNow(d.id);
  if (!confirming && !underWay(d.id)) return null;
  return `a confirming call is under way on delivery ${d.id}, ${confirming ? confirming.step : "Install now's press"}, so it can't be withdrawn now; read it again with deliver once that call ends`;
}

/** Who asked for a delivery, in words: a session's job, or afk itself where it records none. */
const askerWords = (d: Delivery) => (d.job ? `a ${d.job} session` : "afk itself");

const RESTARTED = "afk restarted during this delivery";

/**
 * At boot, after the lease (ADR 0088): each delivery a previous lifetime was
 * executing (AFK-1273). One to a target whose adapter may execute again at
 * the same version (`resumable`: a helm target's install script, and an
 * apply as a Job named after its delivery) joins its target's queue to
 * resume on `judgeDelivery`'s resume phase: where the kill switch and the
 * policy still let the delivery's job, or person, deliver there, and the
 * target has moved only toward what was judged, the rest of the judged
 * change set runs under the judgement it already had, so a card the user
 * accepted isn't put again. A target that applies as a Job in its cluster
 * (helm's `job`, terraform-job) settles that Job first, and its execute
 * finds it rather than starting another (AFK-2553). Any other, and one that
 * can't resume, is interrupted (AFK-2013), saying why, since what it reached
 * is unknown. Answers at once, with how many joined a queue and how many
 * were interrupted; `settled` is when every resume has ended.
 */
export async function resumeInterruptedDeliveries(
  world: Pick<OpsWorld, "opsPolicyFor" | "getDoc"> = platformOpsWorld,
  adapters: Partial<Record<DeliveryTarget["spec"]["kind"], TargetAdapter>> = ADAPTERS,
): Promise<{ resuming: number; failed: number; settled: Promise<unknown> }> {
  let resuming = 0;
  let failed = 0;
  const pending: Promise<unknown>[] = [];
  for (const d of await runningDeliveries()) {
    const fail = (why: string) =>
      updateDelivery(d.id, {
        state: "interrupted",
        output: `${d.output ? `${d.output}\n` : ""}${RESTARTED}, and it wasn't resumed: ${why}. Deliver again to evaluate the target afresh.`,
        finishedAt: new Date().toISOString(),
      }).finally(() => nudge());
    const product = await getProduct(d.productId);
    const target = product ? await getDeliveryTarget(product.id, d.target) : null;
    const adapter = target ? adapters[target.spec.kind] : null;
    if (!product || !target || !adapter?.resumable) {
      failed++;
      await fail(!product ? "its product is gone" : !target ? `${product.name} no longer has a target named ${d.target}` : `a ${target.spec.kind} target isn't executed twice`);
      continue;
    }
    resuming++;
    const key = holdScope(product.id, target);
    const work = (queues.get(key) ?? Promise.resolve())
      .catch(() => {})
      .then(async () => {
        const log: string[] = [];
        let opened = false;
        const ctx = once(() => ((opened = true), contextFor(product, target, d.version, log, d.id)));
        try {
          const now = once(async () => {
            // What the previous lifetime left running (a Job applying through the roll it causes) finishes first.
            if (adapter.settle) await adapter.settle(await ctx());
            return (await adapter.evaluate(await ctx(), d.pins)).items;
          });
          const verdict = await judgeDelivery({
            phase: "resume",
            product,
            target,
            job: d.job,
            judged: d.changes,
            judgement: d.judgement,
            killSwitch: killSwitchRefusal,
            policy: () => readOpsPolicy(product.id, world),
            now,
          });
          if (verdict.verdict === "refuse") return fail(verdict.why);
          const left = await now();
          (await ctx()).log(`${RESTARTED}; ${target.name} had moved only toward what was judged, so the rest of it runs (${left.length} of ${d.changes.length} change(s) left)`);
          await updateDelivery(d.id, { judgement: verdict.judgement });
          nudge();
          const o = await executeJudged(product, target, d.id, d.version, await ctx(), adapter, { items: d.changes, pins: d.pins }, { items: left, pins: d.pins }, log);
          serverLog.info("deliveries", `${product.slug}/${target.name}'s delivery ${d.id.slice(0, 8)}, resumed after a restart, ${o.state}`);
        } finally {
          if (opened) await endContext(await ctx());
        }
      })
      .catch((e: unknown) => fail(e instanceof Error ? e.message : String(e)));
    queues.set(key, work.catch(() => {}));
    pending.push(work);
  }
  return { resuming, failed, settled: Promise.allSettled(pending) };
}

/** Deliveries in flight (AFK-636, AFK-2013): `resumeInterruptedDeliveries`, whose resumes run on their targets' queues and are never awaited here. */
export const deliveriesInFlight: InFlightKind = {
  name: "deliveries",
  on: "both",
  takeOver: async () => {
    // The rename is done before anything resumes; the delete runs on, off the takeover's path.
    const { deleting } = await clearDeliveryWork();
    void deleting.catch((e: unknown) => serverLog.warn("deliveries", "what earlier deliveries left wasn't deleted", e));
    const { resuming, failed } = await resumeInterruptedDeliveries();
    return { resumed: resuming, lost: failed };
  },
};
