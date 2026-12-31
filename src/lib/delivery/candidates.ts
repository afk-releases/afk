import { AFK_PROMOTION_JOB, isHeldPromotion } from "../afk-jobs";
import { deliveryOverridesFor, listDeliveryChains } from "../store/bound/chains";
import { deliveryAsksStored } from "../store/bound/deferred-questions";
import { listDeliveries, listDeliveryTargets } from "../store/bound/deliveries";
import type { Delivery, EvidenceItem } from "../domain/declared-tools";
import type { DeliveryChain } from "../domain/delivery-chains";
import type { Product } from "../domain/products";
import type { DeliveryTarget } from "../domain/releases";
import { releasePrep, releaseTarget } from "../release-target";
import { cardsDelivery } from "../stored-card";
import { CARD_ANSWERS, type DeferredQuestion } from "../domain/cards";
import { trainBuilds } from "../store/bound/release-builds";
import { listToolCalls } from "../store/bound/tools";
import type { HoldWhy } from "../target-holds-types";
import { lastPrepared } from "./prepared";
import { soakFree, storeStagingTargetsWorld, type StagingSoak } from "./staging-targets";
import { checkKey, commitState, commitsRun, type CheckGate } from "./release-check";
import { releaseRunsAt } from "../store/bound/release-runs";
import { bareRepoPath } from "../git-remote";
import { candidateOf, candidateOn, descendsIn, runsPast, stagingStepOf, stagingSteps, takenBy, type StagingStep } from "./staging";
import { utcWords } from "../moment-words";

/**
 * Candidates onto staging, and promotion from it (AFK-5516, part 7 of
 * AFK-5244's plan). Where a chain has a staging step, staging takes one
 * candidate at a time and production takes only what staging ran:
 *
 * - **Staging is free** while nothing has been delivered to it, or its
 *   newest delivered version was taken by the step after it, or its rounds
 *   refused it, or its own release proof of it failed (AFK-10322), or a
 *   reading of its soak can no longer be met, memory rising past its window
 *   or any crash or stall (AFK-12789), or its
 *   soak crossed the register's targets (AFK-11798), or the step after it
 *   holds a `check` gate whose whole run at the candidate's commit went red
 *   (AFK-11878). Only then is a landing's proposal for the staging target due
 *   (`proposalsDue`), and its wake names main's tip; while it holds a
 *   candidate the proposal waits, so a landing never re-delivers staging
 *   mid-soak.
 * - **Steps after a staging step** are never proposed by a landing: one
 *   that changes such a step proposes its staging step at that commit
 *   instead (AFK-7071), so staging takes it, empty where its own inputs
 *   didn't change, and the step's Promote falls due. A
 *   Promote is due once per candidate and step, in chain order, once every
 *   gate of that step is met for the version the step before runs, or is
 *   met but for a line only an evaluation starts (`untilReevaluated`), so
 *   the ops manager evaluates it and is woken again to confirm.
 * - **A stalled candidate** is one whose next step's gates still hold a day
 *   after the step before took it: told to the ops manager once, naming
 *   what holds, so staging never stalls silently.
 *
 * Nothing here delivers: the ops wake sweep wakes the ops manager, who
 * delivers under its own `deliver:` line, so the gate, the record and the
 * user's card are what they always were.
 */

/** The script a cell's fence is installed by, which reads a bare cell name as `cells/<name>` (deploy/cell/install.sh:41). */
export const CELL_SCRIPT = "deploy/cell/install.sh";

/** The script the cluster-base bundle is installed by (AFK-4120). */
export const CLUSTER_BASE_SCRIPT = "deploy/cluster-base/install.sh";

/** How long a candidate's next step may hold before it is told (AFK-5516). */
export const STALLED_AFTER_MS = 24 * 3_600_000;

/** Whether a staging step can take a new candidate, and the one it holds. */
export interface StagingHold {
  free: boolean;
  /** The newest delivered delivery to the staging target, where there is one. */
  candidate: Delivery | null;
  why: string;
  /** The candidate's re-soak (AFK-12235), where afk soaked it again: `again` while staging holds it, `crossed-again` once a crossing after it freed staging. */
  soak?: StagingSoak;
}

