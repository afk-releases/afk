import type { Delivery } from "../domain/declared-tools";
import type { DeliveryChain, DeliveryOverride } from "../domain/delivery-chains";
import type { Product } from "../domain/products";
import type { DeliveryTarget } from "../domain/releases";
import type { SoakLine } from "../ops-schedule-types";
import { newestProofRun, soakTargetsVerdict, type SoakTargetsVerdict, type SoakWorld } from "./soak";
import { targetsWords } from "./targets-gate";

/**
 * Whether a staging candidate's soak frees staging (`soakFree`), read for
 * `stagingHold`: its release proof failed (AFK-10322), or it crossed the
 * register's targets past the re-soaks its `soak:` line allows (AFK-11798,
 * AFK-12235): one spell of failed probes on staging, such as a node-OS
 * window's, crosses Q5 for the rest of a soak judged as one window, so a
 * crossing first earns a re-soak (`resoakDue`, which the staging tick
 * records), and one past the allowance frees staging for a newer build, as a
 * failed release proof does, and the crossed candidate never reaches the
 * step after it.
 *
 * Judged by the soak's own decider (`soakTargetsVerdict` in `soak.ts`), as
 * its `soak:targets` line is: the place's readings since the candidate's
 * delivery finished, or since its newest re-soak's start, against the signed
 * register. It frees nothing and re-soaks nothing:
 *
 * - where the step after staging names no soak gate, or the accepted Ops
 *   policy gives the staging place no `soak:` line of its own, since only
 *   then does a `soak:targets` line hold the candidate;
 * - where nothing is signed or no readings are kept, which hold the line
 *   without a crossing;
 * - while a Production approver's override of the line stands on the step
 *   after it at the candidate's version, since afk's prepare would otherwise
 *   supersede the evaluation the person let through;
 * - until the hour of the newest reading past a target has ended, slow or
 *   failed, and while a probe of the place fails now: the place's readings
 *   are kept by the hour, every version's rows together, so a build staged,
 *   or a soak started again, inside that hour would carry the spell into its
 *   own window.
 */

export interface StagingTargetsWorld extends Pick<SoakWorld, "events" | "placeReadings" | "qualityTargets" | "probes" | "resoaks"> {
  /** The place's own `soak:` line in the product's accepted Ops policy, or null. */
  soakLine: (productId: string, target: string) => Promise<SoakLine | null>;
  /** A Production approver's overrides of one version's gates on one target. */
  overrides: (productId: string, target: string, version: string) => Promise<DeliveryOverride[]>;
}

/** The step a staging candidate climbs to, as `stagingHold` reads it. */
export interface StagingTargetsStep {
  chain: Pick<DeliveryChain, "spec">;
  staging: Pick<DeliveryTarget, "name">;
  next: string | null;
}

/** A staging candidate, its step, and the instant its soak is read at. */
export interface SoakFreeInput {
  product: Pick<Product, "id">;
  step: StagingTargetsStep;
  candidate: Pick<Delivery, "version" | "finishedAt">;
  at: Date;
}

/** Why the candidate's soak frees staging, a failed release proof (AFK-10322) or a crossing of the register's targets past its re-soaks, or null where it holds staging still; and the re-soak staging's hold marks, where there is one (AFK-12235). */
export async function soakFree(q: SoakFreeInput, world: StagingTargetsWorld): Promise<{ free: string | null; soak: StagingSoak | null }> {
  const proof = await proofFailed(q, world);
  const targets = await soakTargetsRead(q, world);
  return proof ? { free: proof, soak: targets.soak?.state === "again" ? targets.soak : null } : targets;
}

/** Whether a Production approver's override of `gate` stands on the step after staging at the candidate's version, as a judgement of that step reads one (`judgeChain`). */
async function overridden(q: SoakFreeInput, gate: string, world: Pick<StagingTargetsWorld, "overrides">): Promise<boolean> {
  const next = q.step.next;
  return !!next && (await world.overrides(q.product.id, next, q.candidate.version)).some((o) => o.gate === gate);
}

/** Why the place's own release proof of the candidate failed, as the newest load run that reported one read it, or null; a person's override of the proof line lets the candidate on. */
async function proofFailed(q: SoakFreeInput, world: Pick<StagingTargetsWorld, "events" | "overrides">): Promise<string | null> {
  const name = q.step.staging.name;
  const proof = newestProofRun((await world.events(q.product.id, name, q.candidate.version)).filter((e) => e.kind === "load" && e.state === "passed"))?.proof;
  if (proof?.state !== "failed" || (await overridden(q, "soak:proof", world))) return null;
  return `${name}'s release proof of ${q.candidate.version.slice(0, 7)} failed${proof.todo ? ` (${proof.todo})` : ""}`;
}

