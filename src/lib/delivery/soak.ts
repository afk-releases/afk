import type { EvidenceItem } from "../domain/declared-tools";
import type { DeliveryTarget } from "../domain/releases";
import type { Product } from "../domain/products";
import type { RouteReading } from "../domain/delivery-chains";
import type { MaintenanceWindow, SoakLine } from "../ops-schedule-types";
import type { QualityTargets, TargetsReading } from "../quality-targets";
import { judged, MIN_FOR_TARGET, percentile, type RouteCondition } from "../route-judge";
import type { PlaceProbeRow } from "../store/place-readings";
import type { Resoak } from "../store/resoaks";
import type { SoakBuildReport, SoakEndReport, SoakEvent, SoakSetupReport } from "../store/soak-events";
import { breachLine, judgeReadings, targetsWords } from "./targets-gate";
import { floorAside, outsideWindows, readingsAside, windowOver, type AsideSpell, type SetAside } from "./soak-windows";
import type { Round } from "./rounds";
import { span } from "./span";
import { endedInDelivery, endWords, inDeliveryWords } from "./soak-ends";
import { utcWords } from "../moment-words";

/**
 * The soak, counted in events (AFK-5515, part 5 of AFK-5244's plan; settled
 * with AFK-5244 on 9 Nov 2026). Where the Ops policy names a `soak:` line for
 * the target a candidate soaks on (`soak: stg 2h, rounds 3, load 500,
 * restarts 2 with restart-stg`), the step after it reads that line in place
 * of the default soak's time alone, as one evidence line each:
 *
 * - `soak`: the floor, how long the candidate has run there since its
 *   delivery finished;
 * - `soak:rounds`: journey rounds that passed there (AFK-5510), where named;
 * - `soak:load`: the load the product's own load command reported over its
 *   runs (`.afk/load.yaml`), where named;
 * - `soak:restarts`: restarts afk made the place carry with the tool named,
 *   each counted once the place answered again, where named;
 * - `soak:targets`, `soak:probes`, `soak:memory`, `soak:crashes` and
 *   `soak:stalls`: the readings, always read, and a missing one holds;
 *   memory against the candidate's own warm run ({@link memoryItem}). One
 *   that can no longer be met, memory rising past its window or any crash
 *   or stall counted, frees staging for a newer build (`stagingHold`, AFK-12789);
 * - `soak:proof`: the place's own release proof of the candidate, where a
 *   load run reported one (AFK-5519, {@link proofItem}). A failed one also
 *   frees staging for a newer build (`stagingHold`, AFK-10322).
 * - `soak:build`: the place's own build of the candidate's release in its
 *   cell, under the cell agent the candidate brought, where the line names
 *   `build` (AFK-12618, {@link buildItem}), its peak held against the build
 *   of the version the step after runs (AFK-12718).
 * - `soak:setup`: the place's own run of afk's setup as a check pod in its
 *   cell, under the cell agent the candidate brought, through the kept copy
 *   linked from its image, where the line names `setup` (AFK-14021,
 *   {@link setupItem}).
 *
 * A soak whose readings crossed the register's targets is soaked again
 * (AFK-12235), as often as the line's `again` allows, once where it doesn't
 * say: once the spell's hour has ended, afk's hub records a re-soak, and the
 * floor, `soak:targets` and `soak:probes` read the place again from its
 * start, while rounds, load and restarts already met stay met. A crossing
 * past the allowance frees staging (`stagingHold`, AFK-11798). One function
 * decides the soak's start, window and guards for these lines, staging's
 * hold and the re-soak's record alike ({@link soakTargetsVerdict}).
 *
 * A line may declare the place's maintenance windows (`maintenance Sun 12:00
 * 4h`, AFK-12236): a reading kept in an hour a window overlaps counts for
 * nothing in `soak:targets` and the free and re-soak judgements, and the floor
 * counts only time outside the windows, each line saying what it set aside
 * (`soak-windows.ts`). A crash or stall a load run read over a stretch a
 * window overlaps counts for nothing in `soak:crashes` and `soak:stalls`
 * either (AFK-13289, {@link readingLines}), nor does a lost lease that ended
 * before the candidate's delivery finished, as a roll of the place's afk-pg
 * that the delivery started ends inside it (AFK-13985).
 *
 * A line still counting ends "to go", which Releases marks under way. What
 * a count can't reach there (a place that isn't on staging runs no round or
 * load) holds, saying why. Every line may be overridden for one version, as
 * any gate's.
 */

export interface SoakWorld {
  /** The candidate's journey rounds on the place, and how many complete journeys they judge; null where its build can't be read yet. */
  rounds: (product: Product, place: DeliveryTarget, version: string) => Promise<{ journeys: number; rounds: Round[] } | null>;
  /** Its soak events there, oldest first. */
  events: (productId: string, place: string, version: string) => Promise<SoakEvent[]>;
  /** Why the version runs no load command, or null where it declares one. */
  loadMissing: (product: Product, place: DeliveryTarget, version: string) => Promise<string | null>;
  /** Why afk can't call the restart tool on the place, or null where it can. */
  restartRefusal: (productId: string, place: string, tool: string) => Promise<string | null>;
  placeReadings: (productId: string, target: string, fromIso: string, toIso: string) => Promise<RouteReading[] | null>;
  qualityTargets: (productId: string) => Promise<TargetsReading>;
  probes: (productId: string) => Promise<PlaceProbeRow[]>;
  /** The times afk soaked the candidate on the place again, oldest first (AFK-12235). */
  resoaks: (productId: string, place: string, version: string) => Promise<Resoak[]>;
  /** The memory limit, in bytes, that the agent in the cell the release train builds in said within 30 minutes (AFK-12618): what a staging build's agent is held to; null where none did. */
  trainAgentLimit: (product: Product) => Promise<number | null>;
  /** A version's events on the place, matched by its commit whole or abbreviated, oldest first: the build of the version the step after runs (AFK-12718). */
  eventsOfCommit: (productId: string, place: string, commit: string) => Promise<SoakEvent[]>;
}

export interface SoakInput {
  product: Product;
  line: SoakLine;
  /** The place the candidate soaks on: the step before's target. */
  place: DeliveryTarget;
  version: string;
  /** When the candidate's delivery to the place finished; null where it hasn't reached it. */
  since: Date | null;
  /** The URLs the Ops policy's `probe:` lines name for the place. */
  probeUrls: string[];
  at: Date;
  /** The step's own target and the version its newest finished delivery put there, a rollback included; version null where it has had none (AFK-12718). */
  running?: { target: string; version: string | null };
}

