import path from "node:path";
import type { ClockSpec } from "./clock";
import { getSetting, setSetting } from "./store/bound/settings";
import { listProducts } from "./store/bound/products";
import { SOAK_BUILD_SETTING, type SoakBuild, type SoakBuildPod } from "./domain/chrome-status";
import { isMidTurn } from "./domain/sessions";
import type { CellAgentPod } from "./cells/types";
import { agentPodOf } from "./cells/agent-restarts";
import { agentImageOf, CHART_PATH } from "./cells/chart-version";
import { isLostTask } from "./dial-out/mailbox";
import { runningVersion } from "./release-train";
import { afkHome } from "./repo-path";
import { log } from "./log";
import { buildCommit, quietMs, soakBuildProduct, sourceArchive, sourceTree } from "./soak-build-source";
import { afterTry, cleanBuildWhy, freshBuild, HELLO_WAIT_MS, judgeTry, noCommitBuild, notYetUnder, peakAcross, podSeen, retryGapLeft, sameWait, startedTooLate, unheardSince, type BuildEnd, type Waiting } from "./soak-build-verdict";

/**
 * A staging hub's build of its own release, under the cell agent the
 * candidate brought (AFK-12618). The release train builds in the cell that
 * serves afk's client, with that cell's agent, so nothing ran a release
 * build under a candidate's agent before `hub` took it: on 1 Dec 2026 an
 * agent whose push of a large image OOM-killed it reached Dev Squad's cell
 * after a soak that passed every line (incident AFK-12615).
 *
 * The board builds itself. Where its chart sets `AFK_SOAK_BUILD` (the slug of
 * a fixture product its cell serves; a fixture board's alone), once its
 * server has run a commit for `AFK_SOAK_BUILD_QUIET_MIN` minutes (10), it
 * builds the source the hub image carries (`/app/source.tgz`,
 * images/hub/Dockerfile; `AFK_SOAK_BUILD_SOURCE` names another archive,
 * for a copy's proof) in that cell: the six images a release builds, for
 * linux/arm64 alone since staging's cell has no amd64 emulation, and the
 * cell chart, by the cell's `release` build, the path a production release
 * takes, pushed into the cell's Zot under `release/`, and kept by no tag. A
 * try starts only where:
 * - no session on the board is mid-turn, so the build stands apart from the
 *   soak's load and the release proof;
 * - the cell's agent runs the afk-cell chart this hub names, so the build
 *   runs under the agent the candidate brought; and
 * - that agent has run `SETTLE_MS` or more, since an agent takes tasks
 *   before it upgrades, and the upgrade's Recreate kills a build begun under
 *   the agent before it.
 *
 * A try is judged against the agent's own pod, as the agent says it at each
 * hello (`agent-restarts.ts`), read once a hello after the try's end comes,
 * or within {@link HELLO_WAIT_MS} whether or not this process heard one before:
 * - **passed** where it built every image and the chart, and the agent's
 *   restart count on the same pod didn't rise across it;
 * - **failed** where the build failed, or the count rose on the same pod;
 * - built again where staging kept it from running, or kept it from being
 *   read: the agent's pod replaced (a fence delivery or a self-upgrade), a
 *   build that answered built with no hello from its pod within the wait, so
 *   its limit and peak are unsaid (AFK-14008), the hub restarting under
 *   it, BuildKit lost under it, or a failure that is staging's own disk or
 *   reach (`STAGING_FAULT` in `soak-build-verdict.ts`). After `SOAK_BUILD_TRIES` tries it
 *   stands **unrun**, which the soak holds on and tells the ops manager of,
 *   never read as the candidate's.
 *
 * Beside the outcome it keeps the agent's memory limit at the try's start and
 * at its end, and the agent's highest working set across it, from the
 * per-minute peaks the agent reads from its own cgroup, so the soak's
 * `soak:build` line holds where staging's agent had more room than the
 * train's, or came near it.
 *
 * A restart of this hub asks the cell again with `adopt`, so the agent joins
 * the build it still runs, as the train's takeover does, and a new try starts
 * only where the cell lost it.
 *
 * The outcome is kept in the board's setting `soak_build`, so a restart at the
 * same commit carries on. `GET /api/status/soak` reads it for the version the
 * board runs (`soak-read.ts`), afk's soak load files nothing while one runs
 * and prints it as its `afk-soak: build` line, and the soak's `soak:build` line
 * on the staging place judges it (`delivery/soak.ts`). Nothing new is
 * reachable from outside.
 */

