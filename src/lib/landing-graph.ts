import { wholeSince } from "./domain/check-selection";
import type { CheckRun, Landing, LandingGraphState, LandingGraphStep, PullView } from "./domain/chrome-status";
import { pullSteps } from "./pull-landing";
import { checkColumn, checkLabel } from "./check-column";
import { runWaitsFor, waitingFor } from "./landing-words";
import { ownRuns } from "./landing-attempts";

/**
 * A landing as its page draws it (AFK-4951, part 1 of AFK-4930's plan): its
 * steps in their stages, with each check's needs, its wait apart from its
 * run, and its usual time; how many are done; about how long is left; and
 * which step's output the page opens first. Pure, so its rules are held by
 * tests without a store; `landing-read.ts` reads the rows.
 */

/** The lander's own checks on every landing (AFK-1146), in the order it names them: the page's *Every landing*, `code-health` its sixth (AFK-10365). */
export const EVERY_LANDING = ["secrets", "tests", "dependencies", "long-files", "shape", "code-health"] as const;

type Run = Pick<CheckRun, "id" | "name" | "state" | "output" | "startedAt" | "endedAt"> & Partial<Pick<CheckRun, "sha" | "reusedFrom" | "waitsFor" | "waitingSince" | "needs" | "shard" | "selection">>;

/**
 * A check's usual time on a repo (AFK-11880): the median of its landing
 * runs as they ran, and of its selected and its whole runs apart, each null
 * where that kind had no passing run.
 */
export interface UsualTime {
  ms: number;
  selected: number | null;
  whole: number | null;
}

/**
 * The usual time a run's bar fills towards (AFK-11880): its own kind's,
 * once its selection line says which kind it is, else, or where its kind has
 * no median, the median of every run as they ran.
 */
export function usualFor(usual: UsualTime | undefined, run: Pick<Run, "selection"> | null): number | null {
  if (!usual) return null;
  const kind = !run?.selection ? null : run.selection.selected !== null ? usual.selected : usual.whole;
  return kind ?? usual.ms;
}

/** What of a landing says which attempt its runs are of (AFK-8241), and which commit it landed (AFK-10645). */
type Attempts = Partial<Pick<Landing, "result" | "landedSha">>;

/** A repo check's step id: `check:<name>`, or a shard's `check:<name>#<index>` (AFK-4129). */
const checkId = (r: Pick<Run, "name" | "shard">) => (r.shard ? `check:${r.name}#${r.shard.index}` : `check:${r.name}`);

const ms = (from: string, to: string | number) => (typeof to === "number" ? to : Date.parse(to)) - Date.parse(from);

const CHECK_DETAIL: Partial<Record<CheckRun["state"], string>> = {
  timed_out: "timed out",
  error: "could not run",
  interrupted: "interrupted",
  stopped: "stopped: another check failed first",
};

/**
 * Which of a landing's runs are the lander's own and which the repo's: the
 * lander records its own before any of the repo's, so a run is its own where
 * it is the first run of one of `EVERY_LANDING`'s names. A later run of the
 * same name is the repo's own check of that name. Where a name ran again,
 * the newest run stands for it. Only the runs of the attempt the landing
 * ended on (or is on) count (AFK-8241): an attempt set aside ran every
 * check again on a commit of its own, the lander's six included. A run on
 * the commit a hand-back landed, other than the one its checks ran on, is
 * the lander's scan of that commit (AFK-10645), so it stands for its step
 * as the newest run of the name, never a repo check of it.
 */
function sortRuns(landing: Attempts, runs: Run[]): { own: Map<string, Run>; repo: Map<string, Run> } {
  const byStart = [...ownRuns(landing, runs)].sort((a, b) => Date.parse(a.waitingSince ?? a.startedAt) - Date.parse(b.waitingSince ?? b.startedAt) || Date.parse(a.startedAt) - Date.parse(b.startedAt));
  const checked = (landing.result?.checkedOn as { sha?: unknown } | undefined)?.sha;
  const handedBack = landing.landedSha && landing.landedSha !== checked ? landing.landedSha : null;
  const own = new Map<string, Run>();
  const repo = new Map<string, Run>();
  const firstOf = new Set<string>();
  for (const r of byStart) {
    const lander = (EVERY_LANDING as readonly string[]).includes(r.name) && (!firstOf.has(r.name) || (handedBack !== null && r.sha === handedBack));
    if (lander) {
      firstOf.add(r.name);
      own.set(r.name, r);
    } else repo.set(checkId(r), r);
  }
  return { own, repo };
}