/** How far a soak's memory may rise over its warm run's, as a share: past it, memory isn't steady. */
export const MEMORY_RISE = 0.25;
/**
 * Which load run after the candidate's delivery, or after its last carried
 * restart, reads a warm server: the first reads a cold one, and on stg-hub
 * the second read 40 to 140 MiB above it, with small steps after (AFK-9106).
 */
const WARM_RUN = 2;
/** How long after a restart tool's call ends the place may take to answer, for the restart to count. */
export const RESTART_ANSWER_MS = 10 * 60_000;

const item = (key: string, label: string, met: boolean, detail?: string[]): EvidenceItem => ({ key, label, met, overridable: true, ...(detail?.length ? { detail } : {}) });
const when = (iso: string) => utcWords(iso);

/** Each stretch a maintenance window set aside, as a detail line under the line that set it aside (AFK-12236). */
function asideLines(aside: SetAside): string[] {
  return aside.spells.map((s) => {
    return `set aside: ${utcWords(s.start)} to ${utcWords(s.end)}, in its maintenance window ${s.window}`;
  });
}

/**
 * The floor: how long the candidate has run on the place since it arrived,
 * or since afk soaked it again (AFK-12235), not counting time in the
 * place's maintenance windows (AFK-12236). Before a re-soak's start, which
 * can be the next hour boundary, it has soaked nothing, so it never says
 * more to go than its floor.
 */
function floorItem(where: string, floorMs: number, verdict: SoakTargetsVerdict | null, at: Date): EvidenceItem {
  if (!verdict) return item("soak", `soak: it hasn't reached ${where}, so it hasn't soaked there`, false);
  const aside = verdict.aside.floor;
  const soaked = Math.max(0, at.getTime() - verdict.from.getTime() - aside.ms);
  const met = soaked >= floorMs;
  const togo = met ? "" : `: ${span(floorMs - soaked)} to go`;
  const notCounting = aside.ms > 0 ? `, not counting ${span(aside.ms)} in its maintenance window` : "";
  const detail = asideLines(aside);
  if (!verdict.resoak) return item("soak", `soaked ${span(soaked)} on ${where} of its floor ${span(floorMs)}${notCounting}${togo}`, met, detail);
  return item("soak", `soaked again on ${where} ${span(soaked)} of its floor ${span(floorMs)}, from ${when(verdict.resoak.startedAt)}, after a spell crossed its targets${notCounting}${togo}`, met, detail);
}

/** How a load run that counts nothing ended, as its line says it: a loss is the line's or afk's own, never the candidate's (AFK-12657). */
const ENDED_WORDS: Record<"failed" | "lost", string> = { failed: "failed, counting nothing", lost: "lost, not the candidate's, counting nothing" };
/** A row's words, its first line, cut for a line's detail. */
const firstLine = (text: string) => text.split("\n")[0].slice(0, 200);

/** A passed run's note, where the line lost its earlier pods (AFK-12657). */
const noteOf = (e: SoakEvent) => (e.error ? `; ${firstLine(e.error)}` : "");

/** The heap, external and native memory a run said (AFK-13490), each where it said it. */
const heldSaid = (e: SoakEvent): string[] =>
  (
    [
      ["heap", e.heapMib],
      ["external", e.externalMib],
      ["native", e.nativeMib],
    ] as const
  )
    .filter(([, n]) => typeof n === "number")
    .map(([word, n]) => `${word} ${n} MiB`);

/** One load run, as a soak line's detail says it. */
export function loadRunLine(e: SoakEvent): string {
  if (e.state === "running") return `after round ${e.round}: running since ${when(e.startedAt)}`;
  if (e.state !== "passed") return `after round ${e.round}: ${ENDED_WORDS[e.state]}: ${firstLine(e.error ?? "no reason recorded")}`;
  const said = [
    `load ${e.load ?? "not said"}`,
    `memory ${e.memoryMib === null ? "not said" : `${e.memoryMib} MiB`}`,
    ...heldSaid(e),
    `crashes ${e.crashes ?? "not said"}`,
    `stalls ${e.stalls ?? "not said"}`,
  ];
  // A run the line lost first says so, as its note (AFK-12657).
  return `after round ${e.round}: ${said.join(", ")}${noteOf(e)}`;
}