/** The rounds' verdict on a candidate, read only where it matters: refused, or not (`roundsRefused` in `candidate-rounds.ts`). Handed in from above, which the rounds' machinery sits beside. */
export type RefusedOnStaging = (product: Product, step: Pick<StagingStep, "chain" | "staging" | "next">) => Promise<boolean>;

/**
 * Whether `step`'s staging target is free (AFK-5516): no delivery to it
 * runs, and nothing was delivered there, or its newest delivered version
 * reached the step after it, or a commit descended from it did (AFK-6590),
 * or its rounds refused it, or the place's own release proof of it failed
 * (AFK-10322), or a reading of its soak can no longer be met, memory rising
 * past its window or any crash or stall (AFK-12789), or its soak crossed the
 * register's targets past the re-soaks
 * its `soak:` line allows (`soakTargetsCrossed`, AFK-11798, AFK-12235): a
 * verdict on the candidate, as a refusing round is, which the
 * soak's line keeps off the next step, so a newer build may replace it. A
 * Production approver's override of that line on the next step keeps it held.
 * A cell fence's candidate is free too once it rendered a chart its hub no
 * longer names (AFK-11285), since the step after it won't take it, and so is
 * one the next step's `check` gate read a red whole run for (AFK-11878),
 * which never runs again at that commit.
 */
export async function stagingHold(product: Product, step: Pick<StagingStep, "chain" | "staging" | "next">, refused: RefusedOnStaging): Promise<StagingHold> {
  const name = step.staging.name;
  // The candidate as the rounds read it (`candidateOf`), so the hold and the rounds never judge two versions.
  const deliveries = await listDeliveries(product.id, { target: name, state: ["running", "delivered"], limit: 1 });
  const candidate = candidateOf(deliveries);
  if (!candidate) {
    return deliveries.length
      ? { free: false, candidate: null, why: `a delivery to ${name} is running` }
      : { free: true, candidate: null, why: `nothing has been delivered to ${name} yet` };
  }
  const short = candidate.version.slice(0, 7);
  if (step.next && (await takenBy(product.id, step.next, candidate, descendsIn(product, step.chain)))) {
    return { free: true, candidate, why: `${step.next} has taken ${short}, the candidate ${name} held` };
  }
  if (await refused(product, step)) return { free: true, candidate, why: `${name}'s rounds refused ${short}` };
  return verdictHold(step, candidate, await verdictOn(product, step, candidate));
}

/** Staging's hold once the verdicts on its candidate are read: free where one frees it, else held, saying so where afk soaks it again (AFK-12235). */
function verdictHold(step: Pick<StagingStep, "staging" | "next">, candidate: Delivery, { free, soak }: { free: string | null; soak: StagingSoak | null }): StagingHold {
  const marked = soak ? { soak } : {};
  if (free) return { free: true, candidate, why: free, ...marked };
  const held = `${step.staging.name} holds ${candidate.version.slice(0, 7)}`;
  const next = step.next ?? "the next step";
  if (soak) return { free: false, candidate, why: `${held}, which afk soaks again from ${utcWords(soak.from)} after a spell crossed its targets, and ${next} hasn't taken it yet`, soak };
  return { free: false, candidate, why: `${held}, a candidate ${next} hasn't taken yet` };
}

/**
 * Why a verdict on the candidate lets a newer build replace it, or null: one
 * read in turn, the first that holds giving the reason; and the candidate's
 * re-soak, where the soak marks one (AFK-12235).
 */
async function verdictOn(product: Product, step: Pick<StagingStep, "chain" | "staging" | "next">, candidate: Delivery): Promise<{ free: string | null; soak: StagingSoak | null }> {
  // A fence's candidate rendered under a chart its hub no longer names never goes on (AFK-11285), so a newer render may replace it.
  const stale = await staleRender(product, step.staging, candidate);
  if (stale) return { free: stale, soak: null };
  // A failed proof, a reading that can no longer be met or a crossing of the targets past its re-soaks, unless a person's override of its line lets the candidate on (AFK-10322, AFK-12789, AFK-11798, AFK-12235).
  const soaked = await soakFree({ product, step, candidate, at: new Date() }, await storeStagingTargetsWorld());
  if (soaked.free) return soaked;
  return { free: await redCheck(product, step, candidate), soak: soaked.soak };
}

