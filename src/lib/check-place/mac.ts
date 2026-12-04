import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, rm } from "node:fs/promises";
import path from "node:path";
import type { Check } from "../checks";
import { bindForward, closeForward, forwardSpec, openForward, type ForwardTarget } from "../mac-service/forwards";
import { fetchJobFile } from "../mac-service/files";
import { holdJob, holdJobTaken, stopJob, submitBuild } from "../mac-service/session-jobs";
import { getMacJob, updateMacJob } from "../store/bound/macs";
import { log } from "../log";
import { JOB_ENDED, MAC_LOST, type MacJob, type MacRecordSpec } from "../mac-service/types";
import type { RecordingResult } from "../journey-blob";
import { keepBundle, RECORDING_MAX_BYTES, unpack } from "../recording-bundle";
import { removeTree } from "../remove-tree";
import { REPORT_MAX_BYTES } from "../test-report";
import { git, run } from "../run-command";
import { changedPathsFor, composedResult, reportsBack, stoppedOutcome, tail, type CheckContext, type CheckOutcome, type RecordMounts, type RecordOutcome } from "./shared";

/**
 * A journey run's report (AFK-1858), fetched from the Mac that kept it and
 * read to the lander's bound: its text, or why there is none, in fixed words
 * that never quote what the branch's code wrote.
 */
export async function jobReport(job: MacJob, declared: string, fetch: typeof fetchJobFile = fetchJobFile): Promise<{ text: string } | { missing: string }> {
  if (job.result?.report !== true) return { missing: `the check wrote no report at ${declared}` };
  try {
    const { body } = await fetch(job, "report");
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength;
      if (size > REPORT_MAX_BYTES) return { missing: `its report at ${declared} is past the ${REPORT_MAX_BYTES / 1024 ** 2} MiB the lander reads` };
      chunks.push(chunk);
    }
    return { text: Buffer.concat(chunks).toString("utf8") };
  } catch {
    return { missing: `its report at ${declared} couldn't be fetched from the Mac` };
  }
}

/**
 * A journey run's recording (AFK-3651), as its Mac job composed it: only
 * the clip and what the run came to, sent by the Mac as a recording's
 * bundle of plain files (`recording-bundle.ts`) and kept within its cap,
 * then unpacked into `into`, which must be empty, and read as untrusted
 * (`composedResult`). Nothing the product's code wrote is read here: the
 * job read and composed it where it ran, so a hub never parses it. Null
 * where it came back, else why not, in fixed words.
 */
export async function receiveComposed(job: MacJob, into: string, fetch: typeof fetchJobFile = fetchJobFile): Promise<{ recording: RecordingResult } | { error: string }> {
  if (job.result?.composed !== true) return { error: notComposed(job) };
  const bundle = `${into}.bundle`;
  try {
    await mkdir(into, { recursive: true });
    const fetched = await fetch(job, "composed").catch(() => null);
    if (!fetched) return { error: "its recording couldn't be fetched from the Mac" };
    const kept = await keepBundle(fetched.body, bundle).catch(() => null);
    if (kept === null) return { error: "its recording couldn't be fetched from the Mac" };
    if (!kept) return { error: `its recording was past the ${RECORDING_MAX_BYTES / 1024 ** 2} MiB a Mac hands back` };
    const unpacked = await unpack(bundle, into);
    if ("error" in unpacked) {
      await clearDir(into);
      return { error: `its recording was refused: ${unpacked.error}` };
    }
    const came = await composedResult(into, false);
    if ("error" in came) return { error: came.error };
    return "recording" in came ? { recording: came.recording } : { error: "its recording came back as a still" };
  } finally {
    await rm(bundle, { force: true });
  }
}

/**
 * Why a job kept no composed recording, on the one line journey-record keeps
 * as the cause: with the job's own error, whitespace collapsed, so a ref
 * missing from afk's remote is named there (AFK-12847).
 */
function notComposed(job: MacJob): string {
  if (job.result?.record === true) return "its Mac's agent is older than the one that composes a recording in its job (AFK-3651)";
  const why = job.error?.replace(/\s+/g, " ").trim();
  return `the Mac kept no composed recording of the run${why ? `, as its job ended: ${why}` : ""}`;
}

