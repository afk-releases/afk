/**
 * How the replay judges a failing test file (AFK-11877): a real break or a
 * flake, and how that was judged, from what the store keeps of the landings
 * around it. A judgement is an inference from what ran next, never a rerun.
 */
import type { FailedRun, Landing } from "./replay.mts";
import type { Reason, Selection } from "./select.mts";

export type Judgement = "flake" | "flake or main's break" | "real break" | "unjudged";

/** A failing file: whether the selection ran it and by what, what the change reaches it by with whole runs aside, and the judgement. */
export type JudgedFile = { file: string; selected: boolean; by: Reason | "whole" | null; reached: Reason | null; judgement: Judgement; how: string };

export type Judged = { run: string; ref: string; startedAt: string; lost: boolean; failedCount: number | null; whole: Selection["whole"]; files: JudgedFile[] };

const DAY = 24 * 3_600_000;

/** The other todos whose failed runs within a day of this one failed the same file. */
function othersFailing(run: FailedRun, file: string, failed: FailedRun[]): Set<string> {
  const at = Date.parse(run.started_at);
  return new Set(failed.filter((f) => f.ref !== run.ref && Math.abs(Date.parse(f.started_at) - at) < DAY && (f.files ?? []).includes(file)).map((f) => f.ref));
}

const sameSet = (a: string[] | null, b: string[] | null) => !!a && !!b && a.length === b.length && a.every((p) => b.includes(p));

type Verdict = Pick<JudgedFile, "judgement" | "how">;
type Facts = { run: FailedRun; file: string; failed: FailedRun[]; landings: Landing[] };

/** The landing's suite passed on a later run of the same landing. */
function passedAgain({ run, landings }: Facts): Verdict | null {
  const own = landings.find((l) => l.id === run.landing);
  const again = own?.suite.some((s) => s.startsWith("passed@") && Date.parse(s.slice(7)) > Date.parse(run.started_at));
  return again ? { judgement: "flake", how: "the same landing's suite passed when it ran again" } : null;
}

/** Another run of the todo's same paths failed, but not this file. */
function sparedBySameChange({ run, file, failed }: Facts): Verdict | null {
  const spared = failed.some((f) => f.ref === run.ref && f.run !== run.run && sameSet(f.paths, run.paths) && !(f.files ?? []).includes(file));
  return spared ? { judgement: "flake", how: "another run of the todo's same paths didn't fail it" } : null;
}

/** Two or more other todos' runs failed the same file within a day. */
function failingElsewhere({ run, file, failed }: Facts): Verdict | null {
  const others = othersFailing(run, file, failed);
  return others.size >= 2 ? { judgement: "flake or main's break", how: `it failed in ${others.size} other todos' landing runs within a day` } : null;
}

/** What the todo's next landing that passed its suite changed. */
function nextPassing({ run, landings }: Facts): Verdict {
  const next = landings.find((l) => l.ref === run.ref && l.id !== run.landing && Date.parse(l.created_at) > Date.parse(run.started_at) && l.suite.some((s) => s.startsWith("passed@")));
  if (!next) return { judgement: "unjudged", how: "no later landing of the todo passed its suite" };
  if (sameSet(next.paths, run.paths)) return { judgement: "flake", how: "the todo's next passing landing changed the same paths" };
  return { judgement: "real break", how: `the todo's next passing landing changed ${(next.paths ?? []).filter((p) => !(run.paths ?? []).includes(p)).length} more paths` };
}

/** The judgement on one failing file, and how it was reached: the first rule that holds. */
export function judgeFile(run: FailedRun, file: string, failed: FailedRun[], landings: Landing[]): Verdict {
  const facts = { run, file, failed, landings };
  return passedAgain(facts) ?? sparedBySameChange(facts) ?? failingElsewhere(facts) ?? nextPassing(facts);
}

/** One failed run, judged file by file. */
export function judge(input: { run: FailedRun; files: string[]; count: number | null; selection: Selection; reached: Record<string, Reason>; failed: FailedRun[]; landings: Landing[] }): Judged {
  const { run, selection } = input;
  const picked = new Set(selection.files);
  const files = input.files.map((file) => ({
    file,
    selected: picked.has(file),
    by: selection.whole ? ("whole" as const) : (selection.by[file] ?? null),
    reached: input.reached[file] ?? null,
    ...judgeFile(run, file, input.failed, input.landings),
  }));
  return { run: run.run, ref: run.ref, startedAt: run.started_at, lost: input.count === null ? input.files.length === 0 : input.count > input.files.length, failedCount: input.count, whole: selection.whole, files };
}
