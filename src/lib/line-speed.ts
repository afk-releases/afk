import { SPEED_PARTS, type SpeedPartKey } from "./domain/chrome-status";
import { type LandingState } from "./domain/todos";
import type { Store } from "./store";
import type { CheckCell, CheckPressureFigures, CheckRunRow, CheckStepFigures, CheckWindowRow, KindWindowRow, LandedRow, RunSteps, LandingFileWindowRow, MemoryWindowRow, PartTodoRow, ScheduledMemoryRow, StoreScope, StoreWindow } from "./store/line-speed";
import { LANDINGS_RECORDED_FROM } from "./metrics-recorded";
import { subtract, total, union, waitsOf, type Span } from "./do-waits";

/**
 * Line speed (AFK-2372): how fast work lands, how the lander's checks run,
 * and how long a todo takes from its first Do to done. This module is the
 * one decider of these figures (Verification standard 2.8): Metrics,
 * Overview, Releases and the per-product reading (AFK-2359) read them here,
 * and nothing works them out again. What each means, and what it leaves out,
 * is the "Line speed figures" document in `architecture`.
 *
 * Every figure is over a window, `[from, to)`, and a caller hands over as many
 * as it needs (a week's days, six weeks, a trailing week beside four before
 * it): each read is one statement whatever the windows, products or todos
 * (`store/line-speed.ts`).
 */

export type LineSpeedReads = Pick<Store, "landingWindows" | "firstTimeWindows" | "checkRunWindows" | "startToCloseWindows" | "landedWindow">;
/** Scheduled runs' memory readings (AFK-9587), which only the landing-speed reading's hourly check reads. */
export type ScheduledMemoryReads = Pick<Store, "scheduledMemoryWindows">;

export interface Window {
  from: Date | string;
  to: Date | string;
}

/** The products a figure covers, null for every product, and optionally one repo. */
export type Scope = StoreScope;

/** A median and the 9-in-10 figure, in ms. */
export interface Spread {
  median: number;
  p90: number;
}

/** How a landing ended, as the figures count it: landed, conflict, failed, or in no column (null). */
export type LandingColumn = "landed" | "conflict" | "failed";

/**
 * Where each way a landing can end counts. No default, so a state the
 * union gains fails the typecheck here until it is placed (2.9).
 * - `failed`, `interrupted` and `declined` (the Security lead's decline of
 *   a guardrail change, or the user's of the widening it needed) all
 *   failed: none landed, and the Do lands again.
 * - `nothing` had no change to land; `held` waits for the Security lead's
 *   verdict, then the Do lands again; `opened` is history from before every repo
 *   landed direct; `queued` and `running` are still in flight, as is
 *   `in_review`, a pull request open on GitHub (AFK-10411); `merged` put on
 *   main there something afk didn't check, so it is no landing of afk's.
 */
export function landingColumn(state: LandingState): LandingColumn | null {
  switch (state) {
    case "landed":
      return "landed";
    case "conflict":
      return "conflict";
    case "failed":
    case "interrupted":
    case "declined":
      return "failed";
    case "nothing":
    case "held":
    case "opened":
    case "queued":
    case "running":
    case "in_review":
    case "merged":
      return null;
  }
}

/** Every `LandingState`, so the states that spoil a first time can be listed from `landingColumn`. */
const LANDING_STATES = Object.keys({
  queued: 1,
  running: 1,
  landed: 1,
  opened: 1,
  nothing: 1,
  conflict: 1,
  failed: 1,
  interrupted: 1,
  held: 1,
  declined: 1,
  in_review: 1,
  merged: 1,
} satisfies Record<LandingState, 1>) as LandingState[];

/** The states that keep a todo from landing first time: those placed conflict or failed. A `held` landing doesn't. */
export const SPOILING_STATES: readonly LandingState[] = LANDING_STATES.filter((s) => {
  const column = landingColumn(s);
  return column === "conflict" || column === "failed";
});

export interface LandingFigures {
  /** Landings that ended in each column. `landed` is the count Overview and Releases show. */
  landed: number;
  conflict: number;
  failed: number;
  /** From `land` to the push to main, or to GitHub for a landing through a pull request (AFK-10415), over the landings that landed; null where none did. */
  landToLanded: Spread | null;
  /** From `land` to the lander starting it, over the landings that started, whatever their end. */
  queue: Spread | null;
  /** Of the todos closed done in the window that made a landing, those none of whose landings conflicted or failed. */
  firstTime: { todos: number; first: number };
}

export interface CheckFigure {
  productId: string;
  repo: string;
  name: string;
  /** Every run that ended in the window. */
  runs: number;
  passed: number;
  /** Runs lost rather than judged: ended error, interrupted or timed out, or failed on a test timeout, a killed worker or a kill at the check's own memory limit. */
  lost: number;
  /**
   * Of those lost, the runs afk lost itself: interrupted by restarting
   * under them (`interrupted`, AFK-2013), refused as a cell's agent
   * restarted, or the lander's own secrets scan's (AFK-5386): afk's, not
   * the product's, so the reading
   * judges a product's lost share without them (AFK-3217). A run killed
   * at the check's own memory limit is the product's, never among them.
   */
  interrupted: number;
  /** Of those lost, the product's own runs killed at the check's own memory limit (AFK-5465), and the limit the newest named (`5g`); null where none named one. */
  killed: number;
  killedLimit: string | null;
  /** The median of its passing runs; null where none passed. */
  medianMs: number | null;
  /** The test files its latest passing whole run's summary line counted, where its runner prints one. */
  testFiles: number | null;
  /** Its tests against its time (AFK-3328), over the passing runs whose report counted them; null where none did. */
  tests: TestCount | null;
  /**
   * Its runs by kind (AFK-11880): a landing's runs that said they ran only
   * what the change reaches (`selected`) and every other (`whole`), each
   * apart, as a landing's usual time reads them; and, where the caller read
   * them (only `read_landing_speed` does), the runs with no landing:
   * a release gate's (`release`, AFK-11878) and those handed a list
   * (`listed`). `runs`, `passed` and `medianMs` read landing runs as they
   * ran, both kinds together (rule 1.2.11); `testFiles` and `tests` read
   * whole runs alone.
   */
  kinds: RunKinds;
  /**
   * The share of its workers' time spent loading modules (AFK-3337): the
   * median over its passing runs whose output printed vitest's time
   * breakdown, a landing's shards summed as one run, and how many those
   * were; null where none did, as on a runner that prints none, and
   * wherever the caller didn't ask for it (only `read_landing_speed` does).
   */
  loading: { runs: number; share: number } | null;
  /**
   * How much of its tests' time no test file accounts for (AFK-3897): the
   * median over its passing runs whose output printed vitest's breakdown and
   * whose report timed their files of the breakdown's `tests` less the
   * files' times summed, a landing's shards summed as one run, in ms and as
   * a share of `tests`, and how many those runs were. Near 0 where the
   * report times whole files; vitest's own json report leaves each file's
   * hooks out. Null where no run printed the breakdown, as jest prints none,
   * and wherever the caller didn't ask for it, as `loading`.
   */
  untimed: { runs: number; ms: number; share: number } | null;
  /** Its memory room (AFK-5645), its anon peak against its limit; null where the window wasn't read for it or it had no passing run. */
  memory: MemoryRoom | null;
  /**
   * The cells its runs ran in (AFK-11427), each with how many, the most
   * first: `id` null for runs in no cell (a Mac's) or recorded before runs
   * kept their cell. The reading judges a check only against a window whose
   * runs ran in the same cells (`sameCells`).
   */
  cells: CheckCell[];
  /** Its passing runs' pods' steps and the pressure over their commands (AFK-11427); null wherever the caller didn't ask for them (only `read_landing_speed` does). */
  steps: CheckStepFigures | null;
  pressure: CheckPressureFigures | null;
}

export type { Carried, CheckCell, CheckPressureFigures, CheckStepFigures } from "./store/line-speed";

/** One kind of a check's runs in a window (AFK-11880): how many, how many passed, and the median of those that passed. */
export interface KindFigure {
  runs: number;
  passed: number;
  medianMs: number | null;
}

/** A check's runs in a window by kind (AFK-11880), each null where it had none. */
export interface RunKinds {
  selected: KindFigure | null;
  whole: KindFigure | null;
  release?: KindFigure | null;
  listed?: KindFigure | null;
}

