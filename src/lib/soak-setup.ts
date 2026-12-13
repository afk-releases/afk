import path from "node:path";
import type { ClockSpec } from "./clock";
import { getSetting } from "./store/bound/settings";
import { SOAK_BUILD_SETTING, SOAK_SETUP_SETTING, type SoakBuild, type SoakSetup } from "./domain/chrome-status";
import { buildKitUp, freshRun, JUDGED, keepRun, orphanLeft, readRun, sameCommit } from "./soak-setup-state";
import type { CheckOutcome } from "./check-place/shared";
import { runningVersion } from "./release-train";
import { afkHome } from "./repo-path";
import { log } from "./log";
import { agentReady, platformAgentWorld, podAfter, type AgentWorld } from "./soak-agent";
import { buildCommit, quietMs, soakSetupProduct, sourceArchive, sourceTree } from "./soak-build-source";
import { afterTry, judgeTry, retryGapLeft, sameWait, startedTooLate, type BuildEnd, type Waiting } from "./soak-build-verdict";
import { failureLine, readPod, setupHow, setupTail, type SetupHow } from "./soak-setup-verdict";
import { POD_DEADLINE_MS, PROBE_CHECK, runSetupPod } from "./soak-setup-pod";

/**
 * A staging hub's run of afk's own setup in its cell, under the cell agent
 * the candidate brought (AFK-14021). A check pod's setup runs through the
 * layout the agent renders it: since AFK-13785 the kept copy is linked from
 * its image, read-only. Nothing ran a product's setup through a new agent
 * before `hub` took it, since staging's cell ran no product's check pods,
 * so an agent whose layout broke pnpm's install stopped every landing in
 * Dev Squad's cell at once (incident AFK-13976).
 *
 * Where the board's chart sets `AFK_SOAK_SETUP` (the slug of a fixture
 * product its cell serves; a fixture board's alone), once its server has run
 * a commit for the quiet minutes (`AFK_SOAK_BUILD_QUIET_MIN`, 10), it runs
 * the `setup:` that the source the hub image carries (`/app/source.tgz`)
 * declares in `.afk/checks.yaml`, as a check pod of that product in its
 * cell: the file's own image, env, setup and `keep:`, and a check of `true`.
 * A try asks for pods one at a time, at most {@link PODS}:
 * - one whose setup ran from nothing stages what it made, under a name of
 *   the try's own, and the board publishes it, as a landed landing's would;
 * - one that fetched the kept copy from the agent, while the agent makes
 *   its image, or ran from nothing with nothing staged, is followed by
 *   another after {@link IMAGE_WAIT_MS};
 * - one that linked the copy from its image decides it: `passed` where setup
 *   passed through the links, `failed` where it didn't, with setup's tail.
 * A pod whose setup failed before it linked fails the run too: the agent
 * rendered it. A lockfile the cell already keeps a copy of, with its image,
 * links at the first pod.
 *
 * A try starts only where:
 * - the cell's agent runs the afk-cell chart this hub names, and has run
 *   `SETTLE_MS` or more, as for the build (`soak-build.ts`); and
 * - the open BuildKit stands at zero: no build of the release under way,
 *   and none ended within {@link BUILDKIT_IDLE_MS}, since the pod takes the
 *   room staging's cell holds out of its sessions for BuildKit. The build in
 *   turn waits for this run (`setupHolds`), so the two never meet.
 *
 * Judged on the agent's pod as the build is: `failed` where the agent's
 * restarts rose on the same pod across the try (run 2's push of the image
 * goes through it); run again where its pod was replaced, the hub restarted
 * under the try, a pod ended without setup's own end (no room, a
 * preemption, an eviction, a drain), staging's reach failed it, no pod
 * linked, or the try ran past {@link TRY_MS}; `unrun` after `SOAK_BUILD_TRIES` such tries, or three hours
 * unstarted, never passed.
 *
 * Staging's cell differs from Dev Squad's, where a candidate's agent then
 * runs every landing's check: its nodes are arm64, so the kept copy's key
 * and image are its own; the image is in staging's Zot, under the fixture
 * product's `keep` repository; and its Kubernetes mounts the image volume as
 * staging's version does. A failure only Dev Squad's x86 nodes, Zot or
 * kubelet show stays uncaught.
 *
 * A restart of this hub under a try loses it: the pod it last asked for runs
 * on in the cell to its own end, or to its deadline ({@link POD_DEADLINE_MS}
 * from that pod's start, which can be as late as {@link TRY_MS} into the
 * try), and the agent keeps its answer for nobody. The next try waits until
 * both have passed from the lost try's start ({@link orphanLeft}), so two
 * probe pods never stand at once in the room the BuildKit term holds. What that pod staged under the
 * lost try's name is never published: the cell lets an unsettled stage go in
 * time (`cells/keeps.ts`), and the next try stages under a name of its own.
 *
 * The outcome is kept in the board's setting `soak_setup`, so a restart at
 * the same commit carries on. `GET /api/status/soak` reads it for the
 * version the board runs (`soak-read.ts`), afk's soak load prints it as its
 * `afk-soak: setup` lines, and the soak's `soak:setup` line on the staging
 * place judges it (`delivery/soak.ts`).
 */

