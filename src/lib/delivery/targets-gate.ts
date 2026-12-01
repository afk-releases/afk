import type { Delivery, EvidenceItem } from "../domain/declared-tools";
import type { DeliveryChain, RouteReading } from "../domain/delivery-chains";
import type { Product } from "../domain/products";
import type { DeliveryTarget } from "../domain/releases";
import type { OpsSchedule } from "../ops-schedule-types";
import { readQualityTargets, targetWords, type QualityTargets, type TargetsReading } from "../quality-targets";
import { judge, judged, summarise, type RouteCondition } from "../route-judge";
import { bareRepoPath } from "../git-remote";
import { releaseTarget } from "../release-target";
import { span } from "./span";
import { pinAt, targetSource } from "./source";

/**
 * The `targets` gate (AFK-1752, T11 of AFK-1676's plan, decisions 10 and
 * 20): a measured gate a chain step opts into, beside `soak` and `watch`,
 * which are clocks and never look at whether the place stayed healthy.
 *
 * - **Before a delivery** (`targets`): the version has run on the step
 *   before for the Ops policy's `soak:`, and that place stayed within the
 *   targets its product's accepted Quality register signs (`targets:` line)
 *   over that time. For the first step, the step before is the workshop: this
 *   board, whose own route readings (AFK-1745) are kept by install, so the
 *   gate reads the install that ran the afk commit the version runs, the
 *   version itself or the commit its pin names. The M5 runs that commit
 *   before the hub gets it.
 * - **After a delivery** (`targets:watch`): the next delivery waits until
 *   the place has been within target for the policy's `watch:`, read from the
 *   place's readings this board keeps: what AFK-1753's probes record of the
 *   URLs the Ops policy's `probe:` lines name for it (`probes.ts`). A step
 *   whose place isn't probed names the gate with `watch: false`, and holds
 *   only the before-half. A breach in a watch wakes the ops manager
 *   (`ops-wake-sweep.ts`), rollback first.
 * - **The board itself** (AFK-3573): the target `AFK_RELEASE_TARGET` names
 *   is the hub serving this board, so its watch reads the board's own route
 *   readings, of the installs running the afk commit the delivered version
 *   runs, rather than probes. Its first step's before-place is
 *   afk-integration, which redeploys on every landing and holds no version
 *   for a soak, so it names the gate with `before: false`, the after-half
 *   alone.
 * - **A later step's before-half** reads the step before's probes over the
 *   soak, the same way.
 * - **A missing reading holds**, as a missing policy number does: no signed
 *   targets, no soak or watch in the policy, a commit that never ran here, or
 *   no readings past the warm-up.
 *
 * Readings are judged past each server's warm-up and leave out prefetches and software's requests (`judged`, AFK-1805, AFK-2211, AFK-2470),
 * the route check's one rule, and by its `judge`, so *Worth a look* and the
 * gate agree on what crossing a target is.
 */

export interface TargetsGateWorld {
  routeInstalls: () => Promise<{ version: string; first: string; last: string }[]>;
  routeReadingsOf: (versions: string[]) => Promise<RouteReading[]>;
  qualityTargets: (productId: string) => Promise<TargetsReading>;
  /**
   * A delivery target's readings this board keeps, over a window: null where
   * it keeps none of that place. AFK-1753's probes record them, for the
   * targets the Ops policy names on a `probe:` line (`probes.ts`).
   */
  placeReadings: (productId: string, target: string, fromIso: string, toIso: string) => Promise<RouteReading[] | null>;
  /** This board's own route readings of every install, by the hour, from `fromIso`'s hour up to `toIso`. */
  routeReadingsBetween: (fromIso: string, toIso: string) => Promise<RouteReading[]>;
}

export const platformTargetsWorld: TargetsGateWorld = {
  routeInstalls: async () => (await import("../store/bound/route-readings")).routeInstalls(),
  routeReadingsOf: async (versions) => (await import("../store/bound/route-readings")).routeReadingsOf(versions),
  qualityTargets: (productId) => readQualityTargets(productId),
  placeReadings: async (productId, target, fromIso, toIso) => (await import("../store/bound/place-readings")).placeReadingsBetween(productId, target, fromIso, toIso),
  routeReadingsBetween: async (fromIso, toIso) => (await import("../store/bound/route-readings")).routeReadingsBetween(fromIso, toIso),
};