/**
 * A check's or setup's memory room in a window (AFK-5645): `runs` read under
 * the limit the newest read run ran under, `unread` those that printed no
 * whole `[afk] memory:` line, that limit and the highest peak under it, in
 * GiB, and the landing of that peak (`<ref>/<branch>`). `limitGiB` is null
 * where that run ran under no limit, or none was read; the peak and its
 * landing are null where none was read. `held` is set where the peak is a
 * setup's held peak (AFK-9259) rather than its `memory.peak`. A check's
 * room reads its scheduled runs on main beside its landings' runs where the
 * caller reads them (AFK-9587), and `scheduled` names the one the peak is
 * from.
 */
export interface MemoryRoom {
  runs: number;
  unread: number;
  limitGiB: number | null;
  peakGiB: number | null;
  at: string | null;
  held?: true;
  /** The scheduled run on main the peak is from (AFK-9587), where it is one's: its commit and when it ended; `at` is then null. */
  scheduled?: { sha: string; endedAt: string };
  /** Set where every run read under the limit was a scheduled run on main, as a check that runs only on a schedule has (AFK-9587). */
  onlyScheduled?: true;
}

/**
 * A check's tests against its time in a window (AFK-3328): the median count
 * of tests its passing runs ran, as their reports say, the median of those
 * same runs, and the one over the other. `msPerTest` is wall time: it falls
 * whenever the check gains workers or shards, whether or not any test got
 * cheaper, so a fall in it alone is capacity, never a pyramid.
 *
 * `summed` is the cost a test (AFK-12401): the median over the passing runs
 * whose report timed their files, a landing's shards summed as one run, of
 * their files' times summed over their tests, with how many runs, of the
 * kind the newest of them was timed (`whole` files, hooks included, or
 * `span`s, which leave a file's hooks out), and null where no run timed its
 * files, and wherever the caller didn't ask for it (only `read_landing_speed`
 * does, as with `untimed`). Capacity doesn't move it: read across windows, a
 * suite whose summed figure holds or falls as it grows is a pyramid.
 */
export interface TestCount {
  runs: number;
  medianTests: number;
  medianMs: number;
  msPerTest: number;
  summed: { runs: number; msPerTest: number; timed: "whole" | "span" } | null;
}

export interface CheckFigures {
  checks: CheckFigure[];
  /** The check with the highest median across the scope's repos. */
  slowest: CheckFigure | null;
  /** Each repo's setup's memory room (AFK-5645), its held peak (AFK-9259) or, on a line without one, its `memory.peak`, against its limit, where the window was read for it. */
  setups: { productId: string; repo: string; memory: MemoryRoom }[];
}

export interface StartToClose {
  /** Todos closed done in the window that had a Do. */
  todos: number;
  /** From each one's first Do session's start to its close; null where there were none. */
  spread: Spread | null;
}

const iso = (d: Date | string) => (typeof d === "string" ? new Date(d).toISOString() : d.toISOString());
const storeWindows = (windows: readonly Window[]): StoreWindow[] => windows.map((w) => ({ from: iso(w.from), to: iso(w.to) }));

/** Whether a window has a landing and check record: one that ended before 11 Oct 2026 has none. */
export function landingsRecorded(window: Window): boolean {
  return Date.parse(iso(window.to)) > LANDINGS_RECORDED_FROM.getTime();
}

const spread = (median: number | null, p90: number | null): Spread | null =>
  median === null || p90 === null ? null : { median, p90 };

/** Each window's landing figures, in the windows' order; null for a window with no record. */
export async function landingsIn(reads: LineSpeedReads, windows: readonly Window[], scope: Scope): Promise<(LandingFigures | null)[]> {
  const shaped = storeWindows(windows);
  const [rows, firsts] = await Promise.all([
    reads.landingWindows(shaped, scope),
    reads.firstTimeWindows(shaped, scope, SPOILING_STATES),
  ]);
  return windows.map((w, i) => {
    if (!landingsRecorded(w)) return null;
    const out: LandingFigures = { landed: 0, conflict: 0, failed: 0, landToLanded: null, queue: null, firstTime: { todos: 0, first: 0 } };
    for (const r of rows) {
      if (r.i !== i) continue;
      if (r.state === null) {
        out.landToLanded = spread(r.landP50, r.landP90);
        out.queue = spread(r.queueP50, r.queueP90);
        continue;
      }
      const column = landingColumn(r.state);
      if (column) out[column] += r.n;
    }
    const first = firsts.find((r) => r.i === i);
    if (first) out.firstTime = { todos: first.todos, first: first.firstTime };
    return out;
  });
}

/** A landing that landed: its product, repo, ref, and when it reached main. */
export type Landed = LandedRow;

/**
 * The landings that landed in one window, oldest first: those a session made
 * that ended `landed`, so exactly the ones `landingsIn` counts as `landed`.
 * Overview's Landed today and Releases' "N landed this week" read these
 * (AFK-2374), so they count what Speed counts. One statement; empty for a
 * window with no record.
 */
export async function landedIn(reads: Pick<LineSpeedReads, "landedWindow">, window: Window, scope: Scope): Promise<Landed[]> {
  if (!landingsRecorded(window)) return [];
  return await reads.landedWindow({ from: iso(window.from), to: iso(window.to) }, scope);
}

/** The per-repo landings read, apart from `LineSpeedReads`: only the landing-speed reading takes it. */
export type RepoLandingReads = Pick<Store, "landingRepoWindows">;

/**
 * One product's repo's landings in a window (AFK-2359): how they ended, and
 * the medians, in ms. Activity's landing pane reads it too (AFK-2559), so
 * its figures are Speed's.
 */
export interface RepoLandingFigure {
  productId: string;
  repo: string;
  /** Landings that ended in each column, as `landingsIn` places them. */
  landed: number;
  conflict: number;
  failed: number;
  /** From `land` to the push to main, over those that landed; null where none did. */
  landToLandedMs: number | null;
  /** Its 9-in-10 figure, over the same landings. */
  landToLandedP90Ms: number | null;
  /** In the lander's queue, over those that started, whatever their end. */
  queueMs: number | null;
  queueP90Ms: number | null;
  /** From the lander starting it to its push, over those that landed: a landing's running time. */
  runMs: number | null;
  runP90Ms: number | null;
}

/**
 * Each window's landings by product and repo, in the windows' order; null for
 * a window with no record. A repo with no landing that ended in a window has
 * no figure there.
 */
export async function landingsByRepoIn(reads: RepoLandingReads, windows: readonly Window[], scope: Scope): Promise<(RepoLandingFigure[] | null)[]> {
  const rows = await reads.landingRepoWindows(storeWindows(windows), scope);
  return windows.map((w, i) => {
    if (!landingsRecorded(w)) return null;
    const byRepo = new Map<string, RepoLandingFigure>();
    for (const r of rows) {
      if (r.i !== i) continue;
      const key = `${r.productId}/${r.repo}`;
      let f = byRepo.get(key);
      if (!f) {
        f = { productId: r.productId, repo: r.repo, landed: 0, conflict: 0, failed: 0, landToLandedMs: null, landToLandedP90Ms: null, queueMs: null, queueP90Ms: null, runMs: null, runP90Ms: null };
        byRepo.set(key, f);
      }
      if (r.state === null) {
        Object.assign(f, { landToLandedMs: r.landP50, landToLandedP90Ms: r.landP90, queueMs: r.queueP50, queueP90Ms: r.queueP90, runMs: r.runP50, runP90Ms: r.runP90 });
        continue;
      }
      const column = landingColumn(r.state);
      if (column) f[column] += r.n;
    }
    return [...byRepo.values()].sort((a, b) => a.productId.localeCompare(b.productId) || a.repo.localeCompare(b.repo));
  });
}

/** The landers read, apart from `LineSpeedReads`: only the Roadmap's schedule takes it (AFK-2471). */
export type LanderReads = Pick<Store, "landerRows">;

/**
 * One product's repo's lander as the Roadmap's schedule reads it (AFK-2471),
 * over the 14 days to `to`. A todo's lander time there is `perTodo ×
 * landingMs`; a re-landing after a conflict or a failed check is inside both.
 */
export interface LanderFigure {
  productId: string;
  repo: string;
  /**
   * Landings that started on the repo, over the product's todos closed done
   * that had a Do: the mean, since what the lander carries is a sum.
   */
  perTodo: number;
  /** A landing's time: the mean running time over the repo's last 100 landings, whatever their end. */
  landingMs: number;
  /** The median restart after a landing, over those of the 100 that restarted runs; 0 where none did. */
  restartMs: number;
}