/** The soak's lines for a version on the place its line names. */
export async function soakEvidence(q: SoakInput, world: SoakWorld): Promise<EvidenceItem[]> {
  const { product, line, place, version, since, at } = q;
  const where = place.name;
  const staging = place.spec.place?.rung === "staging";
  const out: EvidenceItem[] = [];
  // Where the soak counts from, and what its readings come to, decided once for every line (AFK-12235).
  const verdict = since ? await soakTargetsVerdict({ productId: product.id, place: where, version, since, line, at }, world) : null;

  out.push(floorItem(where, line.floorMs, verdict, at));

  const events = since ? await world.events(product.id, where, version) : [];
  const loads = events.filter((e) => e.kind === "load");
  const passedLoads = loads.filter((e) => e.state === "passed");
  const notStaging = `${where} isn't a staging place, so afk runs no round, load or restart there`;
  const notThere = `it hasn't reached ${where}`;

  if (line.rounds !== null) {
    const need = line.rounds;
    if (!staging) out.push(item("soak:rounds", `rounds: ${notStaging}`, false));
    else if (!since) out.push(item("soak:rounds", `rounds: ${notThere}, so no round has run`, false));
    else {
      const r = await world.rounds(product, place, version);
      if (!r) out.push(item("soak:rounds", `rounds: the journeys ${version.slice(0, 7)} declares can't be read yet`, false));
      else if (r.journeys === 0) out.push(item("soak:rounds", `rounds: ${version.slice(0, 7)} declares no complete journey, so no round runs on ${where}`, false));
      else {
        const refused = r.rounds.find((x) => x.state === "refused");
        const passed = r.rounds.filter((x) => x.state === "passed").length;
        if (refused) {
          const why = refused.journeys.find((j) => j.at.state === "refused")?.journey.ref;
          out.push(item("soak:rounds", `rounds: round ${refused.round} on ${where} refused it${why ? `: ${why} failed twice at a step` : ""}`, false));
        } else {
          const held = r.rounds.filter((x) => x.state === "held").length;
          const met = passed >= need;
          out.push(item("soak:rounds", `rounds: ${passed} of ${need} passed on ${where}${met ? "" : `: ${need - passed} to go`}`, met, held ? [`${held} round${held === 1 ? "" : "s"} couldn't run, which count${held === 1 ? "s" : ""} for nothing`] : undefined));
        }
      }
    }
  }

  // Why no load runs here, where none can; read once for the load line and the readings.
  const loadWhy = !staging ? notStaging : since ? await world.loadMissing(product, place, version) : null;

  if (line.load !== null) {
    const need = line.load;
    const detail = loads.map(loadRunLine);
    if (loadWhy) out.push(item("soak:load", `load: ${loadWhy}`, false));
    else if (!since) out.push(item("soak:load", `load: ${notThere}, so nothing has loaded it`, false));
    else {
      const got = passedLoads.reduce((n, e) => n + (e.load ?? 0), 0);
      const met = got >= need;
      out.push(item("soak:load", `load: ${got} of ${need} over ${passedLoads.length} run${passedLoads.length === 1 ? "" : "s"} on ${where}${met ? "" : `: ${need - got} to go`}`, met, detail));
    }
  }

  if (line.restarts !== null) {
    const { count, tool } = line.restarts;
    const carried = events.filter((e) => e.kind === "restart" && e.state === "passed").length;
    const failed = events.filter((e) => e.kind === "restart" && (e.state === "failed" || e.state === "lost"));
    const refusal = staging ? await world.restartRefusal(product.id, where, tool) : notStaging;
    const met = carried >= count;
    if (!met && refusal) out.push(item("soak:restarts", `restarts: ${refusal}`, false));
    else if (!since) out.push(item("soak:restarts", `restarts: ${notThere}, so it has carried none`, false));
    else {
      out.push(
        item(
          "soak:restarts",
          `restarts: ${carried} of ${count} carried on ${where} with ${tool}${met ? "" : `: ${count - carried} to go`}`,
          met,
          failed.map((e) => `after round ${e.round}: ${e.state === "lost" ? "lost, not the candidate's: " : ""}${firstLine(e.error ?? e.state)}`),
        ),
      );
    }
  }

  // The readings: every one read, and a missing one holds.
  if (!verdict) {
    for (const k of ["targets", "probes", "memory", "crashes", "stalls"]) out.push(item(`soak:${k}`, `${k}: ${notThere}, so nothing has been read there`, false));
    return out;
  }
  out.push(targetsItem(where, verdict));
  out.push(await probesItem(q, verdict, world));
  const restartsOwed = !!line.restarts && events.filter((e) => e.kind === "restart" && e.state === "passed").length < line.restarts.count;
  out.push(...readingLines({ events, floorMs: line.floorMs, where, loadWhy, restartsOwed, at, maintenance: line.maintenance, since }).map((l) => l.item));
  out.push(...[proofItem(passedLoads, where)].filter((p) => p !== null), ...(await buildLines(q, passedLoads, world)), ...setupLines(line, passedLoads, where));
  return out;
}

/** The `soak:setup` line, where the soak line names `setup` (AFK-14021); none otherwise. */
const setupLines = (line: SoakLine, passedLoads: SoakEvent[], where: string): EvidenceItem[] => (line.setup ? [setupItem(passedLoads, where)] : []);

/** What each pod of a setup run did with the kept copy, in words. */
const podsWords = (s: SoakSetupReport) => (s.pods.length ? ` (its pods: ${s.pods.join(", ")})` : "");

/**
 * The place's own run of afk's setup in its cell (AFK-14021), as the newest
 * load run that reported one says it. Met only where it passed: a check pod
 * rendered by the cell agent the candidate brought linked the kept copy from
 * its image and ran setup through it. A failed one holds and names setup's
 * tail, a detail line each; one under way or unrun holds, the unrun one with
 * its cause. Read only from load runs, which run only on a staging place, so
 * it holds where no load has reported one.
 */
export function setupItem(passedLoads: SoakEvent[], where: string): EvidenceItem {
  const run = passedLoads.filter((e) => e.setup).at(-1);
  const s = run?.setup;
  if (!run || !s) return item("soak:setup", `setup: no load run on ${where} has reported its run of afk's setup yet: its values name no soakSetup product, or no load has run since it started`, false);
  const read = [`after round ${run.round}: setup ${s.state}${podsWords(s)}`];
  const tail = (s.tail ?? "").split("\n").filter((l) => l.trim());
  const holds: Record<Exclude<SoakSetupReport["state"], "passed">, () => EvidenceItem> = {
    failed: () => item("soak:setup", `setup: afk's setup failed on ${where} under the candidate's cell agent${s.why ? `: ${firstLine(s.why)}` : ""}`, false, [...read, ...tail]),
    running: () => item("soak:setup", `setup: afk's setup on ${where} is under way: its end to go`, false, read),
    unrun: () => item("soak:setup", `setup: afk's setup on ${where} reached no verdict${s.cause ? ` (${s.cause})` : ""}, so nothing has proved the layout the candidate's cell agent renders; the ops manager is told why`, false, s.why ? [...read, s.why] : read),
  };
  if (s.state !== "passed") return holds[s.state]();
  return item("soak:setup", `setup: afk's setup passed on ${where} through the kept copy linked from its image, under the candidate's cell agent`, true, read);
}

/** How much of the train's agent limit a staging build's agent may peak at, as a share: past it, the build came near enough to the limit to hold (AFK-12618). */
export const BUILD_PEAK_SHARE = 0.75;
/**
 * How far, in MiB, a staging build's agent may peak above the build of the
 * version the step after runs, under the same limit, before it holds
 * (AFK-12718): fixed, never a share of the limit, since neither a fault's
 * rise nor the noise between two builds under one agent grows with it.
 * ccf4b9db6's agent rose 454 MiB over the head's 95 on a kind copy.
 */
export const BUILD_RISE_MIB = 128;

/** The build a candidate's is held against: the step's target, the candidate's version, and the version the target runs with its newest reported build there (AFK-12718). */
export interface BuildBefore {
  target: string;
  candidate: string;
  version: string | null;
  build: SoakBuildReport | null;
}

/** The build of the version the target runs, where it can be a baseline; otherwise why not, as a detail line says it where the step after was read. */
function baselineOf(b: SoakBuildReport, where: string, before: BuildBefore | undefined): { peakMib: number; version: string } | { why: string } {
  const kept = before?.build ?? null;
  const v = before?.version?.slice(0, 7);
  const its = `the build of ${v}, which ${before?.target} runs,`;
  // Each reason the kept build is no baseline, the first that applies, in order, as buildHold reads its own.
  const nots: [() => boolean, () => string][] = [
    [() => !before, () => "the step after isn't read here"],
    [() => !v, () => `${before!.target} has had no delivery`],
    [() => !kept, () => `${v}, which ${before!.target} runs, kept no build on ${where}`],
    [() => kept!.state !== "passed", () => `${its} read ${kept!.state} on ${where}`],
    [() => kept!.peakMib === null, () => `${its} said no peak`],
    [() => kept!.limitBytes !== b.limitBytes, () => `${its} had an agent limit of ${kept!.limitBytes ?? "unsaid"}${kept!.limitBytes === null ? "" : " bytes"}, not this build's ${b.limitBytes} bytes`],
  ];
  const not = nots.find(([applies]) => applies());
  return not ? { why: `no earlier peak to compare: ${not[1]()}, so three quarters of the train's limit judges it alone` } : { peakMib: kept!.peakMib!, version: v! };
}