export { SOAK_BUILD_SETTING };
const TICK_MS = 30_000;
/** A release build's own bound (`cells/release.ts`), its turn on BuildKit included. */
const BUILD_MS = 150 * 60_000;
/** The one platform staging's cell builds for: its nodes are Arm, and it emulates nothing. */
export const SOAK_PLATFORMS = ["linux/arm64"];

const sameCommit = (a: string, b: string) => a.length >= 7 && b.length >= 7 && a.startsWith(b.slice(0, 7)) && b.startsWith(a.slice(0, 7));

async function readBuild(): Promise<SoakBuild | null> {
  const v = await getSetting(SOAK_BUILD_SETTING);
  if (!v) return null;
  try {
    return JSON.parse(v) as SoakBuild;
  } catch {
    return null;
  }
}

async function keep(build: SoakBuild): Promise<void> {
  await setSetting(SOAK_BUILD_SETTING, JSON.stringify(build));
}

/** The try running in this process, and whether its version's build is judged: one per process, whichever bundle's copy of this module asks. */
const g = globalThis as unknown as { __afkSoakBuild?: Promise<void> | null; __afkSoakBuilt?: boolean };

/** What a build reads and asks, for the suite to stand in for. */
export interface SoakBuildWorld {
  /** The cell serving the product, and the product's client; null where none serves it. */
  cellOf: (slug: string) => Promise<{ cellId: string; clientId: string } | null>;
  /** What the cell's agent last said of its own pod, and when (`agent-restarts.ts`). */
  podOf: (cellId: string) => { record: CellAgentPod; at: number } | null;
  /** The afk-cell chart the cell runs, and the one this hub names its cells. */
  chartOf: (cellId: string) => Promise<{ running: string | null; named: string | null }>;
  /** How many of the board's sessions are mid-turn. */
  busy: () => Promise<number>;
  /** The hub image's source, as a tree in a repo of the board's own. */
  source: () => Promise<{ gitDir: string; tree: string; chartYaml: string }>;
  /** The cell's `release` build of that tree. */
  build: (cellId: string, args: Parameters<typeof import("./cells/images").buildInCellImages>[1]) => Promise<{ images: Record<string, { digest: string }>; chart: { agentImage?: string } | null; output: string; lost?: string }>;
  sleep: (ms: number) => Promise<void>;
}

