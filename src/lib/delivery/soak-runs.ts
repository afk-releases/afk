import { chmod, mkdir } from "node:fs/promises";
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { agentHeardSince } from "../cells/agent-gap";
import { placeFor, checkShell } from "../check-place";
import { CHECKS_PATH, parseChecks, type Check } from "../checks";
import { callTool } from "../declared-tools";
import { AFK_JOB } from "../tool-callers";
import type { Delivery } from "../domain/declared-tools";
import type { Product } from "../domain/products";
import { isLostTask } from "../dial-out/mailbox";
import { podStagingRun, roomWaitMs } from "../journey-replay";
import { nudge } from "../live";
import { LOAD_PATH, readLoadReport, type LoadFile } from "../load-spec";
import { log } from "../log";
import { soakLineFor } from "../ops-wakes";
import { redactText, redactValue, type Rules } from "../redaction";
import { currentRules } from "../redaction-rules";
import { removeTree } from "../remove-tree";
import { LANDER_ROOT } from "../repo-path";
import { getClient } from "../store/bound/clients";
import { claimSoakEvent, endSoakEvent, interruptSoakEvents, soakEventsOf } from "../store/bound/soak-events";
import type { SoakEndReport, SoakEvent } from "../store/soak-events";
import type { InFlightKind } from "../takeover-types";
import { ROUND_GAP_MS, type Round } from "./rounds";
import { loadFileOf, restartRefusal, show, type LoadAt } from "./soak-reads";
import { tellProofSpend } from "./proof-spend";
import { tellBuildUnrun, tellSetupUnrun } from "./soak-build-tell";
import { RESTART_ANSWER_MS } from "./soak";
import type { StagingStep } from "./staging";

/**
 * What afk makes happen on a staging place during a candidate's soak
 * (AFK-5515, part 5 of AFK-5244's plan; settled with AFK-5244 on 9 Nov
 * 2026), from the replays clock's tick of each staging step
 * (`staging-rounds.ts`), between journey rounds:
 *
 * - **The load.** Once each round ends, unless it refused the candidate, the
 *   product's own load command (`.afk/load.yaml`, at the candidate's commit)
 *   runs once against the place's URL, in a pod in the product's cell, as a
 *   round's replay runs (no copy, the declared check's image, memory and
 *   timeout, or the load file's own `timeout:`, AFK-12647), leaving the cell
 *   as a replay does, so it reaches the place past its door (AFK-6584). Its
 *   `load`, `memory`, `crashes`, `stalls`, `proof` and `proof-cause` lines
 *   are kept on its row; its `proof-spend` line is kept in no column, and
 *   only tells (below).
 * - **A load run the line loses** (AFK-12657): its pod lost with the cell's
 *   agent at a restart, ended by its node, or never placed for want of room,
 *   runs again on the same row once the agent has been heard since, up to
 *   {@link LOAD_TRIES} pods in all and never once the next round is due.
 *   Past either it ends `lost`, which no line counts and none reads as the
 *   candidate's, and the next round's own load run takes over. A run whose
 *   command ended other than 0, or whose pod was killed at its memory
 *   limit, ends `failed`, and isn't run again.
 * - **A restart.** Once that round's load run has ended, where the place's
 *   `soak:` line names `restarts N with <tool>` and fewer than N have been
 *   carried, afk calls the tool on the place as job `afk`, and the restart
 *   counts once the call ended ok and the place answered within
 *   {@link RESTART_ANSWER_MS}.
 * - **The proof's key.** Where a load run reports the place's release proof
 *   key near its month's limit, the ops manager is told (`proof-spend.ts`,
 *   AFK-11646).
 * - **Rounds wait** while either runs: its row stays running from its start
 *   until the place answered or the wait ran out, and the tick asks no
 *   round's attempt meanwhile, so a restart never reads as lost attempts.
 *
 * Each is one row in `soak_events`, one of each kind per round, which the
 * soak's lines read (`soak.ts`). Nothing here judges the soak.
 */

