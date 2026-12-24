/**
 * How each check of a pod of several checks ends (AFK-5293): from its own
 * end in the pod's bundle, or as the pod ended where the pod never ended it,
 * on a row of its own, and as the line's loss of its pod ends it. Moved out
 * of `cell.ts` whole (AFK-15005), which imports it; it never imports
 * `cell.ts`.
 */
import type { Check, ChecksFile } from "../checks";
import { beforeCommandMs } from "../cells/checks";
import { memberTimes, podPreamble, type PodMemberResult } from "../cells/pod-checks";
import type { CheckTimes } from "../cells/types";
import { fromCarry } from "../check-readings";
import type { getClient } from "../store/bound/clients";
import { finishCheckRun, recordCheckRunSteps, restartCheckRunClock } from "../store/bound/landings";
import { ranAgainNote } from "./line-lost";
import { keepReadings, stoppedNote, tail, type CellPlace, type CheckContext, type CheckOutcome, type progressOf } from "./shared";

/** A pod's checks, the pod itself, and where it runs (AFK-5293): what `runPodInCell` and each of its runs are given. */
export interface PodInCell {
  ctx: CheckContext;
  file: ChecksFile;
  checks: Check[];
  unit: Check;
  members: Check[];
  signal: AbortSignal;
  client: Awaited<ReturnType<typeof getClient>>;
  cellId: string | null;
  group: string;
  where?: CellPlace;
}

/** One run of a pod's checks: each check's end, and the line's loss where the pod runs again. */
export type PodRun = { outcomes: CheckOutcome[]; lost: NonNullable<CheckOutcome["lineLost"]> | null };

/** Each of a pod's rows but its first starts its clock once, as the pod's output shows its check start. */
export function podClocks(rows: { id: string }[]) {
  const clocks = new Map<number, Promise<unknown>>();
  return {
    start(i: number, at: string): void {
      if (i > 0 && !clocks.has(i)) clocks.set(i, restartCheckRunClock(rows[i].id, at).catch(() => {}));
    },
    get: (i: number) => clocks.get(i),
  };
}

/** One check of a pod's run, as its row ends it: `r` its own end from the pod, where the pod said one. */
interface PodMemberEnd {
  i: number;
  o: CheckOutcome;
  r: PodMemberResult | undefined;
  before: NonNullable<CheckOutcome["lineLost"]> | undefined;
  row: string;
  live: ReturnType<typeof progressOf>;
  clocks: ReturnType<typeof podClocks>;
  times: CheckTimes | undefined;
}

/** A check's end in its pod, on its row's output with its clock, and its steps with its own command's times. */
export async function endPodMember(p: PodInCell, m: PodMemberEnd): Promise<CheckOutcome> {
  let outcome = m.r ? podMemberEnded(p, m.i, m.o, m.r) : podMemberUnended(p, m.i, m.o);
  if (m.before) outcome = { ...outcome, output: `${ranAgainNote(m.before)}\n${outcome.output}` };
  outcome = { ...outcome, output: tail(outcome.output), runId: m.row };
  if (m.r?.startedAt) m.clocks.start(m.i, m.r.startedAt);
  await m.clocks.get(m.i);
  await m.live.end(outcome.output);
  if (m.times) await recordCheckRunSteps(m.row, memberTimes(m.times, m.r ?? { startedAt: null, endedAt: null }), m.i === 0 ? beforeCommandMs(m.times) : null);
  return outcome;
}

/** The line that opens the output of a pod's check after its first. */
const ranAfter = (p: PodInCell, i: number) => `[afk] ran in pod ${p.unit.pod}, after ${p.members[i - 1].name}`;

/** A check the pod ended before it did: its end is the pod's. */
function podMemberUnended(p: PodInCell, i: number, o: CheckOutcome): CheckOutcome {
  const state = o.state === "passed" ? "error" : o.state;
  return { name: p.members[i].name, state, output: podMemberUnendedWhy(p, i, o), ...(o.room ? { room: true } : {}), ...(o.network && i === 0 ? { network: o.network } : {}) };
}