const mib = (bytes: number) => `${Math.round(bytes / 2 ** 20)} MiB`;

/**
 * The place's own build of the candidate's release in its cell (AFK-12618),
 * as the newest load run that reported one says it. Met only where it passed
 * under the cell agent the candidate brought, at a memory limit no higher
 * than the one the agent in the train's own cell said within 30 minutes
 * (`trainLimit`, in bytes), and the agent's peak across it stayed within
 * {@link BUILD_PEAK_SHARE} of that limit: so a release build that would kill
 * the train's agent kills staging's first, or comes near enough to hold. It
 * holds where either limit or the peak is unread, where it runs, where it
 * failed, and where staging kept it from running. Read only from load runs,
 * which run only on a staging place, so it holds where no load has reported
 * one.
 */
export function buildItem(passedLoads: SoakEvent[], where: string, trainLimit: number | null, before?: BuildBefore): EvidenceItem {
  const run = passedLoads.filter((e) => e.build).at(-1);
  if (!run?.build) return item("soak:build", `build: no load run on ${where} has reported its build of the release yet: its values name no soakBuild product, or no load has run since it built`, false);
  const b = run.build;
  const read = [`after round ${run.round}: build ${b.state}${b.limitBytes === null ? "" : `, its agent's limit ${mib(b.limitBytes)}`}${b.peakMib === null ? "" : `, its peak ${b.peakMib} MiB`}`];
  const held = buildHold(b, where, trainLimit);
  if (held) return item("soak:build", `build: ${held}`, false, read);
  // Past every bar the build's own figures meet, its peak against the build of what the step after runs (AFK-12718).
  const base = baselineOf(b, where, before);
  if ("why" in base) return item("soak:build", `build: ${builtWords(b, where, trainLimit!)}`, true, before ? [...read, base.why] : read);
  const rise = b.peakMib! - base.peakMib;
  const own = before!.candidate.slice(0, 7);
  if (rise > BUILD_RISE_MIB) return item("soak:build", `build: the release built on ${where}, but its agent peaked at ${b.peakMib} MiB under ${own}, ${rise} MiB above the ${base.peakMib} MiB the build of ${base.version}, which ${before!.target} runs, peaked at there: more than the ${BUILD_RISE_MIB} MiB a build may rise`, false, read);
  return item("soak:build", `build: ${builtWords(b, where, trainLimit!)}, within ${BUILD_RISE_MIB} MiB of the ${base.peakMib} MiB the build of ${base.version}, which ${before!.target} runs, peaked at`, true, read);
}

/** A build that met every bar of its own, as its met line opens. */
const builtWords = (b: SoakBuildReport, where: string, trainLimit: number) => `the release built on ${where} under the candidate's cell agent, its limit ${mib(b.limitBytes!)} within the train's ${mib(trainLimit)}, peaking at ${b.peakMib} MiB`;

/** The `soak:build` line, where the soak line names `build`; none otherwise, and the train's agent and the step after's build unread. */
async function buildLines(q: SoakInput, passedLoads: SoakEvent[], world: SoakWorld): Promise<EvidenceItem[]> {
  if (!q.line.build) return [];
  const trainLimit = await world.trainAgentLimit(q.product);
  const running = q.running;
  if (!running) return [buildItem(passedLoads, q.place.name, trainLimit)];
  const kept = running.version ? (await world.eventsOfCommit(q.product.id, q.place.name, running.version)).filter((e) => e.kind === "load" && e.state === "passed" && e.build).at(-1)?.build ?? null : null;
  return [buildItem(passedLoads, q.place.name, trainLimit, { target: running.target, candidate: q.version, version: running.version, build: kept })];
}

/**
 * Why a reported build holds `soak:build`, the first that applies, in order;
 * null where it is met. Each test runs only once those before it have
 * passed over, so it reads its figures as said.
 */
function buildHold(b: SoakBuildReport, where: string, trainLimit: number | null): string | null {
  const line = () => Math.floor((BUILD_PEAK_SHARE * trainLimit!) / 2 ** 20);
  const holds: [() => boolean, () => string][] = [
    [() => b.state === "failed", () => `the release build on ${where} failed, or its cell's agent restarted across it`],
    [() => b.state === "running", () => `the release build on ${where} is under way: its end to go`],
    [() => b.state === "unrun", () => `the release build on ${where} reached no verdict, so nothing has proved the candidate's cell agent; the ops manager is told why`],
    [() => b.limitBytes === null, () => `the release built on ${where}, but its agent's memory limit at the build's start and end is unsaid, so it isn't held to the train's`],
    [() => trainLimit === null, () => `the release built on ${where} under a ${mib(b.limitBytes!)} agent, but the agent in the cell the release train builds in hasn't said its limit to this hub in the last 30 minutes, so it can't be held to it`],
    [() => b.limitBytes! > trainLimit!, () => `the release built on ${where} under a ${mib(b.limitBytes!)} agent, more than the ${mib(trainLimit!)} the train's cell gives its agent, so it proves nothing at that limit`],
    [() => b.peakMib === null, () => `the release built on ${where}, but its agent's peak across it is unsaid, so how near it came to the limit isn't known`],
    [() => b.peakMib! > line(), () => `the release built on ${where}, but its agent peaked at ${b.peakMib} MiB, past three quarters of the ${mib(trainLimit!)} the train's cell gives its agent (${line()} MiB)`],
  ];
  return holds.find(([applies]) => applies())?.[1]() ?? null;
}

/** The newest load run that reported a proof of the candidate, where one has: what its soak's proof line, and staging's hold, read (AFK-5519, AFK-10322). */
export function newestProofRun(passedLoads: readonly SoakEvent[]): SoakEvent | null {
  return passedLoads.filter((e) => e.proof).at(-1) ?? null;
}

/** Why a proof couldn't run, as its line says it (AFK-10322). */
const CAUSE_WORDS: Record<NonNullable<NonNullable<SoakEvent["proof"]>["cause"]>, string> = {
  spent: "the day's release proofs were spent, so it is tried again once the next UTC day begins",
  cap: "the proof's key reached its spend limit, which only a person raises",
};

/**
 * The place's own release proof of the candidate (AFK-5519), as the newest
 * load run that reported one read it: a real session run end to end there.
 * It holds until it passes, as every soak line does; one that couldn't run
 * (a day's proofs spent, a start refused, the key's cap) holds too, saying
 * so, since nothing has proved the candidate, and saying why where it was
 * the day's count or the key's cap (AFK-10322). Null where no run reported
 * a proof: a place that runs none has no line.
 */
export function proofItem(passedLoads: SoakEvent[], where: string): EvidenceItem | null {
  const run = newestProofRun(passedLoads);
  if (!run?.proof) return null;
  const on = run.proof.todo ? ` (${run.proof.todo})` : "";
  const read = [`read by the load run after round ${run.round}`];
  switch (run.proof.state) {
    case "passed":
      return item("soak:proof", `proof: a real session passed on ${where}${on}`, true, read);
    case "failed":
      return item("soak:proof", `proof: a real session failed on ${where}${on}`, false, read);
    case "running":
      return item("soak:proof", `proof: a real session is running on ${where}${on}: its end to go`, false, read);
    default: {
      const cause = run.proof.cause ? CAUSE_WORDS[run.proof.cause] : null;
      return item("soak:proof", `proof: a real session couldn't run on ${where}${on}${cause ? `: ${cause}` : ", so nothing has proved it"}`, false, read);
    }
  }
}

/**
 * Memory, judged against the candidate's own warm-up (AFK-9106): from the
 * warm run after its delivery or its last carried restart, over a window as
 * long as the soak's floor, the newest run in it against the warm one. The
 * window ends, so a slow creep every release shows past the floor holds
 * nothing, and a rise inside it holds the line for good, which frees staging
 * once the window has ended (`readingLines`, AFK-12789).
 * Where both runs reported the place's live heap and V8's `external`
 * (AFK-13490), those are judged in the working set's place, and either
 * rising reads rising ({@link heldFigures}); its native memory and working
 * set are shown beside them, unjudged.
 */
export function memoryItem(runs: SoakEvent[], events: SoakEvent[], floorMs: number, where: string): EvidenceItem {
  return memoryRead(runs, events, floorMs, where).item;
}

/** Memory's line, and where its window starts: the warm run's start, or null while it warms up. */
function memoryRead(runs: SoakEvent[], events: SoakEvent[], floorMs: number, where: string): { item: EvidenceItem; from: number | null } {
  const restart = events.filter((e) => e.kind === "restart" && e.state === "passed").sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt)).at(-1);
  const after = restart ? runs.filter((e) => Date.parse(e.startedAt) > Date.parse(restart.startedAt)) : runs;
  if (after.length < WARM_RUN) {
    const need = WARM_RUN - after.length;
    return { item: item("soak:memory", `memory: warming up on ${where}: the first run after its ${restart ? "last restart" : "delivery"} reads a cold server, ${need} run${need === 1 ? "" : "s"} to go`, false), from: null };
  }
  const warm = after[WARM_RUN - 1];
  const from = Date.parse(warm.startedAt);
  const inWindow = after.slice(WARM_RUN - 1).filter((e) => Date.parse(e.startedAt) - from <= floorMs);
  const newest = inWindow.at(-1)!;
  const base = warm.memoryMib!;
  const last = newest.memoryMib!;
  const runsWord = `over ${inWindow.length} run${inWindow.length === 1 ? "" : "s"} in the ${span(floorMs)} from its warm run`;
  const held = heldFigures(warm, newest);
  if (held) return { item: heldItem(held, { warm, newest }, runsWord, where), from };
  const steady = last <= base * (1 + MEMORY_RISE);
  const label = steady ? `memory: steady on ${where}, ${base} MiB to ${last} MiB ${runsWord}` : `memory: rising on ${where}, ${base} MiB to ${last} MiB ${runsWord}, more than ${MEMORY_RISE * 100}% over the warm run's`;
  return { item: item("soak:memory", label, steady), from };
}

