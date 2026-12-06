import type { Delivery } from "../domain/declared-tools";
import type { DeliveryChain, DeliveryOverride } from "../domain/delivery-chains";
import type { Product } from "../domain/products";
import type { DeliveryTarget } from "../domain/releases";
import type { SoakLine } from "../ops-schedule-types";
import type { SoakEvent } from "../store/soak-events";
import { newestProofRun, readingLines, soakTargetsVerdict, type SoakTargetsVerdict, type SoakWorld } from "./soak";
import { targetsWords } from "./targets-gate";

/**
 * Whether a staging candidate's soak frees staging (`soakFree`), read for
 * `stagingHold`: its release proof failed (AFK-10322), or a reading its load
 * runs report can no longer be met (`readingLines`, AFK-12789): memory rising
 * once its window has ended, or any crash or stall, each read only where a
 * `soak:` line holds the candidate, as below, and held while a Production
 * approver's override of that line stands on the step after it; or it crossed the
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

/** The soak line that freed staging, by its key (`soak:proof`, `soak:memory`, `soak:crashes`, `soak:stalls` or `soak:targets`), and what its reading reported beneath its why: each load run's count, or each crossing (AFK-12803). */
export interface SoakFreeLine {
  key: string;
  detail: string[];
}

/** What the candidate's soak does to staging: `free`, why it frees staging, or null; `line`, the line that freed it, only where one did; and the re-soak staging's hold marks, where there is one. */
export interface SoakFreeRead {
  free: string | null;
  soak: StagingSoak | null;
  line?: SoakFreeLine;
}

/** Why the candidate's soak frees staging, a failed release proof (AFK-10322), a reading that can no longer be met (AFK-12789) or a crossing of the register's targets past its re-soaks, or null where it holds staging still; and the re-soak staging's hold marks, where there is one (AFK-12235). */
export async function soakFree(q: SoakFreeInput, world: StagingTargetsWorld): Promise<SoakFreeRead> {
  // Each read once for every line: the events, the place's line and the next step's overrides.
  const events = await world.events(q.product.id, q.step.staging.name, q.candidate.version);
  const reads: Reads = { line: await targetsLine(q, world), overridden: overriddenOnce(q, world) };
  const failed = (await proofFailed(q, events, reads)) ?? (await readingFailed(q, events, reads));
  const targets = await soakTargetsRead(q, world, reads);
  return failed ? { free: failed.why, soak: targets.soak?.state === "again" ? targets.soak : null, line: failed.line } : targets;
}

/** A line's free: its why, as staging's hold says it, and the line. */
interface LineFailed {
  why: string;
  line: SoakFreeLine;
}

/** What `soakFree` reads once for every line: the place's own `soak:` line where it holds the candidate (`targetsLine`), and whether an override of a gate stands on the next step. */
interface Reads {
  line: SoakLine | null;
  overridden: (gate: string) => Promise<boolean>;
}

/** Whether a Production approver's override of a gate stands on the step after staging at the candidate's version, as a judgement of that step reads one (`judgeChain`): the step's overrides read once, at the first gate asked. */
function overriddenOnce(q: SoakFreeInput, world: Pick<StagingTargetsWorld, "overrides">): (gate: string) => Promise<boolean> {
  let read: Promise<DeliveryOverride[]> | null = null;
  return async (gate) => {
    const next = q.step.next;
    if (!next) return false;
    read ??= world.overrides(q.product.id, next, q.candidate.version);
    return (await read).some((o) => o.gate === gate);
  };
}

/** Why the place's own release proof of the candidate failed, as the newest load run that reported one read it, or null; a person's override of the proof line lets the candidate on. */
async function proofFailed(q: SoakFreeInput, events: SoakEvent[], reads: Pick<Reads, "overridden">): Promise<LineFailed | null> {
  const proof = newestProofRun(events.filter((e) => e.kind === "load" && e.state === "passed"))?.proof;
  if (proof?.state !== "failed" || (await reads.overridden("soak:proof"))) return null;
  return { why: `${q.step.staging.name}'s release proof of ${q.candidate.version.slice(0, 7)} failed${proof.todo ? ` (${proof.todo})` : ""}`, line: { key: "soak:proof", detail: [] } };
}