/**
 * Why the step after staging won't take its candidate for a red whole run
 * (AFK-11878): a `check` gate of that step whose run at a commit the
 * candidate runs failed, which never runs again there. Null where none did,
 * or where a Production approver's override of that gate's line stands on
 * the step at the candidate's version, as with the soak's lines (AFK-11798).
 */
async function redCheck(product: Product, step: Pick<StagingStep, "chain" | "next">, candidate: Delivery): Promise<string | null> {
  const gates = nextCheckGates(step);
  const target = gates.length ? (await listDeliveryTargets(product.id)).find((t) => t.name === step.next) : undefined;
  if (!target) return null;
  const overrides = await deliveryOverridesFor(product.id, target.name, candidate.version);
  for (const g of gates.filter((g) => !overrides.some((o) => o.gate === checkKey(g)))) {
    const sha = await redCommit(product, { chain: step.chain, target, version: candidate.version }, g);
    if (sha) return `${target.name}'s whole ${g.check} failed at ${g.repo} ${sha.slice(0, 7)}, so it won't take ${candidate.version.slice(0, 7)}`;
  }
  return null;
}

/** The `check` gates of the step after staging, none where there is no step after it. */
function nextCheckGates(step: Pick<StagingStep, "chain" | "next">): CheckGate[] {
  const next = step.chain.spec.steps.find((s) => s.target === step.next);
  return (next?.gates ?? []).flatMap((g) => (g.gate === "check" ? [{ check: g.check, repo: g.repo }] : []));
}

/** The commit of the gate's repo, among those the version runs on the target, whose whole run went red, or null. */
async function redCommit(product: Product, at: { chain: DeliveryChain; target: DeliveryTarget; version: string }, g: CheckGate): Promise<string | null> {
  const commits = await commitsRun({ slug: product.slug, target: at.target, chainRepo: at.chain.repo, git: bareRepoPath(product.slug, at.chain.repo), version: at.version, repo: g.repo });
  if (typeof commits === "string") return null;
  const runs = await releaseRunsAt(product.id, g.repo, g.check, commits);
  return commits.find((c) => commitState(runs.filter((r) => r.sha === c)).kind === "failed") ?? null;
}

/** Why a staging fence's candidate no longer renders the chart its hub names (`fenceRenderStale`, which answers a target that isn't a fence before any read), or null. */
async function staleRender(product: Product, staging: DeliveryTarget, candidate: Delivery): Promise<string | null> {
  const { fenceRenderStale, storeAfkHoldWorld } = await import("./afk-holds");
  return fenceRenderStale(product, staging, candidate, await storeAfkHoldWorld());
}

/** A staging fence afk evaluates again at main (AFK-11285): its candidate, and why it no longer renders what its hub names. */
export interface StaleStagingFence {
  target: string;
  version: string;
  why: string;
}

/**
 * Each staging fence whose candidate rendered a chart its hub no longer
 * names (`fenceRenderStale`, AFK-11285), the step after it not having taken
 * it, and with no delivery evaluated or running there: afk's promotion
 * evaluates it again at main's tip, so the production step after it takes a
 * render staging ran. The production step waits meanwhile
 * (`fenceWaitsForStaging`).
 */
export async function staleStagingFences(product: Product): Promise<StaleStagingFence[]> {
  const chains = await listDeliveryChains(product.id);
  if (!chains.length) return [];
  const out: StaleStagingFence[] = [];
  for (const step of stagingSteps(chains, await listDeliveryTargets(product.id))) {
    const deliveries = await listDeliveries(product.id, { target: step.staging.name, state: ["running", "delivered", "evaluated"], limit: 1 });
    const candidate = deliveries[0]?.state === "delivered" ? deliveries[0] : null;
    if (!candidate) continue;
    if (step.next && (await takenBy(product.id, step.next, candidate, descendsIn(product, step.chain)))) continue;
    const why = await staleRender(product, step.staging, candidate);
    if (why) out.push({ target: step.staging.name, version: candidate.version, why });
  }
  return out;
}