/** What a run said it ran (AFK-11886): its row's selection, with the path its whole line names. */
function selectionStep(run: Run): LandingGraphStep["selection"] {
  return run.selection ? { ...run.selection, since: run.selection.selected === null ? wholeSince(run.output) : null } : null;
}

/**
 * The steps with the shown one's whole path read from its live tail, where
 * its run is still going: a running run's stored output is empty until it
 * ends, and the tail is what the page shows meanwhile (AFK-11886).
 */
export function withLiveSince(steps: LandingGraphStep[], shown: string | null, live: string | null): LandingGraphStep[] {
  const since = wholeSince(live);
  return since === null ? steps : steps.map((s) => (s.id === shown && s.selection?.selected === null ? { ...s, selection: { ...s.selection, since } } : s));
}

/** A check run as a step, at `now`. */
function runStep(id: string, run: Run, stage: "every" | "checks", group: string | null, usualMs: number | null, now: number): LandingGraphStep {
  const waits = runWaitsFor(run);
  const base = { id, label: checkLabel(run), stage, group, usualMs, needs: (run.needs ?? []).map((n) => `check:${n}`), selection: selectionStep(run) };
  if (waits) {
    const since = run.waitingSince ?? run.startedAt;
    return { ...base, state: waits === "room" ? "room" : "need", detail: waits === "room" ? "waiting for room" : (waitingFor(run.output) ?? "waiting for its needs"), startedAt: null, ms: null, waitingSince: since, waitedMs: ms(since, now) };
  }
  // A run that ended still waiting for room is given no run time: its wait is its record's (AFK-4951).
  // Stopped or interrupted there, it never ran, so it reads not run; only a run its own failure ended reads failed (AFK-4953).
  if (run.state !== "running" && run.waitsFor === "room") {
    const since = run.waitingSince ?? run.startedAt;
    const neverRan = run.state === "stopped" || run.state === "interrupted";
    return { ...base, state: neverRan ? "not_run" : "failed", detail: CHECK_DETAIL[run.state] ?? null, startedAt: null, ms: null, waitingSince: since, waitedMs: run.endedAt ? ms(since, run.endedAt) : null };
  }
  const waited = run.waitingSince && ms(run.waitingSince, run.startedAt) > 0 ? { waitingSince: run.waitingSince, waitedMs: ms(run.waitingSince, run.startedAt) } : { waitingSince: null, waitedMs: null };
  if (run.reusedFrom) return { ...base, ...waited, state: "reused", detail: `reused from ${run.reusedFrom.slice(0, 7)}`, startedAt: null, ms: null };
  const column = checkColumn(run.state);
  const state: LandingGraphState = column === "passed" ? "passed" : column === "running" ? "running" : column === "not_run" ? "not_run" : "failed";
  const detail = run.state === "skipped" ? (run.output?.startsWith("[afk] skipped: ") ? run.output.slice("[afk] ".length).split("\n")[0] : "skipped") : (CHECK_DETAIL[run.state] ?? null);
  return { ...base, ...waited, state, detail, startedAt: state === "not_run" ? null : run.startedAt, ms: state === "not_run" ? null : ms(run.startedAt, run.endedAt ?? now) };
}

const lander = (id: string, label: string, stage: "rebase" | "main", state: LandingGraphState, startedAt: string | null = null, took: number | null = null): LandingGraphStep => ({
  id,
  label,
  stage,
  group: null,
  state,
  detail: null,
  startedAt,
  ms: took,
  waitingSince: null,
  waitedMs: null,
  usualMs: null,
  needs: [],
});

/**
 * A landing's steps, left to right (AFK-4951): Rebase onto main; the
 * lander's own checks, grouped as *Every landing*; the repo's checks with
 * their needs; Fast-forward main, Push and, on a landing that deployed
 * integration before no product kept one (AFK-10070), Deploy integration,
 * as its record has it. On a repo that lands through pull requests, the pull
 * request's steps take the place of main's (`pullSteps`, AFK-10415). A step still to come is `pending`; one past where the landing
 * ended is `not_run`. A queued landing lists the lander's own steps alone,
 * since which of the repo's checks run is picked only once it rebases.
 */