/**
 * Why a reading the candidate's load runs report can no longer be met
 * (`readingLines`, AFK-12789), the first in the line's order whose line no
 * override stands for, or null; read only where a `soak:` line holds the
 * candidate. A staging place runs a load only where the version declares
 * one, so no load's reason is read here: without one, no run has reported.
 */
async function readingFailed(q: SoakFreeInput, events: SoakEvent[], reads: Reads): Promise<LineFailed | null> {
  const line = reads.line;
  if (!line || !q.candidate.finishedAt) return null;
  const carried = events.filter((e) => e.kind === "restart" && e.state === "passed").length;
  const restartsOwed = !!line.restarts && carried < line.restarts.count;
  const name = q.step.staging.name;
  for (const l of readingLines({ events, floorMs: line.floorMs, where: name, loadWhy: null, restartsOwed, at: q.at, maintenance: line.maintenance, since: new Date(q.candidate.finishedAt) })) {
    if (l.final && !(await reads.overridden(l.item.key))) {
      return { why: `${name}'s soak of ${q.candidate.version.slice(0, 7)} can't meet its ${l.item.key} line: ${l.item.label}`, line: { key: l.item.key, detail: l.item.detail ?? [] } };
    }
  }
  return null;
}

/** The place's own `soak:` line, where a `soak:targets` line holds the candidate: the step after staging names the soak gate, and the policy gives the place its own `soak:` line. */
async function targetsLine(q: SoakFreeInput, world: Pick<StagingTargetsWorld, "soakLine">): Promise<SoakLine | null> {
  const next = q.step.chain.spec.steps.find((s) => s.target === q.step.next);
  return next?.gates.some((g) => g.gate === "soak") ? await world.soakLine(q.product.id, q.step.staging.name) : null;
}

/** The soak's verdict on the candidate (`soakTargetsVerdict`), with a person's override read on the next step; null where no `soak:targets` line holds it or its delivery hasn't finished. `reads` are `soakFree`'s, where it already made them. */
async function verdictOf(q: SoakFreeInput, world: StagingTargetsWorld, reads?: Reads): Promise<SoakTargetsVerdict | null> {
  const line = reads ? reads.line : await targetsLine(q, world);
  if (!line || !q.candidate.finishedAt) return null;
  const overridden = reads?.overridden ?? overriddenOnce(q, world);
  return soakTargetsVerdict(
    { productId: q.product.id, place: q.step.staging.name, version: q.candidate.version, since: new Date(q.candidate.finishedAt), line, at: q.at },
    { ...world, overridden: () => overridden("soak:targets") },
  );
}

const routes = (n: number) => `${n} route${n === 1 ? "" : "s"}`;

/** The candidate's re-soak on staging, as staging's hold marks it (AFK-12235): `again` while it soaks again, `crossed-again` once a crossing after it freed staging; `from` is the re-soak's start. */
export interface StagingSoak {
  state: "again" | "crossed-again";
  from: string;
}

/** What the soak's targets line does to staging: why it frees staging, or null, and the re-soak it marks, where there is one. */
export async function soakTargetsRead(q: SoakFreeInput, world: StagingTargetsWorld, reads?: Reads): Promise<SoakFreeRead> {
  const v = await verdictOf(q, world, reads);
  if (!v) return { free: null, soak: null };
  const from = v.resoak?.startedAt ?? null;
  if (v.act !== "free" || v.reading.kind !== "crossed") return { free: null, soak: from ? { state: "again", from } : null };
  const name = q.step.staging.name;
  const short = q.candidate.version.slice(0, 7);
  const over = `${routes(v.reading.breaches.length)} over ${targetsWords(v.reading.targets)}`;
  const line = { key: "soak:targets", detail: v.reading.lines };
  if (!from) return { free: `${name}'s soak of ${short} crossed the register's targets: ${over}`, soak: null, line };
  return { free: `${name}'s soak of ${short} crossed the register's targets again after afk soaked it again: ${over}`, soak: { state: "crossed-again", from }, line };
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