/** The staging step whose target is `target`, in any of the product's chains; null where it stands on none. */
export function stagingStepFor(chains: readonly DeliveryChain[], targets: readonly DeliveryTarget[], target: string): StagingStep | null {
  return stagingSteps(chains, targets).find((s) => s.staging.name === target) ?? null;
}

/** The staging step `target` follows in its chain, with the step after that staging target; null where it follows none. */
export function stagingBefore(chains: readonly DeliveryChain[], targets: readonly DeliveryTarget[], target: string): StagingStep | null {
  for (const chain of chains) {
    const at = chain.spec.steps.findIndex((s) => s.target === target);
    if (at <= 0) continue;
    const staging = stagingStepOf(chain.spec, at, targets);
    if (!staging) continue;
    const i = chain.spec.steps.findIndex((s) => s.target === staging.name);
    return { chain, staging, next: chain.spec.steps[i + 1]?.target ?? null };
  }
  return null;
}

/**
 * Whether afk prepares a hub's builds itself (AFK-9441): the lines that name
 * afk (`afkLines`) take in both the release target and the staging step it
 * follows (`stagingBefore`). The one decider afk's prepare, the ops wake
 * sweep, the version panel and Releases read.
 */
export function afkPreparesHub(lines: { has(target: string): boolean }, chains: readonly DeliveryChain[], targets: readonly DeliveryTarget[], release: string): boolean {
  if (!lines.has(release)) return false;
  const step = stagingBefore(chains, targets, release);
  return !!step && lines.has(step.staging.name);
}

/** Whether `target` follows a staging step in any of the product's chains: a landing never proposes it, but its staging step (AFK-5516, AFK-7071). */
export function afterStaging(chains: readonly Pick<DeliveryChain, "spec">[], targets: readonly Pick<DeliveryTarget, "name" | "spec">[], target: string): boolean {
  return chains.some((c) => {
    const at = c.spec.steps.findIndex((s) => s.target === target);
    return at > 0 && stagingStepOf(c.spec, at, targets) !== null;
  });
}

/** A step a candidate climbs to next: the version the step before runs, and what its gates read for it now. */
export interface Promotion {
  chain: string;
  /** The step to deliver. */
  target: string;
  /** The step before it, whose newest delivered version this is. */
  from: string;
  version: string;
  /** When the step before took the version. */
  since: string;
  /** The session whose confirming call ran the step before's delivery at the version, which made this step due (AFK-9220): its Promote waits on it while it is mid-turn (`waitsOnDeliverer`). */
  deliveredBy?: string | null;
  /** Each line of this step's gates that holds it, by label; empty where the step may go. */
  unmet: string[];
  /** The ops manager's own evaluation of the step at the version, where there is one, as a hub's prepare makes it (AFK-5516): the one to confirm. */
  evaluated: string | null;
  /** On a due step, when the last hold on it since the step before took the version ended, or null (`rearmedAt`, AFK-7776): its Promote wake counts only from then. */
  rearmedAt?: string | null;
  /** On a stalled step after staging, why staging is free for a newer build meanwhile (`stagingHold`), where it is (AFK-12235). */
  stagingFree?: string;
}

/** A step's evidence judged afresh at a version, read only (`evidenceItemsNow`), or a string where it can't be. Handed in, so the sweep needn't import the delivery machinery. */
export type StepEvidence = (product: Product, step: { target: string; version: string }) => Promise<{ evidence: EvidenceItem[] } | string>;

