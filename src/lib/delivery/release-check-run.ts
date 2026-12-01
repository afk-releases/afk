import { execFile } from "node:child_process";
import { mkdir, mkdtemp } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { checkShell, placeFor, recorded, type CheckContext, type CheckOutcome } from "../check-place";
import { CHECKS_PATH, parseChecks, type Check, type ChecksFile } from "../checks";
import { CHILD_OUTPUT_BYTES } from "../child-output";
import type { CheckRun } from "../domain/chrome-status";
import type { Product } from "../domain/products";
import { bareRepoPath, prepareBare } from "../git-remote";
import { withNeeds } from "../landing-checks";
import { nudge } from "../live";
import { log } from "../log";
import { outsideCall } from "../call-via";
import { outsideRequest } from "../request-note";
import { spawnsAs } from "../spawn-holds";
import { outsideCount } from "../store/connection";
import { removeTree } from "../remove-tree";
import { LANDER_ROOT, repoDirName } from "../repo-path";
import { finishCheckRun, recordTestFileTimes } from "../store/bound/landings";
import { claimReleaseTell, recordReleaseFailures, releaseRunsAt, releaseRunsOf } from "../store/bound/release-runs";
import { parseTestReport, ReportError, testsRan, type ReportedTest, type TestReport } from "../test-report";
import { commitState, isRed, LOST, RED, undecidedSkip, type CheckGate } from "./release-check";
import { tellIncident } from "./release-check-incident";
import { LOST_MAX, lostHow } from "./release-check-lines";

/**
 * The release gate's runs (AFK-11878): a whole run of a check at a commit,
 * started where a judgement of a `check` gate asks for one, and what each
 * comes to. It runs in a clone of its own borrowing the bare's objects, as a
 * scheduled check's does, with the checks file read at that commit, the
 * check and what it needs, run unsharded and handed no changed-paths list,
 * recorded in `check_runs` as kind `release` with no landing.
 *
 * Once it ends: a pass or a red run has the evaluated deliveries' lines read
 * again; a red run files an incident (`release-check-incident.ts`); a run
 * the line lost runs again, up to `LOST_MAX` at its commit, and the last
 * tells the tech lead once. A red run's incident starts the search for the
 * landing that broke it (`release-check-search.ts`, AFK-11882), whose probes
 * run here too, handed the failing files (`runListed`).
 */

const exec = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string | null> {
  return exec("git", args, { cwd, timeout: 60_000, maxBuffer: CHILD_OUTPUT_BYTES }).then(
    (r) => r.stdout,
    () => null,
  );
}

/**
 * What the release gate keeps in this process, on globalThis so every bundle
 * shares it: the runs under way, by product, repo, check and commit, one at
 * a time at each; and what reads the evaluated deliveries' lines again once
 * a run ends, which the release gate's clock hands in as it starts
 * (`refreshCheckLines`, in `deliver.ts`, which imports this module).
 */
const g = globalThis as unknown as { __afkReleaseGate?: { runs: Set<string>; follow: ((productId: string) => Promise<unknown>) | null; search?: RedSearcher | null } };
const gate = () => (g.__afkReleaseGate ??= { runs: new Set(), follow: null });
const live = () => gate().runs;

/** Hand in what reads the lines again once a run ends: the release gate's clock does, as it starts. */
export function setCheckLinesFollower(follow: ((productId: string) => Promise<unknown>) | null): void {
  gate().follow = follow;
}

/** What starts the search for the landing that broke a told red run (AFK-11882): `startSearch` in `release-check-search.ts`, which imports this module. */
export type RedSearcher = (product: Product, gate: CheckGate, red: CheckRun) => void;

/** Hand in what searches for the landing that broke a red run: the release gate's clock does, as it starts. */
export function setRedSearcher(search: RedSearcher | null): void {
  gate().search = search;
}

const keyOf = (productId: string, gate: CheckGate, sha: string) => `${productId}/${gate.repo}/${gate.check}@${sha}`;