/**
 * Each product's landers at `to`, keyed by product (AFK-2471). A repo with no
 * landing that started in the 14 days, or a product that closed no todo with
 * a Do, has none: its work lands nothing in the schedule.
 */
export async function landersOf(reads: LanderReads, productIds: readonly string[], to: string): Promise<Map<string, LanderFigure[]>> {
  const out = new Map<string, LanderFigure[]>();
  for (const r of await reads.landerRows(productIds, to)) {
    if (r.landings <= 0 || r.todos <= 0 || r.landingMs === null) continue;
    const f: LanderFigure = { productId: r.productId, repo: r.repo, perTodo: r.landings / r.todos, landingMs: r.landingMs, restartMs: r.restartMs ?? 0 };
    out.set(r.productId, [...(out.get(r.productId) ?? []), f]);
  }
  for (const fs of out.values()) fs.sort((a, b) => a.repo.localeCompare(b.repo));
  return out;
}

/** The lane read, apart from `LineSpeedReads`: only the architect's lane check takes it (AFK-2434). */
export type LaneReads = Pick<Store, "laneHours">;

/** An hour of the lane: a busy hour is over where what was asked in it would hold the lane longer than this. */
export const LANE_HOUR_MS = 3_600_000;

/**
 * One product's repo's lane over a window (AFK-2434, from AFK-2377's
 * reading): its busy hours, each a clock hour in which at least one landing
 * was asked, and how many of them were over, where the landings asked in the
 * hour times the median time a landing held the lane come to more than an
 * hour. Null `holdMs` where no landing that started in the window has ended,
 * and then no hour is over.
 */
export interface LaneFigure {
  productId: string;
  repo: string;
  busyHours: number;
  over: number;
  /** The most landings asked in one hour. */
  peak: number;
  holdMs: number | null;
}

/** Each product's repo's lane over one window, in one statement; none for a window before landings were recorded. */
export async function laneIn(reads: LaneReads, window: Window, productIds: readonly string[] | null): Promise<LaneFigure[]> {
  if (!landingsRecorded(window)) return [];
  const rows = await reads.laneHours({ from: iso(window.from), to: iso(window.to) }, productIds);
  return rows
    .map((r) => ({
      productId: r.productId,
      repo: r.repo,
      busyHours: r.asked.length,
      over: r.holdP50 === null ? 0 : r.asked.filter((n) => n * r.holdP50! > LANE_HOUR_MS).length,
      peak: Math.max(0, ...r.asked),
      holdMs: r.holdP50,
    }))
    .sort((a, b) => a.productId.localeCompare(b.productId) || a.repo.localeCompare(b.repo));
}

/** The files read, apart from `LineSpeedReads`: only `read_landing_speed` takes it. */
export type LandingFileReads = Pick<Store, "landingFileWindows">;

/** How many files each list of `landingFilesIn` names, the most first. */
export const TOP_FILES = 10;

/**
 * One product's repo's files most often in conflicts and shared by
 * overlapping branches in a window (AFK-2580): where change costs a rebase,
 * and where two branches in flight changed the same file near each other.
 */
export interface RepoFileFigure {
  productId: string;
  repo: string;
  conflicts: {
    /** Landings that ended `conflict`. */
    landings: number;
    /** The files most often in those conflicts, each with how many of those landings conflicted on it. */
    files: { path: string; conflicts: number }[];
    /** The files those conflicts named past the ones listed. */
    filesLeftOut: number;
  };
  overlaps: {
    /** Overlap pairs: two branches in flight whose changes to a file in common meet (AFK-2565), however many landings recorded them. */
    pairs: number;
    /** The files most often shared, each with how many pairs shared it and how many of those shared nothing else. */
    files: { path: string; pairs: number; pairsSharingNothingElse: number }[];
    /** The files those pairs shared past the ones listed. */
    filesLeftOut: number;
  };
}

/**
 * Each window's files by product and repo, in the windows' order; null for a
 * window with no record, and a repo whose landings named no conflict or
 * overlap has no figure there. One statement whatever the windows, products
 * or repos.
 * - A conflict is a landing that ended `conflict`, counted for each file it
 *   conflicted on, so a branch that conflicted twice on a file counts twice.
 * - An overlap pair is two branches, each `s/<ref>/<branch>`, whose changes
 *   meet (AFK-2565), recorded as overlapping by any landing that ended in the window, from either side
 *   and however often: it counts once, sharing every file it was recorded
 *   sharing. A pair that shared one file alone shared nothing else.
 */
export async function landingFilesIn(reads: LandingFileReads, windows: readonly Window[], scope: Scope): Promise<(RepoFileFigure[] | null)[]> {
  const rows: LandingFileWindowRow[] = await reads.landingFileWindows(storeWindows(windows), scope, TOP_FILES);
  return windows.map((w, i) => {
    if (!landingsRecorded(w)) return null;
    const byRepo = new Map<string, RepoFileFigure>();
    for (const r of rows) {
      if (r.i !== i) continue;
      const key = `${r.productId}/${r.repo}`;
      let f = byRepo.get(key);
      if (!f) {
        f = { productId: r.productId, repo: r.repo, conflicts: { landings: 0, files: [], filesLeftOut: 0 }, overlaps: { pairs: 0, files: [], filesLeftOut: 0 } };
        byRepo.set(key, f);
      }
      if (r.kind === "conflicts") f.conflicts.landings = r.n;
      else if (r.kind === "pairs") f.overlaps.pairs = r.n;
      else if (r.kind === "conflict") {
        f.conflicts.files.push({ path: r.file!, conflicts: r.n });
        f.conflicts.filesLeftOut = Math.max(0, r.files - TOP_FILES);
      } else {
        f.overlaps.files.push({ path: r.file!, pairs: r.n, pairsSharingNothingElse: r.alone });
        f.overlaps.filesLeftOut = Math.max(0, r.files - TOP_FILES);
      }
    }
    const most = <T extends { path: string }>(n: (x: T) => number) => (a: T, b: T) => n(b) - n(a) || a.path.localeCompare(b.path);
    for (const f of byRepo.values()) {
      f.conflicts.files.sort(most((x) => x.conflicts));
      f.overlaps.files.sort(most((x) => x.pairs));
    }
    return [...byRepo.values()]
      .filter((f) => f.conflicts.landings > 0 || f.overlaps.pairs > 0)
      .sort((a, b) => a.productId.localeCompare(b.productId) || a.repo.localeCompare(b.repo));
  });
}

/** The test files read, apart from `LineSpeedReads`: the landing-speed reading and `read_landing_speed` take it (AFK-2361). */
export type TestFileReads = Pick<Store, "testFileWindows">;

/**
 * One check's test files in a window (AFK-2361), as its lander read them
 * from the check's report: each file's median time over the window's passing
 * runs that timed it, and how many runs those were. A check whose runs
 * timed no file in the window has no figure there.
 */
export interface CheckFileFigure {
  productId: string;
  repo: string;
  check: string;
  /**
   * Whether its files' times are whole files, hooks included, as its newest
   * timed run's report marked them (AFK-3897), else spans: the window reads
   * that kind's runs alone, and two windows of different kinds compare no
   * file.
   */
  whole: boolean;
  /** Each file, `gone` where the window's newest passing run, every shard of it, didn't time it (AFK-3897). */
  files: { path: string; runs: number; medianMs: number; gone: boolean }[];
}

/* ---- each place's minutes (AFK-3327) ---- */

export type PlaceReads = Pick<Store, "placeWindows">;

/** One check's share of a place in a window (AFK-3327). */
export interface PlaceCheckFigure {
  repo: string;
  check: string;
  runs: number;
  /** Its runs' wall time there, summed, over the product's landings in the window. */
  msPerLanding: number;
  /** Its part of the place's minutes, 0 to 1. */
  share: number;
  /**
   * Its time before its command there (AFK-4131): the median over its runs
   * that recorded one, and how many those were; null where none did, so
   * unknown, never zero.
   */
  beforeCommand: { runs: number; medianMs: number } | null;
  /**
   * Its time from its run's start to its pod's creation there (AFK-5295):
   * the hub's steps before it asks its cell, a wait for room, and the cell's
   * agent's own before it makes the pod. The median over the runs that
   * recorded a time before their command and their pod's creation, and how
   * many those were; null where none did.
   */
  toPod: { runs: number; medianMs: number } | null;
}

