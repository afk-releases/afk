import type { CheckRun } from "../domain/chrome-status";
import { INCIDENT_PENDING } from "../domain/releases";

/**
 * The words of a chain's `check` gate (AFK-11878), as AFK-11815's plan
 * words them: each commit's line (row 5, what the Move sheet and Install
 * now read), the grid line read back from it (row 4, Releases), and the
 * tool words (`list_deliveries`, `deliver`'s refusal). `release-check.ts`
 * judges the gate and reads these.
 */

/** A chain's `check` gate: the check of the repo's `.afk/checks.yaml` it names. */
export interface CheckGate {
  check: string;
  repo: string;
}

/** Where one commit stands: what its runs came to, newest first. */
export type CommitState =
  | { kind: "passed"; run: CheckRun }
  | { kind: "running"; run: CheckRun }
  | { kind: "room"; run: CheckRun }
  | { kind: "failed"; run: CheckRun }
  | { kind: "lost"; lost: CheckRun[] }
  | { kind: "none" };

/** How many runs the line may lose at one commit before the step stays held and afk tells the tech lead. */
export const LOST_MAX = 3;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "29 Nov 18:40 UTC". */
export function whenWords(iso: string): string {
  const d = new Date(iso);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")} UTC`;
}

/** How the line lost a run, in a few words. */
export function lostHow(r: Pick<CheckRun, "state">): string {
  return r.state === "timed_out" ? "timed out" : r.state === "error" ? "ended in error" : r.state === "stopped" ? "was stopped" : "was interrupted";
}

const files = (n: number) => `${n} test file${n === 1 ? "" : "s"}`;

/** A run under way at one commit, since it started: what an evaluation that starts one words its line as. */
export function runningLine(g: CheckGate, sha: string, since: string): string {
  return `Whole ${g.check} is running at ${g.repo} ${sha.slice(0, 7)}, since ${whenWords(since)}`;
}

/** Each state's line at one commit, `at` the repo and short sha. */
const LINES: { [K in CommitState["kind"]]: (g: CheckGate, at: string, s: Extract<CommitState, { kind: K }>, sha: string) => string } = {
  passed: (g, at, s) => `Whole ${g.check} passed at ${at}, ${whenWords(s.run.endedAt ?? s.run.startedAt)}`,
  running: (g, _at, s, sha) => runningLine(g, sha, s.run.startedAt),
  room: (g, at) => `Whole ${g.check} waits for room to run at ${at}`,
  failed: (g, at, s) => (s.run.state === "skipped" ? `Whole ${g.check} was skipped at ${at}: a check it needs failed${incidentOf(s.run)}` : `Whole ${g.check} failed at ${at}${failedIn(s.run)}${incidentOf(s.run)}`),
  lost: (g, at, s) => (s.lost.length >= LOST_MAX ? lostHeld(g, at, s.lost) : `Whole ${g.check} was lost at ${at} (${s.lost.length} of ${LOST_MAX}, the last ${lostHow(s.lost[0])}): evaluating the step runs it again`),
  none: (g, at) => `Whole ${g.check} hasn't run at ${at} yet: evaluating the step starts it`,
};

/** " (AFK-9)", the incident a red run was told to, once its filing finished; nothing before. */
const incidentOf = (run: CheckRun): string => (run.incident && run.incident !== INCIDENT_PENDING ? ` (${run.incident})` : "");

/** " in 3 test files" where a red run's report named any, else nothing. */
const failedIn = (run: CheckRun): string => (run.failedFiles?.length ? ` in ${files(run.failedFiles.length)}` : "");

/** The line once the line lost `LOST_MAX` runs at a commit, naming each. */
const lostHeld = (g: CheckGate, at: string, lost: readonly CheckRun[]): string =>
  `Whole ${g.check} was lost ${lost.length} times at ${at}, so it holds and afk tells the tech lead: ${lost.map((r) => `${r.id.slice(0, 8)} ${lostHow(r)}`).join(", ")}`;

/** The line of one commit, in the plan's row 5 words where it has them: what the Move sheet and Install now read. */
export function commitLine(g: CheckGate, sha: string, s: CommitState): string {
  const line = LINES[s.kind] as (g: CheckGate, at: string, s: CommitState, sha: string) => string;
  return line(g, `${g.repo} ${sha.slice(0, 7)}`, s, sha);
}

/**
 * The gate's line in the tool words (`list_deliveries`, `deliver`'s refusal),
 * read back from its label: `whole suite: failed at afk 1a2b3c4 in 3 test
 * files (AFK-9)`. Any other line of the gate keeps its label.
 */
export function checkToolWords(label: string): string {
  const m = /^Whole (\S+) (passed at|is running at|waits for room to run at|failed at|was skipped at) (\S+ [0-9a-f]{7})(.*)$/.exec(label);
  if (!m) return label;
  const [, check, how, at, rest] = m;
  const said = TOOL_WORDS[how];
  return `whole ${check}: ${said.words} ${at}${said.rest ? rest : ""}`;
}

/** Each reading of a line in the tool words, and whether what follows the commit stays: a red run's files, need and incident do. */
const TOOL_WORDS: Record<string, { words: string; rest: boolean }> = {
  "passed at": { words: "passed at", rest: false },
  "is running at": { words: "running at", rest: false },
  "waits for room to run at": { words: "waiting for room at", rest: false },
  "failed at": { words: "failed at", rest: true },
  "was skipped at": { words: "skipped at", rest: true },
};

/** Each reading of the gate's label and its grid words, in order: the first whose pattern matches gives them. */
const SHORT: readonly [RegExp, (m: RegExpExecArray) => string][] = [
  [/ passed at /, () => "passed"],
  [/ is running at /, () => "running"],
  [/ waits for room /, () => "waiting for room"],
  [/ failed at \S+ [0-9a-f]{7}(?: in (\d+) test files?)?/, (m) => (m[1] ? `failed in ${files(Number(m[1]))}` : "failed")],
  [/ was skipped at /, () => "a check it needs failed"],
  [/ was lost (\d+) times /, (m) => `lost ${m[1]} times`],
  [/ was lost at /, () => "lost, running again"],
  [/ hasn't run at /, () => "not run yet"],
];

/** The gate's reading in a few words, for Releases' grid line (the plan's row 4): `whole suite: failed in 3 test files`. */
export function checkShort(label: string): string {
  const check = /^Whole (\S+) /.exec(label)?.[1] ?? "check";
  for (const [pattern, words] of SHORT) {
    const m = pattern.exec(label);
    if (m) return `whole ${check}: ${words(m)}`;
  }
  return `whole ${check}: can't be judged`;
}

/** Whether the gate's line reads a run under way: running, or waiting for room. */
export const checkUnderWay = (label: string): boolean => / is running at | waits for room to run at /.test(label);
