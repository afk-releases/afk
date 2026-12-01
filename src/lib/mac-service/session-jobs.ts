import path from "node:path";
import { credentialsForSession } from "../store/bound/credentials";
import { commandHold } from "../call-via";
import { getMacJob, updateMacJob, liveMacJobs, macJobsEndedSince, macJobsOfSession } from "../store/bound/macs";
import { getProduct } from "../store/bound/products";
import { ptyPort } from "../pty-state";
import { repoDirName } from "../repo-path";
import { bareRepoPath } from "../git-remote";
import { MAIN_UNREAD, mainNameOf } from "../main-ref";
import { leaseEndpoints } from "../sim-sockets";
import { askMac, awaitJob, lineOf, readLine, stopJob, submit, type Line } from "./coordinator";
import { installOnLease } from "./files";
import { readReachPort, reachOf, relayOf, SESSION_SERVICE } from "./job-reach";
import { tillOfLease } from "./tills";
import { JOB_ENDED, leaseUp, type BuildSpec, type MacJob, type MacJobKind, type MacRecordSpec } from "./types";

/**
 * Builds and tests at a commit, as a session asks for them (AFK-646) — by
 * its tools (`tools/mac.ts`) or by a script through `/api/macs/jobs`. The
 * Mac fetches the commit from afk's own remote (AFK-650), so what is built
 * is exactly what was pushed, never a checkout on the Mac.
 */

/** What a session asks to build or test. Shaped after XcodeBuildMCP's `build_sim` and `test_sim`. */
export interface BuildRequest {
  /** One of the session's product's repos, by name. */
  repo: string;
  /** A commit, or a branch on afk's remote (`main`, `s/<ref>/<branch>`). */
  ref?: string;
  /** Shell commands run in the checkout first, in order: `pnpm install`, `(cd shell/ios && xcodegen generate)`. */
  steps?: string[];
  /** An `.xcodeproj` or `.xcworkspace`, relative to the repo. */
  project?: string;
  workspace?: string;
  scheme?: string;
  configuration?: string;
  /** `iphonesimulator` unless named. */
  sdk?: string;
  /** For tests: `platform=iOS Simulator,name=iPhone 17`. */
  destination?: string;
  /** For tests: run `swift test` in this package directory instead of xcodebuild. */
  swiftPackage?: string;
  extraArgs?: string[];
  /** An Xcode version the Mac must have, "26.3". */
  xcode?: string;
  /** For tests: the run's environment, which xcodebuild hands the test runner as TEST_RUNNER_<NAME> (AFK-695). */
  env?: Record<string, string>;
  /**
   * For a device build: the working credential holding the product's
   * development signing (AFK-645), by its variable. Its Mac fetches it once
   * the build runs and deletes it when it ends; the session never holds it.
   */
  signing?: string;
  /**
   * A lander check's services, reached on the Mac's loopback (AFK-910): the
   * forward afk holds open for the job, and each service's ports. The agent
   * picks a port of its own for each.
   */
  forward?: { id: string; services: { name: string; ports: number[] }[] };
  /**
   * Ports on the session's machine the job reaches (AFK-896): a server the
   * session runs. Its Mac listens for each where the job runs (its own
   * loopback, or for a job in a VM the host's side of its bridge) and tells
   * the steps and the test runner `SESSION_HOST` and `SESSION_PORT_<port>`,
   * which `env` names as `http://${SESSION_HOST}:${SESSION_PORT_5190}`.
   */
  reach?: number[];
  /**
   * For a test: run the product's own command against a simulator instead of
   * xcodebuild's tests (AFK-1858), the scheme's app built and installed on a
   * fresh device of `device`'s type, with afk's idb companion, and Appium
   * where asked, beside it. `report` is a file the command writes, relative
   * to the repo, brought back with the job.
   */
  journey?: { run: string; device: string; appium?: boolean; report?: string };
}

/** How many ports a job or lease may reach on the session's machine. */
const REACH_MAX = 8;

/** A job's `reach`, or why not. */
export function readReach(reach: unknown): number[] | undefined {
  if (reach === undefined || reach === null) return undefined;
  if (!Array.isArray(reach)) throw new Error("reach is a list of ports on your machine");
  const ports = [...new Set(reach.map(readReachPort))];
  if (ports.length > REACH_MAX) throw new Error(`reach takes at most ${REACH_MAX} ports`);
  return ports.length ? ports : undefined;
}