/**
 * A product's minutes in one place in a window (AFK-3327): `colima`, `cell`
 * or `mac`, as `check_runs.place` records it. The runs are those a session's
 * landings made that ran, whatever their outcome, since a failed or lost run
 * spent its minutes too; `landings` are the product's landings whose checks
 * ran in the window, whatever their place, so the places of one product add
 * up to its minutes per landing. Its checks are ranked, the most first.
 */
export interface PlaceFigure {
  productId: string;
  place: string;
  landings: number;
  msPerLanding: number;
  checks: PlaceCheckFigure[];
}

/** Each window's places by product, in the windows' order; null for a window with no record. One statement whatever the windows. */
export async function placesIn(reads: PlaceReads, windows: readonly Window[], scope: Scope): Promise<(PlaceFigure[] | null)[]> {
  const rows = await reads.placeWindows(storeWindows(windows), scope);
  return windows.map((w, i) => {
    if (!landingsRecorded(w)) return null;
    const byPlace = new Map<string, { productId: string; place: string; landings: number; ms: number; checks: { repo: string; check: string; runs: number; ms: number; beforeCommand: PlaceCheckFigure["beforeCommand"]; toPod: PlaceCheckFigure["toPod"] }[] }>();
    for (const r of rows) {
      if (r.i !== i || r.landings === 0) continue;
      const key = [r.productId, r.place].join("\u0000");
      let p = byPlace.get(key);
      if (!p) byPlace.set(key, (p = { productId: r.productId, place: r.place, landings: r.landings, ms: 0, checks: [] }));
      p.ms += r.ms;
      const beforeCommand = r.beforeRuns > 0 && r.beforeP50 !== null ? { runs: r.beforeRuns, medianMs: r.beforeP50 } : null;
      const toPod = r.toPodRuns > 0 && r.toPodP50 !== null ? { runs: r.toPodRuns, medianMs: r.toPodP50 } : null;
      p.checks.push({ repo: r.repo, check: r.name, runs: r.runs, ms: r.ms, beforeCommand, toPod });
    }
    return [...byPlace.values()]
      .map((p) => ({
        productId: p.productId,
        place: p.place,
        landings: p.landings,
        msPerLanding: p.ms / p.landings,
        checks: p.checks
          .sort((a, b) => b.ms - a.ms || a.repo.localeCompare(b.repo) || a.check.localeCompare(b.check))
          .map((c) => ({ repo: c.repo, check: c.check, runs: c.runs, msPerLanding: c.ms / p.landings, share: p.ms > 0 ? c.ms / p.ms : 0, beforeCommand: c.beforeCommand, toPod: c.toPod })),
      }))
      .sort((a, b) => a.productId.localeCompare(b.productId) || b.msPerLanding - a.msPerLanding || a.place.localeCompare(b.place));
  });
}

/** The runs with no landing read, apart from `LineSpeedReads`: only `read_landing_speed` takes it (AFK-11880). */
export type ApartRunReads = Pick<Store, "apartRunWindows">;

/**
 * Each window's checks' runs with no landing (AFK-11880), as `RunKinds`'
 * `release` and `listed`, by product, repo and check; a kind with no run is
 * null. One statement whatever the windows.
 */
export async function apartKindsIn(reads: ApartRunReads, windows: readonly Window[], scope: Scope): Promise<Map<string, Pick<RunKinds, "release" | "listed">>[]> {
  const rows = await reads.apartRunWindows(storeWindows(windows), scope);
  return windows.map((_, i) => {
    const by = new Map<string, Pick<RunKinds, "release" | "listed">>();
    for (const r of rows.filter((x) => x.i === i)) {
      const key = [r.productId, r.repo, r.name].join("\u0000");
      by.set(key, { release: null, listed: null, ...by.get(key), [r.kind]: kindFigure(r) });
    }
    return by;
  });
}

/** Each window's checks' test files, in the windows' order; null for a window with no record. One statement whatever the windows. */
export async function testFilesIn(reads: TestFileReads, windows: readonly Window[], scope: Scope): Promise<(CheckFileFigure[] | null)[]> {
  const rows = await reads.testFileWindows(storeWindows(windows), scope);
  return windows.map((w, i) => {
    if (!landingsRecorded(w)) return null;
    const byCheck = new Map<string, CheckFileFigure>();
    for (const r of rows) {
      if (r.i !== i) continue;
      const key = [r.productId, r.repo, r.name].join("\u0000");
      let f = byCheck.get(key);
      if (!f) byCheck.set(key, (f = { productId: r.productId, repo: r.repo, check: r.name, whole: r.whole, files: [] }));
      f.files.push({ path: r.file, runs: r.runs, medianMs: r.p50, gone: r.gone });
    }
    for (const f of byCheck.values()) f.files.sort((a, b) => b.medianMs - a.medianMs || a.path.localeCompare(b.path));
    return [...byCheck.values()].sort((a, b) => a.productId.localeCompare(b.productId) || a.repo.localeCompare(b.repo) || a.check.localeCompare(b.check));
  });
}

/**
 * The share of a check's time its slowest tenth of files take (AFK-3328):
 * the slowest ceil(n/10) files' medians over every file's, from the
 * window's per-file medians, a gone file left out (AFK-3897). Null where no
 * file was timed or none took any time.
 */
export function slowestTenthShare(f: Pick<CheckFileFigure, "files">): { files: number; slowest: number; share: number } | null {
  const ms = f.files
    .filter((x) => !x.gone)
    .map((x) => x.medianMs)
    .sort((a, b) => b - a);
  const all = ms.reduce((sum, x) => sum + x, 0);
  if (ms.length === 0 || all <= 0) return null;
  const slowest = Math.ceil(ms.length / 10);
  return { files: ms.length, slowest, share: ms.slice(0, slowest).reduce((sum, x) => sum + x, 0) / all };
}

/** The changed files read, apart from `LineSpeedReads`: only `read_landing_speed` takes it. */
export type ChangedFileReads = Pick<Store, "changedFileWindows">;

/**
 * The files one repo's landings that landed in a window changed (AFK-3328),
 * as their confirming `land` calls named them: those a check's report names
 * as a test file, every other, and each per landing. A rise in test files
 * against the others means tests tied to the code's internals.
 */
export interface ChangedFileFigure {
  productId: string;
  repo: string;
  landings: number;
  testFiles: number;
  otherFiles: number;
  testFilesPerLanding: number;
  otherFilesPerLanding: number;
  /** Test files over every file changed; null where nothing was. */
  testShare: number | null;
}

/** Each window's repos' changed files, in the windows' order; null for a window with no record. One statement whatever the windows. A repo none of whose checks was timed has no figure. */
export async function changedFilesIn(reads: ChangedFileReads, windows: readonly Window[], scope: Scope): Promise<(ChangedFileFigure[] | null)[]> {
  const rows = await reads.changedFileWindows(storeWindows(windows), scope);
  return windows.map((w, i) => {
    if (!landingsRecorded(w)) return null;
    return rows
      .filter((r) => r.i === i && r.landings > 0)
      .map((r) => ({
        productId: r.productId,
        repo: r.repo,
        landings: r.landings,
        testFiles: r.testFiles,
        otherFiles: r.otherFiles,
        testFilesPerLanding: r.testFiles / r.landings,
        otherFilesPerLanding: r.otherFiles / r.landings,
        testShare: r.testFiles + r.otherFiles > 0 ? r.testFiles / (r.testFiles + r.otherFiles) : null,
      }))
      .sort((a, b) => a.productId.localeCompare(b.productId) || a.repo.localeCompare(b.repo));
  });
}

const median = (xs: number[]): number | null => (xs.length ? percentile([...xs].sort((a, b) => a - b), 0.5) : null);
const later = (a: string, b: string) => (a > b ? -1 : a < b ? 1 : 0);