/** The product whose code this board runs, as the release check names it: afk's own unless `AFK_RELEASE_TARGET` says otherwise. */
export function boardSlug(): string {
  return /^([a-z0-9][a-z0-9-]*)\//.exec(process.env.AFK_RELEASE_TARGET?.trim() ?? "")?.[1] ?? "afk";
}

/** Whether a target is the hub serving this board (AFK-3573): the one its release train promotes through. */
export function isThisBoard(product: Pick<Product, "slug">, target: string): boolean {
  const t = releaseTarget();
  return !!t && t.product === product.slug && t.target === target;
}

/** The commit an install was built from: a release's sha, or a tier's or scratch server's `tier-<sha>`; null for anything else. */
export function installCommit(version: string): string | null {
  const c = version.replace(/^tier-/, "");
  return /^[0-9a-f]{7,40}$/.test(c) ? c : null;
}

const short = (sha: string) => sha.slice(0, 7);
const HOUR = 3_600_000;
const when = (iso: string) => `${iso.slice(0, 16).replace("T", " ")}`;

function item(key: string, label: string, met: boolean, detail?: string[]): EvidenceItem {
  return { key, label, met, overridable: true, ...(detail?.length ? { detail } : {}) };
}

/** "Q1 1 s, Q2 2 s and Q5 0.1%". */
export function targetsWords(t: QualityTargets): string {
  return `Q1 ${targetWords("Q1", t.Q1)}, Q2 ${targetWords("Q2", t.Q2)} and Q5 ${targetWords("Q5", t.Q5)}`;
}

/** One crossing, as a gate's detail line says it. */
export function breachLine(c: RouteCondition, t: QualityTargets): string {
  const r = c.reading;
  if (c.quality === "Q5") {
    // A probe's route is the URL it reads (AFK-1753), where a timeout or a refusal fails it too.
    const how = /^https?:\/\//.test(c.route) ? "with a 5xx or no answer" : "with a 5xx";
    return `${c.method} ${c.route}: ${r.errors.toLocaleString("en-GB")} of ${r.requests.toLocaleString("en-GB")} requests failed ${how} (${Math.round((r.errors / r.requests) * 1000) / 10}%), over Q5's ${targetWords("Q5", t.Q5)}`;
  }
  return `${c.method} ${c.route}: p95 ${Math.round(r.p95 ?? 0).toLocaleString("en-GB")} ms over ${r.requests} requests, over ${c.quality}'s ${targetWords(c.quality as "Q1" | "Q2", t[c.quality as "Q1" | "Q2"])}`;
}

/** What a place's readings over a window come to against the register: each route that crossed a target, and how many routes were read. */
export function judgeReadings(readings: RouteReading[], targets: QualityTargets): { breaches: RouteCondition[]; routes: number } {
  const past = judged(readings);
  return { breaches: judge({ version: "", day: past, life: [], before: null, targets }), routes: summarise(past).length };
}

export interface TargetsInput {
  product: Product;
  chain: DeliveryChain;
  index: number;
  target: DeliveryTarget;
  version: string;
  prior: Delivery | null;
  schedule: OpsSchedule | null;
  /** When the version reached the step before, where it has one. */
  passedAt: Date | null;
  git: string;
  at: Date;
  /** Whether the after-half is read; false while the place keeps no readings. */
  watch: boolean;
  /** Whether the before-half is read; false on a first step whose before-place holds no version for a soak (AFK-3573). */
  before?: boolean;
}

/** The afk commit this board would have run of a version: the version, or the commit its pin names; null where the version runs no code of this board's. */
export async function boardCommitOf(q: { product: Pick<Product, "slug">; chain: Pick<DeliveryChain, "repo">; target: Pick<DeliveryTarget, "spec">; git: string }, version: string): Promise<string | null> {
  if (q.product.slug !== boardSlug()) return null;
  if (q.chain.repo === "afk") return version;
  const source = targetSource(q.target);
  return source?.repo === "afk" ? await pinAt(q.git, source, version) : null;
}

const workshopCommit = (q: TargetsInput) => boardCommitOf(q, q.version);

/** The gate's evidence: its before-half unless the step opted out of it, and its after-half unless it opted out of that. */
export async function targetsEvidence(q: TargetsInput, world: TargetsGateWorld = platformTargetsWorld): Promise<EvidenceItem[]> {
  const signed = await world.qualityTargets(q.product.id);
  const out: EvidenceItem[] = [];
  if (q.before !== false) out.push(await beforeItem(q, signed, world));
  if (q.watch) out.push(await watchItem(q, signed, world));
  return out;
}