export { SOAK_SETUP_SETTING };
export { BUILDKIT_IDLE_MS, buildKitUp, freshRun, orphanLeft, setupHoldsBuild } from "./soak-setup-state";
const TICK_MS = 30_000;
/** The most pods a try asks for: one that stages, one that fetches while the agent makes the image, and three more to link. */
export const PODS = 5;
/**
 * How long a try waits after a pod that didn't link before it asks for the
 * next: the agent makes the copy's image meanwhile, in 22 to 36 s on the kind
 * copy's arm64 cell for afk's node_modules (AFK-14021), so a minute lets the
 * next pod find it made, and one that doesn't only fetches again.
 */
export const IMAGE_WAIT_MS = 60_000;
/**
 * A try's own bound, its pods, their waits for room and the waits between
 * them all inside it: past it the try is staging's, run again. It holds one
 * pod to its whole deadline ({@link POD_DEADLINE_MS}, 40 minutes) with a few
 * minutes over, since a pod past that is the line's; the kind copy's three
 * pods took 3 to 10 minutes together. Three tries at it with the 5 and 10
 * minute gaps between them come to 150 minutes, inside the three hours
 * (`START_BY_MS`) a run may wait unstarted.
 */
export const TRY_MS = 45 * 60_000;

function parsed<T>(v: string | null): T | null {
  if (!v) return null;
  try {
    return JSON.parse(v) as T;
  } catch {
    return null;
  }
}

const keep = keepRun;

/** The try running in this process, and whether its version's run is judged: one per process, whichever bundle's copy of this module asks. */
const g = globalThis as unknown as { __afkSoakSetup?: Promise<void> | null; __afkSoakSetupDone?: boolean };

/** What a run reads and asks, for the suite to stand in for. */
export interface SoakSetupWorld extends AgentWorld {
  /** The board's build of its own release, as kept (`soak-build.ts`). */
  build: () => Promise<SoakBuild | null>;
  /** The hub image's source, as a tree in a repo of the board's own. */
  source: () => Promise<{ gitDir: string; tree: string }>;
  /** One check pod of the source's setup for the product, staging what it makes as `keepAs`. */
  runPod: (product: string, source: { gitDir: string; tree: string }, keepAs: string, signal: AbortSignal) => Promise<Pick<CheckOutcome, "state" | "output" | "lineLost">>;
  /** Publish what a pod staged as `keepAs`, as a landed landing's are. */
  publish: (keepAs: string) => Promise<void>;
}