/**
 * Each window's check rows, by product, repo and check name, out of its
 * judged runs (AFK-8511): the one place a check's figures are worked out,
 * whether the runs were judged just now or kept from a finished day.
 * - A shard's run that a later run of the same shard of its landing
 *   followed (AFK-5099) ran again: the line lost it and it ran again
 *   (AFK-4200), or afk ran the landing again under it (AFK-1066).
 * - A landing's shards of one check are one run of it (AFK-4129): passed
 *   only where every shard ran passed, lost where any shard was lost, timed
 *   at its slowest shard, and its test files and tests summed where every
 *   shard's are known. A run of a check run whole is its own. A shard's runs
 *   that ran again are one run of their own beside it, as an unsharded
 *   check's first run is, so a shard the line lost and that then passed
 *   leaves the landing's run passed, timed by its passes.
 * - Memory room (AFK-5645): a run is read where it gives a peak and a limit;
 *   only the runs under the limit the newest read run ran under count.
 * - Scheduled runs on main (AFK-9587), `scheduled`, count in their check's
 *   own memory room alone: never in setup's, whose limit a daily pod of
 *   another size would switch, nor in its runs, outcomes or times. A check
 *   whose only runs in a window are scheduled has a row of 0 runs there,
 *   carrying its memory room.
 * - A run that said it ran only what its change reaches (AFK-11880) is
 *   selected, any shard of it so: its time counts as it ran, and its test
 *   files and tests never do, as `runFigures` says.
 */
export function checkFigures(runs: readonly CheckRunRow[], scheduled: readonly ScheduledMemoryRow[] = []): CheckWindowRow[] {
  const ones = new Map<string, OneRun[]>();
  for (const list of runGroups(runs)) {
    const r0 = list[0];
    const k = JSON.stringify([r0.i, r0.productId, r0.repo, r0.name]);
    const had = ones.get(k);
    if (had) had.push(oneRun(list));
    else ones.set(k, [oneRun(list)]);
  }
  const mems = memoryReads(runs, scheduled);
  // A check with no run of its own in the window still has its row, of 0 runs.
  for (const r of scheduled) {
    const k = JSON.stringify([r.i, r.productId, r.repo, r.name]);
    if (!ones.has(k)) ones.set(k, []);
  }
  const stepsOf = passingSteps(runs);
  const out: CheckWindowRow[] = [];
  for (const [k, list] of ones) {
    const [i, productId, repo, name] = JSON.parse(k) as [number, string, string, string];
    const check = mems.get(JSON.stringify(["check", i, productId, repo, name]));
    const setup = mems.get(JSON.stringify(["setup", i, productId, repo]));
    out.push({
      i,
      productId,
      repo,
      name,
      ...runFigures(list),
      memory: check ? memoryOf(check) : null,
      setup: setup ? memoryOf(setup) : null,
      cells: cellsOf(list),
      ...stepFigures(stepsOf.get(k)),
    });
  }
  return out;
}

/** One run of a check as `checkFigures` reads it: a landing's shards together, or a run of its own. */
type OneRun = {
  state: string;
  endedAt: string;
  cellId: string | null;
  cellName: string | null;
  ms: number | null;
  lost: boolean;
  interrupted: boolean;
  killed: boolean;
  killedLimit: string | null;
  files: number | null;
  tests: number | null;
  loading: number | null;
  /** Whether it said it ran only what its change reaches (AFK-11880), any shard of it. */
  selected: boolean;
} & RunTestTimes;

/** The window's runs in groups, each one run of its check: a landing's shards of it together (AFK-4129), a shard's runs that ran again apart. */
function runGroups(runs: readonly CheckRunRow[]): CheckRunRow[][] {
  const again = ranAgain(runs);
  const groups = new Map<string, CheckRunRow[]>();
  for (const r of runs) {
    const run = r.shards !== null && r.landingId !== null ? `l${r.landingId}` : `r${r.id}`;
    const k = JSON.stringify([r.i, r.productId, r.repo, r.name, run, again.has(r)]);
    const list = groups.get(k);
    if (list) list.push(r);
    else groups.set(k, [r]);
  }
  return [...groups.values()];
}

const sum = (xs: (number | null)[]) => xs.reduce<number>((a, x) => a + (x ?? 0), 0);

/** A group's runs as one run, as `checkFigures` says. */
function oneRun(list: CheckRunRow[]): OneRun {
  const r0 = list[0];
  const allPassed = list.every((r) => r.state === "passed");
  const firstOff = [...list].sort((a, b) => Number(a.state === "passed") - Number(b.state === "passed") || -later(a.endedAt, b.endedAt))[0];
  const timed = list.filter((r) => r.ms !== null).map((r) => r.ms!);
  const lost = list.some((r) => r.lost);
  const limits = list.filter((r) => r.ownLimit !== null && r.ownLimit !== "").sort((a, b) => later(a.endedAt, b.endedAt));
  return {
    state: allPassed ? "passed" : firstOff.state,
    endedAt: list.reduce((a, r) => (r.endedAt > a ? r.endedAt : a), r0.endedAt),
    // A landing's shards run in one cell, its client's (AFK-11427).
    cellId: r0.cellId,
    cellName: r0.cellName,
    ms: timed.length ? Math.max(...timed) : null,
    lost,
    // Interrupted (AFK-3217) where afk's losses are its only losses: a shard lost for its own reasons makes the run the product's.
    interrupted: lost && !list.some((r) => r.lost && !r.afks),
    // Killed at its own memory limit where any shard was (AFK-5465), and the limit its newest kill named.
    killed: list.some((r) => r.ownLimit !== null),
    killedLimit: limits.length ? limits[0].ownLimit : null,
    ...countedOf(list),
    ...runTestTimes(list, allPassed),
    selected: list.some((r) => r.selected === true),
  };
}

/** What a group's runs counted, each summed where every run of it gives it, else null, and its workers' share loading modules. */
function countedOf(list: CheckRunRow[]): Pick<OneRun, "files" | "tests" | "loading"> {
  const all = (pick: (r: CheckRunRow) => number | null) => (list.every((r) => pick(r) !== null) ? sum(list.map(pick)) : null);
  const work = sum(list.map((r) => r.workMs));
  const loadMs = all((r) => r.loadMs);
  return { files: all((r) => r.files), tests: all((r) => r.tests), loading: loadMs !== null && work > 0 ? loadMs / work : null };
}

/**
 * A check's runs' figures in a window. Its times read its runs as they ran
 * (rule 1.2.11, AFK-11880), selected and whole together, and `kinds` reads
 * each kind apart; its test files, tests and test times read its whole runs
 * alone, since a selected run counts only the files its change reaches.
 */
function runFigures(list: readonly OneRun[]): Omit<CheckWindowRow, "i" | "productId" | "repo" | "name" | "memory" | "setup" | "cells" | "steps" | "pressure"> {
  const passed = list.filter((o) => o.state === "passed");
  const whole = list.filter((o) => !o.selected);
  const newest = <T>(xs: readonly OneRun[], pick: (o: OneRun) => T | null): T | null => {
    const sorted = xs.filter((o) => pick(o) !== null).sort((a, b) => later(a.endedAt, b.endedAt));
    return sorted.length ? pick(sorted[0]) : null;
  };
  const tested = whole.filter((o) => o.tests !== null);
  const loaded = passed.filter((o) => o.loading !== null);
  return {
    runs: list.length,
    passed: passed.length,
    lost: list.filter((o) => o.lost).length,
    interrupted: list.filter((o) => o.interrupted).length,
    killed: list.filter((o) => o.killed).length,
    killedLimit: newest(list, (o) => o.killedLimit),
    p50: median(passed.filter((o) => o.ms !== null).map((o) => o.ms!)),
    testFiles: newest(whole, (o) => o.files),
    testedRuns: tested.length,
    tests: median(tested.map((o) => o.tests!)),
    testedP50: median(tested.filter((o) => o.ms !== null).map((o) => o.ms!)),
    loadedRuns: loaded.length,
    loading: median(loaded.map((o) => o.loading!)),
    ...testTimeFigures(passed.filter((o) => !o.selected)),
    kinds: { selected: kindRow(list.filter((o) => o.selected)), whole: kindRow(whole) },
  };
}

/** One kind of a check's runs (AFK-11880): how many, how many passed, and their passing median; null where it had none. */
function kindRow(list: readonly OneRun[]): KindWindowRow | null {
  if (list.length === 0) return null;
  const passed = list.filter((o) => o.state === "passed");
  return { runs: list.length, passed: passed.length, p50: median(passed.filter((o) => o.ms !== null).map((o) => o.ms!)) };
}

/** A run's memory reading, under the limit it ran under; `sha` marks a scheduled run's (AFK-9587). */
type MemRead = { endedAt: string; landingAt: string | null; peak: number | null; limit: number | null; held?: boolean; sha?: string };

