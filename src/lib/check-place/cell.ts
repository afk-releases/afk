import { randomBytes } from "node:crypto";
import { cpuWords, gibWords } from "../size-words";
import { getCell } from "../store/bound/cells";
import { getClient } from "../store/bound/clients";
import { checkRunsOfLanding, finishCheckRun, keepEndedCheckRun, recordCheckRunSteps, restartCheckRunClock, startCheckRun, waitCheckRun, waitCheckRunForRoom } from "../store/bound/landings";
import { isLostTask } from "../dial-out/mailbox";
import { unplacedOf } from "../cells/check-unplaced";
import { git } from "../run-command";
import { holdKept, podNames, stopPods, takeAdoptable, takeEnded, takeKept, type EndedRun } from "./cell-adopt";
import type { Product } from "../domain/products";
import { CHECK_ARCHES, inLanes, shardsOf, type Check, type CheckArch, type ChecksFile, type ImageBuild } from "../checks";
import { withNeeds } from "../landing-checks";
import { beforeCommandMs, cellOutcome, cellRunOf, checkArgs, handBackTooLargeWords, HELD_MARK, holdArgs, notInCells, offerChangedPaths, offerCheckTree, offerKit, offerTree, ownTimeoutLine, reportFromCell, runGateway, TREE_TTL_MS, withArchives, withdrawTree, type CheckAnswer } from "../cells/checks";
import { carriedCheck, fromCarry } from "../check-readings";
import { buildFailure } from "../build-reason";
import { REPLAY_JOB } from "../gateway/token";
import { checkKeep, checkReuse, checkWarm, noteStaged, settleKeeps } from "../cells/keeps";
import { memberTimes, podCheck, podLive, podMembersOf, podPreamble, podResults } from "../cells/pod-checks";
import { expectRecording, recordingOutcome } from "../cells/recording";
import { agentWebhookDown, cellImages, checksWaitingIn, checkWaitsForRoom, podSaidRoom, waitsForRoomIn } from "../cells/sessions";
import type { RecordingResult, StillResult } from "../journey-blob";
import { ptyScript, recordEnvOf, recordScript } from "../journey-surfaces";
import type { ReadRun } from "../record-read";
import { SERVICE_PREFIX } from "../pod-peaks";
import { BUILDKIT_WAIT_MS, type CheckArgs, type CheckClamp, type CheckKeep, type CheckOutputs, type CheckPodPrep, type CheckPodRoom, type CheckPodEnd, type CheckResult, type CheckTimes, type CheckImagePod, type CheckWarm, type RunGateway } from "../cells/types";
import { needSkipped, podNote, reusedNote, waitingNote } from "../landing-words";
import { gatewayProductOf } from "../gateway/orders";
import { bareRepoPath, prepareBare } from "../git-remote";
import { writeHandBack } from "../hand-back";
import { removeTree } from "../remove-tree";
import type { ForwardTarget } from "../mac-service/forwards";
import { clearDir, recordOnMac, runMacCheck, type MacServices } from "./mac";
import {
  changedPathsFor,
  checkEnv,
  checkShell,
  composedResult,
  RECORD_DIR,
  handBackDir,
  keepReadings,
  landingStop,
  needsReading,
  networkFailure,
  onceMoreOnNetwork,
  otherRepo,
  progressOf,
  recordEnv,
  recorded,
  reportsBack,
  runKind,
  runPlace,
  scanCheck,
  OUTPUT_TAIL,
  stoppedNote,
  tail,
  type CellPlace,
  type CheckContext,
  type CheckOutcome,
  type CheckPlace,
  type CheckProgress,
  type HeldImage,
  type KeptEnds,
  type ReadMounts,
  type ReadOutcome,
  type RecordMounts,
  type RecordOutcome,
  type RecordSurfaces,
  type ScanOutcome,
  type ScanSpec,
  type ScanTarget,
  type ZotImage,
} from "./shared";
import { log } from "../log";
import { EMPTY_TREE } from "./empty-tree";

/**
 * How a check asks its cell for a run a server that restarted left
 * (AFK-4042): one that began `since`, and, `keptOnly`, one that had ended,
 * whose answer the cell kept is all that may stand (AFK-5485).
 */
type Adopt = { since: string; keptOnly?: true };

/**
 * How long a takeover's rerun waits for its cell's kept answer to a run
 * that ended before afk restarted (AFK-5485), from its ask. It protects the
 * landings behind, whose candidate waits on the answers where one of those
 * runs failed, and the check itself, which runs again past it, as it would
 * have with no answer. The agent answers from its memory, so the ask is the
 * command's way to the agent and back: a command waits at most for the
 * agent's next poll, which comes within the agent's own poll timeout
 * (`AGENT_POLL_TIMEOUT_MS`), and twice that covers one poll lost on the way.
 */
const keptAskMs = (pollTimeoutMs: number) => Number(process.env.AFK_KEPT_ASK_MS) || 2 * pollTimeoutMs;

/** The line that opens a kept run's output (AFK-5485): its run stands for the rerun's candidate, the same tree. */
export function keptLine(run: Pick<EndedRun, "id" | "sha">, sha: string): string {
  return `[afk] afk restarted after this check ended, and its cell answered for its pod (${podNames(run.id)[0]}): ${sha.slice(0, 7)}, its landing's rerun, has the tree it checked at ${run.sha.slice(0, 7)}, so its run stands`;
}

/**
 * The end a takeover's rerun keeps of a run its last life ended (AFK-5485),
 * or null where the check runs again. Its cell is asked under the run's old
 * pod name for the answer it kept, which it gives only for the same tree,
 * by the candidate's hash (`sameRun`), with its report and hand-back. It
 * stands only where it came within the bound and ends as the row does; the
 * row then names this candidate, its line opening its output, and is
 * otherwise as it ended. A late answer changes nothing, and what it handed
 * back goes. It never throws: a kept run that can't stand, whatever the
 * reason, only runs again, since it saves time and decides nothing.
 */