/** Why a check the pod ended before it did ends as it does. */
function podMemberUnendedWhy(p: PodInCell, i: number, o: CheckOutcome): string {
  const pod = p.unit.pod!;
  const name = p.members[i].name;
  if (o.state === "passed") return `[afk] pod ${pod} passed but said nothing of ${name}`;
  if (i === 0) return o.output;
  if (o.state === "stopped") return `${ranAfter(p, i)}\n${stoppedNote(String(p.signal.reason))}`;
  return `${ranAfter(p, i)}\n[afk] pod ${pod} ended before ${name} did (${o.state.replace("_", " ")}): its output is on ${p.members[0].name}'s row`;
}

/** A check the pod said the end of, with its own output, report and readings. */
function podMemberEnded(p: PodInCell, i: number, o: CheckOutcome, r: PodMemberResult): CheckOutcome {
  const m = p.members[i];
  const { carried, report } = podMemberReport(m, r, p.unit.pod!);
  return { name: m.name, state: r.state, output: podMemberNotes(p, i, o, r).filter(Boolean).join("\n"), ...(report && r.state !== "stopped" ? { report } : {}), ...(carried && r.state !== "stopped" ? { readings: carried.readings } : {}) };
}

/** The lines of a check's output in its pod: what opens it, its own output, and why it ended as it did. */
function podMemberNotes(p: PodInCell, i: number, o: CheckOutcome, r: PodMemberResult): (string | null)[] {
  const pod = p.unit.pod!;
  return [
    i === 0 ? podPreamble(o.output, pod, p.members[i].name) : ranAfter(p, i),
    r.output.trimEnd(),
    r.state === "skipped" ? `[afk] skipped: ${p.members[r.skippedFor!]?.name ?? "a check before it"} didn't pass, before it in pod ${pod}` : null,
    r.state === "stopped" ? stoppedNote(`a check before it in pod ${pod} didn't pass`) : null,
    r.state === "timed_out" ? `[afk] timed out after ${Math.round(p.members[i].timeoutMs / 1000)}s, its own timeout in pod ${pod}` : null,
  ];
}

/** A check's report from its pod; one that declares readings carried them back with its report, in one file (AFK-10240). */
function podMemberReport(m: Check, r: PodMemberResult, pod: string) {
  const carried = m.readings ? fromCarry(r.report !== null ? { text: r.report } : { missing: `pod ${pod} carried nothing of ${m.name} back` }, { readings: m.readings, report: m.report }) : null;
  if (carried) return { carried, report: carried.report ?? undefined };
  const report = m.report ? (r.report !== null ? { text: r.report } : { missing: `pod ${pod} carried no report at ${m.report} back` }) : undefined;
  return { carried, report };
}

/**
 * Each of a pod's rows ended. Lost to the line before any of its checks
 * failed, the pod runs again whole on new rows, so every row of this run
 * ends lost; where one had failed first, that failure is the landing's, and
 * only the checks the pod never ended are lost.
 */
export async function endPodRows(p: PodInCell, rows: { id: string }[], run: { o: CheckOutcome; results: Map<number, PodMemberResult>; outcomes: CheckOutcome[] }): Promise<PodRun> {
  const { o, results, outcomes } = run;
  const lost = o.lineLost && outcomes.every((out, i) => !results.has(i) || out.state === "passed") ? o.lineLost : null;
  for (const [i, out] of outcomes.entries()) {
    const r = results.get(i);
    const end = lostToLine(out, o.lineLost, { all: lost !== null || !r, again: !!r, pod: p.unit.pod! });
    outcomes[i] = end;
    await finishCheckRun(rows[i].id, end.state, end.output, null, r?.endedAt ?? null);
    await keepReadings(rows[i].id, p.members[i].readings, end);
  }
  return { outcomes, lost };
}

/** A pod's check as the line's loss of its pod ends it, where `all` its pod's checks end lost or this one never ended. */
function lostToLine(out: CheckOutcome, lineLost: CheckOutcome["lineLost"], o: { all: boolean; again: boolean; pod: string }): CheckOutcome {
  if (!lineLost || !o.all) return out;
  return { ...out, state: "interrupted" as const, output: tail(`${out.output}\n[afk] lost to the line: ${lineLost.why}${o.again ? `, so it runs again with pod ${o.pod}` : ""}`) };
}