/**
 * Every step after a staging step that the version the step before runs
 * hasn't reached, in chain order (AFK-5516): `due` once nothing holds it
 * but lines an evaluation starts, `stalled` once it has held a day.
 * Where the ops manager already evaluated the step at that version, as a
 * hub's prepare evaluates the release target, that evaluation is the one
 * to confirm: `due` once every line of it is met, and `stalled` as above;
 * the confirming wake leaves it to this (`confirmDue`). Passed over: a step
 * whose step before runs nothing or has a delivery running, one that
 * already ran the version or runs a commit descended from it (AFK-6590),
 * one with a delivery running or another asker's
 * evaluation at it (that asker, or the user's card, carries it), and one
 * where the user declined the version on its card. afk's own evaluation at
 * it is afk's to confirm (`climbsTo`, AFK-9950), so the step is never due;
 * left unconfirmed a day, and not held for a person, it reads `stalled` with
 * `evaluated` set to it, so the stalled wake names it.
 *
 * While a hub release is prepared for Install now, or being prepared, a
 * step that must wait for the press is `held` instead (AFK-5746,
 * `preparedHubHold`), never due or stalled, so the ops manager is woken for
 * it once the press has gone, and not before. So is a step that would be due
 * but that `heldAgainst` refuses the ops manager's evaluation of (AFK-7776):
 * a delivery or a Delivery item on a mate in its cluster, bar a
 * terraform-job's that waits on a person's answer (`personsWaitHolds`), or a
 * tool's call on it. A due step carries `rearmedAt`, when the last such hold ended, so its
 * Promote is woken once more after each.
 */
export async function promotions(product: Product, evidence: StepEvidence, now = Date.now()): Promise<{ due: Promotion[]; stalled: Promotion[]; held: HeldPromotion[] }> {
  const due: Promotion[] = [];
  const stalled: Promotion[] = [];
  const held: HeldPromotion[] = [];
  const chains = await listDeliveryChains(product.id);
  if (!chains.length) return { due, stalled, held };
  const targets = await listDeliveryTargets(product.id);
  const prepared = await preparedHubHold(product);
  const [{ holds }, { heldAgainst }, afkHolds] = await Promise.all([import("../target-holds"), import("./gate"), import("./afk-holds")]);
  // The role's target hold and a fence waiting for its hub hold every asker's Promote, afk's included (AFK-9442).
  const holdWorld = await afkHolds.storeAfkHoldWorld();
  for (const chain of chains) {
    const steps = chain.spec.steps;
    for (let i = 1; i < steps.length; i++) {
      if (!stagingStepOf(chain.spec, i, targets)) continue;
      const from = steps[i - 1].target;
      // What the step before runs, read as staging's candidate is.
      const ran = await candidateOn(product.id, from);
      if (!ran) continue;
      const target = steps[i].target;
      if (await runsPast(product.id, target, ran.version, descendsIn(product, chain))) continue;
      const here = await stepRecord(product.id, target, ran.version);
      if (here.some((d) => d.state === "delivered" || d.state === "running" || d.state === "declined" || (d.state === "evaluated" && d.job !== "ops_manager" && d.job !== AFK_PROMOTION_JOB))) continue;
      // afk's own evaluation of the climb is afk's to confirm (AFK-9950): never due, and told as stalled, naming it, only once it has stood a day unconfirmed.
      const afk = here.find((d) => d.state === "evaluated" && d.job === AFK_PROMOTION_JOB) ?? null;
      if (afk && (isHeldPromotion(afk) || now - Date.parse(afk.createdAt) < STALLED_AFTER_MS)) continue;
      const evaluated = afk ?? here.find((d) => d.state === "evaluated") ?? null;
      const judged = await evidence(product, { target, version: ran.version });
      // An evaluation already made has started what only an evaluation starts, so every line of it counts.
      const unmet = typeof judged === "string" ? [judged] : judged.evidence.filter((e) => !e.met && (evaluated || !e.untilReevaluated)).map((e) => e.label);
      const since = ran.finishedAt ?? ran.createdAt;
      const p: Promotion = { chain: chain.name, target, from, version: ran.version, since, unmet, evaluated: evaluated?.id ?? null, deliveredBy: ran.confirmedBy };
      const stepHeld = prepared && waitsForPress(targets.find((t) => t.name === target), ran.version, prepared) ? prepared.line : await afkHolds.promotionHeld(product, targets.find((t) => t.name === target), ran.version, holdWorld);
      if (stepHeld) held.push({ ...p, heldBy: stepHeld });
      else if (afk) stalled.push({ ...p, unmet: [...unmet, `afk's evaluation ${afk.id.slice(0, 8)} has stood unconfirmed since ${utcWords(afk.createdAt)}`] });
      else if (!unmet.length) {
        const hold = heldAgainst(await holds(product, target), OPS_ASKER, target);
        if (hold) held.push({ ...p, heldBy: hold.says });
        else due.push({ ...p, rearmedAt: await rearmedAt(product, p, targets) });
      } else if (now - Date.parse(since) >= STALLED_AFTER_MS) stalled.push(p);
    }
  }
  return { due, stalled, held };
}