/** Memory's line on what the place holds (AFK-13490): either held figure risen reads rising, and native and the working set are shown beside them. */
function heldItem(held: HeldFigure[], { warm, newest }: { warm: SoakEvent; newest: SoakEvent }, runsWord: string, where: string): EvidenceItem {
  const rising = held.filter(risen);
  const words = (fs: HeldFigure[]) => fs.map((f) => `${f.word} ${f.base} MiB to ${f.last} MiB`).join(" and ");
  const native = typeof warm.nativeMib === "number" && typeof newest.nativeMib === "number" ? [`native ${warm.nativeMib} MiB to ${newest.nativeMib} MiB`] : [];
  const shown = [...native, `working set ${warm.memoryMib} MiB to ${newest.memoryMib} MiB`].join(" and ");
  if (rising.length === 0) return item("soak:memory", `memory: steady on ${where}, ${words(held)} ${runsWord}, ${shown}`, true);
  const past = rising.some((f) => f.word === "external") ? ` and by more than ${EXTERNAL_RISE_MIB} MiB` : "";
  return item("soak:memory", `memory: rising on ${where}, ${words(rising)} ${runsWord}, more than ${MEMORY_RISE * 100}% over the warm run's${past}; ${shown}`, false);
}

/** A figure of what the place holds and can't give back, at the warm run and the newest. */
interface HeldFigure {
  word: "heap" | "external";
  base: number;
  last: number;
}

/**
 * How far past the warm run's `external` must also rise, in MiB, to read
 * rising (AFK-13490): it reads about 10 MiB on a server at rest, so a few
 * Buffers alive at one run and not the other would pass 25% alone.
 */
export const EXTERNAL_RISE_MIB = 32;

/** Whether a figure rose past the line: 25% over the warm run's, and for `external` past {@link EXTERNAL_RISE_MIB} as well. */
const risen = (f: HeldFigure) => f.last > f.base * (1 + MEMORY_RISE) && (f.word !== "external" || f.last - f.base > EXTERNAL_RISE_MIB);

/**
 * What the place holds and can't give back (AFK-13490), where the warm run
 * and the newest both reported it: its live heap and V8's `external`, each
 * judged in place of the working set, which counts the garbage and young
 * generation V8 fills for an hour or two after a start with nothing kept.
 * Its native memory, RSS less V8's committed heap, is shown and never
 * judged, since RSS keeps the pages V8 gives back and so moves opposite to
 * the heap. Null where either run lacks either, as a place running a
 * release before AFK-13490 does, and the working set is judged as before.
 */