/** A test's environment, or why not: names a shell would take, values as strings, and not too many of either. */
export function readEnv(env: unknown): Record<string, string> | undefined {
  if (env === undefined || env === null) return undefined;
  if (typeof env !== "object" || Array.isArray(env)) throw new Error("env is an object of names to values");
  const entries = Object.entries(env as Record<string, unknown>);
  if (entries.length > 100) throw new Error("env takes at most 100 variables");
  for (const [k, v] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(k)) throw new Error(`${k.slice(0, 40)} is not a variable's name`);
    if (typeof v !== "string" || v.length > 8192) throw new Error(`${k}'s value is a string of at most 8192 characters`);
  }
  return Object.fromEntries(entries) as Record<string, string>;
}

/** How long a call holds a job, queued and running, before handing back its id (AFK-630, 9 Oct). */
export const JOB_HOLD_MS = 20 * 60_000;

/**
 * How long `GET /api/macs/jobs/<id>?wait=1` holds over HTTP (AFK-940, AFK-5067): under the tightest
 * hop between a cell pod and the hub, the hub's machines door, which cuts a request at 60 s
 * (`deploy/hub/chart/templates/door.yaml`); integration's nginx door allows 70 s and the cell agent's
 * runner forwarder 600 s. So a script's plain fetch always gets an answer, the job still running
 * where it is, and waits again.
 */
export const HTTP_HOLD_MS = 50_000;

/**
 * Queue a build or test for a session's repo, refused at once where it is malformed or no Mac could take it.
 * `record` makes a journey's run its recording (AFK-1864): afk's recorder asks it, and no session's request can.
 * `changedPaths` is the lander's list of what a check's landing changes (AFK-3257), likewise the lander's alone.
 */
export async function submitBuild(kind: Exclude<MacJobKind, "simulator">, sessionId: string, productId: string, r: BuildRequest, opts: { record?: MacRecordSpec; changedPaths?: string[] } = {}): Promise<MacJob> {
  const product = await getProduct(productId);
  if (!product) throw new Error("this session has no product");
  const repo = product.repos.find((x) => x.name === r.repo || repoDirName(x.name) === repoDirName(r.repo));
  if (!repo) throw new Error(`${product.name} has no repo ${r.repo}: it has ${product.repos.map((x) => x.name).join(", ")}`);
  if (kind === "build" && !r.scheme) throw new Error("a build names its scheme");
  if (kind === "test" && !r.scheme && !r.swiftPackage) throw new Error("a test names its scheme, or a Swift package to run swift test in");
  if (r.journey && (kind !== "test" || !r.scheme || r.swiftPackage)) throw new Error("a journey is a test that names the scheme of the app it runs against, and no Swift package");
  if (r.journey && (!r.journey.run.trim() || !r.journey.device.trim())) throw new Error("a journey names the command it runs and the simulator's device type");
  if (r.journey?.report !== undefined && (path.isAbsolute(r.journey.report) || r.journey.report.split("/").includes(".."))) throw new Error("a journey's report is a path in the repo");
  if (r.project && r.workspace) throw new Error("name a project or a workspace, not both");
  const env = readEnv(r.env);
  const reach = readReach(r.reach);
  if (env && kind !== "test") throw new Error("env is a test's: a build takes build settings in extraArgs");
  if (r.signing !== undefined) {
    if (kind !== "build") throw new Error("signing is a build's: a device build signed to install on a till");
    const held = await credentialsForSession(sessionId);
    if (!held?.credentials.some((c) => c.envVar === r.signing)) {
      throw new Error(`no credential ${r.signing} reaches this session's job: development signing is a working credential of the product, which the ops manager makes`);
    }
  }
  const what = r.scheme ?? r.swiftPackage!;
  const label = kind === "build" ? `Build · ${what}${r.configuration ? ` (${r.configuration})` : ""}` : `${r.journey ? "Journeys" : "Test"} · ${what}`;
  // A job that names no ref builds main, by the name afk's remote gives it.
  const main = r.ref?.trim() ? null : await mainNameOf(bareRepoPath(product.slug, repo.name));
  if (!r.ref?.trim() && !main) throw new Error(`${repo.name}: ${MAIN_UNREAD}`);
  const spec = {
    repo: { slug: product.slug, name: repoDirName(repo.name), remotePath: `/git/${product.slug}/${repoDirName(repo.name)}.git` },
    ref: r.ref?.trim() || main!,
    steps: r.steps ?? [],
    project: r.project ?? null,
    workspace: r.workspace ?? null,
    scheme: r.scheme ?? null,
    configuration: r.configuration ?? null,
    // A signed build is a device build unless it says otherwise.
    sdk: r.sdk ?? (r.signing ? "iphoneos" : "iphonesimulator"),
    destination: r.destination ?? (r.signing ? "generic/platform=iOS" : null),
    swiftPackage: r.swiftPackage ?? null,
    extraArgs: r.extraArgs ?? [],
    ...(env ? { env } : {}),
    ...(r.journey ? { journey: { run: r.journey.run, device: r.journey.device.trim(), appium: r.journey.appium === true, report: r.journey.report ?? null, ...(opts.record ? { record: opts.record } : {}) } } : {}),
    ...(r.signing ? { signing: { source: "working", envVar: r.signing } } : {}),
    // The side port the agent dials back on, as a tunnel's task names it.
    ...(r.forward ? { forward: { ...r.forward, port: ptyPort() } } : {}),
    // The session's own ports, through the same side port, keyed by this job (AFK-896).
    ...(reach ? { reach, reachPort: ptyPort() } : {}),
    ...(opts.changedPaths ? { changedPaths: opts.changedPaths } : {}),
  } satisfies BuildSpec;
  // Warmth: where this repo last built, its DerivedData is.
  const recent = [...(await liveMacJobs()), ...(await macJobsEndedSince(new Date(Date.now() - 2 * 24 * 3_600_000).toISOString(), 200))];
  const warm = recent.find((j) => j.kind !== "simulator" && j.macId && (j.spec.repo as { remotePath?: string } | undefined)?.remotePath === spec.repo.remotePath);
  return submit({
    kind,
    sessionId,
    label,
    needs: { ...(r.xcode ? { xcode: r.xcode } : {}), ...(warm?.macId ? { preferMac: warm.macId } : {}) },
    spec,
  });
}