/** The place's own `soak:` line, where a `soak:targets` line holds the candidate: the step after staging names the soak gate, and the policy gives the place its own `soak:` line. */
async function targetsLine(q: SoakFreeInput, world: Pick<StagingTargetsWorld, "soakLine">): Promise<SoakLine | null> {
  const next = q.step.chain.spec.steps.find((s) => s.target === q.step.next);
  return next?.gates.some((g) => g.gate === "soak") ? await world.soakLine(q.product.id, q.step.staging.name) : null;
}

/** The soak's verdict on the candidate (`soakTargetsVerdict`), with a person's override read on the next step; null where no `soak:targets` line holds it or its delivery hasn't finished. */
async function verdictOf(q: SoakFreeInput, world: StagingTargetsWorld): Promise<SoakTargetsVerdict | null> {
  const line = await targetsLine(q, world);
  if (!line || !q.candidate.finishedAt) return null;
  return soakTargetsVerdict(
    { productId: q.product.id, place: q.step.staging.name, version: q.candidate.version, since: new Date(q.candidate.finishedAt), line, at: q.at },
    { ...world, overridden: () => overridden(q, "soak:targets", world) },
  );
}

const routes = (n: number) => `${n} route${n === 1 ? "" : "s"}`;

/** The candidate's re-soak on staging, as staging's hold marks it (AFK-12235): `again` while it soaks again, `crossed-again` once a crossing after it freed staging; `from` is the re-soak's start. */
export interface StagingSoak {
  state: "again" | "crossed-again";
  from: string;
}

/** What the soak's targets line does to staging: why it frees staging, or null, and the re-soak it marks, where there is one. */
export async function soakTargetsRead(q: SoakFreeInput, world: StagingTargetsWorld): Promise<{ free: string | null; soak: StagingSoak | null }> {
  const v = await verdictOf(q, world);
  if (!v) return { free: null, soak: null };
  const from = v.resoak?.startedAt ?? null;
  if (v.act !== "free" || v.reading.kind !== "crossed") return { free: null, soak: from ? { state: "again", from } : null };
  const name = q.step.staging.name;
  const short = q.candidate.version.slice(0, 7);
  const over = `${routes(v.reading.breaches.length)} over ${targetsWords(v.reading.targets)}`;
  if (!from) return { free: `${name}'s soak of ${short} crossed the register's targets: ${over}`, soak: null };
  return { free: `${name}'s soak of ${short} crossed the register's targets again after afk soaked it again: ${over}`, soak: { state: "crossed-again", from } };
}

/** Why the candidate's soak on staging crossed the register's targets past its re-soaks, freeing staging, or null where it holds staging still. */
export async function soakTargetsCrossed(q: SoakFreeInput, world: StagingTargetsWorld): Promise<string | null> {
  return (await soakTargetsRead(q, world)).free;
}

/** The re-soak the candidate has earned now (AFK-12235): which one, from when, and the crossing's lines it followed; null where none is due. */
export async function resoakDue(q: SoakFreeInput, world: StagingTargetsWorld): Promise<{ n: number; startedAt: string; why: string } | null> {
  const v = await verdictOf(q, world);
  if (v?.act !== "again" || v.reading.kind !== "crossed") return null;
  return { n: v.resoaks + 1, startedAt: v.reading.startsAt.toISOString(), why: v.reading.lines.join("\n") };
}

/** The store's reads, imported as the call needs them, as `storeAfkHoldWorld` is. */
export async function storeStagingTargetsWorld(): Promise<StagingTargetsWorld> {
  const [{ platformSoakWorld }, { soakLineFor }, { deliveryOverridesFor }] = await Promise.all([import("./soak-world"), import("../ops-wakes"), import("../store/bound/chains")]);
  return {
    events: platformSoakWorld.events,
    placeReadings: platformSoakWorld.placeReadings,
    qualityTargets: platformSoakWorld.qualityTargets,
    probes: platformSoakWorld.probes,
    resoaks: platformSoakWorld.resoaks,
    soakLine: soakLineFor,
    overrides: deliveryOverridesFor,
  };
}