async function askKept(ctx: CheckContext, file: ChecksFile, checks: Check[], check: Check, run: EndedRun, client: Awaited<ReturnType<typeof getClient>>, cellId: string | null, group: string): Promise<CheckOutcome | null> {
  if (!cellId || run.cellId !== cellId) return null;
  const drop = (o: CheckOutcome | null | undefined) => (o?.handedBack ? removeTree(o.handedBack).catch(() => {}) : Promise.resolve());
  let answered: CheckOutcome | null = null;
  try {
    const { AGENT_POLL_TIMEOUT_MS } = await coordinator();
    const asked = runOneInCell(ctx, file, checks, check, { id: run.id }, () => {}, new AbortController().signal, client, cellId, group, undefined, { since: run.startedAt, keptOnly: true }).catch((e) => {
      log.warn("lander", `${check.name}'s kept run ${run.id} wasn't asked for: ${(e as Error).message}`);
      return null;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<"bound">((resolve) => {
      timer = setTimeout(() => resolve("bound"), keptAskMs(AGENT_POLL_TIMEOUT_MS));
      timer.unref?.();
    });
    const o = await Promise.race([asked, bound]);
    clearTimeout(timer);
    if (o === "bound") {
      void asked.then(drop);
      log.info("lander", `${check.name}'s kept run ${run.id} wasn't answered within its bound, so it runs again`);
      return null;
    }
    answered = o;
    if (!o || o.adoptLost || o.lineLost || o.room || o.state !== run.state) {
      await drop(o);
      return null;
    }
    const line = keptLine(run, ctx.sha);
    const output = run.output ? `${line}\n${tail(run.output, OUTPUT_TAIL - line.length - 2)}` : line;
    const kept = { ...o, name: check.name, output, runId: run.id, ...(check.shard ? { shard: check.shard } : {}) };
    let written: boolean;
    try {
      written = await keepEndedCheckRun(run.id, { state: run.state, sha: run.sha }, ctx.sha, output);
    } catch (e) {
      // A write that failed may still have landed (rule 2.6): the row as it reads now says which.
      const row = ctx.landingId ? (await checkRunsOfLanding(ctx.landingId)).find((r) => r.id === run.id) : undefined;
      written = row?.sha === ctx.sha && row.output === output;
      log.warn("lander", `${check.name}'s kept run ${run.id} wasn't re-pointed for certain (${(e as Error).message}): its row ${written ? "names this candidate, so it stands" : "doesn't, so it runs again"}`);
    }
    if (!written) {
      await drop(o);
      return null;
    }
    return kept;
  } catch (e) {
    log.warn("lander", `${check.name}'s kept run ${run.id} can't stand, so it runs again: ${(e as Error).message}`);
    await drop(answered);
    return null;
  }
}

/**
 * A takeover's rerun asks its cell at once for every run of these checks
 * its last life ended (AFK-5485), and holds each answer for its check's
 * lane, so none waits behind the checks before it in its lane past what
 * the cell keeps. What the asks note for the landing's checks to keep goes
 * once all have answered, since nothing staged under them.
 */
async function keptEndsInCell(ctx: CheckContext, file: ChecksFile, checks: Check[]): Promise<KeptEnds | null> {
  const left = ctx.landingId ? takeEnded(ctx.landingId) : null;
  if (!left || !ctx.landingId) return null;
  // Nothing here may fail the landing: where its cell can't be read, each check runs again.
  const client = ctx.product.clientId
    ? await getClient(ctx.product.clientId).catch((e) => (log.warn("lander", `the runs its last life ended aren't asked for: ${(e as Error).message}`), undefined))
    : null;
  if (client === undefined) return null;
  const cellId = client?.cellId ?? null;
  const group = randomBytes(12).toString("hex");
  const asks = shardsOf(checks).flatMap((check) => {
    const run = left.of(check.name, check.shard?.index);
    if (!run) return [];
    const answer = askKept(ctx, file, checks, check, run, client, cellId, group);
    holdKept(ctx.landingId!, check.name, check.shard?.index, answer);
    return [{ run, answer }];
  });
  if (asks.length === 0) return null;
  // No answer rejects (askKept catches everything), and what the asks noted goes whatever its settling meets.
  const settled = Promise.all(asks.map((a) => a.answer)).then(async (ends) => {
    await settleKeeps(group, false).catch((e) => log.warn("lander", `what the kept runs' asks noted wasn't settled: ${(e as Error).message}`));
    return ends.filter((o): o is CheckOutcome => !!o);
  });
  void settled.catch((e) => log.warn("lander", `the kept runs' answers weren't settled: ${(e as Error).message}`));
  return { failures: asks.some((a) => a.run.state !== "passed"), settled };
}

/**
 * On a hub, every check runs in the cell that serves the product's client,
 * side by side but for a lane's, which run in turn (AFK-954), each as a pod
 * of its own sent over the cell agent's connection: the candidate's tree and any repo it mounts are offered to
 * that cell alone, and the file's setup runs first in each check's pod, since
 * pods share no checkout. A setup that failed on the network has its pod run
 * once more, as on a Mac (AFK-911). A Mac check is a Mac job, as anywhere,
 * its services held in a pod of their own in the cell (AFK-3650); what
 * cells don't run yet ends as the check's error (AFK-812). The first check of a landing to fail on its code stops the rest
 * (AFK-2483): the hub stops waiting on a pod at once, and asks its cell to
 * remove it. A check with needs (AFK-4127) is recorded at once as waiting on
 * them, starts once they pass and ends `skipped` where one doesn't; what a
 * need keeps reaches it through the cell's agent, filed under this run of
 * the checks alone and discarded as the run ends. A sharded check runs as its
 * shards (AFK-4129), each told which it is, and the first to fail stops the
 * rest as any check's failure does; a check that needs it waits for them all.
 */
async function runChecksInCell(ctx: CheckContext, file: ChecksFile, checks: Check[], where?: CellPlace): Promise<CheckOutcome[]> {
  const client = where ? await getClient(where.clientId) : ctx.product.clientId ? await getClient(ctx.product.clientId) : null;
  // A scan placed in a named cell runs only under a client that cell serves (AFK-1453).
  const cellId = where ? (client?.cellId === where.cellId ? where.cellId : null) : (client?.cellId ?? null);
  // What these checks keep for each other lives for this run of them alone, and goes as it ends, whatever the end (AFK-4127).
  const group = randomBytes(12).toString("hex");
  try {
    const shards = shardsOf(checks);
    // The checks that share a pod run as one (AFK-5293): its first check's place holds the pod, and the rest go into it.
    const pods = podMembersOf(shards);
    const membersOf = new Map<Check, Check[]>();
    const units = shards.flatMap((c) => {
      if (!c.pod) return [c];
      const members = pods.get(c.pod)!;
      if (members[0] !== c) return [];
      const unit = podCheck(c.pod, members, { stopsAtFailure: ctx.trigger === "land" });
      membersOf.set(unit, members);
      return [unit];
    });
    // Its landing's pods on its train (AFK-4435): each that runs in a pod is asked once it may be, and its end said.
    ctx.train?.checking(units.filter((c) => c.where !== "mac").map(podKey));
    // A sharded check runs as its shards, side by side, each a pod and a run of its own (AFK-4129).
    const ended = await inLanes(
      units,
      async (check, signal, needs) => {
       const members = membersOf.get(check);
       if (members) {
        try {
          return await runPodInCell(ctx, file, checks, check, members, signal, client, cellId, group, where);
        } finally {
          ctx.train?.pod(podKey(check), "ended");
        }
       }
       try {
        // The run its last life ended, which a takeover's rerun asked its cell for (AFK-5485): kept, it is this check's end.
        const held = takeKept(ctx.landingId, check.name, check.shard?.index);
        const kept = held ? await held : null;
        if (kept) return kept;
        // One run of it on a row of its own; `before` is how the line ended its last, where it did (AFK-4200).
        const fresh = (before?: NonNullable<CheckOutcome["lineLost"]>) =>
          recorded(ctx, check, async (rec, progress) => {
            // It waits on its needs as a run that hasn't started: its row says so, and its clock starts once they pass (AFK-4127).
            if (needs.names.length > 0 && !before) {
              await waitCheckRun(rec.id, waitingNote(needs.names));
              const held = await needs.wait(signal);
              if (held && "skip" in held) return { name: check.name, state: "skipped", output: needSkipped(held.skip) };
              if (held && "stop" in held) return { name: check.name, state: "stopped", output: stoppedNote(held.stop) };
              await restartCheckRunClock(rec.id, new Date().toISOString());
            }
            const o = await runOneInCell(ctx, file, checks, check, { id: rec.id, admitted: (at) => restartCheckRunClock(rec.id, at) }, progress, signal, client, cellId, group, where);
            return before && o.lineLost ? lostTwice(o, before) : before ? { ...o, output: tail(`${ranAgainNote(before)}\n${o.output}`) } : o;
          }, runPlace(check, "cell"), check.shard);
        // The run a takeover left running for this landing (AFK-4042) is joined
        // where its cell can: a pod check that neither needs nor keeps, since
        // what a run's checks keep for each other is filed under that run's group.
        const left = check.where === "mac" ? null : takeAdoptable(ctx.landingId, check.name, check.shard?.index);
        if (left && left.cellId === cellId && needs.names.length === 0 && check.keep.length === 0) {
          const joined = await recorded(
            ctx,
            // It needs nothing (above), and keeps what its readings brought back (AFK-10240).
            { name: check.name, needs: [], readings: check.readings },
            (rec, progress) => runOneInCell(ctx, file, checks, check, { id: rec.id, admitted: (at) => restartCheckRunClock(rec.id, at) }, progress, signal, client, cellId, group, where, { since: left.startedAt }),
            runPlace(check, "cell"),
            check.shard,
            left,
          );
          // Lost, its row ended interrupted saying why, and its pod gone: it runs again on a new row.
          if (!joined.adoptLost && !joined.lineLost) return joined;
          // Joined, then lost to the line (AFK-4200): that was its one end, so another fails it.
          if (joined.lineLost) return await fresh(joined.lineLost);
        } else if (left) {
          // Not joined: its pod goes, and its row ends lost, before it runs again on a new row.
          stopPods(left.cellId, left.clientId, left.id, left.startedAt);
          await finishCheckRun(left.id, "interrupted", `[afk] afk restarted while this check ran, and ${left.cellId === cellId ? "a check that needs or keeps for others is run again with its run" : "its client is served by another cell since"}, so its pod was stopped`);
        }
        // A run the line ended runs again once on a new row; a second such end fails it, naming both (AFK-4200).
        const first = await fresh();
        return first.lineLost && !first.lineLost.last && !signal.aborted ? await fresh(first.lineLost) : first;
       } finally {
        if (check.where !== "mac") ctx.train?.pod(podKey(check), "ended");
       }
      },
      landingStop(ctx, "cell"),
      needsReading,
    );
    // Each check of a pod is an outcome of its own, where it stood among the checks.
    const byCheck = new Map<Check, CheckOutcome>();
    units.forEach((u, i) => {
      const members = membersOf.get(u);
      if (!members) byCheck.set(u, ended[i]);
      else members.forEach((m, k) => byCheck.set(m, (ended[i] as PodUnitOutcome).members[k]));
    });
    return shards.map((c) => byCheck.get(c)!);
  } finally {
    await settleKeeps(group, false);
  }
}

/** A pod's run as `inLanes` reads it (AFK-5293): its first check not to pass, or its last, with every check's own outcome beside it. */
type PodUnitOutcome = CheckOutcome & { members: CheckOutcome[] };

/**
 * The checks that share a pod (AFK-5293), as one pod in the cell, each a run
 * of its own. Every check's row is made at once, the later ones waiting for
 * the one before them; the pod runs as one check (`podCheck`), its first
 * check's row holding the pod's wait for room and its time before the
 * command, and as the pod's output shows each check start, that check's row
 * starts its clock and takes its output. Once the pod ends, each row ends
 * as its check did, at its own end, from the pod's bundle or its markers
 * (`podResults`), with its own steps and report. A check the pod never ended
 * ends as the pod did: stopped, out of room, or failing with the pod's
 * output where the pod failed before it. A pod lost to the line runs again
 * once, on new rows, as a check does (AFK-4200). A takeover's pod is never
 * joined: its rows end lost, and the pod runs again.
 */
async function runPodInCell(
  ctx: CheckContext,
  file: ChecksFile,
  checks: Check[],
  unit: Check,
  members: Check[],
  signal: AbortSignal,
  client: Awaited<ReturnType<typeof getClient>>,
  cellId: string | null,
  group: string,
  where?: CellPlace,
): Promise<PodUnitOutcome> {
  const pod = unit.pod!;
  const place = runPlace(unit, "cell");
  for (const m of members) {
    const left = takeAdoptable(ctx.landingId, m.name, undefined);
    if (!left) continue;
    stopPods(left.cellId, left.clientId, left.id, left.startedAt);
    await finishCheckRun(left.id, "interrupted", `[afk] afk restarted while this check ran in pod ${pod}, which runs again whole, so its pod was stopped`);
  }
  const once = async (before?: NonNullable<CheckOutcome["lineLost"]>): Promise<{ outcomes: CheckOutcome[]; lost: NonNullable<CheckOutcome["lineLost"]> | null }> => {
    const rows = await Promise.all(members.map((m) => startCheckRun({ productId: ctx.product.id, repoName: ctx.repo.name, landingId: ctx.landingId, name: m.name, trigger: runKind(ctx), sha: ctx.sha, place, shard: null, needs: m.needs })));
    const live = rows.map((r) => progressOf(r.id));
    for (let i = 1; i < rows.length; i++) await waitCheckRun(rows[i].id, `[afk] waits for ${members[i - 1].name}, before it in pod ${pod}`);
    const clocks = new Map<number, Promise<unknown>>();
    const startClock = (i: number, at: string) => {
      if (i > 0 && !clocks.has(i)) clocks.set(i, restartCheckRunClock(rows[i].id, at).catch(() => {}));
    };
    const progress = (text: string) => {
      const now = podLive(text);
      if (!now || !live[now.index]) return live[0].progress(text);
      if (now.startedAt) startClock(now.index, now.startedAt);
      live[now.index].progress(now.output);
    };
    let times: CheckTimes | undefined;
    let o: CheckOutcome;
    try {
      o = await runOneInCell(ctx, file, checks, unit, { id: rows[0].id, admitted: (at) => restartCheckRunClock(rows[0].id, at) }, progress, signal, client, cellId, group, where, undefined, { times: (t) => (times = t) });
    } catch (e) {
      o = { name: unit.name, state: "error", output: (e as Error).message };
    }
    const bundle = o.report && "text" in o.report ? o.report.text : null;
    const results = podResults(members.length, bundle, o.output);
    const outcomes: CheckOutcome[] = [];
    for (const [i, m] of members.entries()) {
      const r = results.get(i);
      const after = i === 0 ? null : `[afk] ran in pod ${pod}, after ${members[i - 1].name}`;
      let outcome: CheckOutcome;
      if (!r) {
        // The pod ended before this check did: its end is the pod's.
        const state = o.state === "passed" ? "error" : o.state;
        const why =
          o.state === "passed" ? `[afk] pod ${pod} passed but said nothing of ${m.name}`
          : i === 0 ? o.output
          : o.state === "stopped" ? `${after}\n${stoppedNote(String(signal.reason))}`
          : `${after}\n[afk] pod ${pod} ended before ${m.name} did (${o.state.replace("_", " ")}): its output is on ${members[0].name}'s row`;
        outcome = { name: m.name, state, output: why, ...(o.room ? { room: true } : {}), ...(o.network && i === 0 ? { network: o.network } : {}) };
      } else {
        const notes = [
          i === 0 ? podPreamble(o.output, pod, m.name) : after,
          r.output.trimEnd(),
          r.state === "skipped" ? `[afk] skipped: ${members[r.skippedFor!]?.name ?? "a check before it"} didn't pass, before it in pod ${pod}` : null,
          r.state === "stopped" ? stoppedNote(`a check before it in pod ${pod} didn't pass`) : null,
          r.state === "timed_out" ? `[afk] timed out after ${Math.round(m.timeoutMs / 1000)}s, its own timeout in pod ${pod}` : null,
        ];
        // A member that declares readings carried them back with its report, in one file (AFK-10240).
        const carried = m.readings ? fromCarry(r.report !== null ? { text: r.report } : { missing: `pod ${pod} carried nothing of ${m.name} back` }, { readings: m.readings, report: m.report }) : null;
        const report = carried ? (carried.report ?? undefined) : m.report ? (r.report !== null ? { text: r.report } : { missing: `pod ${pod} carried no report at ${m.report} back` }) : undefined;
        outcome = { name: m.name, state: r.state, output: notes.filter(Boolean).join("\n"), ...(report && r.state !== "stopped" ? { report } : {}), ...(carried && r.state !== "stopped" ? { readings: carried.readings } : {}) };
      }
      if (before) outcome = { ...outcome, output: `${ranAgainNote(before)}\n${outcome.output}` };
      outcome = { ...outcome, output: tail(outcome.output), runId: rows[i].id };
      if (r?.startedAt) startClock(i, r.startedAt);
      await clocks.get(i);
      await live[i].end(outcome.output);
      if (times) await recordCheckRunSteps(rows[i].id, memberTimes(times, r ?? { startedAt: null, endedAt: null }), i === 0 ? beforeCommandMs(times) : null);
      outcomes.push(outcome);
    }
    // Lost to the line before any of its checks failed, the pod runs again whole on new rows, so every row of this run ends lost;
    // where one had failed first, that failure is the landing's, and only the checks the pod never ended are lost.
    const lost = o.lineLost && outcomes.every((out, i) => !results.has(i) || out.state === "passed") ? o.lineLost : null;
    for (const [i, out] of outcomes.entries()) {
      const r = results.get(i);
      const end = o.lineLost && (lost || !r) ? { ...out, state: "interrupted" as const, output: tail(`${out.output}\n[afk] lost to the line: ${o.lineLost.why}${r ? `, so it runs again with pod ${pod}` : ""}`) } : out;
      outcomes[i] = end;
      await finishCheckRun(rows[i].id, end.state, end.output, null, r?.endedAt ?? null);
      await keepReadings(rows[i].id, members[i].readings, end);
    }
    return { outcomes, lost };
  };
  let run = await once();
  if (run.lost && !run.lost.last && !signal.aborted) {
    const first = run.lost;
    run = await once(first);
    if (run.lost) run = { ...run, outcomes: run.outcomes.map((o) => (o.state === "interrupted" ? lostTwice({ ...o, lineLost: run.lost! }, first) : o)) };
  }
  const lead = run.outcomes.find((o) => o.state !== "passed") ?? run.outcomes[run.outcomes.length - 1];
  return { ...lead, members: run.outcomes };
}

/**
 * One check of a run in the cell (AFK-812), once its needs have passed. `run`
 * names it: a landing's or a scan's row, whose clock starts again where its
 * cell admits it, or a record run's need, which has no row (AFK-4419).
 */
async function runOneInCell(
  ctx: CheckContext,
  file: ChecksFile,
  checks: Check[],
  check: Check,
  run: { id: string; admitted?: (at: string) => Promise<unknown> },
  progress: CheckProgress,
  signal: AbortSignal,
  client: Awaited<ReturnType<typeof getClient>>,
  cellId: string | null,
  group: string,
  where?: CellPlace,
  adopt?: Adopt,
  pod?: PodHook,
): Promise<CheckOutcome> {
  const refused = notInCells(check);
  if (refused) return { name: check.name, state: "error", output: `[afk] ${refused}.` };
  // Its wait for a Mac reads as a wait for room on its run (AFK-2484), where the run has a row to keep it.
  const clock = run.admitted ? { wait: (since: string) => waitCheckRunForRoom(run.id, since), admitted: run.admitted } : undefined;
  if (check.where === "mac" && check.services.length === 0) return await runMacCheck(ctx, check, null, signal, { clock });
  if (!client || !cellId) {
    return {
      name: check.name,
      state: "error",
      output: where
        ? `[afk] ${client ? `${client.name} is no longer served by the cell this scan was placed in` : "the client this scan was placed under is gone"}, so it has nowhere to run.`
        : `[afk] ${client ? `${client.name} is served by no cell` : `${ctx.product.name} belongs to no client`}, so this hub has nowhere to run its checks: assign the client a cell on its Overview.`,
    };
  }
  if (check.where === "mac") {
    const notes: string[] = [];
    const services = heldServices(ctx, check, run.id, client.id, cellId, notes, { signal, progress, admitted: run.admitted });
    const outcome = heldLost(services, await runMacCheck(ctx, check, services, signal, { clock }));
    return notes.length > 0 ? { ...outcome, output: tail([...notes, outcome.output].join("\n")) } : outcome;
  }
  const outputs = outputsOf(ctx, checks, check, group);
  // A keyed check is reused where a landed run published its key, and may publish its own once its landing lands (AFK-4128).
  // A floor's run (AFK-9937) reuses what a landed run published, and publishes nothing.
  const landing = ctx.trigger === "land" && ctx.landingId && !ctx.floor ? ctx.landingId : null;
  const reuse = outputs
    ? await checkReuse({ gitDir: ctx.clone, sha: ctx.tree?.sha ?? ctx.sha, file, checks, check, landing, from: ctx.sha }).catch((e) => {
        log.warn("lander", `${check.name} runs, and nothing it keeps is reused or published: its key could not be read (${(e as Error).message})`);
        return undefined;
      })
    : undefined;
  return await runPodCheck(ctx, file, check, run.id, client.id, cellId, progress, signal, undefined, run.admitted, reuse ? { ...outputs!, reuse } : outputs, adopt, pod);
}

/** What a pod of several checks hears of its run (AFK-5293): its pod's steps, which each of its checks' rows keeps with its own command's times. */
interface PodHook {
  times: (t: CheckTimes) => void;
}

/** What a check keeps for its needers, and what its needs keep for it (AFK-4127), or none where neither keeps anything. */
export function outputsOf(ctx: Pick<CheckContext, "product" | "repo">, checks: Check[], check: Check, group: string): CheckOutputs | undefined {
  const needs = check.needs.flatMap((n) => {
    const need = checks.find((c) => c.name === n);
    return need && need.keep.length > 0 ? [{ check: need.name, paths: need.keep }] : [];
  });
  if (check.keep.length === 0 && needs.length === 0) return undefined;
  return { product: ctx.product.slug, repo: ctx.repo.name, group, check: check.name, keep: check.keep, needs };
}

/**
 * A check with images of its own to build (`build:`), with each built in the
 * cell that runs it and named by digest in its place (AFK-638): the check's
 * own from main's tree, a service's from the candidate's, either from another
 * repo at its ref where it names one, as Colima's place builds them on a Mac.
 * Each is built for the architecture of the node running the cell's BuildKit,
 * never under emulation (AFK-12688), the cell refusing it where no pool
 * `made.pod` may use has that architecture, and the check comes back naming
 * it, so its pod runs nowhere else (AFK-12328). A failed build's error starts
 * with the build's reason.
 */
async function checkImagesInCell(ctx: CheckContext, check: Check, clientId: string, cellId: string, made: { notes: string[]; gateway: RunGateway; pod: CheckImagePod }): Promise<Check> {
  const { notes, gateway, pod } = made;
  if (!check.build && !check.services.some((s) => s.build)) return check;
  const { buildCheckImageInCell } = await import("../cells/images");
  const asked: CheckImagePod = { ...pod, ...(check.arch ? { arch: check.arch } : {}) };
  const platforms = new Set<string>();
  const build = async (b: ImageBuild, name: string, own: "main" | "candidate") => {
    const from = b.repo ? await otherRepo(ctx, b.repo, b.ref!) : { repo: ctx.repo, gitDir: ctx.clone, sha: own === "main" ? ctx.mainSha : ctx.sha };
    const safe = name.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 63);
    const image = await buildCheckImageInCell(cellId, { clientId, product: ctx.product.slug, gitDir: from.gitDir, sha: from.sha, name: safe, build: b, gateway, pod: asked }).catch((e) => {
      throw new Error(buildFailure(`the image check-${safe} (${b.dockerfile} at ${from.repo.name} ${from.sha.slice(0, 12)}) failed to build in the cell`, (e as Error).message));
    });
    if (image.platform) platforms.add(image.platform);
    notes.push(`[afk] check-${safe}: ${b.dockerfile} at ${from.repo.name} ${from.sha.slice(0, 12)}, built in the cell${image.platform ? ` for ${image.platform}` : ""}, ${image.digest.slice(0, 19)}`);
    return image.ref;
  };
  const image = check.build ? await build(check.build, check.name, "main") : check.image;
  const services = [];
  for (const s of check.services) services.push(s.build ? { ...s, image: await build(s.build, `${check.name}-${s.name}`, "candidate") } : s);
  const arch = check.arch ?? builtArch(platforms);
  return { ...check, image, services, ...(arch ? { arch } : {}) };
}

/** The pod a check's images are for, as its check args place it (AFK-12328): a read run records nothing, so it is placed as a check. */
function imagePodOf(check: Check, record: PodRecord | undefined): CheckImagePod {
  return { ...(record && !record.reads ? { record: true } : {}), ...(check.cellPool ? { cellPool: true } : {}) };
}

/**
 * The architecture a check's built images share (AFK-12328), which its pod
 * is pinned to: none where the cell's agent named no platform, as one older
 * than that doesn't. Images of two can't share a pod, so that throws.
 */
export function builtArch(platforms: Set<string>): CheckArch | undefined {
  const arches = [...platforms].map((p) => p.replace(/^linux\//, ""));
  if (arches.length === 0) return undefined;
  if (arches.length > 1) throw new Error(`its images were built for ${[...platforms].sort().join(" and ")}, so no one node runs them all`);
  const arch = arches[0] as CheckArch;
  if (!CHECK_ARCHES.includes(arch)) throw new Error(`its images were built for ${[...platforms][0]}, no architecture a check's pod may name`);
  return arch;
}

/**
 * A Mac check's services, in the cell that serves the product's client
 * (AFK-3650): its images built there, as a pod check's are, then a held
 * pod with the services as its sidecars, offered the candidate's tree for
 * their files. It is up once its held container says so, which it does
 * only once every service has passed its health check. Its targets name
 * the pod, so each connection the Mac job makes is piped by the cell's
 * agent (`check-service`); it stops when the job ends, its pod removed.
 * Ended under the job by the line, evicted, preempted or lost with its node
 * (a Spot pool's, AFK-12688), the check or recording is lost rather than
 * failed (`lost`, AFK-12777).
 */
function heldServices(ctx: CheckContext, check: Check, runId: string, clientId: string, cellId: string, notes: string[], room: RoomWait = {}): MacServices {
  let held: { name: string; tree: string; ended: Promise<unknown> } | null = null;
  let lostTo: CheckPodEnd | null = null;
  return {
    lost: () => (lostTo ? heldLostWords(lostTo) : null),
    async start() {
      const { checkInCell } = await import("../cells/coordinator");
      const wait = 2 * check.timeoutMs + 30 * 60_000;
      const builds = check.services.filter((s) => s.build).length;
      // What its pod is given lives through a wait for room as well as its run (AFK-4041).
      const life = builds * (45 * 60_000 + BUILDKIT_WAIT_MS) + wait + unansweredMs() + wait + 10 * 60_000;
      const gateway = runGateway({ job: "check", runId, clientId, productId: ctx.product.id, ttlMs: life });
      const tree = offerTree(cellId, ctx.clone, ctx.tree?.sha ?? ctx.sha, Math.max(TREE_TTL_MS, life));
      let admitted: string | null = null;
      let roomSince: string | null = null;
      let roomWrite: Promise<unknown> = Promise.resolve();
      let waitedLine: string | null = null;
      let racedLine: string | null = null;
      let unansweredLine: string | null = null;
      try {
        const built = await checkImagesInCell(ctx, check, clientId, cellId, { notes, gateway, pod: { hold: true } });
        const args = holdArgs({ clientId, runId, check: built, tree, gateway });
        let up = () => {};
        const said = new Promise<"up">((resolve) => (up = () => resolve("up")));
        const ended = withRoom(
          () =>
            checkInCell(cellId, args, wait, (output) => {
              if (output.includes(HELD_MARK)) up();
            }),
          {
            bound: wait,
            signal: room.signal,
            waiting: (note, since) => {
              room.progress?.(note);
              // Its row says it waits for room, from the hub's own knowledge of the refusal (AFK-4951).
              if (room.admitted && since !== roomSince) roomWrite = waitCheckRunForRoom(runId, (roomSince = since)).catch(() => {});
            },
            asking: (at, waited, unanswered) => {
              if (waited === 0 && unanswered === 0) return;
              admitted = at;
              if (waited > 0) waitedLine = keepOne(notes, waitedLine, waitedNote(waited));
              if (unanswered > 0) unansweredLine = keepOne(notes, unansweredLine, unansweredNote(unanswered));
            },
            raced: (times, paused) => void (racedLine = keepOne(notes, racedLine, racedNote(times, paused))),
            unanswered: (note) => room.progress?.(note),
          },
        );
        // A check-stop's removal ends it too, as `deleted`: only the line's own ends lose the run.
        held = { name: args.name, tree, ended: ended.then((r) => void (r.podEnd && HELD_LOST.has(r.podEnd.reason) && (lostTo = r.podEnd)), () => {}) };
        const first = await Promise.race([said, ended.then((r) => ({ r }), (e: Error) => ({ e }))]);
        if (first === "up") {
          if (admitted) await roomWrite.then(() => room.admitted?.(admitted!));
          return { targets: heldTargets(check, { cellId, clientId, pod: args.name }) };
        }
        if ("e" in first && first.e instanceof NoCellRoom) return { error: first.e.message, room: true };
        const why = "e" in first ? first.e.message : cellOutcome(first.r, args).output;
        return { error: `[afk] the check's services never came up in the cell:\n${why}` };
      } catch (e) {
        withdrawTree(tree);
        return { error: `[afk] ${(e as Error).message}` };
      }
    },
    async stop() {
      if (!held) return;
      const { askCell } = await import("../cells/coordinator");
      const { name, tree, ended } = held;
      held = null;
      await askCell(cellId, { action: "check-stop", args: { clientId, name } }, 60_000).catch((e) =>
        log.warn("lander", `${name}'s services were not stopped, so they run out their deadline: ${(e as Error).message}`),
      );
      await Promise.race([ended, new Promise((r) => setTimeout(r, 60_000).unref())]);
      withdrawTree(tree);
    },
  };
}

/** How often a check its cell refused for room asks again (AFK-4041): settable, so a test needn't wait it out. */
const roomPollMs = () => Number(process.env.AFK_CHECK_ROOM_POLL_MS) || 2 * 60_000;

/** The first pause after a create lost the race for its namespace's quota (AFK-4978), jittered up to three times it: settable, so a test needn't wait it out. */
const racePauseMs = () => Number(process.env.AFK_CHECK_RACE_PAUSE_MS) || 1_000;

/**
 * How long a check's pod is asked for again while the cell's own webhook
 * doesn't answer its admission (AFK-8597), from the first such refusal. It
 * protects the landing or scan from ending lost while the cell's API server
 * can't reach the agent: in a cell on OVH each of its Konnectivity
 * episodes has run 9 to 11 minutes (AFK-8516's, 08:04 to 08:15 UTC on 19 Nov
 * 2026, the longest read; AFK-5894's lines). Settable, so a test needn't
 * wait it out.
 */
export const unansweredMs = () => Number(process.env.AFK_CHECK_UNANSWERED_MS) || 15 * 60_000;

/** The first gap before it asks again, doubling to four times it (AFK-8597, rule 2.35): about 17 asks in the bound, and an episode's end met within a minute. Settable, so a test needn't wait it out. */
const unansweredGapMs = () => Number(process.env.AFK_CHECK_UNANSWERED_GAP_MS) || 15_000;

/**
 * How long a cell's agent reads a check pod's log again where the read
 * fails on the way to its kubelet (AFK-8597): `CHECK_LOG_READ_DEFAULT_MS` in
 * cell-agent/agent.mts, which the hub's wait on the pod outlasts, as
 * check-log-bound.test.ts holds.
 */
export const CHECK_LOG_READ_MS = 15 * 60_000;

/** A wait in words: whole minutes, or seconds under one. */
const minutesOr = (ms: number) => (ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)}s`);

/** What a check's output keeps of its wait for the cell's own webhook (AFK-8597). */
const unansweredNote = (ms: number) => `[afk] waited ${Math.round(ms / 1000)}s for the cell's own webhook to answer its pod's admission`;

/** A pod the cell's own webhook left unanswered past `unansweredMs` (AFK-8597): lost to the line, and not run again, since its rerun would meet the same. */
export class WebhookUnanswered extends Error {}

/**
 * A pod refusal as the room it waits for reads it (AFK-4978): `room` where
 * the checks namespace's quota has none ("exceeded quota"), `race` where the
 * create lost the write of that quota to another create at the same moment
 * ("Operation cannot be fulfilled on resourcequotas"), whose own words say to
 * try again, `unanswered` where the cell's own webhook didn't answer the
 * admission (AFK-8597); null for anything else, an AlreadyExists 409 among
 * them. None of the three made a pod, so none leaves room behind it.
 */
export function refusalOf(message: string): "room" | "race" | "unanswered" | null {
  if (/exceeded quota/i.test(message)) return "room";
  if (/Operation cannot be fulfilled on resourcequotas/i.test(message)) return "race";
  if (agentWebhookDown(message)) return "unanswered";
  return null;
}

/** Puts `line` where the line `was` stands in `notes`, or at the end: so a wait that grows keeps one line (AFK-4978). */
function keepOne(notes: string[], was: string | null, line: string): string {
  const i = was === null ? -1 : notes.indexOf(was);
  if (i >= 0) notes[i] = line;
  else notes.push(line);
  return line;
}

/** What a cell's pod waits for room with (AFK-4041): the landing's stop, where to say it waits, and where the run's clock starts again once its cell admits it. */
interface RoomWait {
  signal?: AbortSignal;
  progress?: CheckProgress;
  admitted?: (at: string) => Promise<unknown>;
}

/** A pod its cell had no room for within its bound (AFK-4041): the check ends `room`, no failure of the change. */
export class NoCellRoom extends Error {}

/** A run a server that restarted left in its cell, which its cell can't join (AFK-4042): it ends lost, and runs again. */
class AdoptLost extends Error {}

/** Why a cell's agent refuses to join a pod that checked another candidate's tree (`adoptCheck`'s `otherTree`). */
export const OTHER_TREE = "it checked another tree than this run's";

/** What a landing's check no node took before its deadline says, after its cell's words (AFK-14834). */
export const UNPLACED_NOTE = "[afk] no node in its cell had room for its pod before its deadline, so it never ran: no failure of the change";

/**
 * A record run no node took before its deadline (AFK-12806): lost to the
 * line rather than its own failure, as a pod the line ended is, so its
 * journey's recording waits again once in a row and fails as afk's own loss
 * the second time, since a pod no node can ever take never clears.
 */
const lostIfUnplaced = (r: object): Pick<CheckOutcome, "lineLost"> => ("unplaced" in r && r.unplaced ? { lineLost: { why: "no node took its pod before its deadline", oom: false } } : {});

/** A run its cell's agent lost when it restarted, and couldn't join after (AFK-4200): it ends lost to the line, and runs again once, unless `last`, which isn't run again (AFK-8597). `network` is the line of a tree fetch the network failed (AFK-5846). */
class LineLost extends Error {
  constructor(message: string, readonly network?: string, readonly last?: boolean) {
    super(message);
  }
}

/**
 * A pod refusal as the run reads it: the cell's own webhook still unanswered
 * once `withRoom` has asked again for `unansweredMs` (AFK-8597) is lost to
 * the line, and not run again; any other refusal is as it came.
 */
function admissionLost(e: Error): Error {
  return e instanceof WebhookUnanswered ? new LineLost(e.message, undefined, true) : e;
}

/** How many times an ask again is made where an agent's restart loses that too (AFK-4200). */
const ASK_AGAIN_TRIES = 6;
/** How long between them, past the grace a going agent polls in: settable, so a test needn't wait it out. */
const askAgainMs = () => Number(process.env.AFK_CHECK_ASK_AGAIN_MS) || 10_000;

/**
 * An adopt asked of a cell whose agent restarted (AFK-4200), asked again
 * where a restart loses it too: a roll hands the ask to the agent that is
 * going as readily as to the one that came, and the one going drops it. Past
 * `ASK_AGAIN_TRIES` the run is lost to the line.
 */
async function askAgain<T>(ask: () => Promise<T>): Promise<T> {
  for (let tried = 1; ; tried++) {
    try {
      return await ask();
    } catch (e) {
      if (!isLostTask(e)) throw e;
      if (tried >= ASK_AGAIN_TRIES) throw new LineLost(`its cell's agent restarted while it ran, and lost each of ${ASK_AGAIN_TRIES} asks to join its pod: ${(e as Error).message}`);
      await new Promise((resolve) => setTimeout(resolve, askAgainMs()));
    }
  }
}