async function beforeItem(q: TargetsInput, signed: TargetsReading, world: TargetsGateWorld): Promise<EvidenceItem> {
  const key = "targets";
  const soakMs = q.schedule?.soakMs ?? null;
  if (!soakMs) return item(key, "targets: the accepted Ops policy names no soak: to read the place over", false);
  if (!signed.ok) return item(key, `targets: nothing signed to hold the soak to: ${signed.why}`, false);
  const t = signed.targets;

  let where: string;
  let readings: RouteReading[];
  let from: number;
  let to: number;
  if (q.index > 0) {
    const before = q.chain.spec.steps[q.index - 1].target;
    if (!q.passedAt) return item(key, `targets: it hasn't reached ${before}, so it has no soak there to read`, false);
    const kept = await world.placeReadings(q.product.id, before, q.passedAt.toISOString(), q.at.toISOString());
    if (!kept) return item(key, `targets: no readings of ${before} are kept on this board, so its soak there can't be read`, false);
    where = `on ${before}`;
    readings = kept;
    from = q.passedAt.getTime();
    to = q.at.getTime();
  } else {
    const commit = await workshopCommit(q);
    if (!commit) return item(key, `targets: ${q.chain.repo} ${short(q.version)} runs no code this board runs, so the workshop has no readings of it`, false);
    const installs = (await world.routeInstalls()).filter((i) => {
      const c = installCommit(i.version);
      return !!c && (commit.startsWith(c) || c.startsWith(commit));
    });
    if (installs.length === 0) return item(key, `targets: afk ${short(commit)} hasn't run on this board, so its soak has no readings`, false);
    where = `afk ${short(commit)} on this board (${installs.map((i) => i.version).join(", ")})`;
    readings = await world.routeReadingsOf(installs.map((i) => i.version));
    from = Math.min(...installs.map((i) => Date.parse(i.first)));
    to = Math.min(q.at.getTime(), Math.max(...installs.map((i) => Date.parse(i.last))) + HOUR);
  }

  const window = `${when(new Date(from).toISOString())} to ${when(new Date(to).toISOString())} UTC`;
  const { breaches, routes } = judgeReadings(readings, t);
  if (breaches.length) {
    return item(
      key,
      `targets: ${where} crossed the register's targets over ${window}: ${breaches.length} route${breaches.length === 1 ? "" : "s"} over ${targetsWords(t)}`,
      false,
      breaches.map((c) => breachLine(c, t)),
    );
  }
  if (routes === 0) return item(key, `targets: ${where} has no readings past its warm-up over ${window}`, false);
  const ran = to - from;
  if (ran < soakMs) {
    return item(key, `targets: ${where} has run ${span(ran)} of the policy's soak ${span(soakMs)} within ${targetsWords(t)}: ${span(soakMs - ran)} to go`, false);
  }
  return item(key, `targets: ${where} ran ${span(ran)}, ${window}: ${routes} route${routes === 1 ? "" : "s"} past the warm-up within the register's ${targetsWords(t)}`, true);
}

async function watchItem(q: TargetsInput, signed: TargetsReading, world: TargetsGateWorld): Promise<EvidenceItem> {
  const key = "targets:watch";
  const watchMs = q.schedule?.watchMs ?? null;
  if (!watchMs) return item(key, "targets: the accepted Ops policy names no watch: to read the place over", false);
  if (!q.prior?.finishedAt) return item(key, `targets: no watch open: ${q.target.name} has had no delivery`, true);
  if (!signed.ok) return item(key, `targets: nothing signed to hold the watch to: ${signed.why}`, false);
  const place = isThisBoard(q.product, q.target.name) ? { commit: await boardCommitOf(q, q.prior.version) } : null;
  const w = await watchReading(q.product.id, q.target.name, q.prior, watchMs, signed.targets, q.at, world, place);
  return item(key, w.label, w.met, w.detail);
}

export interface WatchedInput {
  product: Product;
  chain: Pick<DeliveryChain, "repo">;
  /** The step before, or null on a first step. */
  before: string | null;
  /** Its target, which says whether it is this board and where its code is pinned. */
  beforeTarget: DeliveryTarget | undefined;
  /** The step before's deliveries, newest first. */
  deliveries: Delivery[];
  version: string;
  schedule: OpsSchedule | null;
  git: string;
  at: Date;
}