/**
 * A simulator recording's timing block (AFK-12848), merged into its ended
 * job's result as `timing`, so a session reads it from the store with
 * query_history for the week the job is kept: only on what came back as a
 * recorded result that carries one. A write that fails is logged and let go, so it never
 * decides the check.
 */
export async function keepTiming(job: Pick<MacJob, "id" | "result">, came: { recording: RecordingResult } | { error: string } | null, update?: typeof updateMacJob): Promise<void> {
  const recording = came && "recording" in came ? came.recording : null;
  if (recording?.kind !== "recorded" || !recording.timing) return;
  const timing = recording.timing;
  await (update ?? updateMacJob)(job.id, { result: { ...(job.result ?? {}), timing } }).catch((e: Error) => log.warn("lander", `${job.id}: its recording's timing was not kept: ${e.message}`));
}

/** Everything in `dir` removed, `dir` itself kept, each by a child `rm -rf` off the server's thread (rule 2.20). */
export async function clearDir(dir: string): Promise<void> {
  for (const name of await readdir(/*turbopackIgnore: true*/ dir).catch(() => [] as string[])) await removeTree(path.join(/*turbopackIgnore: true*/ dir, name));
}

/** Where a place starts a Mac check's services, published for a forward to reach them (AFK-910). */
export interface MacServices {
  /** `room` where the services' pod had no room in its place within its bound (AFK-4041), so the check ends `room`. */
  start(network: string): Promise<{ error: string; room?: true } | { targets: ForwardTarget[] }>;
  stop(network: string): Promise<void>;
  /** How the line ended the services under the job (AFK-12688), where it did: the check is then lost, not failed. */
  lost?(): { why: string; oom: boolean } | null;
}

/** Writes the wait and the start of a Mac check's run, as a cell's admission of a pod does (AFK-2484). */
export interface MacRunClock {
  wait(since: string): Promise<unknown>;
  admitted(at: string): Promise<unknown>;
}

/**
 * The job's wait for a Mac, onto its run: one a Mac never took, stopped or
 * at its timeout, ends still waiting, as a cell check refused room does.
 * A write that fails is let go, so the bookkeeping never decides the check.
 */
async function clockRun(clock: MacRunClock, job: Pick<MacJob, "createdAt" | "startedAt">): Promise<void> {
  if (!job.createdAt) return;
  await clock.wait(job.createdAt).catch(() => {});
  if (job.startedAt) await clock.admitted(job.startedAt).catch(() => {});
}

/** How long a Mac check's job may wait in the Mac service's line for a Mac to take it (AFK-8842): as long as a check ahead of it could hold the Mac, and half an hour more. */
export const macRoomMs = (check: Pick<Check, "timeoutMs">): number => check.timeoutMs + 30 * 60_000;

const LINE_ENDS = new Set<string>(Object.values(MAC_LOST));

/**
 * A Mac check's job held to its end (AFK-8842): first in the line until a
 * Mac takes it, within `roomMs`, then for the check's timeout counted from
 * when the Mac took it (`startedAt`), so a wait in the line never spends
 * the check's own time. The job as it then stands: still queued where no
 * Mac took it.
 */
async function holdTaken(id: string, timeoutMs: number, roomMs: number): Promise<MacJob | null> {
  const taken = await holdJobTaken(id, roomMs);
  if (!taken || taken.state === "queued" || JOB_ENDED.has(taken.state)) return taken;
  const ran = taken.startedAt ? Date.now() - Date.parse(taken.startedAt) : 0;
  return await holdJob(id, Math.max(0, timeoutMs - ran));
}