/** Each read run's check and setup readings, by `["check", …]` and `["setup", …]` keys, scheduled runs' among the check's. */
function memoryReads(runs: readonly CheckRunRow[], scheduled: readonly ScheduledMemoryRow[]): Map<string, MemRead[]> {
  const mems = new Map<string, MemRead[]>();
  const addMem = (k: string, row: MemRead) => {
    const list = mems.get(k);
    if (list) list.push(row);
    else mems.set(k, [row]);
  };
  for (const r of runs) {
    if (!r.memAsked) continue;
    addMem(JSON.stringify(["check", r.i, r.productId, r.repo, r.name]), { endedAt: r.endedAt, landingAt: r.landingAt, peak: r.checkPeak, limit: r.checkLimit });
    if (r.hasSetup) addMem(JSON.stringify(["setup", r.i, r.productId, r.repo]), { endedAt: r.endedAt, landingAt: r.landingAt, peak: r.setupPeak, limit: r.setupLimit, held: r.setupHeld });
  }
  for (const r of scheduled) addMem(JSON.stringify(["check", r.i, r.productId, r.repo, r.name]), { endedAt: r.endedAt, landingAt: null, peak: r.checkPeak, limit: r.checkLimit, sha: r.sha });
  return mems;
}

/** The readings under the limit the newest read run ran under, and the highest of them. */
function memoryOf(rows: MemRead[]): MemoryWindowRow {
  const newest = [...rows].filter((r) => r.limit !== null).sort((a, b) => later(a.endedAt, b.endedAt))[0];
  const cur = newest ? newest.limit : null;
  const under = rows.filter((r) => cur !== null && r.limit === cur);
  const top = [...under].filter((r) => r.peak !== null).sort((a, b) => b.peak! - a.peak! || later(a.endedAt, b.endedAt))[0];
  return {
    read: under.length,
    unread: rows.filter((r) => r.limit === null).length,
    limit: cur,
    peak: top ? top.peak : null,
    at: top ? top.landingAt : null,
    ...(top?.held ? { held: true as const } : {}),
    ...(top?.sha !== undefined ? { scheduled: { sha: top.sha, endedAt: top.endedAt } } : {}),
    ...(under.length > 0 && under.every((r) => r.sha !== undefined) ? { onlyScheduled: true as const } : {}),
  };
}

/** One run's test times, its shards summed (AFK-3897, AFK-12401): `untimed` where every shard printed vitest's breakdown and timed its files, `summed`, its files' times over its tests, where every shard passed, timed its files and counted its tests. */
type RunTestTimes = { untimed: number | null; untimedShare: number | null; summed: number | null; summedWhole: boolean; endedAt: string };

function runTestTimes(list: readonly CheckRunRow[], allPassed: boolean): Omit<RunTestTimes, "endedAt"> {
  const sum = (xs: (number | null)[]) => xs.reduce<number>((a, x) => a + (x ?? 0), 0);
  const testsMs = sum(list.map((r) => r.testsMs));
  const untimed = list.every((r) => r.testsMs !== null && r.filesMs !== null) && testsMs > 0 ? testsMs - sum(list.map((r) => r.filesMs)) : null;
  const tests = sum(list.map((r) => r.tests));
  const summedKnown = allPassed && list.every((r) => r.timedMs !== null && r.tests !== null) && tests > 0;
  return {
    untimed,
    untimedShare: untimed === null ? null : untimed / testsMs,
    summed: summedKnown ? sum(list.map((r) => r.timedMs)) / tests : null,
    // Whole where every shard's files are; a run of mixed kinds is spans.
    summedWhole: list.every((r) => r.timedWhole === true),
  };
}

/** A check's test times over its passing runs: the summed figure read from the newest timed run's kind alone, as the file figures are (AFK-3897, AFK-12401). */
function testTimeFigures(passed: readonly RunTestTimes[]): Pick<CheckWindowRow, "untimedRuns" | "untimed" | "untimedShare" | "summedRuns" | "summed" | "summedWhole"> {
  const untimed = passed.filter((o) => o.untimed !== null);
  const timed = passed.filter((o) => o.summed !== null).sort((a, b) => later(a.endedAt, b.endedAt));
  const kind = timed.length ? timed[0].summedWhole : null;
  const summed = timed.filter((o) => o.summedWhole === kind);
  return {
    untimedRuns: untimed.length,
    untimed: median(untimed.map((o) => o.untimed!)),
    untimedShare: median(untimed.map((o) => o.untimedShare!)),
    summedRuns: summed.length,
    summed: median(summed.map((o) => o.summed!)),
    summedWhole: kind,
  };
}

/** A check row's tests against its time (AFK-3328), with the cost a test (AFK-12401); null where no report counted its tests. */
function testCountOf(r: CheckWindowRow): TestCount | null {
  // A median of no runs is null, so a count of none is null too.
  if (r.tests === null || r.testedP50 === null) return null;
  if (r.tests <= 0) return null;
  const summed = r.summed === null ? null : { runs: r.summedRuns, msPerTest: r.summed, timed: r.summedWhole ? ("whole" as const) : ("span" as const) };
  return { runs: r.testedRuns, medianTests: r.tests, medianMs: r.testedP50, msPerTest: r.testedP50 / r.tests, summed };
}

/** The runs a landing ran again: in a sharded check, each shard's runs but its newest in its window. */
function ranAgain(runs: readonly CheckRunRow[]): Set<CheckRunRow> {
  const again = new Set<CheckRunRow>();
  const byShard = new Map<string, CheckRunRow[]>();
  for (const r of runs) {
    const k = JSON.stringify([r.i, r.landingId, r.productId, r.repo, r.name, r.shard]);
    (byShard.get(k) ?? byShard.set(k, []).get(k)!).push(r);
  }
  for (const list of byShard.values()) {
    // Newest first, as Postgres orders DESC: a run with no start first.
    list.sort((a, b) => (a.startedAt === b.startedAt ? 0 : a.startedAt === null ? -1 : b.startedAt === null ? 1 : later(a.startedAt, b.startedAt)) || later(a.endedAt, b.endedAt));
    for (const r of list.slice(1).filter((x) => x.shards !== null)) again.add(r);
  }
  return again;
}

/** Each check's passing pods' steps in a window (AFK-11427), a shard its own run, keyed as `checkFigures` keys a check. */
function passingSteps(runs: readonly CheckRunRow[]): Map<string, RunSteps[]> {
  const stepsOf = new Map<string, RunSteps[]>();
  for (const r of runs) {
    if (r.state !== "passed" || !r.steps) continue;
    const k = JSON.stringify([r.i, r.productId, r.repo, r.name]);
    const list = stepsOf.get(k);
    if (list) list.push(r.steps);
    else stepsOf.set(k, [r.steps]);
  }
  return stepsOf;
}

/** The cells a check's runs ran in (AFK-11427), the most runs first, then by name, a run in no cell last. */
function cellsOf(list: readonly { cellId: string | null; cellName: string | null }[]): CheckCell[] {
  const by = new Map<string | null, CheckCell>();
  for (const o of list) {
    const c = by.get(o.cellId);
    if (c) c.runs++;
    else by.set(o.cellId, { id: o.cellId, name: o.cellName, runs: 1 });
  }
  return [...by.values()].sort((a, b) => Number(a.id === null) - Number(b.id === null) || b.runs - a.runs || (a.name ?? "").localeCompare(b.name ?? ""));
}

/** A pod's containers in their usual order (AFK-11427): any other after them, by name. */
const CONTAINER_ORDER = ["tree", "keep-fetch", "setup", "check"];

/** The median of what the runs carry, and how many carried it; null where none did. */
function carried(xs: readonly (number | null)[]): { median: number; runs: number } | null {
  const there = xs.filter((x): x is number => x !== null && Number.isFinite(x));
  const m = median(there);
  return m === null ? null : { median: m, runs: there.length };
}

/**
 * A check's passing pods' steps and the pressure over their commands
 * (AFK-11427), as `CheckStepFigures` and `CheckPressureFigures` say: each a
 * share of the command's time where the run timed its `check` container.
 * Both null where the caller didn't ask, so no run carries steps.
 */