/**
 * The `watched` gate (AFK-5511): ordered places, each taking a version only
 * once the one before has been watched with it. The step before's watch
 * after its delivery of this version is read as the after-half reads a
 * place (`watchReading`): it must have run the whole of the Ops policy's
 * `watch:` within the register's targets. A breach holds, as does a later
 * delivery there that cut the watch short, a missing policy number, nothing
 * signed and no readings.
 */
export async function watchedEvidence(q: WatchedInput, world: Pick<TargetsGateWorld, "placeReadings" | "routeReadingsBetween" | "qualityTargets"> = platformTargetsWorld): Promise<EvidenceItem> {
  const key = "watched";
  if (!q.before) return item(key, "watched: the first step has no step before to have been watched", false);
  const watchMs = q.schedule?.watchMs ?? null;
  if (!watchMs) return item(key, "watched: the accepted Ops policy names no watch: to read the step before over", false);
  const i = q.deliveries.findIndex((d) => d.state === "delivered" && d.version === q.version && d.finishedAt);
  if (i < 0) return item(key, `watched: it hasn't reached ${q.before}, so it has had no watch there`, false);
  const passed = q.deliveries[i];
  const since = Date.parse(passed.finishedAt!);
  // A later delivery there inside the window ran something else in this version's watch.
  const cut = q.deliveries.slice(0, i).find((d) => d.state === "delivered" && d.finishedAt && Date.parse(d.finishedAt) < since + watchMs);
  if (cut) return item(key, `watched: ${q.before} took ${short(cut.version)} ${span(Date.parse(cut.finishedAt!) - since)} into the watch after ${short(q.version)}, so that watch was cut short`, false);
  const signed = await world.qualityTargets(q.product.id);
  if (!signed.ok) return item(key, `watched: nothing signed to hold the watch to: ${signed.why}`, false);
  const board = q.beforeTarget && isThisBoard(q.product, q.before) ? { commit: await boardCommitOf({ product: q.product, chain: q.chain, target: q.beforeTarget, git: q.git }, q.version) } : null;
  const w = await watchReading(q.product.id, q.before, passed, watchMs, signed.targets, q.at, world, board);
  return item(key, w.label.replace(/^targets: /, "watched: ").replace(/; roll back first$/, ""), w.met, w.detail);
}

/**
 * Where a watch on this board reads (AFK-3573): the afk commit the delivered
 * version runs, whose installs' route readings are the place's own. Its
 * commit unread, the watch has nothing to read and holds.
 */
export interface BoardPlace {
  commit: string | null;
}

/** This board's readings of one afk commit's installs over a window: each hour's row from the hour the window starts in. */
async function boardReadings(commit: string, fromMs: number, toMs: number, world: Pick<TargetsGateWorld, "routeReadingsBetween">): Promise<RouteReading[]> {
  const from = new Date(Math.floor(fromMs / HOUR) * HOUR).toISOString();
  return (await world.routeReadingsBetween(from, new Date(toMs).toISOString())).filter((r) => {
    const c = installCommit(r.version);
    return !!c && (commit.startsWith(c) || c.startsWith(commit));
  });
}

/**
 * A place in its watch after a delivery, read against the register: what
 * the gate's after-half says, and what the ops wake sweep wakes on (a
 * `breaches` that isn't empty).
 */