/** A memory size as a checks file writes one: `3.5g`, `512m`. */
const memoryWords = (bytes: number) => (bytes >= 1024 ** 3 ? `${Number((bytes / 1024 ** 3).toFixed(2))}g` : `${Math.round(bytes / 1024 ** 2)}m`);

/** A Mac run's outcome, lost where the line ended its services' pod under it (AFK-12688), so it runs again once: a landing's check, or a journey's recording (AFK-12777). */
function heldLost<T extends Pick<CheckOutcome, "state" | "output" | "lineLost">>(services: MacServices, ran: T): T {
  const lost = ran.state === "passed" || ran.state === "stopped" ? null : services.lost?.();
  return lost ? { ...ran, state: "interrupted", output: `${ran.output}\n[afk] lost to the line: ${lost.why}`, lineLost: lost } : ran;
}

/**
 * A record run's end where its recording never reached the hub (AFK-3519).
 * Where the line ended its pod (AFK-13468), a pod removed, evicted,
 * preempted or lost with its node is lost to the line, for its caller to run
 * again or count as lost, as a landing's check is (AFK-4200); one killed at
 * its memory limit keeps the run's own end, saying so. Otherwise it keeps its
 * own end, lost only where no node took its pod (AFK-12806).
 */
function recordUnheard<R extends { state: CheckOutcome["state"] }>(r: R, said: string, podEnd: CheckPodEnd | undefined): Pick<CheckOutcome, "state" | "output" | "lineLost"> {
  const lost = podEnd && r.state !== "passed" ? podEndWords(podEnd) : null;
  if (!lost) return { state: r.state, output: said, ...lostIfUnplaced(r) };
  return lost.oom ? { state: r.state, output: said, lineLost: lost } : { state: "interrupted", output: tail(`${said}\n[afk] lost to the line: ${lost.why}`), lineLost: lost };
}