const platformWorld: SoakSetupWorld = {
  ...platformAgentWorld,
  build: async () => parsed<SoakBuild>(await getSetting(SOAK_BUILD_SETTING)),
  source: () => sourceTree(sourceArchive(), path.join(/*turbopackIgnore: true*/ afkHome(), "soak-setup")),
  runPod: runSetupPod,
  publish: async (keepAs) => (await import("./cells/keeps")).settleKeeps(keepAs, true),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

/** A new try of a waiting run, or why it waits on. */
async function startTry(world: SoakSetupWorld, run: SoakSetup, at: Date): Promise<SoakSetup | Waiting> {
  const ready = await agentReady(world, run.product, at);
  if ("why" in ready) return ready;
  const gap = retryGapLeft(run, at) ?? orphanLeft(run, at);
  if (gap) return gap;
  const up = buildKitUp(await world.build(), at);
  if (up) return up;
  return { ...run, state: "running", why: null, cause: null, tries: run.tries + 1, startedAt: at.toISOString(), endedAt: null, pod: ready.pod, pods: [], podUntil: null };
}

/** How a try's pods ended, and what each did with the kept copy. */
type Pods = { end: BuildEnd; pods: SetupHow[]; tail: string | null };

/** The try's pods, one at a time, until one decides it, staging loses one, {@link PODS} have run, or {@link TRY_MS} has. */
async function askPods(world: SoakSetupWorld, run: SoakSetup): Promise<Pods> {
  const bound = new AbortController();
  const timer = setTimeout(() => bound.abort(), TRY_MS);
  try {
    return await podsUntil(world, run, bound.signal);
  } finally {
    clearTimeout(timer);
  }
}

async function podsUntil(world: SoakSetupWorld, run: SoakSetup, signal: AbortSignal): Promise<Pods> {
  const source = await world.source();
  const keepAs = `${PROBE_CHECK}-${run.commit.slice(0, 12)}-${run.tries}`;
  const pods: SetupHow[] = [];
  for (let i = 0; i < PODS; i++) {
    const { how, ended } = podEnded(await world.runPod(run.product, source, keepAs, signal), signal);
    if (how) pods.push(how);
    if (ended) return { ...ended, pods };
    await (how === "staged" ? world.publish(keepAs) : world.sleep(IMAGE_WAIT_MS));
  }
  return { ...lostTry(`no pod linked the kept copy from its image within ${PODS} pods`), pods };
}

/** A try's end that is staging's: run again. */
const lostTry = (message: string): Omit<Pods, "pods"> => ({ end: { ok: false, lost: true, message }, tail: null });

/**
 * What one pod did with the kept copy, where it ran setup to its end, and
 * how it ends the try, where it does: a lost pod, the try's bound or a node
 * that gives no image to link is staging's; a linked pod that passed, or any
 * pod whose setup failed, decides it. None where the try asks for another.
 */
function podEnded(o: Pick<CheckOutcome, "state" | "output" | "lineLost">, signal: AbortSignal): { how?: SetupHow; ended?: Omit<Pods, "pods"> } {
  if (signal.aborted) return { ended: lostTry(`the try ran past its ${TRY_MS / 60_000} minutes`) };
  const read = readPod(o);
  if ("lost" in read) return { ended: lostTry(read.lost) };
  const how = setupHow(o.output);
  if ("decided" in read) return { how, ended: decidedTry(read, how, o.output) };
  return how === "unmounted" || how === "copied" ? { how, ended: lostTry(`staging's node gave the pod no image of the kept copy to link (${how})`) } : { how };
}

/** A pod that decided the try: passed through the linked copy, or failed, its setup's failure line first. A pod that failed before it linked is the candidate's too: the agent rendered it. */
function decidedTry(read: { decided: "passed" } | { decided: "failed"; tail: string }, how: SetupHow, output: string): Omit<Pods, "pods"> {
  if (read.decided === "passed") return { end: { ok: true }, tail: setupTail(output) };
  const where = how === "linked" ? "through the kept copy linked from its image" : `in a pod that ${how === "bare" ? "kept nothing" : how} first`;
  return { end: { ok: false, lost: false, message: `setup failed ${where}: ${failureLine(read.tail)}\n${read.tail}` }, tail: read.tail };
}

/** One try: its pods, judged on the agent's pod once it next says hello, and kept. */
async function tryOnce(world: SoakSetupWorld, run: SoakSetup): Promise<void> {
  const served = await world.cellOf(run.product);
  if (!served) throw new Error(`${run.product} is served by no cell`);
  const { end, pods, tail } = await askPods(world, run);
  const endedAt = new Date();
  const after = await podAfter(world, served.cellId, endedAt.getTime());
  const next = { ...afterTry(run, judgeTry(end, run.pod!, after, "run"), endedAt, "run again"), pods, tail };
  await keep(next);
  log.info("soak-setup", `afk ${run.commit.slice(0, 7)}'s setup in its cell: ${next.state}${next.why ? `: ${next.why}` : ""} (pods: ${pods.join(", ") || "none"})`);
}

/** The kept run of `commit`, or a fresh one, kept. */
async function runOf(slug: string, commit: string, at: Date): Promise<SoakSetup> {
  const kept = await readRun();
  if (kept && sameCommit(kept.commit, commit)) return kept;
  const fresh = freshRun(slug, commit, at);
  await keep(fresh);
  return fresh;
}

/**
 * One step: start a try where the run waits and its cell is ready, or
 * nothing where it stands judged: `done` once it is judged for good. A try
 * a previous lifetime left running is a try lost to staging. A try runs on
 * past the step; `settled` is its end, for the suite.
 */
export async function step(slug: string, commit: string, world: SoakSetupWorld = platformWorld, at = new Date()): Promise<{ state: "done" | "waiting"; settled?: Promise<void> }> {
  const kept = await runOf(slug, commit, at);
  if (JUDGED.has(kept.state)) return { state: "done" };
  if (g.__afkSoakSetup) return { state: "waiting" };
  const run = await runToStep(kept, at);
  if (!run) return { state: "done" };
  const started = await startTry(world, run, at);
  if (!("state" in started)) {
    if (!sameWait(run, started)) await keep({ ...run, ...started });
    return { state: "waiting" };
  }
  await keep(started);
  log.info("soak-setup", `running afk ${commit.slice(0, 7)}'s setup in its cell, try ${started.tries}`);
  const settled = tryOnce(world, started)
    .catch(async (e) => {
      log.warn("soak-setup", `afk ${commit.slice(0, 7)}'s setup couldn't be asked: ${(e as Error).message}`);
      await keep(afterTry(started, { again: (e as Error).message }, new Date(), "run again")).catch(() => {});
    })
    .finally(() => {
      g.__afkSoakSetup = null;
    });
  g.__afkSoakSetup = settled;
  return { state: "waiting", settled };
}

/** A try a previous lifetime left running, lost to staging, with until when its last pod may still stand ({@link orphanLeft}): asked by the try's own bound at the latest, and standing to its deadline from then. */
function lostToRestart(kept: SoakSetup, at: Date): SoakSetup {
  // Its last pod may have been asked as late as the try's own bound, and stands to its deadline from then.
  const podUntil = new Date(Date.parse(kept.startedAt ?? at.toISOString()) + TRY_MS + POD_DEADLINE_MS).toISOString();
  return { ...afterTry(kept, { again: "the hub restarted under the try" }, at, "run again"), podUntil };
}

/**
 * The run as a step finds it, each change kept: a try a previous lifetime
 * left running read as lost to staging, and one that has waited past its
 * hours to start standing unrun. Null where it now stands judged.
 */
async function runToStep(kept: SoakSetup, at: Date): Promise<SoakSetup | null> {
  const found = kept.state === "running" ? lostToRestart(kept, at) : kept;
  const late = JUDGED.has(found.state) ? null : startedTooLate(found, at);
  const now = late ?? found;
  if (now !== kept) await keep(now);
  if (late) log.warn("soak-setup", `afk ${kept.commit.slice(0, 7)}'s setup stands unrun: ${late.why}`);
  return JUDGED.has(now.state) ? null : now;
}

/** Where the board's image names no whole commit, its version's run kept unrun, once; nothing is asked of the cell. */
async function keepNoCommit(slug: string, version: string, at = new Date()): Promise<void> {
  const kept = await readRun();
  if (kept && sameCommit(kept.commit, version)) return;
  await keep({ ...freshRun(slug, version, at), state: "unrun", why: "this hub's image names no whole commit (AFK_BUILD_COMMIT), which the source's tree is read at", cause: "commit", endedAt: at.toISOString() });
}

/**
 * The run's clock, on a hub whose chart names a fixture product to run it
 * in: a step every {@link TICK_MS} until the run is judged. Its first waits
 * the quiet minutes after boot, and a restart at a commit already under way
 * carries on within a minute.
 */
export async function soakSetupClock(): Promise<ClockSpec> {
  const slug = soakSetupProduct();
  const version = runningVersion();
  const commit = buildCommit(version);
  const r = slug && commit ? await readRun().catch(() => null) : null;
  const known = !!(r && commit && sameCommit(r.commit, commit));
  const first = known ? 60_000 : Math.max(60_000, quietMs());
  const notBefore = Date.now() + first;
  return {
    name: "soak setup",
    everyMs: TICK_MS,
    first,
    on: "hub",
    enabled: () => !!slug && !!version,
    tick: async (at: Date) => {
      if (g.__afkSoakSetupDone || at.getTime() < notBefore) return;
      const s = await (commit ? step(slug!, commit) : keepNoCommit(slug!, version!).then(() => ({ state: "done" as const }))).catch((e) => {
        log.warn("soak-setup", `${(e as Error).message}`);
        return { state: "waiting" as const };
      });
      if (s.state === "done") g.__afkSoakSetupDone = true;
    },
  };
}