export function landingGraphSteps(input: {
  landing: Pick<Landing, "state" | "step" | "startedAt" | "endedAt" | "landedSha" | "result">;
  runs: Run[];
  usual: Map<string, UsualTime>;
  pushTo: string;
  now: number;
  /** On a repo that lands through pull requests (AFK-10415): its pull request, null before one opens, in place of main's steps. */
  pull?: { view: PullView | null } | null;
}): LandingGraphStep[] {
  const { landing, runs, usual, pushTo, now } = input;
  // A pull request open on GitHub (AFK-10411) went past afk's checks and is no end.
  const ended = landing.state !== "queued" && landing.state !== "running" && landing.state !== "in_review";
  const landed = landing.state === "landed";
  const after: LandingGraphState = ended ? "not_run" : "pending";
  const step = landing.step ?? "";
  const { own, repo } = sortRuns(landing, runs);
  // Its rebase ended at the first run of any attempt, one set aside included.
  const first = runs.length > 0 ? runs.map((r) => r.waitingSince ?? r.startedAt).sort()[0] : null;
  const steps: LandingGraphStep[] = [];

  const rebasing = landing.state === "running" && step === "rebasing";
  const rebase: LandingGraphState =
    landing.state === "queued" ? "pending" : landing.state === "conflict" ? "failed" : rebasing ? "running" : first || landed || landing.state === "nothing" ? "passed" : ended ? "failed" : "running";
  steps.push(lander("rebase", "Rebase onto main", "rebase", rebase, landing.startedAt, landing.startedAt && rebase !== "pending" ? ms(landing.startedAt, first ?? landing.endedAt ?? now) : null));

  for (const name of EVERY_LANDING) {
    const run = own.get(name);
    if (run) steps.push(runStep(`every:${name}`, run, "every", "every", usualFor(usual.get(name), run), now));
    else steps.push({ ...lander(`every:${name}`, name, "rebase", after), stage: "every", group: "every", usualMs: usualFor(usual.get(name), null) });
  }
  // A sharded check is a step for each shard, grouped under the check (AFK-4129), in shard order.
  const repoRuns = [...repo.values()];
  const sharded = repoRuns.filter((r) => r.shard).sort((a, b) => a.shard!.index - b.shard!.index);
  const placed = new Set<string>();
  for (const run of repoRuns) {
    if (!run.shard) steps.push(runStep(checkId(run), run, "checks", null, usualFor(usual.get(run.name), run), now));
    else if (!placed.has(run.name)) {
      placed.add(run.name);
      for (const s of sharded.filter((x) => x.name === run.name)) steps.push(runStep(checkId(s), s, "checks", `check:${s.name}`, usualFor(usual.get(s.name), s), now));
    }
  }
  // A need on a sharded check is a need on each of its shards.
  const shardIds = new Map<string, string[]>();
  for (const s of sharded) shardIds.set(`check:${s.name}`, [...(shardIds.get(`check:${s.name}`) ?? []), checkId(s)]);
  for (const st of steps) st.needs = st.needs.flatMap((n) => shardIds.get(n) ?? [n]);

  // A pull request's steps take the place of main's: afk never pushes main there.
  if (input.pull) return [...steps, ...pullSteps(landing, input.pull.view, now)];

  const at = (prefix: string): LandingGraphState => (landed ? "passed" : landing.state === "running" && step.startsWith(prefix) ? "running" : after);
  steps.push(lander("fast-forward", "Fast-forward main", "main", at("fast-forwarding")));
  steps.push(lander("push", `Push to ${pushTo}`, "main", at("pushing")));

  const restart = (landing.result?.restart ?? null) as { state?: string; endedAt?: string } | null;
  if (landed && restart) {
    const label = "Deploy integration";
    const from = landing.endedAt;
    if (restart.state === "failed") steps.push({ ...lander("restart", label, "main", "failed", from, from ? ms(from, restart.endedAt ?? now) : null), detail: "failed" });
    else if (restart.state === "held") steps.push({ ...lander("restart", label, "main", "pending"), detail: "held" });
    else steps.push(lander("restart", label, "main", "passed", from, from && restart.endedAt ? ms(from, restart.endedAt) : null));
  }
  return steps;
}

