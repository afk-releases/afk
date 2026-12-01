import { mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import type { ClockSpec } from "./clock";
import { getSetting, setSetting } from "./store/bound/settings";
import { listProducts } from "./store/bound/products";
import { SOAK_BUILD_SETTING, SOAK_BUILD_TRIES, type SoakBuild, type SoakBuildPod } from "./domain/chrome-status";
import { isMidTurn } from "./domain/sessions";
import type { CellAgentPod } from "./cells/types";
import { agentPodOf } from "./cells/agent-restarts";
import { agentImageOf, CHART_PATH } from "./cells/chart-version";
import { isLostTask } from "./dial-out/mailbox";
import { makeRules, redactText } from "./redaction";
import { runningVersion } from "./release-train";
import { afkHome } from "./repo-path";
import { run } from "./run-command";
import { log } from "./log";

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
 * - that agent has run {@link SETTLE_MS} or more, since an agent takes tasks
 *   before it upgrades, and the upgrade's Recreate kills a build begun under
 *   the agent before it.
 *
 * A try is judged against the agent's own pod, as the agent says it at each
 * hello (`agent-restarts.ts`), read once a hello after the try's end comes:
 * - **passed** where it built every image and the chart, and the agent's
 *   restart count on the same pod didn't rise across it;
 * - **failed** where the build failed, or the count rose on the same pod;
 * - built again where staging kept it from running: the agent's pod
 *   replaced (a fence delivery or a self-upgrade), the hub restarting under
 *   it, BuildKit lost under it, or a failure that is staging's own disk or
 *   reach ({@link STAGING_FAULT}). After {@link SOAK_BUILD_TRIES} tries it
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
/** The source the hub image carries, its own build context (images/hub/Dockerfile). */
const SOURCE = "/app/source.tgz";

/** The source archive a try builds: the hub image's own, or `AFK_SOAK_BUILD_SOURCE` where a copy's proof names a stand-in. */
export function sourceArchive(env: Record<string, string | undefined> = process.env): string {
  const v = env.AFK_SOAK_BUILD_SOURCE?.trim();
  return v && path.isAbsolute(v) ? v : SOURCE;
}
const CHART_YAML = `${CHART_PATH}/Chart.yaml`;
/** How long a build may wait for a quiet board and its cell before it stands unrun, so a board that never quietens holds the soak rather than its load. */
export const START_BY_MS = 3 * 3600_000;
/** How long the cell's agent must have run before a try starts under it: the upgrade that brings it starts tasks first (AFK-12618). */
export const SETTLE_MS = 2 * 60_000;
/** How long a try waits for the agent's first hello after its end, to read its pod and peaks: an agent says hello every 10 minutes. */
export const HELLO_WAIT_MS = 12 * 60_000;
/** The one platform staging's cell builds for: its nodes are Arm, and it emulates nothing. */
export const SOAK_PLATFORMS = ["linux/arm64"];

/**
 * A failure that is staging's own rather than the candidate's: BuildKit lost
 * under it (`buildkitEndsOf` in the agent: killed for memory, evicted,
 * preempted or lost with its node), its disk or Zot full, or its reach out
 * (egress, a registry or a mirror) down. Read as
 * a reason to build again, then to hold the soak, never to fail it: a
 * candidate's fault worded so still holds the soak, as `unrun`.
 */
export const STAGING_FAULT = /lost with its BuildKit|died under this build|no space left on device|ENOSPC|disk quota exceeded|quota exceeded|i\/o timeout|TLS handshake timeout|temporary failure in name resolution|could not resolve host|proxyconnect|403 Forbidden.*proxy|503 Service Unavailable|too many requests|429 Too Many Requests/i;

/** The fixture product's slug whose cell builds, where this board builds its release; null otherwise. */
export function soakBuildProduct(env: Record<string, string | undefined> = process.env): string | null {
  const v = env.AFK_SOAK_BUILD?.trim();
  return v && /^[a-z0-9][a-z0-9-]*$/.test(v) ? v : null;
}

/**
 * The whole commit the board runs, which the cell's build names: the hub
 * image's `AFK_BUILD_COMMIT`, where it is 40 hex and the version the server
 * reports starts it; null otherwise, as on an image built before it.
 */
export function buildCommit(version: string | null, env: Record<string, string | undefined> = process.env): string | null {
  const v = env.AFK_BUILD_COMMIT?.trim() ?? "";
  return version && /^[0-9a-f]{40}$/.test(v) && v.startsWith(version) ? v : null;
}

/** The record of a build that can't be asked, since the board's image names no whole commit: unrun, never the candidate's. */
export function noCommitBuild(product: string, version: string, at = new Date()): SoakBuild {
  return { ...freshBuild(product, version, at), state: "unrun", why: "this hub's image names no whole commit (AFK_BUILD_COMMIT), which the cell's release build needs", endedAt: at.toISOString() };
}

function quietMs(env: Record<string, string | undefined> = process.env): number {
  const n = Number.parseInt(env.AFK_SOAK_BUILD_QUIET_MIN ?? "", 10);
  return (Number.isFinite(n) && n >= 0 ? n : 10) * 60_000;
}

const RULES = makeRules([]);
/** A why cut to its first line, which names what failed, and its last three, where buildctl says why; anything afk's patterns take for a secret replaced. */
export function cleanBuildWhy(why: string): string {
  const lines = why.split("\n").filter((l) => l.trim());
  const kept = lines.length > 4 ? [lines[0], "…", ...lines.slice(-3)] : lines;
  return redactText(kept.join("\n").slice(-1000), RULES).text;
}

const sameCommit = (a: string, b: string) => a.length >= 7 && b.length >= 7 && a.startsWith(b.slice(0, 7)) && b.startsWith(a.slice(0, 7));

/** The agent's pod as a build sees it: null where its hello didn't say its restarts. */
export function podSeen(record: CellAgentPod | null | undefined): SoakBuildPod | null {
  return record && record.restarts !== null ? { pod: record.pod, restarts: record.restarts, startedAt: record.startedAt } : null;
}

/** The agent's highest per-minute peak from the minute `from` falls in to `to`, in bytes; null where it said none in that span. Pure, for the suite. */
export function peakAcross(peaks: CellAgentPod["peaks"], from: string, to: string): number | null {
  const start = Math.floor(Date.parse(from) / 60_000) * 60_000;
  const end = Date.parse(to);
  const inside = (peaks ?? []).filter((p) => Date.parse(p.at) >= start && Date.parse(p.at) <= end).map((p) => p.bytes);
  return inside.length ? Math.max(...inside) : null;
}

/** Why a try can't start under the cell's agent yet, or null where it may: the chart it runs, and how long it has run. Pure, for the suite. */
export function notYetUnder(agent: CellAgentPod, chart: { running: string | null; named: string | null }, at: Date): string | null {
  if (!chart.named) return "waiting for this hub to name an afk-cell chart, whose agent the build runs under";
  if (chart.running !== chart.named) return `waiting for the cell's agent to run afk-cell ${chart.named}, the chart this release names (it runs ${chart.running ?? "a chart it hasn't said"})`;
  const ran = at.getTime() - Date.parse(agent.startedAt);
  if (!(ran >= SETTLE_MS)) return `waiting for the cell's agent to have run ${SETTLE_MS / 60_000} minutes since its start at ${agent.startedAt}, so no upgrade under way ends the build`;
  return null;
}

/** How a build ended, as the cell answered. */
export type BuildEnd = { ok: true } | { ok: false; lost: boolean; message: string };

/** A try's verdict: the build stands judged, or it is built again, saying why. */
export type BuildVerdict = { state: "passed" | "failed"; why: string | null } | { again: string };

/**
 * Judge one try, given the agent's pod before it and after (AFK-12618). Pure,
 * for the suite. A rise in the restart count on the same pod is the
 * candidate's, whatever the build answered; a pod replaced under it, a task
 * the hub lost with the agent running on, or a failure {@link STAGING_FAULT}
 * reads as staging's, is built again.
 */
export function judgeTry(end: BuildEnd, before: SoakBuildPod, after: CellAgentPod | null): BuildVerdict {
  const byPod = podVerdict(before, after);
  if (byPod) return byPod;
  if (end.ok) return { state: "passed", why: null };
  return failureVerdict(end.lost, end.message);
}

/** How the agent ended last, as words: `OOMKilled, exit 137`; empty where its pod didn't say. */
function endWords(last: CellAgentPod["lastEnd"] | undefined): string {
  const exit = typeof last?.exitCode === "number" ? `exit ${last.exitCode}` : null;
  return [last?.reason, exit].filter(Boolean).join(", ");
}

/** What the agent's pod after a try says of it, whatever the build answered: a rise in its restarts on the same pod fails it, a pod replaced under it builds it again; null where the pod says neither. */
function podVerdict(before: SoakBuildPod, after: CellAgentPod | null): BuildVerdict | null {
  const seen = podSeen(after);
  if (!seen) return null;
  if (seen.pod !== before.pod) return { again: `the cell's agent pod was replaced under it (${before.pod} to ${seen.pod}), by a fence delivery or a self-upgrade` };
  const n = seen.restarts - before.restarts;
  if (n <= 0) return null;
  const how = endWords(after?.lastEnd);
  return { state: "failed", why: `the cell's agent restarted ${n} time${n === 1 ? "" : "s"} across the build${how ? `, its last end ${how}` : ""}` };
}

/** A failed try with the agent's pod unchanged: built again where the hub lost it or staging's own fault failed it, else the candidate's. */
function failureVerdict(lost: boolean, message: string): BuildVerdict {
  if (lost) return { again: `the build was lost with the agent's pod unchanged: ${cleanBuildWhy(message)}` };
  if (STAGING_FAULT.test(message)) return { again: `staging's own disk or reach: ${cleanBuildWhy(message)}` };
  return { state: "failed", why: cleanBuildWhy(message) };
}

/** The build's next state after a try's verdict. Pure, for the suite. */
export function afterTry(build: SoakBuild, verdict: BuildVerdict, at: Date): SoakBuild {
  const endedAt = at.toISOString();
  if ("state" in verdict) return { ...build, state: verdict.state, why: verdict.why, endedAt };
  if (build.tries >= SOAK_BUILD_TRIES) return { ...build, state: "unrun", why: `${build.tries} tries kept from running by staging itself, the last: ${verdict.again}`, endedAt };
  return { ...build, state: "waiting", why: `built again: ${verdict.again}`, endedAt };
}

/** A fresh build of a commit, waiting for a quiet board. */
export function freshBuild(product: string, commit: string, at = new Date()): SoakBuild {
  return { product, commit, state: "waiting", why: null, tries: 0, since: at.toISOString(), startedAt: null, endedAt: null, pod: null, limitBytes: null, endLimitBytes: null, peakBytes: null };
}

/** A build that has waited past {@link START_BY_MS} to start a try, standing unrun; null where it may wait on. Pure, for the suite. */
export function startedTooLate(build: SoakBuild, at: Date): SoakBuild | null {
  const from = Date.parse(build.endedAt ?? build.since);
  if (build.state !== "waiting" || !(at.getTime() - from > START_BY_MS)) return null;
  return { ...build, state: "unrun", why: `no try could start within ${START_BY_MS / 3600_000} hours${build.why ? `: ${build.why}` : ""}`, endedAt: at.toISOString() };
}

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

async function git(gitDir: string, args: string[], env?: Record<string, string>): Promise<string> {
  const r = await run("git", args, gitDir, env);
  if (!r.ok) throw new Error(`git ${args[0]} failed: ${r.stderr}`);
  return r.stdout.trim();
}

/**
 * The source the hub image carries as a tree in a repo of the board's own,
 * which the cell is offered as a release's stamped tree is: the image's
 * build context was that tree, its chart already stamped.
 */
export async function sourceTree(archive: string, dir: string): Promise<{ gitDir: string; tree: string; chartYaml: string }> {
  const work = path.join(/*turbopackIgnore: true*/ dir, "work");
  const gitDir = path.join(/*turbopackIgnore: true*/ dir, "git");
  await rm(dir, { recursive: true, force: true });
  await mkdir(work, { recursive: true });
  const untar = await run("tar", ["-xzf", archive, "-C", work], dir);
  if (!untar.ok) throw new Error(`the hub image's source couldn't be unpacked: ${untar.stderr}`);
  await run("git", ["init", "-q", "--bare", gitDir], dir);
  const env = { GIT_DIR: gitDir, GIT_WORK_TREE: work, GIT_INDEX_FILE: path.join(/*turbopackIgnore: true*/ dir, "index") };
  await git(dir, ["add", "-A", "--force", "."], env);
  const tree = await git(dir, ["write-tree"], env);
  const chartYaml = await readFile(path.join(/*turbopackIgnore: true*/ work, CHART_YAML), "utf8");
  await rm(work, { recursive: true, force: true });
  return { gitDir, tree, chartYaml };
}

const g = globalThis as unknown as { __afkSoakBuild?: Promise<void> | null };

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

/** The agent's pod from its first hello after `endedAt`, or the newest heard where none comes within {@link HELLO_WAIT_MS}. */
async function podAfter(world: SoakBuildWorld, cellId: string, endedAt: number): Promise<CellAgentPod | null> {
  let said = world.podOf(cellId);
  for (let waited = 0; said && said.at < endedAt; waited += 30_000) {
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

/** A new try of a waiting build, or why it waits on: a busy board, no cell, an agent unsaid, or not yet the candidate's. */
async function startTry(world: SoakBuildWorld, build: SoakBuild, at: Date): Promise<SoakBuild | string> {
  if ((await world.busy()) > 0) return WAIT_QUIET;
  const served = await world.cellOf(build.product);
  if (!served) return `waiting for a cell to serve ${build.product}`;
  const record = world.podOf(served.cellId)?.record ?? null;
  const pod = podSeen(record);
  if (!pod) return "waiting for the cell's agent to say its pod";
  const under = notYetUnder(record!, await world.chartOf(served.cellId), at);
  if (under) return under;
  return { ...build, state: "building", why: null, tries: build.tries + 1, startedAt: at.toISOString(), endedAt: null, pod, limitBytes: record!.limitBytes, endLimitBytes: null, peakBytes: null };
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
  if (typeof started === "string") {
    if (build.why !== started) await keep({ ...build, why: started });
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

let built = false;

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
      if (built || at.getTime() < notBefore) return;
      const s = await (commit ? step(slug!, commit) : keepNoCommit(slug!, version!).then(() => ({ state: "done" as const }))).catch((e) => {
        log.warn("soak-build", `${(e as Error).message}`);
        return { state: "waiting" as const };
      });
      if (s.state === "done") built = true;
    },
  };
}