/** What a caller over HTTP does to wait on a job again (AFK-940). */
export const waitAgainOverHttp = (id: string) =>
  `GET /api/macs/jobs/${id}?wait=1 to wait on it again (\`node mac.mjs job ${id}\` does)`;

/**
 * A job as a session reads it: where it is, the tail of its log, and what it made. `waitAgain` is
 * what its note says to do with a job still queued or running.
 */
export async function jobReport(
  job: MacJob,
  logLines = 60,
  waitAgain = "call mac_job with this job to wait on it again",
  line?: Line,
): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = { job: job.id, kind: job.kind, label: job.label, state: job.state };
  if (job.state === "queued") out.line = await lineOf(job, line);
  if (job.macId) out.mac = job.macId;
  if (job.result) out.result = job.result;
  // What afk tunnels to the lease (AFK-681, AFK-695): its companion for
  // `idb --companion`, its web inspector, and its Appium where it has one.
  if (job.kind === "simulator" && leaseUp(job) && job.macId) Object.assign(out, leaseEndpoints(job));
  if (job.kind === "test" && job.result?.xcresult) out.xcresult = `/api/macs/jobs/${job.id}/files/xcresult`;
  // The row keeps the log's tail; the whole of it is on the Mac (AFK-8995).
  if ((job.kind === "build" || job.kind === "test") && job.macId) out.wholeLog = `/api/macs/jobs/${job.id}/files/log`;
  if (job.error) out.error = job.error;
  if (job.log && logLines > 0) out.log = job.log.split("\n").slice(-logLines).join("\n");
  if (job.state === "queued" || job.state === "running") {
    const waiting = job.kind === "printer" ? "waiting for its printer" : job.kind === "till" ? "waiting for its till" : "waiting for a slot";
    out.note = `Still ${job.state === "queued" ? waiting : "running"}: ${waitAgain}.`;
  }
  return out;
}

/** Each of a list of jobs' reports, the line they wait in read once however many wait (AFK-1744). */
export async function jobReports(jobs: MacJob[], logLines: number): Promise<Record<string, unknown>[]> {
  const line = jobs.some((j) => j.state === "queued") ? await readLine() : undefined;
  return await Promise.all(jobs.map((j) => jobReport(j, logLines, undefined, line)));
}

/** Hold until a job ends, or the hold is up: no longer than a shell call may, for a call through afk-tool (AFK-7504). */
export function holdJob(jobId: string, ms = JOB_HOLD_MS): Promise<MacJob | null> {
  return awaitJob(jobId, (j) => JOB_ENDED.has(j.state) || j.state === "leased", commandHold(ms));
}

/** Hold until a Mac takes a job, or it ends, or `ms` is up: the job as it then stands, still queued where none took it (AFK-8842). */
export function holdJobTaken(jobId: string, ms: number): Promise<MacJob | null> {
  return awaitJob(jobId, (j) => j.state !== "queued", ms);
}

/** One of this session's jobs, or a refusal. */
export async function sessionJob(sessionId: string, jobId: string): Promise<MacJob> {
  const job = await getMacJob(jobId);
  if (!job || job.sessionId !== sessionId) throw new Error(`no job ${jobId} of this session's`);
  return job;
}

export { stopJob };