/** What a run's end does, handed in so a test can stand in for the store's tellers. */
export interface ReleaseRunWorld {
  /** Read the product's evaluated deliveries' `check` lines again (`refreshCheckLines`). */
  refresh: (productId: string) => Promise<unknown>;
  /** Tell the tech lead of the third lost run, once. */
  tellLost: (product: Product, gate: CheckGate, sha: string, lost: CheckRun[]) => Promise<void>;
  /** Start the search for the landing that broke a red run, once its incident is told (AFK-11882). */
  search: RedSearcher;
}

/** The platform's: `deliver.ts`'s refresh, the tech lead's saved words, each loaded as it is asked for, and the search the clock handed in. */
export const platformReleaseRunWorld: ReleaseRunWorld = {
  refresh: async (productId) => gate().follow?.(productId),
  search: (product, gate_, red) => gate().search?.(product, gate_, red),
  tellLost: async (product, gate, sha, lost) => {
    const [{ tellRole }, { releaseRunsLostTask }] = await Promise.all([import("../role-words"), import("../wakes")]);
    const runs = lost.map((r) => ({ id: r.id, how: lostHow(r), tail: (r.output ?? "").trim().split("\n").at(-1)?.slice(0, 200) ?? "" }));
    await tellRole(
      { productId: product.id, job: "tech_lead" },
      `release-runs-lost:${gate.repo}/${gate.check}@${sha}`,
      { message: releaseRunsLostTask({ product: product.name, repo: gate.repo, check: gate.check, sha, runs }), event: { type: "release_runs_lost", payload: { repo: gate.repo, check: gate.check, sha, runs: lost.map((r) => r.id) } } },
      { wakeLabel: "Release gate" },
    );
  },
};

/**
 * Start a whole run of `gate`'s check at `sha`, unless this server runs one
 * there already: true where it started one. It runs on past the call, and
 * never throws: what it couldn't run is recorded as its run's error.
 */
export function startReleaseRun(product: Product, gate: CheckGate, sha: string, world: ReleaseRunWorld = platformReleaseRunWorld): boolean {
  const key = keyOf(product.id, gate, sha);
  if (live().has(key)) return false;
  live().add(key);
  // Its own work, never the call's that asked it (Verification standard 2.44): no request note, call mark or count of the caller's, and its processes the release gate's.
  void detached(() =>
    runWhole(product, gate, sha)
      .then(async (outcome) => {
        live().delete(key);
        await afterRun({ product, gate, sha }, outcome, world);
      })
      .catch((e: unknown) => log.error("release-gate", `the whole ${gate.check} of ${product.slug}/${gate.repo} at ${sha.slice(0, 7)} couldn't run`, e))
      .finally(() => live().delete(key)),
  );
  return true;
}

/** Run `fn` outside the call, request and count that started it, its processes spawned as the release gate's. */
export function detached<T>(fn: () => T): T {
  return outsideCall(() => outsideRequest(() => outsideCount(() => spawnsAs("release gate", fn))));
}

/** The check and what it needs, in the file's order, each run unsharded: a release run runs the check whole. */
export function wholeChecks(file: ChecksFile, name: string): Check[] | null {
  if (!file.checks.some((c) => c.name === name)) return null;
  const runs = withNeeds(file.checks, [name]);
  return file.checks.filter((c) => runs.has(c.name)).map((c) => ({ ...c, shards: null }));
}

/** Run it whole, recorded, in a clone of its own: the check's outcome, and the report's tests. */
async function runWhole(product: Product, gate: CheckGate, sha: string): Promise<Ran> {
  const outcome = await runInClone(product, gate, sha, undefined);
  return { outcome, tests: await readReport(product, outcome) };
}

/**
 * A probe of the search for the landing that broke a red run (AFK-11882):
 * the check and what it needs at `sha`, handed `files` as its changed-paths
 * list, so it is recorded as kind `listed` and the gate never reads it as
 * whole. Its outcome, and its report where it handed one back that parses;
 * its file times are never kept, since a listed run is no whole run.
 */