export function stepFigures(runs: readonly RunSteps[] | undefined): { steps: CheckStepFigures | null; pressure: CheckPressureFigures | null } {
  if (!runs || runs.length === 0) return { steps: null, pressure: null };
  const names = [...new Set(runs.flatMap((r) => Object.keys(r.spans)))].sort((a, b) => {
    const ia = CONTAINER_ORDER.indexOf(a);
    const ib = CONTAINER_ORDER.indexOf(b);
    return (ia < 0 ? CONTAINER_ORDER.length : ia) - (ib < 0 ? CONTAINER_ORDER.length : ib) || a.localeCompare(b);
  });
  const containers = names.flatMap((name) => {
    const c = carried(runs.map((r) => r.spans[name] ?? null));
    return c ? [{ name, ...c }] : [];
  });
  // A µs total over the command, as a share of the command's own time.
  const share = (r: RunSteps, usec: number | null) => {
    const ms = r.spans.check;
    return usec === null || !ms || ms <= 0 ? null : usec / 1000 / ms;
  };
  return {
    steps: { pod: carried(runs.map((r) => r.podMs)), containers },
    pressure: {
      nodeCpu: carried(runs.map((r) => share(r, r.nodeCpuUsec))),
      cgroupCpu: carried(runs.map((r) => share(r, r.cgroupCpuUsec))),
      throttled: carried(runs.map((r) => share(r, r.throttledUsec))),
      besideChecks: carried(runs.map((r) => r.besideChecks)),
      besideSessions: carried(runs.map((r) => r.besideSessions)),
    },
  };
}

const kindFigure = (k: KindWindowRow | null): KindFigure | null => (k ? { runs: k.runs, passed: k.passed, medianMs: k.p50 } : null);

/**
 * Each window's check figures, in the windows' order; null for a window with
 * no record. Where `reads` carries `scheduledMemoryWindows`, as only the
 * landing-speed reading's hourly check's does, the windows `memory` names
 * read scheduled runs' memory too (AFK-9587).
 */
export async function checksIn(
  reads: Pick<LineSpeedReads, "checkRunWindows"> & Partial<ScheduledMemoryReads>,
  windows: readonly Window[],
  scope: Scope,
  o: { loading?: boolean; memory?: readonly number[]; steps?: boolean } = {},
): Promise<(CheckFigures | null)[]> {
  // A window's runs are judged together and the windows one at a time, the
  // thread given back between (2.20): a scope's finished weeks are tens of
  // thousands of runs, and every key `checkFigures` groups by holds the window.
  const [runs, scheduled] = await Promise.all([
    reads.checkRunWindows(storeWindows(windows), scope, o),
    reads.scheduledMemoryWindows && o.memory?.length ? reads.scheduledMemoryWindows(storeWindows(windows), scope, o.memory) : Promise.resolve([]),
  ]);
  const byWindow = windows.map((): CheckRunRow[] => []);
  for (const r of runs) byWindow[r.i]?.push(r);
  const scheduledBy = windows.map((): ScheduledMemoryRow[] => []);
  for (const r of scheduled) scheduledBy[r.i]?.push(r);
  const rows: CheckWindowRow[] = [];
  for (let i = 0; i < windows.length; i++) {
    if (byWindow[i].length === 0 && scheduledBy[i].length === 0) continue;
    await new Promise<void>((r) => setImmediate(r));
    rows.push(...checkFigures(byWindow[i], scheduledBy[i]));
  }
  return windows.map((w, i) => {
    if (!landingsRecorded(w)) return null;
    const checks: CheckFigure[] = rows
      .filter((r) => r.i === i)
      .map((r) => ({
        productId: r.productId,
        repo: r.repo,
        name: r.name,
        runs: r.runs,
        passed: r.passed,
        lost: r.lost,
        interrupted: r.interrupted,
        killed: r.killed,
        killedLimit: r.killedLimit,
        medianMs: r.p50,
        testFiles: r.testFiles,
        kinds: { selected: kindFigure(r.kinds.selected), whole: kindFigure(r.kinds.whole) },
        tests: testCountOf(r),
        loading: r.loadedRuns > 0 && r.loading !== null ? { runs: r.loadedRuns, share: r.loading } : null,
        untimed: r.untimedRuns > 0 && r.untimed !== null && r.untimedShare !== null ? { runs: r.untimedRuns, ms: r.untimed, share: r.untimedShare } : null,
        memory: memoryRoom(r.memory),
        cells: r.cells,
        steps: r.steps,
        pressure: r.pressure,
      }))
      .sort((a, b) => a.productId.localeCompare(b.productId) || a.repo.localeCompare(b.repo) || a.name.localeCompare(b.name));
    let slowest: CheckFigure | null = null;
    for (const c of checks) if (c.medianMs !== null && (slowest === null || c.medianMs > slowest.medianMs!)) slowest = c;
    // Every check row of a repo carries its setup's figure: one each.
    const setups = new Map<string, CheckFigures["setups"][number]>();
    for (const r of rows) {
      const memory = r.i === i ? memoryRoom(r.setup) : null;
      if (memory) setups.set(`${r.productId}\u0000${r.repo}`, { productId: r.productId, repo: r.repo, memory });
    }
    return { checks, slowest, setups: [...setups.values()].sort((a, b) => a.productId.localeCompare(b.productId) || a.repo.localeCompare(b.repo)) };
  });
}

/** A store row's memory as a figure (AFK-5645): a limit of -1 is none. */
const memoryRoom = (m: MemoryWindowRow | null): MemoryRoom | null =>
  m === null
    ? null
    : {
        runs: m.read,
        unread: m.unread,
        limitGiB: m.limit === null || m.limit < 0 ? null : m.limit,
        peakGiB: m.peak,
        at: m.at,
        ...(m.held ? { held: true as const } : {}),
        ...(m.scheduled ? { scheduled: m.scheduled } : {}),
        ...(m.onlyScheduled ? { onlyScheduled: true as const } : {}),
      };

/**
 * One todo's Start to close, in ms: from its first Do session's start to its
 * close, never below nothing. `startToCloseWindows` works the same out in
 * SQL, and a test holds the two equal over the same todos; a reader with the
 * two moments in hand (Overview's minute) takes it from here.
 */
export function startToCloseMs(firstDoAt: string, closedAt: string): number {
  return Math.max(0, Date.parse(closedAt) - Date.parse(firstDoAt));
}

/**
 * Each window's Start to close: a todo closed done that had a Do, from its
 * first Do session's start to its close. It is Flow's *Working* on Metrics,
 * and reads todos and sessions, which go back past 11 Oct, so it is never
 * null for want of a record. A todo has no repo, so `scope.repo` is not read.
 */
export async function startToCloseIn(reads: LineSpeedReads, windows: readonly Window[], scope: Scope): Promise<StartToClose[]> {
  const rows = await reads.startToCloseWindows(storeWindows(windows), scope);
  return windows.map((_, i) => {
    const r = rows.find((x) => x.i === i);
    return r ? { todos: r.todos, spread: spread(r.p50, r.p90) } : { todos: 0, spread: null };
  });
}

export interface LineSpeedWindow {
  landings: LandingFigures | null;
  checks: CheckFigures | null;
  startToClose: StartToClose;
}

/** Every figure for each window, in four statements whatever the windows, products or todos. */
export async function lineSpeed(reads: LineSpeedReads, windows: readonly Window[], scope: Scope): Promise<LineSpeedWindow[]> {
  const [landings, checks, startToClose] = await Promise.all([
    landingsIn(reads, windows, scope),
    checksIn(reads, windows, scope),
    startToCloseIn(reads, windows, scope),
  ]);
  return windows.map((_, i) => ({ landings: landings[i], checks: checks[i], startToClose: startToClose[i] }));
}

/* ---- the parts of Start to close (AFK-2376) ---- */

export type PartsReads = Pick<Store, "partTodoWindows" | "doEventsOfTodos" | "partVerifications" | "partLandings">;

/**
 * The parts of Start to close, in their order of precedence: where two could
 * claim a moment, the earlier takes it. The order decides nothing else, and
 * the screen lists them in its own order (AFK-2373).
 * - `waitingOnYou`: the waits Metrics' *Without anyone* counts (`waitsOf`),
 *   asked and stuck alike.
 * - `landingAgain`: from the end of the todo's first landing that ended
 *   conflict or failed (`SPOILING_STATES`) to the end of its last landing
 *   that landed, where one landed after it.
 * - `landing`: a landing of the todo running, from its start to its end.
 * - `queue`: a landing of the todo waiting, from `land` to its start, or to
 *   its end where it never started.
 * - `verify`: a verification of the todo in flight, from its ask to its end.
 * - `atWork`: one of the todo's Do sessions live, from a `starting` or
 *   `running` status to its end, `idle` included.
 * - `held`: the rest: a Do parked on a rest, a wait, a delivery, another
 *   todo or a free slot.
 */