/** A step `promotions` holds for a prepared hub release's press (AFK-5746), or for a hold `heldAgainst` reads (AFK-7776), and what holds it. */
export interface HeldPromotion extends Promotion {
  /** The hub release that holds it, as read_proposals says it, or the hold's own words, naming its delivery or call. */
  heldBy: string;
}

/** Whose evaluation `promotions` reads a step's holds against: the ops manager's, whom its Promote wakes. */
const OPS_ASKER = { sessionId: null, job: "ops_manager" };

/**
 * How a hold that `heldAgainst` refuses an evaluation on is read as ended,
 * by its kind (AFK-7776): a delivery and a Delivery item by a delivery to the
 * step's cluster finishing, and a tool's call by its end. Null for a kind it
 * never refuses on. Typed by every `HoldWhy`, so a kind added there fails the
 * typecheck until it says how it ends, and a test holds it to `heldAgainst`.
 */
export const HOLD_ENDS: Record<HoldWhy, "delivery" | "tool" | null> = { delivery: "delivery", card: "delivery", tool: "tool", evaluation: null, landing: null, lander: null, policy: null };

/** The states a delivery that may have held a step ends in: run, declined on its Delivery item, superseded (AFK-7776), or withdrawn by its asker (AFK-12493). Whether it held one is `heldTheStep`'s. */
const ENDED = new Set<Delivery["state"]>(["delivered", "failed", "interrupted", "declined", "superseded", "withdrawn"]);

/**
 * What a promotion's step judges of its own record (AFK-8983): a delivery
 * running there, and what it did with `version`, delivered, declined or
 * evaluated, each asked for alone however long the record.
 */
export async function stepRecord(productId: string, target: string, version: string): Promise<Delivery[]> {
  return [
    ...(await listDeliveries(productId, { target, state: "running", limit: 1 })),
    ...(await listDeliveries(productId, { target, version, state: ["delivered", "declined", "evaluated"], limit: null })),
  ];
}

/**
 * When each delivery to one of `mates` that held the step ended since
 * `since` (AFK-8983): only what ended after a promotion stood can rearm it,
 * so the read asks for that alone, and only one that held the step re-arms
 * it (`heldTheStep`, AFK-9048). A mate whose wait on a person's answer
 * leaves the step alone is named in `passing` too (`personsWaitHolds`).
 */
export async function matesEndedSince(productId: string, mates: string[], since: string, passing: string[] = []): Promise<string[]> {
  const out: string[] = [];
  for (const mate of mates) for (const d of await listDeliveries(productId, { target: mate, state: [...ENDED], finishedSince: since, limit: null })) if (d.finishedAt && (await heldTheStep(d, passing.includes(mate)))) out.push(d.finishedAt);
  return out;
}

/**
 * Whether a mate's ended delivery held the step, as `holds` read it while
 * it stood (AFK-9048): it ran (`confirmedAt`), or a stored Delivery item put
 * exactly it, or a stored question named it, before it ended, whatever the
 * item's answer. A failed, refused or superseded evaluation with neither
 * held nothing, so its end re-arms nothing. A live item that was never
 * stored leaves no row, and goes uncounted. With `passing`, its wait on a
 * person's answer held nothing (AFK-15276), so of those only an accepted
 * item counts.
 */
export async function heldTheStep(d: Delivery, passing = false): Promise<boolean> {
  if (d.confirmedAt) return true;
  if (!d.finishedAt) return false;
  const { namesDelivery } = await import("../target-holds");
  const asks = (await deliveryAsksStored(d.productId, { id: d.id, target: d.target, createdAt: d.createdAt, finishedAt: d.finishedAt })).filter((q) => (q.card ? cardsDelivery(q.card, d) : namesDelivery(q, d)));
  return asks.some((q) => !passing || acceptedItem(q));
}

/** Whether a stored ask is a Delivery item a person accepted, never a Question. */
const acceptedItem = (q: DeferredQuestion): boolean => !!q.card && (q.labels ?? []).includes(CARD_ANSWERS.accept);