export async function runListed(product: Product, gate: CheckGate, sha: string, files: string[]): Promise<{ outcome: CheckOutcome; report: TestReport | null }> {
  const outcome = await runInClone(product, gate, sha, files);
  const handed = handedReport(outcome);
  if (!handed) return { outcome, report: null };
  try {
    return { outcome, report: parseTestReport(handed.text) };
  } catch {
    return { outcome, report: null };
  }
}

/** The check and what it needs at `sha`, run in a clone of its own and recorded, handed `changed` where given: the gated check's outcome. */
async function runInClone(product: Product, gate: CheckGate, sha: string, changed: string[] | undefined): Promise<CheckOutcome> {
  const repo = product.repos.find((r) => r.name === gate.repo);
  if (!repo) throw new Error(`${product.name} has no repo ${gate.repo}`);
  const bare = bareRepoPath(product.slug, repo.name);
  await prepareBare(bare, repo.localPath);
  const trees = path.join(/*turbopackIgnore: true*/ LANDER_ROOT, product.slug, ".trees");
  await mkdir(trees, { recursive: true });
  const clone = await mkdtemp(path.join(/*turbopackIgnore: true*/ trees, `release-${repoDirName(repo.name)}-`));
  try {
    const ctx: CheckContext = { product, repo, clone, bare, sha, mainSha: sha, landingId: null, sessionId: null, trigger: "release", shell: await checkShell(), ...(changed ? { changed } : {}) };
    const read = await checksAt(trees, ctx, gate.check);
    if ("why" in read) return await recorded(ctx, gate.check, async () => ({ name: gate.check, state: "error", output: read.why }));
    const outcomes = await placeFor(product).run(ctx, read.file, read.checks);
    return await whySkipped(ctx, gate.check, outcomes);
  } finally {
    await removeTree(clone);
  }
}

/**
 * The gated check's outcome, a skip read for why (AFK-11878): skipped, and
 * red, only where a check it needs failed at this commit. A skip for a need
 * the line lost (interrupted, timed out, an error, stopped) is rewritten on
 * its row as that need's state, naming it, so it counts as lost and runs
 * again; and a gated check its place never reported is recorded skipped
 * where a need failed, else as an error the line lost.
 */
async function whySkipped(ctx: CheckContext, name: string, outcomes: readonly CheckOutcome[]): Promise<CheckOutcome> {
  const own = outcomes.find((o) => o.name === name);
  if (!own) return recordUnreported(ctx, name, outcomes);
  if (own.state !== "skipped") return own;
  if (needFailed(outcomes)) return markRedSkip(ctx, own);
  return recordLostSkip(ctx, own, outcomes);
}

/** A check of the run that failed: what makes a skip red. */
const needFailed = (outcomes: readonly CheckOutcome[]): CheckOutcome | undefined => outcomes.find((o) => o.state === "failed");

/** A gated check its place never reported, recorded: skipped, and red, where a need failed, else an error the line lost. */
async function recordUnreported(ctx: CheckContext, name: string, outcomes: readonly CheckOutcome[]): Promise<CheckOutcome> {
  const failed = needFailed(outcomes);
  if (failed) return markRedSkip(ctx, await recorded(ctx, name, async () => ({ name, state: "skipped", output: `${name} never ran: ${failed.name}, which it needs, failed` })));
  return recorded(ctx, name, async () => ({ name, state: "error", output: `${name} never ran: its place reported no outcome of it or of what it needs` }));
}

/** The row of a gated check the place finished skipped, where its outcome names none: the undecided skip at the run's commit. */
async function skippedRow(ctx: CheckContext, own: CheckOutcome): Promise<string | undefined> {
  return own.runId ?? (await releaseRunsAt(ctx.product.id, ctx.repo.name, own.name, [ctx.sha])).find(undecidedSkip)?.id;
}