/**
 * A run's end where the line, not its check, ended it, or null. A
 * landing's pod no node took before its deadline (AFK-14834) never ran, so it
 * ends `room`, as a wait past its bound for quota does, whatever end its pod
 * was given; any other run's keeps its cell's error. Otherwise a pod the line
 * ended (AFK-4200) ends lost, saying why, and a landing runs it again once.
 */
function lineEnded(r: { state: CheckOutcome["state"]; podEnd?: CheckPodEnd; unplaced?: boolean }, o: { name: string; output: string; landing: boolean }): CheckOutcome | null {
  if (o.landing && r.unplaced) return { name: o.name, state: "error", output: tail(`${o.output}\n${UNPLACED_NOTE}`), room: true };
  if (!r.podEnd || r.state === "passed") return null;
  const lost = podEndWords(r.podEnd);
  return { name: o.name, state: "interrupted", output: tail(`${o.output}\n[afk] lost to the line: ${lost.why}`), lineLost: lost };
}

/** How the line ends a held pod under its Mac job that loses the run (AFK-12688): never the removal its check-stop makes. */
const HELD_LOST = new Set<CheckPodEnd["reason"]>(["evicted", "preempted", "node_lost"]);

/** How the line ended a Mac check's held pod (AFK-12688), in words as for any check's pod, naming it its services'. */
function heldLostWords(end: CheckPodEnd): { why: string; oom: boolean } {
  const words = podEndWords(end);
  return { ...words, why: words.why.replace(/^its /, "its services' ") };
}

/** How the line ended a check's pod (AFK-4200), in words, and whether it was a kill at its limit. */
export function podEndWords(end: CheckPodEnd): { why: string; oom: boolean } {
  if (end.reason === "oom_killed") {
    const limit = end.limitBytes ? ` of ${memoryWords(end.limitBytes)}` : "";
    return { why: `its ${end.container ?? "check"} was killed at its memory limit${limit}`, oom: true };
  }
  const words: Record<Exclude<CheckPodEnd["reason"], "oom_killed">, string> = {
    evicted: "its pod was evicted from its node",
    preempted: "its pod was preempted for another",
    node_lost: "its pod was lost with its node",
    deleted: "its pod was removed before it finished (a node drained, or deleted under it)",
  };
  return { why: words[end.reason], oom: false };
}

/**
 * A pod whose fetch of the candidate's tree failed on the network (AFK-5846),
 * as its cell answers it, with the tree's log after: lost to the line, as a
 * pod refused while the agent restarts is, so the landing runs it once more,
 * and a journey's recording waits again once (AFK-14722).
 * Beside the network's words every step is read for, busybox wget's
 * `error getting response`, a connection closed before any answer (AFK-9552):
 * read here alone, since a suite's own wget can print it against a service
 * the change broke, and the tree is afk's to deliver whatever the change
 * holds. A tree that failed on anything else, a 404 among them, is the run's
 * error, as it came.
 */
function treeLost(result: Pick<CheckResult, "check" | "error">): LineLost | null {
  if (result.check || !result.error?.startsWith(TREE_UNREACHED)) return null;
  const log = result.error.slice(TREE_UNREACHED.length).replace(/^:\s*/, "");
  const network = networkFailure(log) ?? log.match(TREE_NO_RESPONSE)?.[0].trim() ?? null;
  return network ? new LineLost(`its pod couldn't fetch the candidate's tree, on the network: ${network}`, network) : null;
}

/** How busybox wget says the connection closed before an answer came, with any reason after it. */
const TREE_NO_RESPONSE = /wget: error getting response.*/;

/**
 * A pod one of whose images didn't pull from its cell's registry (AFK-6315),
 * as its cell's agent names it stuck: lost to the line, as a tree the network
 * failed is, so the landing runs it once more, and a journey's recording
 * waits again once (AFK-14722). A pull the base's checks file
 * makes too is the line's, carried as `network` so a second such loss ends
 * the landing on the network. A pull only a held landing's branch declares
 * (AFK-10003, `branchImage`) is the change's: it runs again once too, since
 * a new image is the one its cell's Zot syncs on demand at its first pull,
 * but carries no `network`, so a second such loss fails the landing on the
 * change, naming the image. An image that can't be named
 * (`InvalidImageName`) stays the run's error, since no second run pulls it.
 */
function pullLost(result: Pick<CheckResult, "check" | "error">, branchImage: (container: string) => string | null = () => null): LineLost | null {
  const stuck = result.check ? null : result.error?.match(PULL_STUCK);
  if (!stuck) return null;
  const own = branchImage(stuck[1]);
  if (own) return new LineLost(`its ${stuck[1]} image ${own}, which your branch declares and the base's checks file doesn't, didn't pull from its cell's registry: ${result.error}`);
  // Whole: the agent already cut the kubelet's words after the image they name.
  return new LineLost(`its ${stuck[1]} image didn't pull from its cell's registry: ${result.error}`, result.error!);
}

/**
 * The image a run's container pulls that a held landing's branch declares
 * and its base's checks file doesn't (AFK-10003), by the container's name as
 * its cell's agent names it stuck, on the check's `arch:`, or null: never in
 * a run of the base's floor, whose file is the base's.
 */
function branchImage(ctx: CheckContext, check: Check, args: Pick<CheckArgs, "image" | "setupImage" | "services">): (container: string) => string | null {
  const own = ctx.floor ? [] : (ctx.branchImages ?? []);
  const arch = check.where === "mac" ? null : (check.arch ?? null);
  return (container) => {
    if (own.length === 0) return null;
    const image = container === "check" ? args.image : container === "setup" ? args.setupImage : (args.services.find((s) => serviceContainer(s.name) === container)?.image ?? null);
    return image && own.some((p) => p.image === image && p.arch === arch) ? image : null;
  };
}

/** A service's container, as its cell's agent names it (`SERVICE_PREFIX`, the same in cell-agent/templates.mts). */
const serviceContainer = (name: string) => `${SERVICE_PREFIX}${name.toLowerCase().replace(/[^a-z0-9-]+/g, "-")}`.slice(0, 63);

/**
 * A pod's lost tree or pull as the line's (AFK-5846, AFK-6315), or null. A
 * record run's stays its error, but a journey's recording's, which waits
 * again once on a loss (AFK-14722).
 */
function podLost(ended: Pick<CheckResult, "check" | "error">, record: PodRecord | undefined, branchImage: (container: string) => string | null): LineLost | null {
  if (record && !record.lostAgain) return null;
  return treeLost(ended) ?? pullLost(ended, branchImage);
}

/** How a cell's agent names a container whose image won't pull (`stuck` in cell-agent/templates.mts). */
const PULL_STUCK = /^([\w-]+): (?:ErrImagePull|ImagePullBackOff): /;

/** What a check run again after the line ended its last says first (AFK-4200). */
export const ranAgainNote = (before: { why: string }) => `[afk] run again: its last run was lost to the line, as ${before.why}`;

/**
 * A check the line ended a second time (AFK-4200): the landing fails, naming
 * both ends. Killed at its limit twice, it ends `failed`, as a change that
 * outgrew its memory, and says so in `killed` (AFK-2586); any other second
 * end stays lost, which fails it too.
 */
export function lostTwice(o: CheckOutcome, before: { why: string; oom: boolean }): CheckOutcome {
  const now = o.lineLost!;
  const note = `[afk] lost to the line a second time, so the landing fails: first ${before.why}; then ${now.why}`;
  const { lineLost: _, ...rest } = o;
  // A tree the network failed a second time is the network's, so the landing ends as it (AFK-5846).
  const killed = before.oom && now.oom ? { killed: `${now.why}, as on its first run` } : {};
  return { ...rest, ...killed, state: before.oom && now.oom ? "failed" : "interrupted", output: tail(`${ranAgainNote(before)}\n${o.output}\n${note}`), ...(now.network ? { network: now.network } : {}) };
}

/** What a cell's agent says of a pod that never got the candidate's tree. */
const TREE_UNREACHED = "the candidate's tree did not reach the pod";

/**
 * An answer a cell joined or kept across a restart with nothing of the pod's
 * own (AFK-5702): no setup or check result, no error and no end the line
 * gave it. Such a pod ended before its check, most likely on what lived only
 * in the restarted server or agent, so nothing in it is the change's.
 */
const endedUnheard = (r: Pick<CheckResult, "setup" | "check" | "error" | "podEnd">) => !r.setup && !r.check && !r.error && !r.podEnd;

/** What a run whose pod ended unheard across a restart says of it (AFK-5702). */
const UNHEARD = "its pod ended before its check ran, and its cell said nothing of why";

/** What a later landing's check says while the pods of the landings ahead of it are placed first (AFK-4435). */
const waitingAheadNote = "[afk] waits for every check pod of the landings ahead of it on the train to be placed, so theirs are placed first";

/**
 * The line a check's output opens with where its cell clamped its pod's
 * memory request (AFK-10860), so an out-of-memory end isn't read as flaky,
 * or its CPU request (AFK-13231), so a slower run is read as that.
 */
export function clampedNote(c: CheckClamp): string {
  const asked: string[] = [];
  const declared: string[] = [];
  if (c.askedBytes !== undefined && c.declaredBytes !== undefined) {
    asked.push(`${gibWords(c.askedBytes)} of memory`);
    declared.push(gibWords(c.declaredBytes));
  }
  if (c.askedMillis !== undefined && c.declaredMillis !== undefined) {
    asked.push(cpuWords(c.askedMillis));
    declared.push(cpuWords(c.declaredMillis));
  }
  const short = c.askedBytes !== undefined ? "run short" : "run slower";
  return `[afk] its pod asks ${asked.join(" and ")}, the most a node of its cell can give it, though its containers declare ${declared.join(" and ")}; their limits stay as declared, so it may ${short} where the node is busy`;
}

/** The clamp line first in a check's notes, in place of an earlier pod's (AFK-10860). */
function noteClamp(notes: string[], c: CheckClamp | undefined): void {
  const at = notes.findIndex((n) => n.startsWith("[afk] its pod asks "));
  if (at >= 0) notes.splice(at, 1);
  if (c) notes.unshift(clampedNote(c));
}