const platformWorld: SoakBuildWorld = {
  cellOf: async (slug) => {
    const { cellServing } = await import("./cells/release");
    const product = (await listProducts("active")).find((p) => p.slug === slug);
    const cellId = product ? await cellServing(product) : null;
    return product && cellId ? { cellId, clientId: product.clientId } : null;
  },
  podOf: (cellId) => agentPodOf(cellId),
  chartOf: async (cellId) => {
    const [{ getCell }, { namedChart }] = await Promise.all([import("./store/bound/cells"), import("./cells/coordinator")]);
    return { running: (await getCell(cellId))?.chartVersion ?? null, named: namedChart()?.version ?? null };
  },
  busy: async () => {
    const { liveSessions } = await import("./live-sessions");
    return liveSessions.listLive().filter((s) => isMidTurn(s.status)).length;
  },
  source: () => sourceTree(sourceArchive(), path.join(/*turbopackIgnore: true*/ afkHome(), "soak-build")),
  build: async (cellId, args) => (await import("./cells/images")).buildInCellImages(cellId, args, BUILD_MS),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

/**
 * The agent's pod from its first hello after `endedAt`, or the newest heard
 * where none comes within {@link HELLO_WAIT_MS}. A process that has heard
 * none yet, as one that adopted the try across a restart, waits for the
 * first just the same, so the try is read for the pod it ran under
 * (AFK-14008); null where none came.
 */
async function podAfter(world: SoakBuildWorld, cellId: string, endedAt: number): Promise<CellAgentPod | null> {
  let said = world.podOf(cellId);
  for (let waited = 0; !said || said.at < endedAt; waited += 30_000) {
    if (waited >= HELLO_WAIT_MS) break;
    await world.sleep(30_000);
    said = world.podOf(cellId);
  }
  return said?.record ?? null;
}

/** The cell's `release` build of the source, for linux/arm64 alone: how it ended. */
async function tryBuild(world: SoakBuildWorld, served: { cellId: string; clientId: string }, build: SoakBuild, adopt: boolean): Promise<BuildEnd> {
  const { releaseImages, checkStamp } = await import("./cells/release");
  try {
    const { gitDir, tree, chartYaml } = await world.source();
    const image = agentImageOf(chartYaml);
    const images = releaseImages(build.commit).map((i) => ({ ...i, platforms: SOAK_PLATFORMS }));
    // Pushed under release/ at the commit's tag, and kept by none: the cell's Zot prunes it as any untagged build.
    const r = await world.build(served.cellId, {
      clientId: served.clientId,
      product: build.product,
      purpose: "release",
      sha: build.commit,
      gitDir,
      offer: tree,
      images,
      chart: { path: CHART_PATH, files: [], ...(image ? { image } : {}) },
      ...(adopt ? { adopt: true } : {}),
    });
    if (r.lost) return { ok: false, lost: true, message: r.lost };
    const missing = images.map((i) => i.name).filter((n) => !r.images[n]?.digest);
    if (missing.length > 0 || !r.chart) throw new Error(`the cell built no ${[...missing, ...(r.chart ? [] : ["chart"])].join(", ")}`);
    checkStamp(r.chart, image, build.commit, r.images, "");
    return { ok: true };
  } catch (e) {
    return { ok: false, lost: isLostTask(e), message: (e as Error).message };
  }
}

/** One try: the build asked of the cell, judged on the agent's pod once it next says hello, and kept. */
async function buildOnce(world: SoakBuildWorld, build: SoakBuild, adopt: boolean): Promise<void> {
  const served = await world.cellOf(build.product);
  if (!served) throw new Error(`${build.product} is served by no cell`);
  const end = await tryBuild(world, served, build, adopt);
  const endedAt = new Date();
  const after = await podAfter(world, served.cellId, endedAt.getTime());
  const same = after?.pod === build.pod!.pod ? after : null;
  const read = { endLimitBytes: same?.limitBytes ?? null, peakBytes: same ? peakAcross(same.peaks, build.startedAt!, endedAt.toISOString()) : null };
  const next = { ...afterTry(build, judgeTry(end, build.pod!, after), endedAt), ...read };
  await keep(next);
  log.info("soak-build", `afk ${build.commit.slice(0, 7)}'s build in its cell: ${next.state}${next.why ? `: ${next.why}` : ""}`);
}

const WAIT_QUIET = "waiting for no session to be mid-turn on the board";

const JUDGED = new Set<SoakBuild["state"]>(["passed", "failed", "unrun"]);

/** The kept build of `commit`, or a fresh one, kept. */
async function buildOf(slug: string, commit: string, at: Date): Promise<SoakBuild> {
  const kept = await readBuild();
  if (kept && sameCommit(kept.commit, commit)) return kept;
  const fresh = freshBuild(slug, commit, at);
  await keep(fresh);
  return fresh;
}

/** The cell's agent a try would run under, or why it can't yet: no cell, an agent unheard within {@link HELLO_WAIT_MS} or unsaid, or not yet the candidate's. */
async function agentReady(world: SoakBuildWorld, build: SoakBuild, at: Date): Promise<{ record: CellAgentPod; pod: SoakBuildPod } | Waiting> {
  const served = await world.cellOf(build.product);
  if (!served) return { why: `waiting for a cell to serve ${build.product}`, cause: "staging" };
  const heard = world.podOf(served.cellId);
  const silent = unheardSince(heard, at);
  if (silent) return silent;
  const record = heard?.record ?? null;
  const pod = podSeen(record);
  if (!pod) return { why: "waiting for the cell's agent to say its pod", cause: "agent" };
  return notYetUnder(record!, await world.chartOf(served.cellId), at) ?? { record: record!, pod };
}

/**
 * A new try of a waiting build, or why it waits on. The cell and its agent
 * are read first, so a wait kept as the gap after a lost try or a busy board
 * (`staging`, `quiet`) says the agent was ready at that look, and a build
 * whose agent never came up stands unrun as `agent` whatever the board did.
 */
async function startTry(world: SoakBuildWorld, build: SoakBuild, at: Date): Promise<SoakBuild | Waiting> {
  const ready = await agentReady(world, build, at);
  if ("why" in ready) return ready;
  const gap = retryGapLeft(build, at);
  if (gap) return gap;
  if ((await world.busy()) > 0) return { why: WAIT_QUIET, cause: "quiet" };
  return { ...build, state: "building", why: null, cause: null, tries: build.tries + 1, startedAt: at.toISOString(), endedAt: null, pod: ready.pod, limitBytes: ready.record.limitBytes, endLimitBytes: null, peakBytes: null };
}

/**
 * One step: start a try where the build waits, the board is quiet and the
 * cell's agent is the candidate's, ask the cell again where a previous
 * lifetime left one building, or nothing where it stands judged: `done` once
 * it is judged for good. A try runs on past the step; `settled` is its end,
 * for the suite.
 */
export async function step(slug: string, commit: string, world: SoakBuildWorld = platformWorld, at = new Date()): Promise<{ state: "done" | "waiting"; settled?: Promise<void> }> {
  const build = await buildOf(slug, commit, at);
  if (JUDGED.has(build.state)) return { state: "done" };
  if (g.__afkSoakBuild) return { state: "waiting" };
  const late = startedTooLate(build, at);
  if (late) {
    await keep(late);
    log.warn("soak-build", `afk ${commit.slice(0, 7)}'s build stands unrun: ${late.why}`);
    return { state: "done" };
  }
  // A previous lifetime's try: asked again with `adopt`, so the agent joins the build it still runs, or answers lost.
  const adopt = build.state === "building";
  const started = adopt ? build : await startTry(world, build, at);
  if (!("state" in started)) {
    if (!sameWait(build, started)) await keep({ ...build, ...started });
    return { state: "waiting" };
  }
  if (!adopt) {
    await keep(started);
    log.info("soak-build", `building afk ${commit.slice(0, 7)}'s release in its cell, try ${started.tries}`);
  }
  const settled = buildOnce(world, started, adopt)
    .catch(async (e) => {
      log.warn("soak-build", `afk ${commit.slice(0, 7)}'s build couldn't be asked: ${(e as Error).message}`);
      await keep(afterTry(started, { again: cleanBuildWhy((e as Error).message) }, new Date())).catch(() => {});
    })
    .finally(() => {
      g.__afkSoakBuild = null;
    });
  g.__afkSoakBuild = settled;
  return { state: "waiting", settled };
}

/** Where the board's image names no whole commit, its version's build kept unrun, once; nothing is asked of the cell. */
export async function keepNoCommit(slug: string, version: string, at = new Date()): Promise<void> {
  const kept = await readBuild();
  if (kept && sameCommit(kept.commit, version)) return;
  await keep(noCommitBuild(slug, version, at));
  log.warn("soak-build", `afk ${version.slice(0, 7)}'s build stands unrun: its image names no whole commit`);
}

/**
 * The build's clock, on a hub whose chart names a fixture product to build
 * in: a step every {@link TICK_MS} until the build is judged. Its first
 * waits the quiet minutes after boot, and a restart at a commit already
 * under way carries on within a minute.
 */
export async function soakBuildClock(): Promise<ClockSpec> {
  const slug = soakBuildProduct();
  const version = runningVersion();
  const commit = buildCommit(version);
  const b = slug && commit ? await readBuild().catch(() => null) : null;
  const known = !!(b && commit && sameCommit(b.commit, commit));
  const first = known ? 60_000 : Math.max(60_000, quietMs());
  const notBefore = Date.now() + first;
  return {
    name: "soak build",
    everyMs: TICK_MS,
    first,
    on: "hub",
    enabled: () => !!slug && !!version,
    tick: async (at: Date) => {
      if (g.__afkSoakBuilt || at.getTime() < notBefore) return;
      const s = await (commit ? step(slug!, commit) : keepNoCommit(slug!, version!).then(() => ({ state: "done" as const }))).catch((e) => {
        log.warn("soak-build", `${(e as Error).message}`);
        return { state: "waiting" as const };
      });
      if (s.state === "done") g.__afkSoakBuilt = true;
    },
  };
}