export const PARTS = ["waitingOnYou", "landingAgain", "landing", "queue", "verify", "atWork", "held"] as const satisfies readonly SpeedPartKey[];
export type Part = (typeof PARTS)[number];

// Metrics draws the parts from `SPEED_PARTS`, in its own order. Each list
// holds only keys of the other, so a part added to one alone fails the
// typecheck here rather than being worked out and never drawn (AFK-2559).
SPEED_PARTS satisfies readonly Part[];

/** One part over a window's todos: how many had any of it, and its median and 9-in-10 figure over those. */
export interface PartFigure {
  todos: number;
  spread: Spread | null;
}

export interface StartToCloseParts {
  /** Todos closed done in the window that had a Do: Start to close's todos. */
  todos: number;
  parts: Record<Part, PartFigure>;
}

/** What one todo's parts are worked out from, as ms since the epoch. */
export interface TodoSpans {
  /** Its first Do's start and its close. */
  from: number;
  to: number;
  waits: Span[];
  landings: { state: LandingState; created: number; started: number | null; ended: number | null }[];
  verifications: { created: number; ended: number | null }[];
  /** Its Do sessions' status moves, oldest first. */
  statuses: { sessionId: string; at: number; status: string }[];
}

/** Each part's ms for one todo; together they are its Start to close exactly. */
export function partsOf(t: TodoSpans): Record<Part, number> {
  const { from, to } = t;
  const spoiled = t.landings.filter((l) => SPOILING_STATES.includes(l.state) && l.ended !== null).map((l) => l.ended!);
  const landed = t.landings.filter((l) => l.state === "landed" && l.ended !== null).map((l) => l.ended!);
  const firstSpoil = spoiled.length ? Math.min(...spoiled) : null;
  const lastLanded = landed.length ? Math.max(...landed) : null;

  const live: Span[] = [];
  const open = new Map<string, number>();
  for (const s of t.statuses) {
    if (s.status === "ended" || s.status === "error") {
      const since = open.get(s.sessionId);
      if (since !== undefined) live.push([since, s.at]);
      open.delete(s.sessionId);
    } else if ((s.status === "starting" || s.status === "running") && !open.has(s.sessionId)) {
      open.set(s.sessionId, s.at);
    }
  }
  for (const since of open.values()) live.push([since, to]);

  const claims: Record<Exclude<Part, "held">, Span[]> = {
    waitingOnYou: t.waits,
    landingAgain: firstSpoil !== null && lastLanded !== null && lastLanded > firstSpoil ? [[firstSpoil, lastLanded]] : [],
    landing: t.landings.filter((l) => l.started !== null).map((l): Span => [l.started!, l.ended ?? to]),
    queue: t.landings.map((l): Span => [l.created, l.started ?? l.ended ?? to]),
    verify: t.verifications.map((v): Span => [v.created, v.ended ?? to]),
    atWork: live,
  };
  const out = {} as Record<Part, number>;
  let taken: Span[] = [];
  for (const part of PARTS) {
    if (part === "held") continue;
    const clipped = union(claims[part].map(([a, b]): Span => [Math.max(a, from), Math.min(b, to)]));
    out[part] = total(subtract(clipped, taken));
    taken = union([...taken, ...clipped]);
  }
  out.held = Math.max(0, to - from - total(taken));
  return out;
}

/** `percentile_cont`'s figure over `values`: interpolated between the two either side. */
function percentile(sorted: number[], p: number): number {
  const at = p * (sorted.length - 1);
  const lo = Math.floor(at);
  return lo + 1 < sorted.length ? sorted[lo] + (sorted[lo + 1] - sorted[lo]) * (at - lo) : sorted[lo];
}

/**
 * Each window's Start to close split into its parts, in the windows' order:
 * four statements whatever the windows, products or todos. Each todo's
 * events are read from its first Do, not from the window, since a todo done
 * this week may have started weeks before. A todo has no repo, so
 * `scope.repo` is not read.
 */
export async function partsIn(reads: PartsReads, windows: readonly Window[], scope: Scope): Promise<StartToCloseParts[]> {
  return (await todoPartsIn(reads, windows, scope)).map(partFigures);
}

/**
 * Each window's todos with their parts, one by one: what `partsIn` takes its
 * medians over. A reader that keeps a finished day's todos and reads only
 * today's (Metrics' running week, AFK-2373) takes the medians over both with
 * `partFigures`, since a median can't be merged.
 */
export async function todoPartsIn(reads: PartsReads, windows: readonly Window[], scope: Scope): Promise<Record<Part, number>[][]> {
  const rows = await reads.partTodoWindows(storeWindows(windows), scope);
  const parts = await partsOfTodos(reads, rows);
  return windows.map((_, i) => rows.filter((r) => r.i === i).map((r) => parts.get(r.id)!));
}

/** How many statements `partsOfTodos` makes for any todos at all, and none for none. */
export const PARTS_OF_TODOS_STATEMENTS = 3;

/**
 * The parts of each of these closed todos, by id: three statements whatever
 * their number (`PARTS_OF_TODOS_STATEMENTS`). Each todo's parts are its
 * own, clipped to its first Do and its close, so a reader may keep them by
 * todo (AFK-8511).
 */
export async function partsOfTodos(reads: Omit<PartsReads, "partTodoWindows">, rows: readonly Omit<PartTodoRow, "i">[]): Promise<Map<string, Record<Part, number>>> {
  const todos = new Map(rows.map((r) => [r.id, r]));
  const ids = [...todos.keys()];
  if (ids.length === 0) return new Map();
  const [events, verifications, landings] = await Promise.all([
    reads.doEventsOfTodos([...todos.values()].map((t) => ({ id: t.id, from: t.firstDoAt, to: t.closedAt }))),
    reads.partVerifications(ids),
    reads.partLandings(ids),
  ]);
  // Every todo read is closed, so a wait open at its close ends there; the
  // todo is fed from the rows already read, with no fetch per wait.
  const openUntil = rows.reduce((n, r) => Math.max(n, Date.parse(r.closedAt)), 0);
  const waits = await waitsOf(events, openUntil, async (todoId) => {
    const t = todos.get(todoId);
    return t ? { closedAt: t.closedAt, held: false } : null;
  });

  const spans = new Map<string, TodoSpans>();
  for (const t of todos.values()) {
    spans.set(t.id, { from: Date.parse(t.firstDoAt), to: Date.parse(t.closedAt), waits: [], landings: [], verifications: [], statuses: [] });
  }
  for (const w of waits) spans.get(w.todoId)?.waits.push(w.span);
  for (const e of events) {
    if (e.type === "status" && e.status) spans.get(e.todoId)?.statuses.push({ sessionId: e.sessionId, at: Date.parse(e.at), status: e.status });
  }
  for (const v of verifications) {
    spans.get(v.todoId)?.verifications.push({ created: Date.parse(v.createdAt), ended: v.endedAt ? Date.parse(v.endedAt) : null });
  }
  for (const l of landings) {
    spans.get(l.todoId)?.landings.push({
      state: l.state,
      created: Date.parse(l.createdAt),
      started: l.startedAt ? Date.parse(l.startedAt) : null,
      ended: l.endedAt ? Date.parse(l.endedAt) : null,
    });
  }
  return new Map([...spans].map(([id, s]) => [id, partsOf(s)]));
}

/** Each part's figure over these todos' parts: how many had any of it, and its median and 9-in-10 figure over those. */
export function partFigures(todos: readonly Record<Part, number>[]): StartToCloseParts {
  const figures = {} as Record<Part, PartFigure>;
  for (const part of PARTS) {
    const values = todos.map((p) => p[part]).filter((ms) => ms > 0).sort((a, b) => a - b);
    figures[part] = {
      todos: values.length,
      spread: values.length ? { median: percentile(values, 0.5), p90: percentile(values, 0.9) } : null,
    };
  }
  return { todos: todos.length, parts: figures };
}

/* ---- the record of installs (AFK-2376) ---- */

export interface Install {
  version: string;
  /** When the first process to boot it did. */
  firstBootedAt: string;
}

/** The versions first booted in each window, oldest first: the platform's, so no scope narrows them. One statement. */
export async function installsIn(reads: Pick<Store, "installWindows">, windows: readonly Window[]): Promise<Install[][]> {
  const rows = await reads.installWindows(storeWindows(windows));
  return windows.map((_, i) => rows.filter((r) => r.i === i).map((r) => ({ version: r.version, firstBootedAt: r.firstBootedAt })));
}