function heldFigures(warm: SoakEvent, newest: SoakEvent): HeldFigure[] | null {
  const pairs = [
    ["heap", warm.heapMib, newest.heapMib],
    ["external", warm.externalMib, newest.externalMib],
  ] as const;
  if (pairs.some(([, a, b]) => typeof a !== "number" || typeof b !== "number")) return null;
  return pairs.map(([word, a, b]) => ({ word, base: a as number, last: b as number }));
}

/** A reading's line, and whether its unmet verdict is final: no later run, restart or wait can meet it (AFK-12789). */
export interface ReadingLine {
  item: EvidenceItem;
  final: boolean;
}

export interface ReadingsInput {
  /** The candidate's soak events on the place, oldest first. */
  events: SoakEvent[];
  floorMs: number;
  where: string;
  /** Why no load runs on the place, where none can; null otherwise. */
  loadWhy: string | null;
  /** Whether a restart the line names is still owed: fewer carried than its count, so memory's window may yet start again. */
  restartsOwed: boolean;
  at: Date;
  /** The place's declared maintenance windows (AFK-13289): a crash or stall read over a stretch one overlaps counts for nothing. */
  maintenance?: readonly MaintenanceWindow[];
  /** When the candidate's delivery to the place finished, where the first run's stretch starts; its own start where absent. */
  since?: Date | null;
}

/**
 * The readings a load run reports, `soak:memory`, `soak:crashes` and
 * `soak:stalls`, each as its line, and whether its unmet verdict is final:
 * the one decider of the soak's lines and staging's hold (`soakFree` in
 * `staging-targets.ts`, AFK-12789). A missing report holds and is never
 * final. Memory is final once it reads rising and its window has ended: past
 * the floor from its warm run, no load started inside it still running, and
 * no restart owed, since a carried one starts the window again. Crashes and
 * stalls are counted run by run ({@link runCounts}), and any counted is final;
 * one read over a stretch a maintenance window overlaps is set aside, the
 * line saying how many (AFK-13289), and so is a crash whose end lost its
 * lease before the delivery finished (`endedInDelivery`, AFK-13985).
 */
export function readingLines(q: ReadingsInput): ReadingLine[] {
  const passedLoads = q.events.filter((e) => e.kind === "load" && e.state === "passed");
  const mem = reported(q, passedLoads, "memoryMib", "memory");
  const out: ReadingLine[] = [mem.missing ? { item: item("soak:memory", mem.missing, false), final: false } : memoryLine(q, mem.runs)];
  for (const [k, word] of [
    ["crashes", "crashes"],
    ["stalls", "stalls"],
  ] as const) {
    const r = reported(q, passedLoads, k, word);
    if (r.missing) {
      out.push({ item: item(`soak:${k}`, r.missing, false), final: false });
      continue;
    }
    const counts = runCounts(q, r.runs, k).filter((c) => c.n > 0);
    const n = counts.filter((c) => !c.aside).reduce((s, c) => s + c.n - c.inDelivery, 0);
    const setAside = counts.filter((c) => c.aside).reduce((s, c) => s + c.n, 0);
    const deliveryAside = counts.filter((c) => !c.aside).reduce((s, c) => s + c.inDelivery, 0);
    const asideWords = (setAside > 0 ? `, ${setAside} set aside for its maintenance window` : "") + (deliveryAside > 0 ? `, ${deliveryAside} set aside for ending inside its delivery` : "");
    // Each crash as the place kept it, beneath the run that first showed it (AFK-13579).
    const said = counts.flatMap((c) => [
      ...(c.aside ? [`set aside: ${c.n} after round ${c.run.round}, read over ${utcWords(c.from)} to ${utcWords(c.to)}, in its maintenance window ${c.aside.window}`] : c.n > c.inDelivery ? [`after round ${c.run.round}: ${c.n - c.inDelivery}`] : []),
      ...c.ends.map((e) => `after round ${c.run.round}, ${!c.aside && endedInDelivery(e, q.since) ? inDeliveryWords(e, q.since!) : endWords(e)}`),
    ]);
    const label = n === 0 ? `${word}: none on ${q.where} over ${r.runs.length} run${r.runs.length === 1 ? "" : "s"}${asideWords}` : `${word}: ${n} on ${q.where}${asideWords}`;
    out.push({ item: item(`soak:${k}`, label, n === 0, said), final: n > 0 });
  }
  return out;
}

/** What one passed run newly read of crashes or stalls, over the stretch from the run before's end to its own, and the window that sets it aside, where one does. */
interface RunCount {
  run: SoakEvent;
  n: number;
  /** The ends of crashes no run before it showed (AFK-13579), and how many of `n` lost their lease before the delivery finished (AFK-13985); none for stalls. */
  ends: SoakEndReport[];
  inDelivery: number;
  from: number;
  to: number;
  aside: AsideSpell | null;
}

/**
 * Each passed run's new crashes or stalls (AFK-13289): the place reports a
 * running total for the version, so a run counts its rise over the run
 * before's total, never the total again. The place counts each long stall
 * once from a row of its own (`long_stalls`, AFK-13296), so its total rises
 * at every new stall; only its 30-day prune can lower it, under a version
 * soaking that long, and a fall counts one, holding the place rather than
 * reading none. The stretch a run read over runs from the run before's end,
 * the delivery's finish for the first, to its own end; a window that
 * overlaps it sets the run's count aside, so a crash up to one stretch
 * before a window opens or after it closes is set aside too. A run with no
 * end recorded counts as read. A run reports every end of the version so
 * far, so each crash's end is the run's that first showed it.
 */
function runCounts(q: Pick<ReadingsInput, "maintenance" | "since">, runs: SoakEvent[], k: "crashes" | "stalls"): RunCount[] {
  let before = 0;
  let from: number | null = q.since ? q.since.getTime() : null;
  // The holders of the crash ends runs before showed; none kept for stalls.
  const seen = k === "crashes" ? new Set<string>() : null;
  return runs.map((run) => {
    const total = run[k] ?? 0;
    const n = total >= before ? total - before : 1;
    const { ends, inDelivery } = freshEnds(run, n, seen, q.since);
    const start = from ?? Date.parse(run.startedAt);
    const to = run.endedAt ? Date.parse(run.endedAt) : null;
    const aside = to === null ? null : windowOver(q.maintenance, new Date(start), new Date(to));
    before = total;
    from = to ?? Date.parse(run.startedAt);
    return { run, n, ends, inDelivery, from: start, to: to ?? start, aside };
  });
}

/** A run's crash ends that no run before it showed, `seen` holding those, and how many of its `n` lost their lease before the delivery finished (AFK-13985); none for stalls, which keep no `seen`. */
function freshEnds(run: SoakEvent, n: number, seen: Set<string> | null, since: Date | null | undefined): Pick<RunCount, "ends" | "inDelivery"> {
  if (!seen) return { ends: [], inDelivery: 0 };
  const ends = (run.ends ?? []).filter((e) => !seen.has(e.holder));
  for (const e of ends) seen.add(e.holder);
  return { ends, inDelivery: Math.min(n, ends.filter((e) => endedInDelivery(e, since)).length) };
}