/** What a check's output keeps of its wait for room (AFK-4041). */
const waitedNote = (ms: number) => `[afk] waited ${Math.round(ms / 1000)}s for room in its cell's checks namespace`;

/** What a check's output keeps of the races its pod's creates lost for its namespace's quota (AFK-4978). */
const racedNote = (times: number, ms: number) =>
  `[afk] its pod's create lost the write of its cell's checks namespace's quota to another create ${times === 1 ? "once" : `${times} times`} ("Operation cannot be fulfilled on resourcequotas"), and asked again after ${(ms / 1000).toFixed(1)}s in all`;

/**
 * A check's pod, asked of its cell until there is room for it (AFK-4041),
 * the one place every pod the hub asks a checks namespace for waits (rule
 * 2.29). The client's checks namespace is held to a quota, and a pod past
 * it is refused at once in Kubernetes' own words, "pods … is forbidden:
 * exceeded quota: …": the agent's create throws them and the hub's mailbox
 * rejects with them, so only the rejection is read, never the run's output.
 * That is no failure of the check, so it says it waits, through `waiting`,
 * with when its cell first refused it (AFK-4951), and asks again every `roomPollMs` until `bound` has passed since its first
 * ask; past that it throws `NoCellRoom`, quoting the cell. A create that
 * lost the race for the quota's write (AFK-4978) is asked again after a
 * jittered pause of 1 to 3 `racePauseMs`, doubling with each race in a row up
 * to `roomPollMs`, within the same bound: it waits for no room, so it says
 * nothing through `waiting` and wakes nothing, and `raced` hears how many
 * races and how long their pauses took. A refusal by the cell's own webhook
 * left unanswered (AFK-8597), as while OVH swaps a cluster's Konnectivity
 * servers, is asked again after 15 s, doubling to a minute, for
 * `unansweredMs` from the first, apart from `bound`: it waits for the
 * webhook, not for room, so it says so through `unanswered` alone, and past
 * that it throws `WebhookUnanswered`, quoting the cell. Any other refusal
 * ends at once, as does a stop. `asking` hears each ask as it goes, with how
 * long it has waited for room by then, and for the webhook.
 */
export async function withRoom<T>(
  ask: () => Promise<T>,
  o: {
    bound: number;
    signal?: AbortSignal;
    waiting: (note: string, since: string) => void;
    asking?: (at: string, waited: number, unanswered: number) => void;
    raced?: (times: number, paused: number) => void;
    /** Hears each wait for the cell's own webhook (AFK-8597), in words. */
    unanswered?: (note: string) => void;
    /** When its landing became its train's head, or null while one is ahead (AFK-4435): only time with none ahead counts toward `bound`. */
    head?: () => number | null;
    /** Hears another check pod of its cell end, so it asks again at once (AFK-4435); the return stops it. */
    wake?: (again: () => void) => () => void;
  },
): Promise<T> {
  const start = Date.now();
  // While a landing is ahead of its own, it waits and never fails for room; from when its landing is the head, the bound runs (AFK-4435).
  const deadline = () => {
    const head = o.head ? o.head() : start;
    return head === null ? Infinity : Math.max(start, head) + o.bound;
  };
  let refused: number | null = null;
  let races = 0;
  let inRow = 0;
  let paused = 0;
  let unheard: number | null = null;
  let unheardAsks = 0;
  for (;;) {
    const asked = Date.now();
    o.asking?.(new Date(asked).toISOString(), refused === null ? 0 : asked - refused, unheard === null ? 0 : asked - unheard);
    try {
      return await ask();
    } catch (e) {
      const why = (e as Error).message;
      const refusal = refusalOf(why);
      if (!refusal || o.signal?.aborted) throw e;
      if (refusal === "unanswered") {
        unheard ??= asked;
        const by = unheard + unansweredMs();
        if (Date.now() >= by) {
          const words = `the cell's own webhook didn't answer its pod's admission for ${minutesOr(unansweredMs())}, over ${unheardAsks + 1} asks, so it isn't run again: ${why}`;
          log.warn("lander", `a check's pod stopped waiting for the cell's own webhook: ${words}`);
          throw new WebhookUnanswered(words);
        }
        if (unheardAsks === 0) log.warn("lander", `a check's pod waits for the cell's own webhook to answer, until ${new Date(by).toISOString()}: ${why}`);
        const gap = Math.min(by - Date.now(), unansweredGapMs() * 2 ** Math.min(unheardAsks, 2));
        unheardAsks++;
        o.unanswered?.(`[afk] the cell's own webhook didn't answer its pod's admission, so it asks again in ${Math.round(gap / 1000)}s, until ${new Date(by).toISOString()}; its cell said:\n${why}`);
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            o.signal?.removeEventListener("abort", done);
            resolve();
          };
          const timer = setTimeout(done, gap);
          o.signal?.addEventListener("abort", done, { once: true });
        });
        if (o.signal?.aborted) throw e;
        continue;
      }
      const until = deadline();
      if (Date.now() >= until) {
        const words = refusal === "race" ? "kept losing the write of its quota to other pods' creates" : "had no room for its pod";
        throw new NoCellRoom(`[afk] its cell's checks namespace ${words} for ${Math.round(o.bound / 60_000)} min, the check's bound for that; its cell said:\n${why}`);
      }
      if (refusal === "race") {
        // Whole ms, as setTimeout counts them, so the total `raced` hears is exact.
        const pause = Math.min(roomPollMs(), Math.round(racePauseMs() * (1 + 2 * Math.random()) * 2 ** inRow));
        races++;
        inRow++;
        paused += pause;
        o.raced?.(races, paused);
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            o.signal?.removeEventListener("abort", done);
            resolve();
          };
          const timer = setTimeout(done, pause);
          o.signal?.addEventListener("abort", done, { once: true });
        });
        if (o.signal?.aborted) throw e;
        continue;
      }
      inRow = 0;
      refused ??= asked;
      const poll = roomPollMs();
      const by = Number.isFinite(until) ? `until ${new Date(until).toISOString()}` : "while a landing ahead of its own is checked";
      o.waiting(`[afk] waits for room in its cell's checks namespace, asking again as another check's pod ends, and every ${Math.round(poll / 1000)}s ${by}; its cell said:\n${why}`, new Date(refused).toISOString());
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          stop?.();
          o.signal?.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, poll);
        const stop = o.wake?.(done);
        o.signal?.addEventListener("abort", done, { once: true });
      });
      if (o.signal?.aborted) throw e;
    }
  }
}

/**
 * What waits for room in each cell's checks namespace (AFK-4435), by cell:
 * each with its landing's place on its train, so an earlier landing's
 * checks ask again before a later one's.
 */
const roomG = globalThis as unknown as { __afkCellRoomWaiters?: Map<string, Set<{ place: () => number; again: () => void }>> };
// On globalThis, as the lander's trains are: a route's bundle and the server's clocks share one train, so they share its waiters (rule 2.15).
const roomWaiters = (roomG.__afkCellRoomWaiters ??= new Map());

/** Record runs whose pod waits for room, by run and pod, with their cell (AFK-8989); on globalThis, as the waiters above are. */
const recordG = globalThis as unknown as { __afkRecordRoomWaitsV1?: Map<string, string> };
const recordWaits = (recordG.__afkRecordRoomWaitsV1 ??= new Map());

/** Say whether a record run's pod waits for room in its cell, as `checkWaitsForRoom` says a landing's. */
export function recordWaitsForRoom(cellId: string, key: string, waiting: boolean): void {
  if (waiting) recordWaits.set(key, cellId);
  else recordWaits.delete(key);
}

/** How many record runs' pods wait for room in this cell. */
export function recordsWaitingIn(cellId: string): number {
  let n = 0;
  for (const c of recordWaits.values()) if (c === cellId) n++;
  return n;
}

/** How far apart the checks waiting for room ask again once a pod ends (AFK-4435), so the earliest reaches the quota first. */
const ROOM_STAGGER_MS = 250;

/** Hear another check pod of the cell end, ordered by `place`. */
export function onCellPodEnd(cellId: string, place: () => number, again: () => void): () => void {
  const waiters = roomWaiters.get(cellId) ?? new Set();
  roomWaiters.set(cellId, waiters);
  const w = { place, again };
  waiters.add(w);
  return () => waiters.delete(w);
}

/**
 * A check pod of the cell ended (AFK-4435): its room is the quota's again,
 * so each check its quota refused asks again within seconds, the earliest
 * landing's first, rather than at its next poll.
 */
export function cellPodEnded(cellId: string): void {
  const waiters = [...(roomWaiters.get(cellId) ?? [])].sort((a, b) => a.place() - b.place());
  waiters.forEach((w, i) => {
    roomWaiters.get(cellId)?.delete(w);
    if (i === 0) w.again();
    else setTimeout(w.again, i * ROOM_STAGGER_MS).unref?.();
  });
}

/** How long beyond its own wait a later landing's check may be asked of its cell (AFK-4435): the landings ahead are checked first. */
const TRAIN_ASK_MS = 4 * 3600_000;

/** A check's pod's name on its landing's train seat: its check's, and its shard's. */
export const podKey = (check: Pick<Check, "name" | "shard">) => (check.shard ? `${check.name}#${check.shard.index}` : check.name);

/** Each port of a Mac check's services, as its held pod serves it (AFK-3650). */
export function heldTargets(check: Check, cell: { cellId: string; clientId: string; pod: string }): ForwardTarget[] {
  return check.services.flatMap((s) => s.ports.map((port) => ({ service: s.name, port, host: cell.pod, hostPort: port, cell })));
}

/** What a record run adds to a pod's check (AFK-3519): afk's kit to offer, or none for a still, and the directory its recording comes back into. */
interface PodRecord {
  kit: string | null;
  out: string;
  test: { file: string; name: string };
  /** A still's run (AFK-1866): the attachment taken out of its report, in place of a clip. */
  attachment?: string;
  /** A journey's surfaces besides pages (AFK-3699): a terminal or http run is read in its pod, and re-timed on the hub. */
  surfaces?: RecordSurfaces;
  /** How long its pod waits for room in its cell, where not the check's own bound (AFK-4041): a replay's own. */
  roomMs?: number;
  /** A read run (AFK-4511): it records nothing, and its pod hands back the check's report instead. */
  reads?: true;
  /** The row a read run's wait for room is written to, where it has one (AFK-10365); its pod keeps a run id of its own. */
  row?: string;
  /** A replay on a staging place (AFK-6584): its pod leaves the cell as a replay. */
  replay?: boolean;
  /** A journey's recording (AFK-14722): a tree or pull its pod lost is lost to the line, since it waits again once on a loss. */
  lostAgain?: true;
}

/** The cells' coordinator, loaded once for every pod a run asks of its cell. */
let coordinatorLoad: Promise<typeof import("../cells/coordinator")> | null = null;
const coordinator = () => (coordinatorLoad ??= import("../cells/coordinator"));

/**
 * How a check whose hand-back couldn't be taken ends (AFK-2585): refused for
 * its size, it is the change's failure (AFK-12596), since the branch can
 * commit what the check regenerates; any other refusal is an error.
 */
function handBackRefusedEnd(back: { error: string; tooLarge?: true }, output: string): { state: "failed" | "error"; output: string } {
  if (back.tooLarge) return { state: "failed", output: tail(`${output}\n[afk] ${handBackTooLargeWords(back.error)}`) };
  return { state: "error", output: tail(`${output}\n[afk] ${back.error}`) };
}

/**
 * What a check's pod may stage setup's copy for: a landing's own check, never
 * a floor's run or a record run's; else the name a run with no landing gives
 * (`keepAs`, AFK-14021); else nothing.
 */
const stageAs = (ctx: CheckContext, record: boolean): string | null => (ctx.trigger === "land" && ctx.landingId && !record && !ctx.floor ? ctx.landingId : (ctx.keepAs ?? null));

/** The landing a check's run starts from warm for and sends back under (AFK-13247): a landing's own run alone, never a floor's or a record run's. */
function warmAs(ctx: CheckContext, record: boolean): string | null {
  if (ctx.trigger !== "land" || record) return null;
  return ctx.floor ? null : ctx.landingId;
}

/**
 * What the cell keeps of a check's setup (AFK-4099): a landing's own check
 * may stage it, a record run only restores; and what a landing's own run
 * starts from warm and sends back (AFK-13247), never a floor's or a record
 * run's, noted as asked so its landing's end settles it.
 */
async function keepsFor(
  ctx: CheckContext,
  file: ChecksFile,
  check: Check,
  o: { image: string; record: boolean; notes: string[]; cellId: string; clientId: string },
): Promise<{ keep: CheckKeep | undefined; warm: CheckWarm | undefined }> {
  const at = { gitDir: ctx.clone, sha: ctx.tree?.sha ?? ctx.sha, file, product: ctx.product.slug, repo: ctx.repo.name };
  const keep = await checkKeep({ ...at, setupImage: file.image ?? o.image, landing: stageAs(ctx, o.record) }).catch((e) => {
    o.notes.push(`[afk] nothing is kept of setup: its lockfiles could not be read (${(e as Error).message})`);
    return undefined;
  });
  const members = check.pod ? file.checks.filter((c) => c.pod === check.pod) : [check];
  const warm = await checkWarm({ ...at, check, members, image: o.image, landing: warmAs(ctx, o.record) }).catch((e) => {
    o.notes.push(`[afk] it starts cold: its lockfiles could not be read (${(e as Error).message})`);
    return undefined;
  });
  if (warm) noteStaged(warm.landing, o.cellId, o.clientId);
  return { keep, warm };
}