/** A skip for a need that failed, decided red on its row: its failing files, none, mark it so (`isRed`). */
async function markRedSkip(ctx: CheckContext, own: CheckOutcome): Promise<CheckOutcome> {
  const runId = await skippedRow(ctx, own);
  if (runId) await recordReleaseFailures(runId, []);
  return { ...own, runId };
}

/** A skip for a need the line lost, rewritten on its row as that need's state, naming it. */
async function recordLostSkip(ctx: CheckContext, own: CheckOutcome, outcomes: readonly CheckOutcome[]): Promise<CheckOutcome> {
  const need = outcomes.find((o) => LOST.has(o.state));
  const state = need ? (need.state as Exclude<CheckRun["state"], "running">) : "error";
  const why = need ? `${need.name}, which it needs, ${lostHow({ state })}` : "a check it needs didn't pass";
  const output = `${own.output ?? ""}\n[afk] skipped as ${why}: the line lost it`.trim();
  const runId = await skippedRow(ctx, own);
  if (runId) await finishCheckRun(runId, state, output);
  return { ...own, state, output, runId };
}

/** A run's outcome, and the tests its report named. */
interface Ran {
  outcome: CheckOutcome;
  tests: ReportedTest[];
}

/** The checks file at the run's commit, cloned into its clone, and what of it the run runs; or why it can't run. */
async function checksAt(trees: string, ctx: CheckContext, name: string): Promise<{ file: ChecksFile; checks: Check[] } | { why: string }> {
  const at = `${ctx.repo.name}'s ${CHECKS_PATH} at ${ctx.sha.slice(0, 7)}`;
  if ((await git(trees, ["clone", "--quiet", "--shared", "--no-checkout", ctx.bare, ctx.clone])) === null) return { why: `afk couldn't clone ${ctx.repo.name}` };
  const text = await git(ctx.clone, ["show", `${ctx.sha}:${CHECKS_PATH}`]);
  if (text === null) return { why: `${ctx.repo.name} has no ${CHECKS_PATH} at ${ctx.sha.slice(0, 7)}` };
  try {
    const file = parseChecks(text);
    const checks = wholeChecks(file, name);
    return checks ? { file, checks } : { why: `${at} declares no check ${name}` };
  } catch (e) {
    return { why: `${at} doesn't parse: ${(e as Error).message}` };
  }
}

/** The report a run handed back and the run it is kept against, where it handed one back. */
function handedReport(o: CheckOutcome): { text: string; runId: string } | null {
  if (!o.report || "missing" in o.report) return null;
  return o.runId ? { text: o.report.text, runId: o.runId } : null;
}

/**
 * Its report, where it declares one: each test file's time kept against its
 * run, as a whole run's, and on a red run the files whose tests failed. The
 * report's tests, or none where it can't be read; never throws.
 */
async function readReport(product: Product, o: CheckOutcome): Promise<ReportedTest[]> {
  const handed = handedReport(o);
  if (!handed) return [];
  let report;
  try {
    report = parseTestReport(handed.text);
  } catch (e) {
    log.warn("release-gate", `${product.slug}: the whole ${o.name}'s report doesn't parse, as ${e instanceof ReportError ? e.message : "it couldn't be read"}`);
    return [];
  }
  await keepReport(handed.runId, o.state === "failed", report).catch((e) => log.warn("release-gate", `${product.slug}: the whole ${o.name}'s report wasn't kept`, e));
  return report.tests;
}

/** Keep a report's file times against its run, and a red run's failing files. */
async function keepReport(runId: string, red: boolean, report: TestReport): Promise<void> {
  if (report.files.length) await recordTestFileTimes(runId, report.files, testsRan(report), report.wholeFiles);
  if (red) await recordReleaseFailures(runId, failedFiles(report.tests));
}

/** The test files a report's failed tests are in, once each, in its order. */
export function failedFiles(tests: readonly ReportedTest[]): string[] {
  return [...new Set(tests.filter((t) => t.state === "failed" && t.file).map((t) => t.file!))];
}