/** The passed load runs that reported a reading, or why it is missing: no load runs there, none has reported yet, or a run printed no line for it. */
function reported(q: Pick<ReadingsInput, "loadWhy" | "where">, passedLoads: SoakEvent[], k: "memoryMib" | "crashes" | "stalls", word: string): { runs: SoakEvent[]; missing: string | null } {
  if (q.loadWhy) return { runs: [], missing: `${word}: ${q.loadWhy}, so nothing reports it` };
  if (passedLoads.length === 0) return { runs: [], missing: `${word}: no load run on ${q.where} has reported it yet` };
  const lacking = passedLoads.find((e) => e[k] === null);
  if (lacking) return { runs: [], missing: `${word}: the load run after round ${lacking.round} printed no \`afk-soak: ${word}\` line, so it is missing` };
  return { runs: passedLoads, missing: null };
}

/** Memory's line over runs that all reported it, final once it reads rising and its window has ended. */
function memoryLine(q: ReadingsInput, runs: SoakEvent[]): ReadingLine {
  const { item: memory, from } = memoryRead(runs, q.events, q.floorMs, q.where);
  if (memory.met || from === null) return { item: memory, final: false };
  const inside = (e: SoakEvent) => e.kind === "load" && e.state === "running" && Date.parse(e.startedAt) - from <= q.floorMs;
  return { item: memory, final: q.at.getTime() - from > q.floorMs && !q.events.some(inside) && !q.restartsOwed };
}

/** How many times afk soaks a crossed candidate again (AFK-12235): the line's `again`, once where it doesn't say. */
export const againAllowed = (line: Pick<SoakLine, "again">): number => line.again ?? 1;

const HOUR_MS = 3_600_000;

/** What a soak's readings come to over its window. */
export type SoakReading =
  | { kind: "unsigned"; why: string }
  | { kind: "unkept" }
  | { kind: "none"; targets: QualityTargets }
  | { kind: "within"; targets: QualityTargets; routes: number }
  | {
      kind: "crossed";
      targets: QualityTargets;
      breaches: RouteCondition[];
      /** Each crossing as a detail line says it, with the hour of its newest reading past the target where one is. */
      lines: string[];
      /** Whether the hour of the newest reading past a target has ended. */
      spellOver: boolean;
      /** Where a re-soak would start: the end of that hour, or the next hour's start where no single hour is past a target. */
      startsAt: Date;
    };

/** The soak's start, window and guards, as {@link soakTargetsVerdict} decides them. */
export interface SoakTargetsVerdict {
  /** When the soak counts from: the newest re-soak's start, else the candidate's arrival. */
  from: Date;
  /** The newest re-soak, where the soak counts from it: none once the same version was delivered to the place again after it. */
  resoak: Resoak | null;
  /** How many re-soaks the candidate has had, and how many its line allows. */
  resoaks: number;
  allowed: number;
  reading: SoakReading;
  /** What the place's maintenance windows set aside since `from` (AFK-12236): the floor their own time, the readings whole hours. */
  aside: { floor: SetAside; readings: SetAside };
  /**
   * What a crossing earns now: a re-soak while the allowance lasts, else
   * staging freed (AFK-11798); null where the readings didn't cross, or a
   * guard holds: the spell's hour hasn't ended, a probe of the place fails
   * now, or a person's override of `soak:targets` stands on the next step.
   */
  act: "again" | "free" | null;
}

export interface SoakTargetsInput {
  productId: string;
  /** The staging place the candidate soaks on. */
  place: string;
  version: string;
  /** When the candidate's delivery to the place finished. */
  since: Date;
  line: Pick<SoakLine, "again" | "maintenance">;
  at: Date;
}

export interface SoakTargetsWorld extends Pick<SoakWorld, "placeReadings" | "qualityTargets" | "probes" | "resoaks"> {
  /** Whether a Production approver's override of `soak:targets` stands on the step after the place at the version; absent, none is read. */
  overridden?: () => Promise<boolean>;
}

/**
 * The newest hour of a crossed route past its own target (AFK-12235,
 * AFK-12188's first item): for Q5 an hour holding a failed request, for Q1
 * and Q2 an hour of at least `MIN_FOR_TARGET` timed requests whose own p95
 * is over the target, so one slow probe an hour never holds a spell open.
 * Null where no single hour is past it.
 */
function pastHour(kept: RouteReading[], c: RouteCondition, t: QualityTargets): number | null {
  const target = c.quality === "Q1" || c.quality === "Q2" ? t[c.quality] : null;
  const past = judged(kept)
    .filter((r) => r.method === c.method && r.route === c.route)
    .filter((r) => (c.quality === "Q5" ? r.errors > 0 : target !== null && r.timed >= MIN_FOR_TARGET && (percentile(r.histogram, 0.95) ?? 0) > target))
    .map((r) => Date.parse(r.hour));
  return past.length ? Math.max(...past) : null;
}

/** What the place's readings from `from` come to against the signed register. */
async function soakReading(q: SoakTargetsInput, from: Date, world: SoakTargetsWorld): Promise<SoakReading> {
  const signed = await world.qualityTargets(q.productId);
  if (!signed.ok) return { kind: "unsigned", why: signed.why };
  const all = await world.placeReadings(q.productId, q.place, from.toISOString(), q.at.toISOString());
  if (!all) return { kind: "unkept" };
  const kept = outsideWindows(all, q.line.maintenance);
  const t = signed.targets;
  const { breaches, routes } = judgeReadings(kept, t);
  if (!breaches.length) return routes === 0 ? { kind: "none", targets: t } : { kind: "within", targets: t, routes };
  const hours = breaches.map((c) => pastHour(kept, c, t));
  const lines = breaches.map((c, i) => `${breachLine(c, t)}${hours[i] === null ? "" : `, the newest in the hour from ${when(new Date(hours[i]!).toISOString())}`}`);
  const newest = Math.max(...hours.map((h) => h ?? -Infinity));
  const spellOver = !Number.isFinite(newest) || q.at.getTime() >= newest + HOUR_MS;
  const startsAt = new Date(Number.isFinite(newest) ? newest + HOUR_MS : Math.floor(q.at.getTime() / HOUR_MS) * HOUR_MS + HOUR_MS);
  return { kind: "crossed", targets: t, breaches, lines, spellOver, startsAt };
}