/**
 * What a check's or a record run's pod waits for in its cell, as its run
 * counts it, under `roomKey`. A landing's check waiting for room holds the
 * cell's new Dos back (AFK-4037), counted once per landing however many of
 * its pods wait (AFK-7973); a record run's (`record`) apart, so the next
 * is handed over only once it has room (AFK-8989). Its cell's word of where
 * its pod stands puts the wait and the pod's place (AFK-14833); once its run
 * has ended, a word its cell sends late of its pod, which a stop may have
 * left running, counts nothing (AFK-14879).
 */
function podRoomOf(cellId: string, roomKey: string, landing: string | null, record: boolean) {
  let over = false;
  const waits = (yes: boolean) => (record ? recordWaitsForRoom(cellId, roomKey, yes) : checkWaitsForRoom(cellId, roomKey, yes, landing));
  const clear = () => {
    waits(false);
    podSaidRoom(cellId, roomKey, null);
  };
  return {
    waits,
    clear,
    /** Its cell's word of where its pod stands. */
    said(room: CheckPodRoom): void {
      waits(room === "room");
      // Pending for room on its cell's nodes, idle sessions there end for it (AFK-14833).
      podSaidRoom(cellId, roomKey, { job: record ? "record" : "check", room });
    },
    /** What hears its cell's words of its pod, deaf once its run has ended. */
    heard<A extends unknown[]>(hear: (...a: A) => void): (...a: A) => void {
      return (...a) => {
        if (!over) hear(...a);
      };
    },
    end() {
      over = true;
      clear();
    },
  };
}