export async function watchReading(
  productId: string,
  target: string,
  prior: Pick<Delivery, "version" | "finishedAt">,
  watchMs: number,
  t: QualityTargets,
  at: Date,
  world: Pick<TargetsGateWorld, "placeReadings" | "routeReadingsBetween"> = platformTargetsWorld,
  /** Where the place is this board itself: the afk commit whose installs it reads, rather than probes. */
  board: BoardPlace | null = null,
): Promise<{ label: string; met: boolean; detail?: string[]; breaches: RouteCondition[] }> {
  const since = Date.parse(prior.finishedAt!);
  const end = Math.min(at.getTime(), since + watchMs);
  const after = `the watch after ${short(prior.version)}`;
  if (board && !board.commit) return { label: `targets: ${short(prior.version)} names no afk commit this board runs, so ${after} on this board can't be read`, met: false, breaches: [] };
  const kept = board?.commit
    ? await boardReadings(board.commit, since, end, world)
    : await world.placeReadings(productId, target, new Date(since).toISOString(), new Date(end).toISOString());
  if (!kept) return { label: `targets: no readings of ${target} are kept on this board, so ${after} can't be read`, met: false, breaches: [] };
  const { breaches, routes } = judgeReadings(kept, t);
  if (breaches.length) {
    return {
      label: `targets: ${target} crossed the register's targets in ${after}: ${breaches.length} route${breaches.length === 1 ? "" : "s"} over ${targetsWords(t)}; roll back first`,
      met: false,
      detail: breaches.map((c) => breachLine(c, t)),
      breaches,
    };
  }
  const watched = at.getTime() - since;
  if (watched < watchMs) {
    return { label: `targets: ${target} has stayed within ${targetsWords(t)} for ${span(watched)} of ${after}'s ${span(watchMs)}: ${span(watchMs - watched)} to go`, met: false, breaches };
  }
  if (routes === 0) return { label: `targets: ${target} has no readings past its warm-up in ${after}`, met: false, breaches };
  return { label: `targets: ${target} stayed within the register's ${targetsWords(t)} for ${after}: ${routes} route${routes === 1 ? "" : "s"} read`, met: true, breaches };
}

export interface BreachWorld extends Pick<TargetsGateWorld, "placeReadings" | "routeReadingsBetween" | "qualityTargets"> {
  listDeliveryChains: (productId: string) => Promise<DeliveryChain[]>;
  listDeliveryTargets: (productId: string) => Promise<DeliveryTarget[]>;
  listDeliveries: (productId: string, q: { target: string; limit: number }) => Promise<Delivery[]>;
  opsWokenFor: (productId: string, kind: "targets", subject: string) => Promise<boolean>;
}

/**
 * The deliveries in their watch whose place crossed the register's targets
 * and that no wake has gone out for yet: what the ops wake sweep wakes the
 * ops manager for, once per delivery, ahead of everything else it wakes for.
 * Only steps that read the after-half (`targets` without `watch: false`); the
 * board itself is read from its own route readings, as its gate reads it.
 */
export async function targetsBreachesDue(product: Pick<Product, "id" | "slug">, watchMs: number | null, now: Date, world: BreachWorld): Promise<string[]> {
  return (await targetsBreachesRead(product, watchMs, now, world)).map((b) => b.id);
}

/** A delivery whose place crossed the register's targets in its watch, with what the watch read: what afk's rollback says why by (AFK-5511). */
export interface TargetsBreach {
  /** The breached delivery. */
  id: string;
  target: string;
  label: string;
  detail: string[];
}

/** `targetsBreachesDue`, each breach with the watch's line and its crossings. */
export async function targetsBreachesRead(product: Pick<Product, "id" | "slug">, watchMs: number | null, now: Date, world: BreachWorld): Promise<TargetsBreach[]> {
  if (!watchMs) return [];
  const steps = (await world.listDeliveryChains(product.id)).flatMap((chain) =>
    chain.spec.steps.filter((s) => s.gates.some((g) => g.gate === "targets" && g.watch !== false)).map((s) => ({ ...s, chain })),
  );
  if (steps.length === 0) return [];
  const signed = await world.qualityTargets(product.id);
  if (!signed.ok) return [];
  const targets = steps.some((s) => isThisBoard(product, s.target)) ? await world.listDeliveryTargets(product.id) : [];
  const due: TargetsBreach[] = [];
  for (const step of steps) {
    const last = (await world.listDeliveries(product.id, { target: step.target, limit: 10 })).find((d) => d.state === "delivered" && d.finishedAt);
    if (!last || now.getTime() - Date.parse(last.finishedAt!) >= watchMs) continue;
    if (await world.opsWokenFor(product.id, "targets", last.id)) continue;
    const target = isThisBoard(product, step.target) ? targets.find((t) => t.name === step.target) : undefined;
    const board = target ? { commit: await boardCommitOf({ product, chain: step.chain, target, git: bareRepoPath(product.slug, step.chain.repo) }, last.version) } : null;
    const w = await watchReading(product.id, step.target, last, watchMs, signed.targets, now, world, board);
    if (w.breaches.length) due.push({ id: last.id, target: step.target, label: w.label, detail: w.detail ?? [] });
  }
  return due;
}