const run = promisify(execFile);
const short = (sha: string) => sha.slice(0, 7);
/** How long afk waits on a restart tool's call to end. */
const RESTART_CALL_MS = 30 * 60_000;
/** How often the place is asked whether it answers again, after a restart. */
const ANSWER_EVERY_MS = 15_000;
/**
 * The most pods a round's load run takes, where the line loses it
 * (AFK-12657). The wait for the cell's agent and the next round's due time
 * bound the time a lost run spends; this bounds the pods, and so the waits
 * for room, a cell that keeps losing them is asked for. The place runs no
 * pod again on this path, so 3 is the first pod and two more after the
 * agent is heard again: one restart mid-run and one more while it settles,
 * as on 1 Dec 2026, when two of a soak's first three load runs were lost to
 * an agent killed again and again. Past it the next round's own run takes
 * over.
 */
export const LOAD_TRIES = 3;
/** How often afk asks whether the cell's agent has been heard again, after the line lost a load run. */
const AGENT_BACK_EVERY_MS = 10_000;

/** Whether the place answers: any status below 500. */
async function answers(url: string): Promise<boolean> {
  try {
    const r = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
    return r.status < 500;
  } catch {
    return false;
  }
}

/** For the suite: what a restart's answer and a load's run are read with. */
export interface SoakRunWorld {
  answers: (url: string) => Promise<boolean>;
  callRestart: (product: Product, tool: string, place: string) => Promise<{ state: string; id: string; reason: string | null; output: string | null }>;
  runLoad: (product: Product, at: Extract<LoadAt, { file: LoadFile }>, url: string, event: SoakEvent) => Promise<LoadRun>;
  /** Whether the agent in the cell that serves the product has been heard since `since`: true where no cell serves it. */
  heardSince: (product: Product, since: number) => Promise<boolean>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

const platformRunWorld: SoakRunWorld = {
  answers,
  callRestart: async (product, tool, place) => {
    const out = await callTool(product, { tool, step: place, args: {} }, { sessionId: null, job: AFK_JOB }, undefined, undefined, RESTART_CALL_MS);
    return { state: out.state, id: out.call.id, reason: out.call.reason, output: out.call.output };
  },
  runLoad: (product, at, url, event) => loadInCell(product, at, url, event),
  heardSince: async (product, since) => {
    const cellId = product.clientId ? ((await getClient(product.clientId))?.cellId ?? null) : null;
    return !cellId || agentHeardSince(cellId, since);
  },
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => Date.now(),
};

let world: SoakRunWorld = platformRunWorld;
/** For the suite: run the soak's events with a stand-in. */
export function setSoakRunWorldForTests(w: Partial<SoakRunWorld> | null): void {
  world = w ? { ...platformRunWorld, ...w } : platformRunWorld;
}

/**
 * The load command as the pod runs it, its `afk-soak:` lines moved to the end
 * of its output: a pod's output comes back cut to its last 16,000 characters
 * (`OUTPUT_TAIL`), so a report printed early by a chatty command would be
 * lost, and `load-spec.ts` lets the command print it anywhere. Its exit
 * stands as the command's.
 */
export function reportLast(command: string): string {
  const line = "'^[[:space:]]*afk-soak:'";
  return [
    `out="\${TMPDIR:-/tmp}/afk-load.$$"`,
    `( ${command}
) >"$out" 2>&1`,
    "c=$?",
    `grep -vE ${line} "$out"`,
    `grep -E ${line} "$out"`,
    'rm -f "$out"',
    "(exit $c)",
  ].join("; ");
}

/** A load run's end: whether it exited 0, and its output; `lost`, where the line lost its pod rather than its command ending, says how (AFK-12657). */
export interface LoadRun {
  ok: boolean;
  output: string;
  lost?: string;
}

/** How the line lost a pod: the place's last `[afk] lost to the line:` line, else its output's last line. */
export function lostWhy(output: string): string {
  const said = [...output.matchAll(/\[afk\] lost to the line: (.*)/g)].at(-1)?.[1];
  return said ?? output.trim().split("\n").at(-1) ?? "";
}

/** The checks file at the candidate's commit, and the check its load file names: or why the load can't run in it. */
async function loadCheckOf(at: Extract<LoadAt, { file: LoadFile }>): Promise<{ checks: ReturnType<typeof parseChecks>; check: Check } | { why: string }> {
  const checksText = await show(at.bare, at.sha, CHECKS_PATH);
  let checks: ReturnType<typeof parseChecks> | null = null;
  try {
    checks = checksText === null ? null : parseChecks(checksText);
  } catch {
    checks = null;
  }
  const check = checks?.checks.find((c) => c.name === at.file.check);
  if (!checks || !check) return { why: `${CHECKS_PATH} at ${short(at.sha)} declares no check ${at.file.check}, which ${LOAD_PATH}'s check: names` };
  if (check.where !== "image") return { why: `its check ${at.file.check} runs on a Mac, and a load runs in a check that runs in an image` };
  return { checks, check };
}

/**
 * How the line lost a load run's pod rather than its command ending it
 * (AFK-12657): lost with its cell's agent or its node, its task lost with a
 * restarting agent, or no room for it; undefined where the line didn't.
 */
function lostOf(outcome: { state: string; output: string; room?: true; lostTask?: boolean; lineLost?: { why: string; oom: boolean } }): string | undefined {
  if (outcome.lostTask) return `its cell's agent lost the task that starts its pod: ${outcome.output}`;
  // A kill at its memory limit is the load command's own, as the place decides it (`oom`), which a run again meets too: it ends failed.
  if (outcome.lineLost?.oom) return undefined;
  if (outcome.state === "interrupted") return outcome.lineLost?.why ?? lostWhy(outcome.output);
  if (outcome.room) return `its cell had no room for its pod within its wait: ${lostWhy(outcome.output)}`;
  return undefined;
}

/** The product's load command in a pod in its cell, against the place: whether it exited 0, and its output. */
async function loadInCell(product: Product, at: Extract<LoadAt, { file: LoadFile }>, url: string, event: SoakEvent): Promise<LoadRun> {
  const declared = await loadCheckOf(at);
  if ("why" in declared) return { ok: false, output: declared.why };
  const { checks, check } = declared;
  const scratch = path.join(/*turbopackIgnore: true*/ LANDER_ROOT, product.slug, ".trees", `soak-${event.id.slice(0, 8)}`);
  const clone = path.join(/*turbopackIgnore: true*/ scratch, "clone");
  const out = path.join(/*turbopackIgnore: true*/ scratch, "out");
  try {
    await removeTree(scratch);
    await mkdir(out, { recursive: true });
    await chmod(out, 0o777);
    const cloned = await run("git", ["clone", "--quiet", "--shared", "--no-checkout", at.bare, clone], { cwd: scratch, timeout: 60_000 }).then(
      () => true,
      () => false,
    );
    if (!cloned) return { ok: false, output: `afk couldn't clone ${at.repo} to run its load` };
    const loadCheck = { ...check, timeoutMs: at.file.timeoutMs ?? check.timeoutMs, run: podStagingRun(at.file.baseUrl, url, reportLast(at.file.run), { limitBytes: check.memoryBytes }, ""), report: null, handsBack: null, paths: null };
    const repo = product.repos.find((x) => x.name === at.repo) ?? product.repos[0];
    const ctx = { product, repo, clone, bare: at.bare, sha: at.sha, mainSha: at.sha, landingId: null, sessionId: null, trigger: "schedule" as const, shell: await checkShell() };
    const outcome = await placeFor(product)
      // It leaves the cell as a replay (AFK-5517), so the gateway puts in the place's driver token, as for a round's.
      .record(ctx, checks, loadCheck, { kit: null, out, test: { file: LOAD_PATH, name: "load" }, roomMs: roomWaitMs(), replay: true })
      .catch((e: Error) => ({ state: "error" as const, output: e.message, lostTask: isLostTask(e) }));
    const lost = lostOf(outcome);
    if (lost !== undefined) return { ok: false, output: outcome.output, lost };
    // The pod asks the place once first, and says so where it didn't answer (`podStagingRun`, exit UNREACHED_EXIT).
    if (/\[afk\] the staging place didn't answer/.test(outcome.output)) return { ok: false, output: `it couldn't reach ${url}:\n${outcome.output.split("\n").slice(-20).join("\n")}` };
    return { ok: outcome.state === "passed", output: outcome.output };
  } finally {
    await removeTree(scratch).catch(() => {});
  }
}

const tailOf = (output: string, lines = 30) => output.split("\n").slice(-lines).join("\n");

/** Words for the record, with what redaction takes out taken out. */
async function said(text: string): Promise<string> {
  return redactText(text, await currentRules()).text.slice(0, 4000);
}

/**
 * Whether the cell's agent has been heard since `since`, asked until it has
 * or `dueAt` comes (AFK-12657): a load run lost with a restarting agent
 * waits for it rather than spending its tries while it is away.
 */
async function agentBack(product: Product, since: number, dueAt: number): Promise<boolean> {
  for (;;) {
    if (world.now() >= dueAt) return false;
    if (await world.heardSince(product, since)) return true;
    await world.sleep(AGENT_BACK_EVERY_MS);
  }
}

/** Where a round's load run goes, and when the next round is due, past which it isn't tried again (AFK-12657). */
export interface LoadAsk {
  at: Extract<LoadAt, { file: LoadFile }>;
  url: string;
  dueAt: number;
}

/** What a load run's tries came to (AFK-12657): the end the line didn't lose, after the pods it did, or those pods and why it tried no more. */
type Tried = { run: LoadRun; lost: string[] } | { run: null; lost: string[]; stop: string };

const podsWord = (n: number) => (n === 1 ? "its pod" : `each of its ${n} pods`);

/** A load run tried until the line doesn't lose it, up to {@link LOAD_TRIES} pods and none once the next round is due, each after the cell's agent is heard again. */
async function tryLoad(product: Product, ask: LoadAsk, event: SoakEvent): Promise<Tried> {
  const lost: string[] = [];
  for (;;) {
    const run = await world.runLoad(product, ask.at, ask.url, event);
    if (run.lost === undefined) return { run, lost };
    lost.push(run.lost);
    if (lost.length >= LOAD_TRIES) return { run: null, lost, stop: podsWord(LOAD_TRIES) };
    if (!(await agentBack(product, world.now(), ask.dueAt))) return { run: null, lost, stop: `${podsWord(lost.length)}, and the next round was due, whose own load run takes over` };
    log.info("soak", `${product.slug}'s load run after round ${event.round} on ${event.target} was lost to the line, so it runs again: ${run.lost}`);
  }
}

/** What a run that ended after the line lost its earlier pods says of them, or null where it lost none. */
const ranAgain = (lost: string[]) => (lost.length === 0 ? null : `run again after the line lost ${lost.length === 1 ? "its first pod" : `its first ${lost.length} pods`}: ${lost.at(-1)}`);

/** The heap, external and native memory a run reported (AFK-13490), as its log line says them. */
const heldWords = (report: ReturnType<typeof readLoadReport>) =>
  [
    ["heap", report.heapMib],
    ["external", report.externalMib],
    ["native", report.nativeMib],
  ]
    .filter(([, n]) => n !== null)
    .map(([word, n]) => `, ${word} ${n} MiB`)
    .join("");

/** A load run's report, as its log line says it. */
const reportWords = (report: ReturnType<typeof readLoadReport>) =>
  `load ${report.load ?? "-"}, memory ${report.memoryMib ?? "-"} MiB${heldWords(report)}, crashes ${report.crashes ?? "-"}, stalls ${report.stalls ?? "-"}${report.proof ? `, proof ${report.proof.state}` : ""}${report.build ? `, build ${report.build.state}` : ""}${report.setup ? `, setup ${report.setup.state}` : ""}`;

/** A run's ends as the hub keeps them (AFK-13579): every field read against afk's redaction, a lease error above all, since it crosses from the place's store. */
export function keptEnds(ends: SoakEndReport[] | null, rules: Rules): SoakEndReport[] | null {
  return ends ? redactValue(ends, rules).value : null;
}

/**
 * One load run to its end. A pod the line loses runs again on the same row
 * (AFK-12657), as the module's comment says, and past its tries the row
 * ends `lost`. Never throws.
 */
export async function runLoadEvent(product: Product, ask: LoadAsk, event: SoakEvent): Promise<void> {
  try {
    const tried = await tryLoad(product, ask, event);
    if (!tried.run) {
      await endSoakEvent(event.id, { state: "lost", error: await said(`the line lost ${tried.stop}, so it counts nothing of the candidate's: ${tried.lost.at(-1)}`) });
      log.info("soak", `${product.slug}'s load run after round ${event.round} on ${event.target} ended lost: the line lost ${tried.stop}`);
      return;
    }
    const again = ranAgain(tried.lost);
    const r = tried.run;
    if (!r.ok) {
      await endSoakEvent(event.id, { state: "failed", error: await said([`the load run ended other than 0:\n${tailOf(r.output)}`, ...(again === null ? [] : [`[afk] ${again}`])].join("\n")) });
      log.info("soak", `${product.slug}'s load run after round ${event.round} on ${event.target} failed`);
      return;
    }
    const report = readLoadReport(r.output);
    const rules = await currentRules();
    // The setup's why and tail cross from the place's own output, read against afk's redaction as an end's are (AFK-14021).
    await endSoakEvent(event.id, { state: "passed", ...report, ends: keptEnds(report.ends, rules), setup: report.setup ? redactValue(report.setup, rules).value : null, note: again });
    log.info("soak", `${product.slug}'s load run after round ${event.round} on ${event.target} reported ${reportWords(report)}`);
    // The proof's key near its month's limit, where the place said (AFK-11646).
    await tellProofSpend(product, event.target, report.proofSpend);
    // A build staging itself kept from running, where the place said (AFK-12618).
    await tellBuildUnrun(product, { target: event.target, version: event.version }, report.build);
    // A run of afk's setup staging itself kept from a verdict, where the place said (AFK-14021).
    await tellSetupUnrun(product, { target: event.target, version: event.version }, report.setup);
  } catch (e) {
    await said(`afk couldn't run it: ${(e as Error).message}`)
      .then((error) => endSoakEvent(event.id, { state: "failed", error }))
      .catch((err) => log.warn("soak", `couldn't end ${product.slug}'s load run after round ${event.round}: ${(err as Error).message}`));
  } finally {
    nudge();
  }
}

/** One restart to its end: the tool's call, then the place answering again. Never throws. */
export async function runRestartEvent(product: Product, tool: string, url: string, event: SoakEvent): Promise<void> {
  try {
    const call = await world.callRestart(product, tool, event.target);
    if (call.state !== "ok") {
      const why = call.state === "running" ? `its call didn't end within ${RESTART_CALL_MS / 60_000} minutes` : `its call ended ${call.state}${call.reason ? `: ${call.reason}` : ""}${call.output ? `\n${tailOf(call.output, 10)}` : ""}`;
      await endSoakEvent(event.id, { state: "failed", error: await said(`${tool} on ${event.target}: ${why}`), toolCallId: call.id });
      return;
    }
    const ended = world.now();
    while (world.now() - ended < RESTART_ANSWER_MS) {
      if (await world.answers(url)) {
        const s = Math.round((world.now() - ended) / 1000);
        await endSoakEvent(event.id, { state: "passed", toolCallId: call.id, note: `${event.target} answered ${s}s after ${tool} ended` });
        log.info("soak", `${event.target} of ${product.slug} carried a restart with ${tool} after round ${event.round}, answering ${s}s after`);
        return;
      }
      await world.sleep(ANSWER_EVERY_MS);
    }
    await endSoakEvent(event.id, { state: "failed", toolCallId: call.id, error: `${event.target} didn't answer at ${url} within ${RESTART_ANSWER_MS / 60_000} minutes of ${tool} ending, so the restart counts for nothing` });
  } catch (e) {
    await said(`afk couldn't restart it: ${(e as Error).message}`)
      .then((error) => endSoakEvent(event.id, { state: "failed", error }))
      .catch((err) => log.warn("soak", `couldn't end ${product.slug}'s restart after round ${event.round}: ${(err as Error).message}`));
  } finally {
    nudge();
  }
}

const g = globalThis as unknown as { __afkSoakRunsV1?: Set<Promise<void>> };
/** The soak events this process runs. On `globalThis`: the clocks and the routes are bundled apart. */
const running = (g.__afkSoakRunsV1 ??= new Set());
const track = (p: Promise<void>) => {
  running.add(p);
  // Each run ends its own row and never throws; the catch is for what it can't catch.
  void p.finally(() => running.delete(p)).catch((e) => log.warn("soak", `a soak event ended unexpectedly: ${(e as Error).message}`));
};

/** Settles once every soak event this server started has ended: for tests and scripts. */
export async function soakRunsSettled(): Promise<void> {
  while (running.size) await Promise.all([...running]);
}

/** What a staging step's soak did this tick: `busy` while an event runs, or one was started, so no round's attempt is asked. */
export type SoakTick = "busy" | "idle";

/**
 * A staging step's soak, each tick: while one of the candidate's events
 * runs, busy; else, once a round has ended and nothing has run after it, its
 * load run, then its restart. A round that refused the candidate ends its
 * soak, and a round under way waits for its end.
 */
export async function soakTick(product: Product, step: Pick<StagingStep, "staging">, candidate: Pick<Delivery, "version">, rounds: readonly Round[]): Promise<SoakTick> {
  const place = step.staging;
  const url = place.spec.place?.url;
  if (!url) return "idle";
  const line = await soakLineFor(product.id, place.name);
  if (!line) return "idle";
  const events = await soakEventsOf(product.id, place.name, candidate.version);
  if (events.some((e) => e.state === "running")) return "busy";
  const latest = rounds.at(-1);
  if (!latest || latest.state === "running" || latest.state === "refused") return "idle";
  const round = latest.round;
  const base = { productId: product.id, target: place.name, version: candidate.version, round };
  if (!events.some((e) => e.kind === "load" && e.round === round)) {
    const at = await loadFileOf(product, place, candidate.version);
    if ("file" in at) {
      const event = await claimSoakEvent({ ...base, kind: "load" });
      if (!event) return "busy";
      log.info("soak", `running ${product.slug}'s load against ${place.name} after round ${round} of ${short(candidate.version)}`);
      nudge();
      // The next round is due ROUND_GAP_MS after this one ended, and a load run lost to the line runs again only until then (AFK-12657).
      track(runLoadEvent(product, { at, url, dueAt: Date.parse(latest.endedAt!) + ROUND_GAP_MS }, event));
      return "busy";
    }
  }
  if (line.restarts && !events.some((e) => e.kind === "restart" && e.round === round)) {
    const carried = events.filter((e) => e.kind === "restart" && e.state === "passed").length;
    if (carried < line.restarts.count && !(await restartRefusal(product.id, place.name, line.restarts.tool))) {
      const event = await claimSoakEvent({ ...base, kind: "restart" });
      if (!event) return "busy";
      log.info("soak", `restarting ${place.name} of ${product.slug} with ${line.restarts.tool} after round ${round} of ${short(candidate.version)}`);
      nudge();
      track(runRestartEvent(product, line.restarts.tool, url, event));
      return "busy";
    }
  }
  return "idle";
}

/** A soak's events in flight (AFK-5515): one a previous lifetime was running never finished, and fails saying so, so the next round's soak runs afresh. */
export const soakEventsInFlight: InFlightKind = {
  name: "soaks' load runs and restarts",
  on: "hub",
  takeOver: async () => ({ resumed: 0, lost: await interruptSoakEvents() }),
};