async function runPodCheck(
  ctx: CheckContext,
  file: ChecksFile,
  check: Check,
  runId: string,
  clientId: string,
  cellId: string,
  progress: CheckProgress,
  signal: AbortSignal,
  record?: PodRecord,
  admitted?: (at: string) => Promise<unknown>,
  outputs?: CheckOutputs,
  adopt?: Adopt,
  pod?: PodHook,
): Promise<CheckOutcome & { recording?: RecordingResult | null; still?: StillResult | null; read?: ReadRun | null }> {
  const { askCell, checkInCell } = await coordinator();
  const offered: string[] = [];
  const notes: string[] = [];
  let recording: string | undefined;
  // Its landing's seat on its repo's train (AFK-4435): a record run's pod has none, and runs outside every train.
  const seat = record ? undefined : ctx.train;
  const key = podKey(check);
  const podRoom = podRoomOf(cellId, `${runId}:${key}`, ctx.landingId, !!record);
  // What its pod does until its command prints, and since when (AFK-5810): a pod made again starts over.
  let podSaid: { room: CheckPodRoom; since: string } | null = null;
  let printed = false;
  // Its progress, under what was offered and built for it; set once its notes are.
  let tellPod: (line: string) => void = () => {};
  // Where its cell says its pod stands: on a node, waiting for one the autoscaler adds, for room, or fallen back to the cell's pool.
  const onPod = podRoom.heard((room: CheckPodRoom, prep?: CheckPodPrep) => {
    podRoom.said(room);
    if (!printed) {
      const since = podSaid?.room === room ? podSaid.since : new Date().toISOString();
      podSaid = { room, since };
      tellPod(podNote(room, prep, since));
    }
    if (!seat) return;
    if (room === "cell") {
      seat.fellBack();
      seat.pod(key, "asked");
    } else seat.pod(key, room);
  });
  // Once its landing is the head, its pods asked so far may fall back, from then (AFK-4435).
  const askedNames: string[] = [];
  const stopHead = seat?.onHead((at) => {
    for (const name of askedNames) void askCell(cellId, { action: "check-head", args: { clientId, name, at } }, 60_000).catch((e) => log.warn("lander", `${name} wasn't told its landing is the head, so it falls back only as its agent reads it: ${(e as Error).message}`));
  });
  // Room for the cell's pool to scale up from nothing and pull, past the pod's own deadline.
  const wait = 2 * check.timeoutMs + 30 * 60_000;
  // What the hub waits on its agent's answer: that, and its reads of the pod's logs again through a kubelet it can't reach (AFK-8597).
  const answerMs = wait + CHECK_LOG_READ_MS;
  // How long its pod waits for room in its cell before the check ends `room` (AFK-4041).
  const roomMs = record?.roomMs ?? wait;
  // The run's own way out through the cell's gateway (AFK-1457), for its
  // images' RUN steps and its pod alike: as long as its builds, a wait for
  // room and for the cell's own webhook (AFK-8597), the pod and a retry may
  // take. What is offered its pod lives as long.
  const builds = (check.build ? 1 : 0) + check.services.filter((s) => s.build).length;
  const life = builds * (45 * 60_000 + BUILDKIT_WAIT_MS) + roomMs + unansweredMs() + 2 * answerMs + 10 * 60_000;
  const offerLife = Math.max(TREE_TTL_MS, life);
  // A scan placed under another client (AFK-1453) goes out as that client's own, never as a product it doesn't hold.
  const gatewayProduct = ctx.product.clientId === clientId ? ctx.product.id : gatewayProductOf(clientId, null);
  // A replay on a staging place goes out as a replay (AFK-6584), the one variant its place's driver token is put in on.
  const gateway = runGateway({ job: record?.replay ? REPLAY_JOB : "check", runId, clientId, productId: gatewayProduct, ttlMs: life });
  try {
    const tree = offerCheckTree(cellId, ctx.clone, ctx.tree?.sha ?? ctx.sha, offerLife);
    offered.push(tree);
    const repos: { name: string; tree: string }[] = [];
    for (const m of check.repos) {
      const other = await otherRepo(ctx, m.name, m.ref);
      const t = offerCheckTree(cellId, other.gitDir, other.sha, offerLife);
      offered.push(t);
      repos.push({ name: m.name, tree: t });
      notes.push(`[afk] /repos/${m.name}: ${other.repo.name} at ${other.sha.slice(0, 12)} (${m.ref})`);
    }
    // The paths its landing changes, offered as its tree is (AFK-3257): empty with no landing behind it, none for a keyed check.
    const listed = changedPathsFor(ctx, check);
    if (listed.note) notes.push(listed.note);
    const changed = listed.paths ? offerChangedPaths(cellId, listed.paths, offerLife) : undefined;
    if (changed) offered.push(changed);
    // A check's or a service's own image (`build:`) is built in the cell first, as on a Mac (AFK-638).
    const built = await checkImagesInCell(ctx, check, clientId, cellId, { notes, gateway, pod: imagePodOf(check, record) });
    // A landing's check that hands files back asks its pod for them (AFK-2585), as Colima gives its container a directory.
    const handsBack = !!check.handsBack && ctx.trigger === "land" && !!ctx.landingId;
    // A landing's check that declares a report has its pod hand it back, passed or failed (AFK-3178).
    // A pod of several checks always does: its report is the bundle its checks' ends come back in (AFK-5293).
    // So does a read run, whose report is all it comes to (AFK-4511).
    const reads = record?.reads === true;
    // So does a release run (AFK-11878), as `reportsBack` reads it.
    const declared = check.report && (reportsBack(ctx) || pod || reads) ? check.report : undefined;
    // A check that declares readings has its pod carry them back with its report, where it declares one, in one file (AFK-10240).
    const carry = check.readings && !record ? carriedCheck({ ...check, run: built.run }, { report: !!declared, ownTimeout: true }) : null;
    const report = carry ? carry.report! : declared;
    // A record run's kit is offered as its tree is, and its recording comes back on a token of its own (AFK-3519).
    const kit = record?.kit ? offerKit(cellId, record.kit, offerLife) : undefined;
    if (kit) offered.push(kit);
    recording = record && !reads ? expectRecording(cellId, record.out, offerLife) : undefined;
    // A terminal or http run goes as on Colima (journey-surfaces.ts), a terminal's under busybox's pty, and preloads no kit (AFK-3699).
    const kinds = record?.surfaces?.terminal || record?.surfaces?.http ? { terminal: !!record.surfaces.terminal, http: !!record.surfaces.http, browser: !!record.surfaces.browser } : null;
    let env = record && !reads ? recordEnv(checkEnv(file, check), !!record.kit) : checkEnv(file, check);
    // A lone check's command is held to its own `timeout:` (AFK-12211).
    let run = cellRunOf(carry ? carry.run! : built.run!, check, { carried: !!carry, record: !!record });
    if (kinds) {
      const script = recordScript(kinds, RECORD_DIR);
      env = { ...(kinds.terminal ? checkEnv(file, check) : env), ...recordEnvOf(kinds, check.run!), ...(kinds.terminal ? { AFK_RECORD: script } : {}) };
      run = kinds.terminal ? ptyScript(RECORD_DIR) : script;
    }
    const compose = record && !reads ? { image: cellImages().runner, test: record.test, ...(record.attachment ? { attachment: record.attachment } : {}), ...(kinds ? { surfaces: kinds } : {}) } : undefined;
    // What the cell keeps of setup (AFK-4099), and what a landing's own run starts from warm (AFK-13247).
    const { keep, warm } = await keepsFor(ctx, file, check, { image: built.image!, record: !!record, notes, cellId, clientId });
    // The tree it checks (AFK-4042), which a rebase keeps, so a server that restarted joins this run only on the same tree.
    const candidate = await git(["rev-parse", `${ctx.tree?.sha ?? ctx.sha}^{tree}`], ctx.clone).catch(() => undefined);
    const args = checkArgs({ clientId, runId, file, check: { ...built, run, ...(carry ? { timeoutMs: carry.timeoutMs } : {}) }, env, tree, repos, gateway, handsBack, report, kit, record: recording, compose, keep, outputs, warm, candidate, changed, evictsNoDo: ctx.evictsNoDo });
    const ownImage = branchImage(ctx, check, args);
    // Its pod's output so far, as the cell's agent reads it while it runs (AFK-2288), under what was offered and built for it.
    let latest = "";
    // Its clock starts again at the ask its cell admitted as soon as it runs,
    // so a run a restarted server joins keeps its time its run's alone (AFK-4042).
    let clock: { at: string; written: Promise<unknown> } | null = null;
    const moveClock = () => {
      // After its wait for room is written, so the admission that clears it comes last (AFK-4951).
      if (admittedAt && clock?.at !== admittedAt) {
        const at = admittedAt;
        clock = { at, written: roomWrite.then(() => admitted?.(at)) };
      }
      return clock?.written;
    };
    const said = (output: string) => {
      latest = output;
      progress([...notes, output].join("\n"));
    };
    // Its pod's word stands in its output until the pod prints, and is never what a stopped run ends with.
    tellPod = (line) => progress([...notes, line].join("\n"));
    // What its pod printed: it runs, so the ask its cell admitted is final.
    const soFar = (output: string) => {
      printed = true;
      said(output);
      void moveClock()?.catch(() => {});
    };
    // A pod its cell refuses for room waits for it, saying so as its progress,
    // and in its output once it ran; the run's clock starts again at the ask
    // its cell admitted, so its time is its run alone (AFK-4041).
    let admittedAt: string | null = null;
    // Its row says it waits for room, and since the cell first refused it, from the hub's own knowledge (AFK-4951): a run with a row is one whose clock moves.
    let roomSince: string | null = null;
    let roomWrite: Promise<unknown> = Promise.resolve();
    const waiting = (note: string, since: string) => {
      podRoom.waits(true);
      seat?.pod(key, "quota");
      said(note);
      if (admitted && since !== roomSince) roomWrite = waitCheckRunForRoom(record?.row ?? runId, (roomSince = since)).catch(() => {});
    };
    // One line each for its wait for room and its races, however many asks (AFK-4978).
    let waitedLine: string | null = null;
    let racedLine: string | null = null;
    let unansweredLine: string | null = null;
    const asking = (at: string, waited: number, unanswered: number) => {
      podRoom.clear();
      seat?.pod(key, "asked");
      if (waited === 0 && unanswered === 0) return;
      admittedAt = at;
      if (waited > 0) waitedLine = keepOne(notes, waitedLine, waitedNote(waited));
      if (unanswered > 0) unansweredLine = keepOne(notes, unansweredLine, unansweredNote(unanswered));
    };
    const raced = (times: number, paused: number) => void (racedLine = keepOne(notes, racedLine, racedNote(times, paused)));
    // A wait for the cell's own webhook says so as its progress, and holds no room (AFK-8597).
    const unanswered = (note: string) => said(note);
    // When its pod and containers ran, where its agent says (AFK-4131): the last pod's, on a retry.
    let times: CheckTimes | undefined;
    // Where another check fails first, the hub stops waiting on the pod and asks its cell to remove it (AFK-2483).
    const stopped = new Promise<"stopped">((resolve) => (signal.aborted ? resolve("stopped") : signal.addEventListener("abort", () => resolve("stopped"), { once: true })));
    // A run a server that restarted left running (AFK-4042): its cell joins
    // the pod, or answers for one that ended, under the same name; one that
    // never started runs here as ever. One its cell lost, or that ran short
    // of what that server held for it, ends this row lost and runs again.
    let joinedRetry = false;
    // What it may stage is settled as its landing or run ends, noted as it is
    // asked rather than as it answers: a pod stopped by another check's
    // failure, or lost by its cell, never answers, and what it staged would
    // otherwise hold the key until the cell's sweep (AFK-4586).
    if (keep?.landing) noteStaged(keep.landing, cellId, clientId);
    if (args.outputs) noteStaged(args.outputs.group, cellId, clientId);
    if (args.outputs?.reuse?.landing) noteStaged(args.outputs.reuse.landing, cellId, clientId);
    const r = await onceMoreOnNetwork(
      async (retry) => {
        if (!retry && adopt) {
          const joined = await Promise.race([checkInCell(cellId, { ...args, adopt }, answerMs, soFar), stopped]);
          if (joined === "stopped") {
            for (const name of [args.name, `${args.name}-retry`]) {
              void askCell(cellId, { action: "check-stop", args: { clientId, name } }, 60_000).catch((e) => log.warn("lander", `${name}'s pod was not stopped, so it runs out its deadline: ${(e as Error).message}`));
            }
            return { state: "stopped" as const, output: latest, code: null, setupFailed: false };
          }
          const how = joined.adopted?.how;
          // Asked only for a run that ended (AFK-5485): the answer its cell kept stands, and nothing else, so no pod is made under its old name.
          if (adopt.keptOnly && how !== "kept") throw new AdoptLost(joined.adopted?.why ?? (how ? `its cell ${how === "unstarted" ? "never made its pod" : `answered ${how}`}` : (joined.error ?? "its cell's agent said nothing of it")));
          if (how !== "unstarted") {
            if (how !== "joined" && how !== "kept") throw new AdoptLost(joined.adopted?.why ?? joined.error ?? "its cell's agent said nothing of it");
            // The tree offer lived in the server that restarted, so a pod still fetching it then never got it.
            if (joined.error?.startsWith(TREE_UNREACHED)) throw new AdoptLost(`${TREE_UNREACHED}, since the server that offered it restarted`);
            // A joined pod's image that didn't pull is the line's, as a pod made fresh's is (AFK-6315).
            const pull = pullLost(joined, ownImage);
            if (pull) throw pull;
            if (endedUnheard(joined)) throw new AdoptLost(UNHEARD);
            notes.push(`[afk] afk restarted while this check ran, and its cell ${how === "joined" ? "joined its pod" : "answered for its pod, which ended meanwhile"} (${joined.adopted!.pod})`);
            joinedRetry = joined.adopted!.pod.endsWith("-retry");
            times = joined.times ?? times;
            noteClamp(notes, joined.clamped);
            return { ...cellOutcome(joined, args), handBack: joined.handBack, report: joined.report, recording: joined.recording, podEnd: joined.podEnd };
          }
        }
        // A landing's pods are made only once every pod of the landings ahead of it is placed (AFK-4435).
        if (seat?.waitsAhead()) {
          said(waitingAheadNote);
          await seat.turn(signal);
        }
        const plain = retry ? { ...args, name: `${args.name}-retry` } : args;
        printed = false;
        podSaid = null;
        // Only the head's pod may fall back to the cell's pool, from when it became the head (AFK-4435).
        const asked = seat ? { ...plain, fallBackFrom: seat.headAt() } : plain;
        if (signal.aborted) return { state: "stopped" as const, output: "", code: null, setupFailed: false };
        const since = new Date().toISOString();
        // A later landing's check may wait in its cell while the landings ahead are checked, past its own wait (AFK-4435).
        askedNames.push(asked.name);
        const askMs = answerMs + (seat && seat.headAt() === null ? TRAIN_ASK_MS : 0);
        // When it asked its cell for the pod (AFK-5295): its last ask, where its cell refused it room first.
        let askedAt = null as string | null;
        const ask = () => {
          askedAt = new Date().toISOString();
          return checkInCell(cellId, asked, askMs, soFar, onPod).then(
            (r) => (cellPodEnded(cellId), r),
            (e: Error) => {
              // Any end but the quota's refusal, or a lost race for its write, leaves room in the cell's checks namespace (AFK-4435, AFK-4978).
              if (!refusalOf(e.message)) cellPodEnded(cellId);
              throw e;
            },
          );
        };
        const room = { bound: roomMs, signal, waiting, asking, raced, unanswered, ...(seat ? { head: () => seat.headAt(), wake: (again: () => void) => onCellPodEnd(cellId, () => seat.place(), again) } : { wake: (again: () => void) => onCellPodEnd(cellId, () => Number.MAX_SAFE_INTEGER, again) }) };
        // Its cell's agent restarted under it (AFK-4200): asked again under the same name, the new agent joins the pod it watched again, or says it is lost.
        const ended = await Promise.race([
          withRoom(ask, room).catch(async (e) => {
            if (!isLostTask(e)) throw admissionLost(e);
            if ((await getCell(cellId).catch(() => null))?.adoptsChecks !== true) throw new LineLost(`its cell's agent restarted while it ran, and can't be asked to join its pod: ${e.message}`);
            const again = await askAgain(() => checkInCell(cellId, { ...asked, adopt: { since } }, answerMs, soFar));
            const how = again.adopted?.how;
            if (how === "joined" || how === "kept") {
              if (endedUnheard(again)) throw new LineLost(`its cell's agent restarted while it ran, and ${UNHEARD}`);
              notes.push(`[afk] its cell's agent restarted while it ran, and ${how === "joined" ? "joined its pod again" : "answered for its pod, which ended meanwhile"} (${again.adopted!.pod})`);
              return again;
            }
            // Never made: the new agent makes it now, under the same name.
            if (how === "unstarted") return await withRoom(ask, room).catch((e: Error) => Promise.reject(admissionLost(e)));
            throw new LineLost(`its cell's agent restarted while it ran, and lost it: ${again.adopted?.why ?? again.error ?? "it said nothing of it"}`);
          }),
          stopped,
        ]);
        if (ended !== "stopped") {
          // With the hub's archives of its trees (AFK-14220), read while its offers still keep them.
          times = ended.times ? withArchives({ ...ended.times, ...(askedAt ? { askedAt } : {}) }, cellId, tree, repos) : times;
          const lost = podLost(ended, record, ownImage);
          if (lost) throw lost;
          if (ended.reused) return { state: "passed" as const, output: "", code: 0, setupFailed: false, reused: ended.reused };
          noteClamp(notes, ended.clamped);
          return { ...cellOutcome(ended, args), handBack: ended.handBack, report: ended.report, recording: ended.recording, outputs: ended.outputs, podEnd: ended.podEnd, unplaced: unplacedOf(ended) };
        }
        const stopping = askCell(cellId, { action: "check-stop", args: { clientId, name: asked.name } }, 60_000).catch((e) =>
          log.warn("lander", `${asked.name}'s pod was not stopped, so it runs out its deadline: ${(e as Error).message}`),
        );
        // A record run stopped is a replay ended (AFK-4477): its cell's answer comes first, so the next replay's pod never runs beside it.
        if (record) await stopping;
        return { state: "stopped" as const, output: latest, code: null, setupFailed: false };
      },
      {
        // A kept answer is all a run that ended may come to (AFK-5485), so it never runs again here.
        retries: (r) => r.setupFailed && !signal.aborted && !joinedRetry && !adopt?.keptOnly,
        again: "ran the pod again",
      },
    );
    await moveClock();
    // A check's run keeps them, and its time before its command; a record run, and a need it ran, has no row to keep them on.
    if (times && pod) pod.times(times);
    else if (times && !record && admitted) await recordCheckRunSteps(runId, times, beforeCommandMs(times));
    if (r.state === "stopped") return { name: check.name, state: "stopped", output: tail([...notes, r.output, stoppedNote(String(signal.reason))].filter(Boolean).join("\n")) };
    // Not run: a landed run's copy, published under its key, is what its needers get (AFK-4128).
    if ("reused" in r && r.reused) return { name: check.name, state: "passed", output: tail([...notes, reusedNote(r.reused.from)].join("\n")), reusedFrom: r.reused.from };
    const output = tail([...notes, r.output].join("\n"));
    // Ended by the line, not by its check (AFK-4200, AFK-14834). A record run's is read once its recording didn't come back (AFK-13468).
    const podEnd = "podEnd" in r ? r.podEnd : undefined;
    const byLine = record ? null : lineEnded(r, { name: check.name, output, landing: ctx.landingId !== null });
    if (byLine) return byLine;
    // A record run's files are believed only as the hub received them, into its own directory (AFK-3519).
    if (recording && record) {
      const got = recordingOutcome(recording);
      recording = undefined;
      if ("error" in got) {
        const agent = "recording" in r && r.recording && "error" in r.recording ? `; its cell said: ${r.recording.error}` : "recording" in r && !r.recording ? "; its cell's agent is older than the afk-cell that hands a recording back (AFK-3519)" : "";
        return { name: check.name, recording: null, still: null, ...recordUnheard(r, tail(`${output}\n[afk] ${got.error}${agent}`), podEnd) };
      }
      const came = await composedResult(record.out, !!record.attachment, !!kinds);
      const note = `[afk] its recording came back from the cell: ${got.received.files} file(s), ${Math.round(got.received.bytes / 1024)} KiB`;
      if ("error" in came) return { name: check.name, state: r.state, output: tail(`${output}\n${note}\n[afk] ${came.error}`), recording: null, still: null };
      return { name: check.name, state: r.state, output: tail(`${output}\n${note}`), ...came };
    }
    // Its report is read after a pass and a failure alike, as on Colima (AFK-3086); a stopped one's never is.
    // A carry is taken apart into the report and the readings it holds (AFK-10240).
    const { timedOut, ...read }: ReadBack = carry ? carriedRead("report" in r ? r.report : undefined, carry, check, declared) : report && "report" in r ? { report: reportFromCell(r.report, report) } : {};
    // A check past its own bound inside its carry's command ends as one its cell timed out.
    if (timedOut && r.state === "failed") return { name: check.name, state: "timed_out", output: tail(`${output}\n${ownTimeoutLine(check.timeoutMs)}`), ...read };
    // A pass whose kept paths never reached the agent is no pass: its needers would run without them (AFK-4127).
    if (r.state === "passed" && args.outputs && args.outputs.keep.length > 0) {
      const sent = "outputs" in r ? r.outputs : undefined;
      if (!sent?.sent) {
        const why = !sent ? "its cell's agent is older than the afk-cell that keeps a check's paths for the checks that need it (AFK-4127)" : (sent.note ?? "they never arrived whole");
        return { name: check.name, state: "error", output: tail(`${output}\n[afk] the check passed, but what it keeps (${args.outputs.keep.join(", ")}) never reached its cell's agent: ${why}`), ...read };
      }
    }
    // Only a pass hands back. An agent from before sends nothing, so the
    // check ran without AFK_HANDS_BACK and only verified (AFK-2585).
    if (r.state === "passed" && handsBack && "handBack" in r && r.handBack) {
      const back = r.handBack;
      if ("error" in back) return { name: check.name, ...handBackRefusedEnd(back, output), ...read };
      const dir = handBackDir(ctx, check);
      try {
        const refused = writeHandBack(dir, check.name, check.handsBack!, back);
        if (refused) {
          await removeTree(dir);
          return { name: check.name, state: "failed", output: tail(`${output}\n[afk] ${refused.error}`), ...read };
        }
      } catch (e) {
        await removeTree(dir);
        return { name: check.name, state: "error", output: tail(`${output}\n[afk] what the check handed back could not be kept: ${(e as Error).message}`), ...read };
      }
      // The lander reads it, and then removes it.
      return { name: check.name, state: "passed", output, handedBack: dir, ...read };
    }
    const exit = "code" in r && typeof r.code === "number" ? { exitCode: r.code } : {};
    return { name: check.name, state: r.state, output, ...exit, ...("killed" in r && r.killed ? { killed: r.killed } : {}), ...(r.network ? { network: r.network } : {}), ...read };
  } catch (e) {
    // Past its bound for room, it ends `room`: no failure of the change (rule 2.29).
    if (e instanceof NoCellRoom) return { name: check.name, state: "error", output: tail([...notes, e.message].join("\n")), room: true };
    // Lost to afk's restart (AFK-4042): this row ends so, and the check runs again on a new one.
    // Where its landing's train moved meanwhile (AFK-8733), the landing that moved is the cause, not the restart.
    if (e instanceof AdoptLost && ctx.trainMoved && e.message === OTHER_TREE) {
      return { name: check.name, state: "interrupted", output: tail([...notes, `[afk] afk restarted while this check ran, and its pod checked another tree than this run's: its landing was ${ctx.trainMoved}; it runs again`].join("\n")), adoptLost: true };
    }
    if (e instanceof AdoptLost) return { name: check.name, state: "interrupted", output: tail([...notes, `[afk] afk restarted while this check ran, and it is lost: ${e.message}; it runs again`].join("\n")), adoptLost: true };
    // Lost with its cell's agent (AFK-4200): lost to the line, and a landing runs it again once.
    if (e instanceof LineLost) return { name: check.name, state: "interrupted", output: tail([...notes, `[afk] lost to the line: ${e.message}`].join("\n")), lineLost: { why: e.message, oom: false, ...(e.network ? { network: e.network } : {}), ...(e.last ? { last: true } : {}) } };
    throw e;
  } finally {
    podRoom.end();
    stopHead?.();
    for (const t of offered) withdrawTree(t);
    if (recording) recordingOutcome(recording);
  }
}

/** What a check's pod handed back to read, besides its end: its report, its readings, and whether its carry says it ran past its bound (AFK-10240). */
type ReadBack = Pick<CheckOutcome, "report" | "readings"> & { timedOut?: boolean };

/**
 * A carry as its check reads it (AFK-10240): the report, where the cell
 * would have read the check's own, and the readings, each in the words of
 * why it is missing where it is.
 */
export function carriedRead(back: CheckAnswer["report"], carry: Check, check: Check, declared: string | undefined): ReadBack {
  const got = fromCarry(reportFromCell(back, carry.report!), { readings: check.readings!, report: declared ?? null });
  return { ...(got.report ? { report: got.report } : {}), readings: got.readings, ...(got.timedOut ? { timedOut: true } : {}) };
}

/**
 * A journey's slow run, or a still's (AFK-3519, AFK-1866), as one pod of its own in
 * the cell that serves the product's client, outside `check_runs` and the
 * repo's landing queue: the check's own pod, with afk's kit unpacked
 * read-only at /afk-kit where it has one, and an empty /afk-record whose
 * files come back to `mounts.out` on the hub, passed or failed, as they
 * would on Colima. Where the check needs others (AFK-4419), they run first,
 * and theirs, as a landing's would but with no rows, and what they keep
 * reaches its pod; where one doesn't pass, the run ends `skipped`, naming it
 * and quoting its output, and its pod is never asked for.
 */