const FINISHED: readonly LandingGraphState[] = ["passed", "failed", "not_run", "reused"];

/** How many steps are done of how many: a step that ended, whatever its end. */
export function stepsDone(steps: LandingGraphStep[]): { done: number; total: number } {
  return { done: steps.filter((s) => FINISHED.includes(s.state)).length, total: steps.length };
}

/**
 * About how long is left (AFK-4951): the latest expected end among the
 * checks still to finish, less now. A running check ends at its start plus
 * its usual time, or now where it is past that; a check waiting for a need
 * starts at its needs' latest expected end; one still to come starts now.
 * None while any check waits for room, since nobody can say when room
 * comes, nor while a check still to finish has no usual time. The lander's
 * own steps take seconds and are not counted.
 */
export function timeLeft(landing: Pick<Landing, "state">, steps: LandingGraphStep[], now: number): number | null {
  if (landing.state !== "running") return null;
  const checks = steps.filter((s) => s.stage === "every" || s.stage === "checks");
  if (checks.some((s) => s.state === "room")) return null;
  const byId = new Map(checks.map((s) => [s.id, s]));
  const open = checks.filter((s) => s.state === "running" || s.state === "need" || s.state === "pending");
  if (open.some((s) => s.usualMs === null)) return null;
  const ends = new Map<string, number>();
  const endOf = (s: LandingGraphStep, seen: Set<string>): number => {
    const known = ends.get(s.id);
    if (known !== undefined) return known;
    let end: number;
    if (!(s.state === "running" || s.state === "need" || s.state === "pending")) end = now;
    else if (s.state === "running") end = Math.max(now, Date.parse(s.startedAt!) + s.usualMs!);
    else if (s.state === "need") {
      const start = Math.max(now, ...s.needs.flatMap((n) => (byId.has(n) && !seen.has(n) ? [endOf(byId.get(n)!, new Set([...seen, s.id]))] : [])));
      end = start + s.usualMs!;
    } else end = now + s.usualMs!;
    ends.set(s.id, end);
    return end;
  };
  return Math.max(0, ...open.map((s) => endOf(s, new Set([s.id])))) - now;
}

/**
 * Which step's output the page opens first (AFK-4951): the step the caller
 * names, where the landing has it; else the failed check; else the running
 * check that started first; once landed, the check that ended last. Null for
 * a queued landing, which shows none yet.
 */
export function pickOutput(landing: Pick<Landing, "state"> & Attempts, steps: LandingGraphStep[], runs: Run[], asked: string | null): string | null {
  if (asked && steps.some((s) => s.id === asked)) return asked;
  if (landing.state === "queued") return null;
  const checks = steps.filter((s) => s.stage === "every" || s.stage === "checks");
  const failed = checks.find((s) => s.state === "failed");
  if (failed) return failed.id;
  const running = checks.filter((s) => s.state === "running").sort((a, b) => Date.parse(a.startedAt!) - Date.parse(b.startedAt!))[0];
  if (running) return running.id;
  if (landing.state === "landed" || landing.state === "nothing") {
    const ran = checks.flatMap((s) => {
      const run = runOf(s, landing, runs);
      return run?.endedAt && s.state !== "not_run" ? [{ id: s.id, at: Date.parse(run.endedAt) }] : [];
    });
    return ran.sort((a, b) => b.at - a.at)[0]?.id ?? null;
  }
  return null;
}

/** The run a check step stands for, by its id, of the landing's last attempt: the lander's own first run of the name, or its scan of a handed-back commit, else the newest. */
export function runOf(step: Pick<LandingGraphStep, "id">, landing: Attempts, runs: Run[]): Run | null {
  const { own, repo } = sortRuns(landing, runs);
  if (step.id.startsWith("every:")) return own.get(step.id.slice("every:".length)) ?? null;
  if (step.id.startsWith("check:")) return repo.get(step.id) ?? null;
  return null;
}