/** One run's place: the product, the gate and the commit. */
interface RunAt {
  product: Product;
  gate: CheckGate;
  sha: string;
}

/** What a run's end does: refresh the lines, file the incident of a red run, run again what the line lost, or tell the tech lead. */
async function afterRun(at: RunAt, ran: Ran, world: ReleaseRunWorld): Promise<void> {
  const { outcome } = ran;
  if (RED.has(outcome.state)) await afterRed(at, outcome.runId, ran.tests, world);
  else if (outcome.state !== "passed" && (await afterLost(at, world)) === "again") return;
  await world.refresh(at.product.id);
  nudge();
}

/** A red run's incident, filed or seen again, where its run is recorded: failed, or skipped as a check it needs failed. */
async function afterRed({ product, gate, sha }: RunAt, runId: string | undefined, tests: ReportedTest[], world: ReleaseRunWorld): Promise<void> {
  const runs = await releaseRunsAt(product.id, gate.repo, gate.check, [sha]);
  // A place that recorded the skip itself hands back no run id: the newest red run at the commit no incident was told of is it.
  const run = runs.find((r) => r.id === runId) ?? runs.find((r) => isRed(r) && r.incident === null);
  if (!run) return;
  const ref = await tellIncident(product, gate, run, tests).catch((e) => log.error("release-gate", `${product.slug}: the incident of the whole ${gate.check} at ${sha.slice(0, 7)} wasn't filed`, e));
  if (ref) world.search(product, gate, { ...run, incident: ref });
}

/** A run that neither passed nor failed: run again where the line lost fewer than the bound, else tell the tech lead once. */
async function afterLost({ product, gate, sha }: RunAt, world: ReleaseRunWorld): Promise<"again" | "held"> {
  const s = commitState(await releaseRunsAt(product.id, gate.repo, gate.check, [sha]));
  if (s.kind !== "lost") return "held";
  if (s.lost.length < LOST_MAX) {
    // The line lost it: run again, telling nobody.
    startReleaseRun(product, gate, sha, world);
    return "again";
  }
  // Claimed on the run that made it the bound, so a run started past it by hand tells nobody again.
  if (await claimReleaseTell(s.lost[s.lost.length - LOST_MAX].id)) await world.tellLost(product, gate, sha, s.lost).catch((e) => log.warn("release-gate", `${product.slug}: the tech lead wasn't told of the whole ${gate.check}'s lost runs at ${sha.slice(0, 7)}`, e));
  return "held";
}

/**
 * What the release gate owes once a run ended where this server couldn't
 * say it (AFK-11878): the incident of each red run told of none, as a
 * restart between a run's end and its filing leaves it. Run by the release
 * gate's sweep over the gates a product's chains name.
 */
export async function tellUntold(product: Product, gate: CheckGate, untold: CheckRun[]): Promise<void> {
  for (const run of untold) await tellIncident(product, gate, run, []).catch((e) => log.error("release-gate", `${product.slug}: the incident of the whole ${gate.check} at ${run.sha.slice(0, 7)} wasn't filed`, e));
}

/**
 * Settle the skips a restart left undecided (AFK-11878): a gated check the
 * place finished skipped whose run this server no longer has under way, so
 * nobody will read why. Each is recorded interrupted, a run the line lost,
 * so it runs again and files nothing; a need that really failed holds it
 * red on the rerun. Run by the release gate's sweep.
 */
export async function settleSkips(product: Product, gate: CheckGate): Promise<number> {
  const left = (await releaseRunsOf(product.id, gate, "skipped", 50)).filter((r) => undecidedSkip(r) && !live().has(keyOf(product.id, gate, r.sha)));
  for (const r of left) await finishCheckRun(r.id, "interrupted", `${r.output ?? ""}\n[afk] skipped, and afk restarted before it read why a check it needs didn't pass: the line lost it`.trim());
  return left.length;
}