async function recordInCell(ctx: CheckContext, file: ChecksFile, check: Check, mounts: RecordMounts, surfaces: RecordSurfaces = {}): Promise<RecordOutcome> {
  const refused = notInCells(check);
  if (refused) return { state: "error", output: refused };
  const client = ctx.product.clientId ? await getClient(ctx.product.clientId) : null;
  if (check.needs.length === 0) return await recordOneInCell(ctx, file, check, mounts, surfaces, client);
  if (!client?.cellId) return { state: "error", output: nowhereToRecord(ctx, client) };
  // What its needs keep lives for this run alone, and goes as it ends, whatever the end (AFK-4127).
  const group = randomBytes(12).toString("hex");
  try {
    const held = await needsOfRecord(ctx, file, check, client, client.cellId, group);
    if (held) return { state: "skipped", output: held, ...(mounts.attachment ? { still: null } : { result: null }), ...(surfaces.terminal || surfaces.http ? { read: null } : {}) };
    return await recordOneInCell(ctx, file, check, mounts, surfaces, client, outputsOf(ctx, file.checks, { ...check, keep: [] }, group));
  } finally {
    await settleKeeps(group, false);
  }
}

/**
 * A record run's needs (AFK-4419): every check it needs, and theirs, in the
 * file's order, each run as a landing's need is (`runOneInCell`) under the
 * run's `group`, but with no row, since the record run keeps none. The first
 * that doesn't pass stops the rest. Null where every need passed; else the
 * line the record run ends `skipped` with, naming the first that didn't and
 * ending with its output.
 */
async function needsOfRecord(
  ctx: CheckContext,
  file: ChecksFile,
  check: Check,
  client: NonNullable<Awaited<ReturnType<typeof getClient>>>,
  cellId: string,
  group: string,
): Promise<string | null> {
  const names = withNeeds(file.checks, check.needs);
  const needs = file.checks.filter((c) => names.has(c.name) && c.name !== check.name);
  // A sharded need runs as its shards here too (AFK-4129), each told which it is.
  const outcomes = await inLanes(
    shardsOf(needs),
    async (need, signal, waits): Promise<CheckOutcome> => {
      if (waits.names.length > 0) {
        const held = await waits.wait(signal);
        if (held && "skip" in held) return { name: need.name, state: "skipped", output: needSkipped(held.skip) };
        if (held && "stop" in held) return { name: need.name, state: "stopped", output: stoppedNote(held.stop) };
      }
      const run = { id: randomBytes(8).toString("hex") };
      return await runOneInCell(ctx, file, needs, need, run, () => {}, signal, client, cellId, group).catch((e: Error) => ({ name: need.name, state: "error" as const, output: `[afk] ${e.message}` }));
    },
    {
      stops: (o) => (needsReading.passed(o) ? null : `${o.name} ${needsReading.ended(o)} first`),
      stopped: async (c, why): Promise<CheckOutcome> => ({ name: c.name, state: "stopped", output: stoppedNote(why) }),
    },
    needsReading,
  );
  // The need that ended first without passing is why: one it stopped, or skipped, follows from it.
  const failed = outcomes.find((o) => !needsReading.passed(o) && o.state !== "stopped" && o.state !== "skipped") ?? outcomes.find((o) => !needsReading.passed(o));
  if (failed) return tail(`${needSkipped(`${failed.name} ${needsReading.ended(failed)}`)}\n${failed.output}`);
  const missing = check.needs.find((n) => !needs.some((c) => c.name === n));
  return missing ? needSkipped(`${missing} didn't run`) : null;
}

const nowhereToRecord = (ctx: CheckContext, client: Awaited<ReturnType<typeof getClient>>) =>
  `${client ? `${client.name} is served by no cell` : `${ctx.product.name} belongs to no client`}, so this hub has nowhere to record it`;

/**
 * What the line did to a record run's pod: where it never ran for want of
 * room (AFK-8989), the sweep that handed it over puts it back in its place;
 * where the line ended it (AFK-4200), how, so a caller tells the line's end
 * from the run's own (AFK-12657).
 */
const lineEnds = (r: Pick<CheckOutcome, "room" | "lineLost">): Pick<RecordOutcome, "room" | "lineLost"> => ({ ...(r.room ? { room: true as const } : {}), ...(r.lineLost ? { lineLost: r.lineLost } : {}) });

/** A record run's own pod, or Mac job, once its needs have passed; `outputs` names what they kept for it. */
async function recordOneInCell(
  ctx: CheckContext,
  file: ChecksFile,
  check: Check,
  mounts: RecordMounts,
  surfaces: RecordSurfaces,
  client: Awaited<ReturnType<typeof getClient>>,
  outputs?: CheckOutputs,
): Promise<RecordOutcome> {
  // A simulator journey is recorded from its Mac job, which composes the clip where it ran and hands back only that (AFK-3651).
  if (check.where === "mac" && check.services.length === 0) return await recordOnMac(ctx, check, null, mounts);
  if (!client?.cellId) return { state: "error", output: nowhereToRecord(ctx, client) };
  // Its services are held in the client's cell, as a landing's are (AFK-3650).
  if (check.where === "mac") return await recordHeldOnMac(ctx, check, { clientId: client.id, cellId: client.cellId }, mounts);
  const runId = randomBytes(8).toString("hex");
  const r = await runPodCheck(ctx, file, check, runId, client.id, client.cellId, () => {}, mounts.signal ?? new AbortController().signal, { ...mounts, surfaces }, undefined, outputs);
  const room = lineEnds(r);
  if (mounts.attachment) return { state: r.state, output: r.output, still: r.still ?? null, ...room };
  return { state: r.state, output: r.output, result: r.recording ?? null, ...(surfaces.terminal || surfaces.http ? { read: r.read ?? null } : {}), ...room };
}

/**
 * A Mac journey's recording with its services held in the client's cell
 * (AFK-3650). Where the line ended its held pod under the job, the run is
 * lost rather than the product's, so it runs once more on a fresh pod, a
 * run id of its own naming it, as a Mac check does (AFK-12777); lost again,
 * it ends interrupted naming both ends. A lost run hands back no recording,
 * so its journey reads it as afk's own loss.
 */
async function recordHeldOnMac(ctx: CheckContext, check: Check, held: { clientId: string; cellId: string }, mounts: RecordMounts): Promise<RecordOutcome> {
  const once = async (before?: { why: string }): Promise<RecordOutcome> => {
    const notes: string[] = before ? [ranAgainNote(before)] : [];
    const services = heldServices(ctx, check, randomBytes(8).toString("hex"), held.clientId, held.cellId, notes, {});
    const ran = heldLost(services, await recordOnMac(ctx, check, services, mounts));
    const outcome = ran.lineLost ? { ...ran, result: null } : ran;
    return notes.length > 0 ? { ...outcome, output: tail([...notes, outcome.output].join("\n")) } : outcome;
  };
  const first = await once();
  if (!first.lineLost) return first;
  if (first.lineLost.last || mounts.signal?.aborted) return first;
  // What the lost run left in `out` goes first: a bundle unpacks only into files it makes fresh.
  await clearDir(mounts.out);
  const again = await once(first.lineLost);
  if (!again.lineLost) return again;
  // Lost twice here, it is `last`, so its journey isn't run a third time (AFK-12806).
  return { ...again, lineLost: { ...again.lineLost, last: true }, output: tail(`${again.output}\n[afk] lost to the line a second time, so it isn't recorded: first ${first.lineLost.why}; then ${again.lineLost.why}`) };
}

/**
 * A staging hub's run of afk's own setup (AFK-14021, `soak-setup.ts`): one
 * check's pod in the cell that serves the product's client, outside
 * `check_runs` and every landing's queue, as a read run is, staging what its
 * setup made under `ctx.keepAs` where it makes it. Only a check with no
 * needs, run in a cell; anything else is an error, as is a pod its cell lost.
 */
export async function probeInCell(ctx: CheckContext, file: ChecksFile, check: Check, signal: AbortSignal): Promise<CheckOutcome> {
  if (check.where === "mac" || check.needs.length > 0) return { name: check.name, state: "error", output: `[afk] ${check.name} ${check.where === "mac" ? "runs on a Mac" : "needs other checks"}, so it has no probe run` };
  const client = ctx.product.clientId ? await getClient(ctx.product.clientId) : null;
  // A pod its cell lost ends as an error, as a record run's need does, so its caller reads it as the line's, never a setup's failure.
  return await runOneInCell(ctx, file, [check], check, { id: randomBytes(8).toString("hex") }, () => {}, signal, client, client?.cellId ?? null, randomBytes(12).toString("hex")).catch((e: Error) => ({
    name: check.name,
    state: "error" as const,
    output: `[afk] ${e.message}`,
  }));
}

/**
 * A read run (AFK-4511): the check's own pod in the cell that serves the
 * product's client, outside `check_runs` and the repo's landing queue, as a
 * record run's is, but recording nothing: its pod hands back the check's
 * declared report, passed or failed, as a landing's check does. A check
 * that needs others, or runs on a Mac, has no read run.
 */
async function readInCell(ctx: CheckContext, file: ChecksFile, check: Check, mounts: ReadMounts): Promise<ReadOutcome> {
  const refused = notInCells(check);
  if (refused) return { state: "error", output: refused, report: null };
  if (check.where === "mac" || check.needs.length > 0) return { state: "error", output: `${check.name} ${check.where === "mac" ? "runs on a Mac" : "needs other checks"}, so it has no read run`, report: null };
  if (!check.report) return { state: "error", output: `${check.name} declares no report:, which is all a read run hands back`, report: null };
  const client = ctx.product.clientId ? await getClient(ctx.product.clientId) : null;
  if (!client?.cellId) return { state: "error", output: nowhereToRecord(ctx, client), report: null };
  const runId = randomBytes(8).toString("hex");
  // A recorded one says what its pod does on its row, as a landing's check does (AFK-10365).
  const { row } = mounts;
  const r = await runPodCheck(ctx, file, check, runId, client.id, client.cellId, row?.progress ?? (() => {}), mounts.signal ?? new AbortController().signal, { kit: null, out: "", test: { file: "", name: "" }, roomMs: mounts.roomMs, reads: true, ...(row ? { row: row.id } : {}) }, row?.admitted);
  // How it ended beside its state, as a check's outcome carries it (AFK-10364): a reading names its exits by these.
  const ended = { ...(r.exitCode !== undefined ? { exitCode: r.exitCode } : {}), ...(r.killed ? { killed: r.killed } : {}), ...(r.network ? { network: r.network } : {}), ...(r.room ? { room: r.room } : {}) };
  return { state: r.state, output: r.output, report: r.report ?? null, ...ended };
}

/**
 * A scan as one scheduled check of its own, in the cell that serves the
 * product's client, or the one `where` names. One that reads no repo, such
 * as Trivy on an image in the cell's Zot (AFK-1028), is offered the empty
 * tree as `/work`, and its run is recorded under the product's first repo,
 * at that tree, as a repo's scan is recorded under its own.
 */
async function scan(on: ScanTarget, spec: ScanSpec): Promise<Omit<ScanOutcome, "sha">> {
  if ("dir" in on) return { state: "error", output: "a scan of a directory of afk's own does not run in a cell yet" };
  let ctx: CheckContext;
  if ("checkout" in on) ctx = on.checkout;
  else {
    const product = on.nothing;
    const repo = product.repos.find((r) => r.cloned) ?? product.repos[0];
    if (!repo) return { state: "error", output: `${product.name} has no repo to record a scan under` };
    const bare = bareRepoPath(product.slug, repo.name);
    await prepareBare(bare, repo.localPath);
    ctx = { product, repo, clone: bare, bare, sha: EMPTY_TREE, mainSha: EMPTY_TREE, landingId: null, sessionId: null, trigger: "schedule", shell: await checkShell() };
  }
  const { file, check } = scanCheck(spec);
  const [outcome] = await runChecksInCell(ctx, file, [check], on.where);
  return { state: outcome.state, output: outcome.output, ...(outcome.exitCode !== undefined ? { exitCode: outcome.exitCode } : {}), ...(outcome.killed ? { killed: outcome.killed } : {}) };
}

/** Scan an image in the client's cell, from that cell's Zot. */
async function scanImage(product: Product, image: ZotImage, spec: (held: HeldImage) => ScanSpec): Promise<Omit<ScanOutcome, "sha">> {
  return await scan({ nothing: product }, spec({ ref: `${image.repository}@${image.digest}` }));
}

export const cellPlace: CheckPlace = {
  where: "cell",
  run: (ctx, file, checks) => runChecksInCell(ctx, file, checks),
  keptEnds: keptEndsInCell,
  scan,
  scanImage,
  record: recordInCell,
  readReport: readInCell,
  byRoom: async (product) => {
    const client = product.clientId ? await getClient(product.clientId) : null;
    return client?.cellId && (await getCell(client.cellId))?.checksPool === true ? client.cellId : null;
  },
  recordRoom: async (product) => {
    const client = product.clientId ? await getClient(product.clientId) : null;
    if (!client?.cellId) return "";
    // A landing's or another check's wait counts however the cell admits; a session's only where it places by Kubernetes.
    const waits = waitsForRoomIn(client.cellId) + checksWaitingIn(client.cellId) + recordsWaitingIn(client.cellId);
    return waits === 0 ? client.cellId : null;
  },
  // A hub's checks run as pods in cells, which the cell agent cleans up (AFK-812), never in a docker of its own.
  sweepLeftovers: async () => {},
  network: "A check's connects out of its cell failed",
};