/** When each tool call on `step` ended since `since` (AFK-8983), as `matesEndedSince` reads deliveries. */
export async function callsEndedSince(productId: string, step: string, since: string): Promise<string[]> {
  return (await listToolCalls(productId, { step, endedSince: since, limit: null })).flatMap((c) => (c.endedAt ? [c.endedAt] : []));
}

/**
 * When the last hold on `p`'s step ended after the step before took its
 * version, or null where none did (AFK-7776): the prepared hub release's
 * delivery, where it held the step for its press, a delivery to a mate in the
 * step's cluster that held it (`heldTheStep`), a tool's call on the step,
 * each as `HOLD_ENDS` reads it, and the lift of the role's hold on the step's
 * target, by its event or by hand (AFK-9048). The step's Promote wake counts
 * only from then, so a wake spent before or under a hold goes once more
 * after it, and a step never held is woken once.
 */
async function rearmedAt(product: Product, p: Promotion, targets: DeliveryTarget[]): Promise<string | null> {
  let last: string | null = null;
  const after = (at: string | null) => {
    if (at && Date.parse(at) > Date.parse(p.since) && (!last || Date.parse(at) > Date.parse(last))) last = at;
  };
  const target = targets.find((t) => t.name === p.target);
  const pressed = await pressedHub(product);
  if (pressed && waitsForPress(target, p.version, pressed)) after(pressed.finishedAt);
  const [{ clusterOf, personsWaitHolds }, { readTargetHold }] = await Promise.all([import("../target-holds"), import("../release-hold")]);
  // A hold the role lifted keeps its row, so its lift counts as long as the step is due at a version taken before it.
  const left = await readTargetHold(product.id, p.target);
  if (left?.lifted) after(left.lifted.at);
  for (const end of new Set(Object.values(HOLD_ENDS))) {
    if (end === "delivery") {
      const cluster = target ? clusterOf(target) : null;
      const mates = cluster ? targets.filter((t) => t.name !== p.target && clusterOf(t) === cluster) : [];
      for (const at of await matesEndedSince(product.id, mates.map((m) => m.name), p.since, mates.filter((m) => !personsWaitHolds(m, target!)).map((m) => m.name))) after(at);
    } else if (end === "tool") {
      for (const at of await callsEndedSince(product.id, p.target, p.since)) after(at);
    }
  }
  return last;
}

/** The release prepared last, once its delivery has ended, and when: what held the steps waiting for its press until then (AFK-7776). */
async function pressedHub(product: Product): Promise<(PreparedHub & { finishedAt: string }) | null> {
  const train = releaseTarget();
  if (!train || train.product !== product.slug) return null;
  const p = await lastPrepared(await trainBuilds(product.id));
  if (!p?.delivery.finishedAt || !ENDED.has(p.delivery.state)) return null;
  return { target: train.target, tip: p.build.deployCommit ?? p.delivery.version, line: "", finishedAt: p.delivery.finishedAt };
}

/** Where a due step's Promote wake counts from (AFK-7776, AFK-8400): the later of its last held confirming call and `rearmedAt`, or null for once per subject. */
export function promoteSince(p: Pick<Promotion, "rearmedAt">, heldCallAt: string | null): string | null {
  const at = [heldCallAt, p.rearmedAt ?? null].filter((x): x is string => !!x);
  return at.length ? at.reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a)) : null;
}

/** A hub release prepared for Install now, or being prepared, that holds the steps waiting for its press (AFK-5746). */
interface PreparedHub {
  /** The release train's target, which the prepared release delivers. */
  target: string;
  /** The prepared delivery's afk-deploy commit; null while the preparation still runs, before it is evaluated. */
  tip: string | null;
  line: string;
}

/**
 * On a hub's release product: the release prepared for Install now
 * (`lastPrepared`), while its delivery waits evaluated or is installing, or
 * the preparation under way on this process before it is evaluated (the
 * minutes its afk-deploy commit takes to land). Null elsewhere, and once
 * the press has delivered it or it was superseded.
 */