/**
 * A check on the Mac service, from whichever place runs the landing's
 * checks: the candidate goes up to afk's remote, and a Mac fetches it. Its
 * services run in the place, where it has any, and the job carries a
 * forward to them (AFK-910). Where `signal` aborts, another check of its
 * landing failed first: the job is stopped and the check ends `stopped`
 * (AFK-2483). A recording (AFK-1864) is a journey's run once more, composed
 * in its job, and comes back with what the job composed in `into` as
 * `recording`, or null where nothing came back (AFK-3651). Given a `clock`,
 * its run's wait in the Mac service's line is written as a cell writes a
 * wait for room (AFK-2484): from the job's creation, with its run starting
 * where a Mac took the job, so its time is its run on the Mac alone.
 * Its timeout counts from there too (AFK-8842): a job no Mac took within
 * {@link macRoomMs} ends the check `room`, as a cell's wait for room does,
 * and a job still live as the check ends, however it ends, is stopped.
 */
export async function runMacCheck(
  ctx: CheckContext,
  check: Check,
  services: MacServices | null,
  signal?: AbortSignal,
  opts: { record?: { into: string; spec: MacRecordSpec }; clock?: MacRunClock } = {},
): Promise<CheckOutcome & { recording?: RecordingResult | null }> {
  const mac = check.mac!;
  const record = mac.journey ? opts.record : undefined;
  const recordInto = record?.into;
  // A run with no landing behind it gets a ref of its own, so one run's clean-up never takes another's of the same commit (AFK-12847).
  const ref = `refs/heads/landing/${ctx.landingId ?? `${recordInto ? "record" : "schedule"}-${ctx.sha.slice(0, 12)}-${randomBytes(4).toString("hex")}`}`;
  const network = services && check.services.length > 0 ? `afk-check-${createHash("sha256").update(`${ref}${check.name}`).digest("hex").slice(0, 8)}` : null;
  let forward: string | null = null;
  // The job while it may still be live, stopped as the check ends however it ends (AFK-8842).
  let live: string | null = null;
  await git(["fetch", "--quiet", "--no-tags", ctx.clone, `+${ctx.sha}:${ref}`], ctx.bare).catch(async () => {
    await git(["fetch", "--quiet", "--no-tags", ctx.clone, `+refs/heads/${ctx.branch ?? "afk-landing"}:${ref}`], ctx.bare);
  });
  try {
    let targets: ForwardTarget[] = [];
    if (network) {
      const started = await services!.start(network);
      if ("error" in started) {
        if (signal?.aborted) return stoppedOutcome(check.name, started.error, signal);
        return { name: check.name, state: "error", output: started.error, ...(started.room ? { room: true as const } : {}) };
      }
      targets = started.targets;
      forward = openForward(targets);
    }
    if (signal?.aborted) return stoppedOutcome(check.name, "", signal);
    const report = check.report && reportsBack(ctx) ? check.report : undefined;
    // The paths its landing changes (AFK-3257), the list a cell's pod gets: empty with no landing behind it, none for a keyed check.
    const listed = changedPathsFor(ctx, check);
    const job = await submitBuild(mac.kind === "build" ? "build" : "test", ctx.sessionId ?? "lander", ctx.product.id, {
      repo: ctx.repo.name,
      ref: ref.replace(/^refs\/heads\//, ""),
      steps: mac.steps,
      project: mac.project ?? undefined,
      workspace: mac.workspace ?? undefined,
      scheme: mac.scheme ?? undefined,
      configuration: mac.configuration ?? undefined,
      sdk: mac.sdk ?? undefined,
      destination: mac.destination ?? undefined,
      swiftPackage: mac.swiftPackage ?? undefined,
      extraArgs: mac.extraArgs,
      xcode: mac.xcode ?? undefined,
      // A test's env reaches its runner, or a journey's command, with the forward's ports filled in on the Mac.
      ...(mac.kind !== "build" && Object.keys(check.env).length > 0 ? { env: check.env } : {}),
      // A journey's report comes back only where a landing reads it (AFK-1858).
      ...(mac.journey ? { journey: { run: check.run!, device: mac.journey.device, appium: mac.journey.appium, ...(report ? { report } : {}) } } : {}),
      ...(forward ? { forward: forwardSpec(forward, targets) } : {}),
    }, { ...(record ? { record: record.spec } : {}), ...(listed.paths ? { changedPaths: listed.paths } : {}) });
    live = job.id;
    if (forward) bindForward(forward, job.id);
    if (signal?.aborted) return stoppedOutcome(check.name, "", signal);
    let stop = () => {};
    const stopped = new Promise<"stopped">((resolve) => {
      stop = () => {
        live = null;
        void stopJob(job.id).catch(() => {});
        resolve("stopped");
      };
      signal?.addEventListener("abort", stop, { once: true });
    });
    const roomMs = macRoomMs(check);
    const held = await Promise.race([holdTaken(job.id, check.timeoutMs, roomMs), stopped]).finally(() => signal?.removeEventListener("abort", stop));
    if (opts.clock) await clockRun(opts.clock, held && held !== "stopped" ? held : ((await getMacJob(job.id).catch(() => null)) ?? job));
    if (held === "stopped") return stoppedOutcome(check.name, "", signal!);
    const done = held ?? job;
    if (JOB_ENDED.has(done.state)) live = null;
    // No Mac took it within its bound: it never ran, as a cell check refused room never does (AFK-4041).
    if (done.state === "queued") {
      return { name: check.name, state: "error", output: `[afk] no Mac took ${check.name}'s job within ${Math.round(roomMs / 60_000)} minutes, so it never ran.`, room: true };
    }
    const output = tail([listed.note ?? "", done.log ?? "", done.error ?? ""].filter(Boolean).join("\n"));
    const read = report && (done.state === "done" || done.state === "failed") ? { report: await jobReport(done, report) } : {};
    const came = recordInto && (done.state === "done" || done.state === "failed") ? await receiveComposed(done, recordInto) : null;
    const said = came && "error" in came ? `${output}\n[afk] ${came.error}` : output;
    const recording = record ? { recording: came && "recording" in came ? came.recording : null } : {};
    await keepTiming(done, came);
    if (done.state === "done") return { name: check.name, state: "passed", output: said, ...read, ...recording };
    // Ended under it by the line, not by its run: its Mac lost, or the job cancelled (AFK-8842).
    if (done.state === "failed" && LINE_ENDS.has(done.error ?? "")) return { name: check.name, state: "error", output: `${said}\n[afk] the Mac job ended as ${done.error}, so the run judged nothing`, ...recording };
    if (done.state === "failed") return { name: check.name, state: "failed", output: said, ...read, ...recording };
    if (done.state === "cancelled" || done.state === "released") return { name: check.name, state: "error", output: `${output}\n[afk] the Mac job was ${done.state} before it ended${done.error ? `: ${done.error}` : ""}`, ...recording };
    return { name: check.name, state: "timed_out", output: `${output}\n[afk] the Mac job was still ${done.state} ${Math.round(check.timeoutMs / 1000)}s after a Mac took it`, ...recording };
  } finally {
    if (live) await stopJob(live).catch(() => {});
    if (forward) closeForward(forward);
    if (network) await services!.stop(network);
    await run("git", ["update-ref", "-d", ref], ctx.bare);
  }
}

/**
 * A simulator journey's slow run (AFK-1864), wherever afk runs: its Mac
 * journey check run once more as a recording, composed in its job, with
 * only the clip and what it came to back in `mounts.out` (AFK-3651). Its
 * services are the place's, as a landing's are. A still is taken from a
 * check that runs in an image, never a Mac's.
 */
export async function recordOnMac(ctx: CheckContext, check: Check, services: MacServices | null, mounts: RecordMounts): Promise<RecordOutcome> {
  if (!check.mac?.journey) return { state: "error", output: `${check.name} runs on a Mac but not as a journey (mac: kind: journey), so it can't be recorded` };
  if (mounts.attachment) return { state: "error", output: `${check.name} runs on a Mac, and a still is taken only from a check that runs in an image` };
  const spec = { test: mounts.test, browser: mounts.labels?.browser ?? null, simulator: mounts.labels?.simulator ?? null };
  const outcome = await runMacCheck(ctx, check, services, mounts.signal, { record: { into: mounts.out, spec } });
  return { state: outcome.state, output: outcome.output, result: outcome.recording ?? null };
}