/**
 * The one decider of a soak's start, window and guards (AFK-12235, and
 * AFK-12188's second item), read by the soak's lines (`soakEvidence`),
 * staging's hold (`soakFree` in `staging-targets.ts`) and the staging tick
 * that records a re-soak. The soak counts from the candidate's arrival, or
 * from its newest re-soak's start, and its readings are judged over that
 * window. A crossing earns a re-soak while the line's allowance lasts, and
 * frees staging once it is spent, each only once the hour of its newest
 * reading past a target has ended, no probe of the place fails now, and no
 * override of `soak:targets` stands on the next step: the place's readings
 * are kept by the hour, every version's rows together, so a soak started
 * inside that hour would carry the spell into its own window. Readings
 * kept in an hour one of the place's maintenance windows overlaps count for
 * nothing in any of it (AFK-12236). A version delivered to the place again
 * after its re-soak counts from that delivery, its re-soaks still spent.
 */
export async function soakTargetsVerdict(q: SoakTargetsInput, world: SoakTargetsWorld): Promise<SoakTargetsVerdict> {
  const all = await world.resoaks(q.productId, q.place, q.version);
  const newest = all.at(-1);
  const resoak = newest && Date.parse(newest.startedAt) > q.since.getTime() ? newest : null;
  const from = resoak ? new Date(resoak.startedAt) : q.since;
  const allowed = againAllowed(q.line);
  const reading = await soakReading(q, from, world);
  const act = reading.kind === "crossed" && reading.spellOver && (await guardsClear(q, world)) ? (all.length < allowed ? "again" : "free") : null;
  const aside = { floor: floorAside(q.line.maintenance, from, q.at), readings: readingsAside(q.line.maintenance, from, q.at) };
  return { from, resoak, resoaks: all.length, allowed, reading, aside, act };
}

/** Whether a crossing's guards past its spell are clear: no probe of the place fails now, and no override of `soak:targets` stands on the next step. */
async function guardsClear(q: SoakTargetsInput, world: SoakTargetsWorld): Promise<boolean> {
  const failing = (await world.probes(q.productId)).some((p) => p.target === q.place && p.failures > 0);
  return !failing && !(await world.overridden?.());
}

/** The spell a re-soak followed, as a detail line under each targets line after it. */
const spellLines = (resoak: Resoak | null): string[] => (resoak ? resoak.why.split("\n").map((l) => `soaked again after: ${l}`) : []);

/** The hours of readings the place's maintenance windows set aside, as a line says them before its tail (AFK-12236); empty where none were. */
const asideWords = (v: SoakTargetsVerdict): string => (v.aside.readings.ms > 0 ? `, ${span(v.aside.readings.ms)} set aside for its maintenance window` : "");

/** Where the place's maintenance windows set readings aside, that the soak has none outside them (AFK-12236). */
const outsideWords = (v: SoakTargetsVerdict): string => (v.aside.readings.ms > 0 ? " outside its maintenance window" : "");

/** The place's readings over the soak's window, against the register's targets, those in a maintenance window set aside. */
function targetsItem(where: string, v: SoakTargetsVerdict): EvidenceItem {
  const r = v.reading;
  const since = v.resoak ? `since afk soaked it again from ${when(v.resoak.startedAt)}` : "in the soak";
  const detail = [...spellLines(v.resoak), ...asideLines(v.aside.readings)];
  switch (r.kind) {
    case "unsigned":
      return item("soak:targets", `targets: nothing signed to hold the soak to: ${r.why}`, false);
    case "unkept":
      return item("soak:targets", `targets: no readings of ${where} are kept on this board, so its soak can't be read`, false);
    case "none":
      return item("soak:targets", `targets: ${where} has no readings past its warm-up${outsideWords(v)} ${since} yet`, false, detail);
    case "within": {
      const n = `${r.routes} route${r.routes === 1 ? "" : "s"} read`;
      return item("soak:targets", `targets: ${where} within the register's ${targetsWords(r.targets)} ${since}: ${n}${asideWords(v)}`, true, detail);
    }
    case "crossed":
      return crossedItem(where, v, r);
  }
}

/** A crossing of the register's targets: soaked again next while the allowance lasts, crossed again after a re-soak, or today's line where the line allows none. */
function crossedItem(where: string, v: SoakTargetsVerdict, r: Extract<SoakReading, { kind: "crossed" }>): EvidenceItem {
  const over = `${r.breaches.length} route${r.breaches.length === 1 ? "" : "s"} over ${targetsWords(r.targets)}${asideWords(v)}`;
  const aside = asideLines(v.aside.readings);
  if (v.resoak) return item("soak:targets", `targets: ${where} crossed the register's targets again after afk soaked it again from ${when(v.resoak.startedAt)}: ${over}`, false, [...spellLines(v.resoak), ...r.lines, ...aside]);
  const crossed = `targets: ${where} crossed the register's targets in the soak: ${over}`;
  if (v.resoaks < v.allowed) return item("soak:targets", `${crossed}; afk soaks it again once the hour of the spell has ended and no probe fails`, false, [...r.lines, ...aside]);
  return item("soak:targets", crossed, false, [...r.breaches.map((c) => breachLine(c, r.targets)), ...aside]);
}

/** The place's probes: each the Ops policy names has answered since the soak's start, and none is failing now. */
async function probesItem(q: SoakInput, v: SoakTargetsVerdict, world: SoakWorld): Promise<EvidenceItem> {
  const where = q.place.name;
  if (q.probeUrls.length === 0) return item("soak:probes", `probes: the Ops policy names no \`probe: ${where} …\` line, so its probes can't be read`, false);
  const rows = (await world.probes(q.product.id)).filter((p) => p.target === where && q.probeUrls.includes(p.url));
  const failing = rows.filter((p) => p.failures > 0);
  if (failing.length) {
    return item("soak:probes", `probes: ${failing.length} of ${q.probeUrls.length} failing on ${where}`, false, failing.map((p) => `${p.url}: ${p.status}, failing since ${when(p.failingSince ?? p.at)}`));
  }
  const fresh = rows.filter((p) => Date.parse(p.at) >= v.from.getTime());
  const unread = q.probeUrls.filter((u) => !fresh.some((p) => p.url === u));
  if (unread.length) {
    const since = v.resoak ? `afk soaked it again from ${when(v.resoak.startedAt)}` : "it arrived";
    return item("soak:probes", `probes: ${unread.length} of ${q.probeUrls.length} on ${where} not read since ${since}${asideWords(v)}`, false, unread);
  }
  return item("soak:probes", `probes: ${q.probeUrls.length} of ${q.probeUrls.length} answering on ${where}`, true);
}