async function preparedHubHold(product: Product): Promise<PreparedHub | null> {
  const train = releaseTarget();
  if (!train || train.product !== product.slug) return null;
  // The prepared release as read_proposals and the press read it (`lastPrepared`), never another evaluation of the target.
  const p = await lastPrepared(await trainBuilds(product.id));
  if (p && (p.delivery.state === "evaluated" || p.delivery.state === "running")) {
    const tip = p.build.deployCommit ?? p.delivery.version;
    const what = `afk ${p.build.sha.slice(0, 7)}'s release, prepared for Install now at ${tip.slice(0, 7)} (delivery ${p.delivery.id.slice(0, 8)}),`;
    return { target: train.target, tip, line: p.delivery.state === "running" ? `${what} is installing` : `${what} waits on its press` };
  }
  const step = releasePrep().step;
  return step ? { target: train.target, tip: null, line: `a ${train.target} release is being prepared for Install now: ${step}` } : null;
}

/**
 * Whether a step must wait for a prepared hub release's press (Ops lessons,
 * Deliveries): every cell fence, since most releases move the afk-cell chart
 * a fence installs, so a fence evaluated before the press drifts at it, and
 * the press comes unannounced, so a fence applying then meets the hub's
 * restart; and the cluster-base bundle at the prepared tip, whose evaluation starts a range
 * review there that shadows the hub's passed one, so a press meanwhile is
 * refused. The bundle at another commit, or while the tip isn't written yet,
 * goes on. And the release target itself at any version but the prepared
 * tip, whose evaluation would supersede the prepared release and so refuse
 * the press (AFK-8034); at the tip, the prepare's own evaluation is the
 * one to confirm.
 */
function waitsForPress(target: DeliveryTarget | undefined, version: string, prepared: PreparedHub): boolean {
  if (target?.name === prepared.target) return prepared.tip !== version;
  if (target?.spec.kind !== "helm") return false;
  const script = target.spec.script.trim().split(/\s+/)[0];
  if (script === CELL_SCRIPT) return true;
  return script === CLUSTER_BASE_SCRIPT && prepared.tip === version;
}

/**
 * Whether an evaluation of the ops manager's is the climb `promotions`
 * carries (AFK-5516): on a step after a staging step, at the version the
 * step before runs, where the step doesn't already run that version or past
 * it (AFK-6590). The confirming wake leaves such a one to the Promote wake,
 * so it is woken once, by the wake that names the step; one `promotions`
 * passes over stays the confirming wake's.
 */
export async function climbing(product: Product, d: Pick<Delivery, "target" | "version" | "job">): Promise<boolean> {
  return d.job === "ops_manager" && (await climbsTo(product, d));
}

/**
 * Whether an evaluation at `d.version` is a climb `promotions` asks for, by
 * whoever evaluated it: on a step after a staging step, at the version the
 * step before runs, where the step doesn't already run it or past it. afk
 * confirms its own such evaluation even with an empty change set (AFK-9950),
 * so a check that failed after a full apply runs again, and an empty climb
 * still records the step, for the step after it to take.
 */
export async function climbsTo(product: Product, d: Pick<Delivery, "target" | "version">): Promise<boolean> {
  const chains = await listDeliveryChains(product.id);
  const targets = await listDeliveryTargets(product.id);
  for (const chain of chains) {
    const at = chain.spec.steps.findIndex((s) => s.target === d.target);
    if (at <= 0 || !stagingStepOf(chain.spec, at, targets)) continue;
    const ran = await candidateOn(product.id, chain.spec.steps[at - 1].target);
    if (ran?.version !== d.version) continue;
    if (await runsPast(product.id, d.target, d.version, descendsIn(product, chain))) continue;
    return true;
  }
  return false;
}

/** A promotion's subject on `ops_wakes`: once per candidate and step, and once more for the ops manager's evaluation of it, to confirm. */
export const promotionSubject = (p: Pick<Promotion, "target" | "version" | "evaluated">): string => `${p.target}@${p.version}${p.evaluated ? `#${p.evaluated}` : ""}`;

/** A stalled candidate's subject on `ops_wakes`: once per candidate and step, evaluated or not. */
export const stalledSubject = (p: Pick<Promotion, "target" | "version">): string => `${p.target}@${p.version}`;