/** A session's jobs still queued, running or leased, oldest first. */
export async function liveJobsOfSession(sessionId: string): Promise<MacJob[]> {
  return (await macJobsOfSession(sessionId)).filter((j) => !JOB_ENDED.has(j.state));
}

/** One reach at a time per lease, so two calls never write over each other's ports. */
const reaching = new Map<string, Promise<unknown>>();

/**
 * Let one of the session's simulator leases reach a port on the session's
 * machine (AFK-896): its Mac listens on its own loopback, where the simulator
 * reaches it, and passes each connection back through afk to the port. The
 * answer's `url` is what the app is handed (`IDB_<NAME>=<url> idb launch`).
 * Asked again for the same port, it answers the same listener. It closes
 * with the lease.
 */
export async function reachFromLease(sessionId: string, leaseId: string | undefined, port: unknown): Promise<Record<string, unknown>> {
  const p = readReachPort(port);
  const mine = (await macJobsOfSession(sessionId)).filter((j) => j.kind === "simulator" && leaseUp(j));
  const lease = leaseId ? mine.find((j) => j.id === leaseId || j.result?.udid === leaseId) : mine.at(-1);
  if (!lease || !lease.macId) throw new Error(leaseId ? `no simulator lease ${leaseId} of yours is up` : "you have no simulator up: open_simulator first");
  // A page relay's port is its own lease's alone (AFK-11888).
  if ((await macJobsOfSession(sessionId)).some((j) => j.id !== lease.id && !JOB_ENDED.has(j.state) && relayOf(j)?.port === p)) {
    throw new Error(`port ${p} is another simulator's page relay, which only that lease reaches`);
  }
  const before = reaching.get(lease.id) ?? Promise.resolve();
  const now = before.catch(() => {}).then(async () => {
    const job = (await getMacJob(lease.id)) ?? lease;
    const given = (job.result?.reach ?? {}) as Record<string, number | null>;
    if (!reachOf(job).includes(p) && reachOf(job).length >= REACH_MAX) throw new Error(`a lease reaches at most ${REACH_MAX} ports`);
    // Allowed before the Mac listens, so its first connection is let through.
    if (!(String(p) in given)) await updateMacJob(job.id, { result: { ...(job.result ?? {}), reach: { ...given, [p]: given[p] ?? null } } }, "live");
    const answer = await askMac(lease.macId!, "reach", { jobId: lease.id, service: SESSION_SERVICE, port: p, sidePort: ptyPort() });
    const localPort = Number(answer.localPort);
    if (!Number.isInteger(localPort) || localPort <= 0) throw new Error("the lease's Mac did not say where it listens");
    const fresh = (await getMacJob(lease.id)) ?? job;
    await updateMacJob(lease.id, { result: { ...(fresh.result ?? {}), reach: { ...((fresh.result?.reach ?? {}) as object), [p]: localPort } } }, "live");
    return { lease: lease.id, port: p, host: "127.0.0.1", localPort, url: `http://127.0.0.1:${localPort}` };
  });
  reaching.set(lease.id, now);
  try {
    return await now;
  } finally {
    if (reaching.get(lease.id) === now) reaching.delete(lease.id);
  }
}

/**
 * Install a build's app on one of the session's leased simulators, wherever
 * each one is (AFK-695): the build's Mac sends it through afk to the lease's.
 */
export async function installBuild(sessionId: string, buildId: string, leaseId?: string): Promise<Record<string, unknown>> {
  const build = await sessionJob(sessionId, buildId);
  if (build.kind !== "build" || build.state !== "done") throw new Error(`job ${buildId} is not a finished build (it is a ${build.kind}, ${build.state})`);
  if (typeof build.result?.app !== "string") throw new Error("that build made no .app to install");
  const mine = await macJobsOfSession(sessionId);
  const sims = mine.filter((j) => j.kind === "simulator" && leaseUp(j));
  const tills = mine.filter((j) => j.kind === "till" && leaseUp(j));
  // Named, either kind; unnamed, the newest simulator, else the newest till (AFK-645).
  const lease = leaseId ? [...sims, ...tills].find((j) => j.id === leaseId) : (sims.at(-1) ?? tills.at(-1));
  if (!lease) throw new Error(leaseId ? `no lease ${leaseId} is up` : "you have no simulator or till up: open_simulator or open_till first");
  if (lease.kind === "till") {
    if (!build.result?.signedAs) throw new Error("that build was not signed: a till takes a device build signed with the product's development signing (mac_build with sdk iphoneos and signing)");
    const till = await tillOfLease(lease);
    return { lease: lease.id, build: build.id, till: till.name, ...(await installOnLease(build, lease, till.device)) };
  }
  const result = await installOnLease(build, lease);
  return { lease: lease.id, build: build.id, ...result };
}
