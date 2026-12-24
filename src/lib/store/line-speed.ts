import type { PgDb } from "./connection";
import type { LandingState } from "../domain/todos";
import { LOST_STATES, RAN_STATES } from "../check-column";

/**
 * The reads behind line speed (AFK-2372): landings, the lander's checks and
 * Start to close, each over a list of windows. `line-speed.ts` works the
 * figures out from them, and is the one place that does; nothing else calls
 * these.
 *
 * Each read is one statement whatever the number of windows, products, repos
 * or todos (Verification standard 2.7): the windows go in as one JSON
 * parameter, may overlap, and every row carries its window's index. What can
 * be aggregated is aggregated here, so no landing's rows and no check run's
 * output cross to the server. The check runs cross as one judged row each
 * (AFK-8511), so a reader can keep a finished day's and judge only today's.
 *
 * A landing and a check run count in the window it ended in, so nothing in
 * flight counts. Only landings a session made count: the lander's own
 * landings of the document store have none, and neither they nor their
 * checks count anywhere.
 *
 * `landings` has no index on `ended_at`, so a window's landing read scans the
 * table; it held under 2,000 rows on 24 Oct 2026. `check_runs`, which held
 * 113,739 runs in 17,442 pages on 4 Dec 2026, has one only under a key no
 * window read names but `checkRunWindows`' `recent` (AFK-8894): an index on
 * its end serves a window's read by a heap fetch a page, which a cold read
 * of a finished week pays more for than the scan, so the reads of finished
 * windows scan. Metrics keeps its finished weeks (AFK-1989), so only the
 * running week reads them again, and of the check runs only the hours since
 * the oldest running landing's run began, through `recent` (AFK-12250).
 */

/** A window, `[from, to)`, as the reads take it. */
export interface StoreWindow {
  from: string;
  to: string;
}

/** Which products a read covers (null for every product), and optionally one repo. */
export interface StoreScope {
  productIds: readonly string[] | null;
  repo?: string | null;
}

/** Landings that ended in window `i` in one state, or (`state` null) all of them together. */
export interface LandingWindowRow {
  i: number;
  state: LandingState | null;
  n: number;
  /** Over those that ended `landed`, on the row for all of them; null on a state's row. */
  landP50: number | null;
  landP90: number | null;
  /** Over those that started, whatever their end, on the row for all of them. */
  queueP50: number | null;
  queueP90: number | null;
}

/**
 * Landings that ended in window `i` in one product's repo in one state, or
 * (`state` null) all of them together, as `LandingWindowRow` is for a scope.
 */
export interface LandingRepoWindowRow {
  i: number;
  productId: string;
  repo: string;
  state: LandingState | null;
  n: number;
  /** Over those that ended `landed`, on the row for all of them: the median and the 9-in-10 figure. */
  landP50: number | null;
  landP90: number | null;
  /** Over those that started, whatever their end, on the row for all of them. */
  queueP50: number | null;
  queueP90: number | null;
  /** From the lander starting it to its push, over those that ended `landed`, on the row for all of them (AFK-2559). */
  runP50: number | null;
  runP90: number | null;
}

/**
 * One product's repo over a window, as lane pressure reads it (AFK-2434):
 * how many landings were asked in each busy hour, a clock hour in which at
 * least one was, and the median time a landing that started in the window
 * held the lane, whatever its end.
 */
export interface LaneHourRow {
  productId: string;
  repo: string;
  asked: number[];
  holdP50: number | null;
}

/** A landing that landed, newest first, as what changes together reads them (AFK-2434). `counted` is false for the lander's own landings of the store, which mark where a landing's commits begin and are never counted. */
export interface LandedShaRow {
  repo: string;
  ref: string;
  sha: string;
  counted: boolean;
}

/** Of the todos closed done in window `i` that made a landing, how many none of whose landings spoiled. */
export interface FirstTimeWindowRow {
  i: number;
  todos: number;
  firstTime: number;
}

/** One check's runs that ended in window `i`. */
export interface CheckWindowRow {
  i: number;
  productId: string;
  repo: string;
  name: string;
  /** Every run that ended. */
  runs: number;
  passed: number;
  lost: number;
  /** Of those lost, afk's (AFK-3217): those it interrupted by restarting under them, or lost as its cell's agent restarted or in the lander's own scan (AFK-5386). */
  interrupted: number;
  /** Of those lost, the product's own that were killed at the check's own memory limit (AFK-5465), and the limit the newest named (`5g`), null where none named one. */
  killed: number;
  killedLimit: string | null;
  /** The median of its passing runs, in ms. */
  p50: number | null;
  /** The test files the latest passing whole run's summary line counted, where it printed one. */
  testFiles: number | null;
  /** The passing whole runs whose report counted their tests (AFK-3328), their median count, and the median of those same runs, in ms. */
  testedRuns: number;
  tests: number | null;
  testedP50: number | null;
  /** The passing runs whose output printed vitest's time breakdown (AFK-3337), and the median share of their workers' time spent loading modules. */
  loadedRuns: number;
  loading: number | null;
  /**
   * The passing runs whose breakdown printed their tests' time and whose
   * report timed their files (AFK-3897), the median of that time less the
   * files' times summed, in ms, and the median of it as a share of the
   * tests' time.
   */
  untimedRuns: number;
  untimed: number | null;
  untimedShare: number | null;
  /** Its selected and its whole runs apart (AFK-11880), each null where it had none. */
  kinds: { selected: KindWindowRow | null; whole: KindWindowRow | null };
  /**
   * The cost a test (AFK-12401): the passing runs whose report timed their
   * files and counted their tests, of the kind (`summedWhole`) the newest
   * of them timed, and the median of their files' times summed over their
   * tests, in ms. Workers and shards don't move it, as they move `testedP50`.
   * Read only where the caller asks for `loading`, as `untimed` is.
   */
  summedRuns: number;
  summed: number | null;
  summedWhole: boolean | null;
  /**
   * Its memory room (AFK-5645), read only in the windows the caller names:
   * from its passing runs' last `[afk] memory:` line, the anon peak. Null
   * where the window wasn't read, or the check had no passing run there.
   */
  memory: MemoryWindowRow | null;
  /**
   * The same of setup, over every check's passing runs in its product's repo
   * whose setup's part survives: its held peak where its line gives one
   * (AFK-9259), else its `memory.peak`.
   */
  setup: MemoryWindowRow | null;
  /** The cells its runs ran in (AFK-11427), each with how many: a landing's shards one run; `id` null for those that ran in no cell, or before runs recorded one. */
  cells: CheckCell[];
  /** Its passing runs' pods' steps and pressure (AFK-11427), each pod a run; null where the caller didn't ask. */
  steps: CheckStepFigures | null;
  pressure: CheckPressureFigures | null;
}

/** One kind of a check's runs in a window (AFK-11880): how many, how many passed, and the median of those that passed, in ms. */
export interface KindWindowRow {
  runs: number;
  passed: number;
  p50: number | null;
}

/** One check's runs of one kind with no landing in window `i` (AFK-11880). */
export interface ApartRunRow extends KindWindowRow {
  i: number;
  productId: string;
  repo: string;
  name: string;
  kind: "release" | "listed";
}

/** One cell a check's runs ran in, in a window (AFK-11427). */
export interface CheckCell {
  id: string | null;
  name: string | null;
  runs: number;
}

/** A median over the runs that carried a figure, and how many did. */
export interface Carried {
  median: number;
  runs: number;
}

/** A check's passing runs' pods' steps in a window (AFK-11427): the pod's start, and each container by name in the pod's usual order, each a median in ms. */
export interface CheckStepFigures {
  pod: Carried | null;
  containers: (Carried & { name: string })[];
}

/**
 * The pressure over a check's command in a window (AFK-11427), from its
 * passing runs under the cluster's default runtime: the node's and the
 * cgroup's CPU stall and the cgroup's throttling, each as a share of the
 * command's time, the throttling summed over every CPU so it can pass 1;
 * and its client's other check and session pods on its node at the
 * command's start. Each null where no run carried it.
 */
export interface CheckPressureFigures {
  nodeCpu: Carried | null;
  cgroupCpu: Carried | null;
  throttled: Carried | null;
  besideChecks: Carried | null;
  besideSessions: Carried | null;
}

/** How `checkRunWindows` reads. */
export interface CheckRunReadOptions {
  loading?: boolean;
  memory?: readonly number[];
  steps?: boolean;
  /** Windows of the last hours, read through the index on a run's end rather than by the scan (AFK-8894). */
  recent?: boolean;
}

/**
 * One check run in window `i`, judged once (AFK-8511): what `checkFigures`
 * in `line-speed.ts` reads of it, its output already matched. A run's
 * judgement never moves once it ends, but for `memAsked`, which follows the
 * windows the caller asked memory of.
 */
export interface CheckRunRow {
  i: number;
  id: string;
  landingId: string | null;
  /** Its landing as `<ref>/<branch>`. */
  landingAt: string | null;
  shard: number | null;
  shards: number | null;
  productId: string;
  repo: string;
  name: string;
  state: string;
  startedAt: string | null;
  endedAt: string;
  ms: number | null;
  /** Lost, by its state, its output or a kill at its own memory limit. */
  lost: boolean;
  /** Lost for afk's reasons, where it was lost. */
  afks: boolean;
  /** The memory limit a kill at its own limit named, '' where it named none; null where it wasn't killed so. */
  ownLimit: string | null;
  /** A passing run's test files, from its summary line. */
  files: number | null;
  /** A passing run's tests, from its report. */
  tests: number | null;
  /** Whether it said it ran only the test files its change reaches (AFK-11880); absent on a row kept from before. */
  selected?: boolean;
  loadMs: number | null;
  workMs: number | null;
  testsMs: number | null;
  filesMs: number | null;
  /** A passing run's report's files' times summed (AFK-12401), with or without the breakdown, and whether they are whole files; null where it timed none, or the caller didn't ask for `loading`. */
  timedMs: number | null;
  timedWhole: boolean | null;
  /** Whether its memory lines were read, as the caller asked of its window. */
  memAsked: boolean;
  hasSetup: boolean;
  /** Its check's and its setup's peaks, and the limit each ran under (-1 for none), from its memory lines. */
  checkPeak: number | null;
  checkLimit: number | null;
  setupPeak: number | null;
  setupLimit: number | null;
  /** Whether setup's peak is its held peak (AFK-9259), not its `memory.peak`. */
  setupHeld: boolean;
  /** The cell it ran in (AFK-11427), and the cell's name; null where it ran in none, or before runs recorded it. */
  cellId: string | null;
  cellName: string | null;
  /** A passing run's pod's steps as figures (AFK-11427), only where the caller asked; null otherwise, or where its pod's steps weren't recorded. */
  steps: RunSteps | null;
}

/**
 * One run's pod's steps as figures (AFK-11427), from `check_runs.steps`:
 * `podMs` from its pod's creation to its first container's start, `spans`
 * each container's time by name (`check` the command's), the node's and
 * the cgroup's CPU stall (`some`) and the cgroup's throttling over its
 * command in µs, each only from a run under the cluster's default runtime,
 * and its client's other check and session pods on its node at the
 * command's start. Each null where its run didn't record it.
 */
export interface RunSteps {
  podMs: number | null;
  spans: Record<string, number>;
  nodeCpuUsec: number | null;
  cgroupCpuUsec: number | null;
  throttledUsec: number | null;
  besideChecks: number | null;
  besideSessions: number | null;
}

/**
 * A scheduled run's own memory reading in window `i` (AFK-9587): a passing
 * run of kind `schedule`, on main at `sha`, with no landing, and its check's
 * last `[afk] memory:` line, its anon peak and the limit it ran under in GiB
 * (-1 for none). Only runs whose line was read come back.
 */
export interface ScheduledMemoryRow {
  i: number;
  id: string;
  productId: string;
  repo: string;
  name: string;
  sha: string;
  endedAt: string;
  checkPeak: number;
  checkLimit: number;
}

/**
 * A check's or setup's memory in one window (AFK-5645): its passing runs read
 * under the limit the newest read run ran under, those that printed no whole
 * line, that limit and the highest peak under it in GiB, and the landing of
 * that peak as `<ref>/<branch>`. The limit is -1 where that run ran under
 * none; it, the peak and the landing are null where no run was read.
 */
export interface MemoryWindowRow {
  read: number;
  unread: number;
  limit: number | null;
  peak: number | null;
  at: string | null;
  /** Set where the peak is a setup's held peak (AFK-9259), not its `memory.peak`. */
  held?: true;
  /** The scheduled run on main whose peak it is (AFK-9587), where it is one's: its commit and when it ended. `at` is then null. */
  scheduled?: { sha: string; endedAt: string };
  /** Set where every run read under the limit was a scheduled run on main (AFK-9587). */
  onlyScheduled?: true;
}

/**
 * One test file in one window's passing runs of one check (AFK-2361), as
 * `test_file_times` keeps them: the runs that timed it and the median.
 */
export interface TestFileWindowRow {
  i: number;
  productId: string;
  repo: string;
  name: string;
  file: string;
  runs: number;
  p50: number;
  /** Whether the runs it is read from marked their times as whole files (AFK-3897): a window reads its check's newest kind alone. */
  whole: boolean;
  /** Whether the check's newest passing run in the window, every shard of it, left it untimed (AFK-3897): a file main no longer has, or no longer runs there. */
  gone: boolean;
}

/**
 * One repo's landings that landed in window `i` (AFK-3328), with the paths
 * their confirming `land` call named, split into the test files its checks'
 * reports name and every other file.
 */
export interface ChangedFileWindowRow {
  i: number;
  productId: string;
  repo: string;
  /** Landings that landed with their paths recorded. */
  landings: number;
  /** Paths, summed over those landings, that a report names as a test file. */
  testFiles: number;
  /** Every other path, summed over them. */
  otherFiles: number;
}

/**
 * One check's minutes in one place in window `i` (AFK-3327): the wall time
 * of its runs there that ran, and the product's landings whose checks ran
 * in the window, the per-landing figure's divisor.
 */
export interface PlaceWindowRow {
  i: number;
  productId: string;
  /** Where its runs ran: `colima`, `cell` or `mac` as `check_runs.place` records it. */
  place: string;
  repo: string;
  name: string;
  runs: number;
  /** Their wall time, summed, in ms. */
  ms: number;
  /** The product's landings with a run that ran and ended in the window, whatever its place or outcome. */
  landings: number;
  /** Its runs that recorded a time before their command (AFK-4131), and that time's median in ms; null where none did. */
  beforeRuns: number;
  beforeP50: number | null;
  /** Of those, its runs whose steps say when their pod was made (AFK-5295), and the median from the run's start to then in ms; null where none did. */
  toPodRuns: number;
  toPodP50: number | null;
}

/** One landing a session made that ended `landed`: what Overview's Landed today and Releases' count draw. */
export interface LandedRow {
  productId: string;
  repo: string;
  ref: string;
  endedAt: string;
}

/** Todos closed done in window `i` that had a Do, from their first Do's start to their close. */
export interface StartToCloseWindowRow {
  i: number;
  todos: number;
  p50: number | null;
  p90: number | null;
}

/** Todos closed done in window `i` that had a Do, each with its first Do's start and its close (AFK-2376). */
export interface PartTodoRow {
  i: number;
  id: string;
  productId: string;
  firstDoAt: string;
  closedAt: string;
}

/**
 * One product's repo as the Roadmap's schedule reads its lander (AFK-2471),
 * over the 14 days to `to`: the landings that started on it, the product's
 * todos closed done that had a Do, and over its last 100 landings that
 * started and ended, their mean running time and the median restart after.
 */
export interface LanderRow {
  productId: string;
  repo: string;
  landings: number;
  todos: number;
  /** The mean of `ended_at − started_at` over the last 100, in ms; null where none ended. */
  landingMs: number | null;
  /** The median of the restart's end less `ended_at` over those of the 100 that restarted runs, in ms; null where none did. */
  restartMs: number | null;
}

/** A verification of one of those todos: in flight from `createdAt` to `endedAt` (null: still going). */
export interface PartVerificationRow {
  todoId: string;
  createdAt: string;
  endedAt: string | null;
}

/** A landing a session on one of those todos made, with its times. */
export interface PartLandingRow {
  todoId: string;
  state: LandingState;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
}

/**
 * The files named in window `i`'s landings in one product's repo (AFK-2580),
 * one row of a `kind`:
 * - `conflict`: a file in the conflicts of `n` landings that ended
 *   `conflict`; `files` is how many files they named in all.
 * - `overlap`: a file shared by `n` overlap pairs, `alone` of which shared
 *   nothing else; `files` is how many files the pairs shared in all.
 * - `conflicts`: `n` landings ended `conflict` (`file` null).
 * - `pairs`: `n` overlap pairs were recorded (`file` null).
 * Only the `top` files of each kind come back, by count then path.
 */
export interface LandingFileWindowRow {
  kind: "conflict" | "overlap" | "conflicts" | "pairs";
  i: number;
  productId: string;
  repo: string;
  file: string | null;
  n: number;
  alone: number;
  files: number;
}

/** A version afk's server first booted in window `i`. */
export interface InstallWindowRow {
  i: number;
  version: string;
  firstBootedAt: string;
}


/**
 * A failed run's output that says the run was lost, not that a test failed:
 * a test or hook that timed out (vitest's `Test timed out in`, `Hook timed
 * out in`; jest's `Exceeded timeout of`), or a worker killed under it
 * (vitest's `Worker exited unexpectedly` and `Worker forks emitted error`;
 * jest's `worker process (pid=N) was terminated`; `signal=SIGKILL` and
 * pnpm's `killed with SIGKILL`). SIGKILL is anchored, so a failing test that
 * names it isn't lost. Taken from the board's failed runs on 24 Oct 2026.
 */
export const LOST_OUTPUT =
  "(Test|Hook) timed out in|Exceeded timeout of|Worker exited unexpectedly|Worker forks emitted error|worker process \\(pid=[0-9]+\\) was terminated|signal=SIGKILL|killed with SIGKILL";

/**
 * A run's own end, as the cell's place writes it last (AFK-4200), that says
 * the check was killed at its own memory limit (`podEndWords` in
 * `check-place/line-lost.ts`): a first end, `[afk] lost to the line: its suite was
 * killed at its memory limit of 5g`, maybe with `, so it runs again with pod
 * …` after, or a second, after `; then ` in `lostTwice`'s note. Anchored at
 * the output's end, so the note a re-run starts with, the first end that
 * note names, or a failing test printing the words isn't read as one. The
 * limit is the one the product declared in its own .afk/checks.yaml, so such
 * a run is the product's loss, never afk's (AFK-5465); its one group is the
 * limit, where the line names one.
 */
export const OWN_LIMIT_END =
  "\\[afk\\] lost to the line(?:: | a second time, so the landing fails: first [^\\n]*; then )its [^\\n]* was killed at its memory limit(?: of ([0-9.]+[gm]))?(?:, so it runs again with pod [^\\n]*)?\\s*$";

/**
 * The memory line `scripts/cpu-use.sh` prints after each command (AFK-5293),
 * with the limit it gives last since AFK-5645: `[afk] memory: anon peak 2.84
 * GiB, sampled each second; memory.peak 3.10 GiB; memory.max 4.75 GiB`. The
 * groups: the anon peak, `memory.peak` in GiB (none where its kernel has no
 * such file, AFK-6628), `memory.max` in GiB, and `max` for no limit. A line
 * printed before AFK-5645 names no limit, so it doesn't match: unread. Since
 * AFK-9259 the line ends with `; held peak 2.95 GiB`, the anon with the file
 * pages still dirty or under writeback and shmem, which the fifth group
 * takes; a line printed before it has none, and still matches whole.
 */
export const MEMORY_LINE =
  "\\[afk\\] memory: anon peak ([0-9.]+) GiB, sampled each second; memory\\.peak (?:([0-9.]+) GiB|[^;\\n]*); memory\\.max (?:([0-9.]+) GiB|(max))(?:; held peak ([0-9.]+) GiB)?";

/**
 * A run's output that says its pod was refused by its cell's own admission
 * webhook going unanswered, the cell's agent restarting (AFK-5386), as
 * `agentWebhookDown` reads it in `cells/sessions.ts`: lost, and afk's.
 * Since then the cell's place ends such a run `interrupted`; this reads the
 * runs recorded `error` before it.
 */
export const AGENT_WEBHOOK_OUTPUT = 'failed calling webhook "[^"]+\\.cells\\.afk\\.dev-squad\\.com"';

/**
 * The lander's own scans of a change, by the names their runs are recorded
 * under: the secrets scan (AFK-1146) and the code-health reading
 * (AFK-10365). A run of either lost, rather than judged, is the lander's
 * and never the change's (AFK-4822), so the reading counts it afk's
 * (AFK-5386). check_runs marks no run as the lander's own, so a repo's own
 * check of either name is read the same way.
 */
export const LANDER_SCAN = ["secrets", "code-health"] as const;

/**
 * A passing run's summary line, after its colour codes are stripped: vitest's
 * `Test Files  553 passed | 8 skipped (561)` or jest's `Test Suites: 12
 * passed, 12 total`, the files that ran.
 */
export const TEST_FILES_LINE = "Test Files\\s+([0-9]+) passed|Test Suites:[^\\n]*?([0-9]+) passed";

/**
 * A passing run's time breakdown, after its colour codes are stripped:
 * vitest's `Duration  17.50s (transform 30ms, setup 20ms, import 25ms, tests
 * 111ms, environment 0ms)`, each part summed over its workers. Vitest before
 * 4 named `import` `collect`. The group is the inside of the brackets.
 */
export const DURATION_PARTS = "Duration[^(\\n]*\\((transform [^)]*)\\)";
/** One part's time in the breakdown, in ms or s. */
const PART_MS = (x: string) => `CASE WHEN ${x}[2] = 's' THEN ${x}[1]::float8 * 1000 ELSE ${x}[1]::float8 END`;

/**
 * A check's own memory lines in a run's text, one row `r(g, n)` a line in
 * order (AFK-5645): those after its `[afk] check:` at position `k`, the whole
 * text where the tail cut that marker. The reading takes the last. Both
 * statements that read a check's memory read it here (AFK-9587).
 */
const CHECK_MEMORY = (text: string, k: string) =>
  `SELECT r.g FROM regexp_matches(CASE WHEN ${k} > 0 THEN substr(${text}, ${k}) ELSE ${text} END, '${MEMORY_LINE}', 'g') WITH ORDINALITY AS r(g, n)`;
/** A memory line's limit in GiB, -1 for `max`, null where no line was read. */
const MEMORY_LIMIT = (g: string) => `CASE WHEN ${g}[1] IS NULL THEN NULL WHEN ${g}[3] IS NOT NULL THEN ${g}[3]::float8 WHEN ${g}[4] IS NOT NULL THEN -1 END`;

/** Colour codes, which jest prints inside its summary line. */
const ANSI = "\\x1b\\[[0-9;]*m";

const WINDOWS = `w AS (
    SELECT (x ->> 'i')::int AS i, (x ->> 'from')::timestamptz AS f, (x ->> 'to')::timestamptz AS t
    FROM json_array_elements(@windows::json) AS x
  )`;
const PRODUCTS = (alias: string) =>
  `(@products::json IS NULL OR ${alias}.product_id IN (SELECT value FROM json_array_elements_text(@products::json)))`;
/** A time as `idx_check_runs_ended_utc`'s key holds it (AFK-8894). */
const UTC = (at: string) => `(${at} AT TIME ZONE 'UTC')`;
const ENDED_UTC = (alias: string) => UTC(`${alias}.ended_at`);
const REPO = (alias: string) => `(@repo::text IS NULL OR ${alias}.repo_name = @repo::text)`;
/** The landings that count anywhere: those a session made, never the lander's own landings of the store. */
const COUNTED = (alias: string) => `${alias}.session_id IS NOT NULL`;
/**
 * A whole run, as per-file history reads it (AFK-11880): a counted landing's
 * run that never said it ran only what its change reaches, or a release
 * gate's run (AFK-11878), handed no list. A listed run never is.
 */
const WHOLE_RUN = (c: string, l: string) =>
  `${c}.selected_files IS NULL AND ((${c}.landing_id IS NOT NULL AND ${COUNTED(l)}) OR (${c}.kind = 'release' AND ${c}.landing_id IS NULL))`;
/** A check run's whole run: its landing where it is one shard of several, else itself (AFK-4129). */
const RUN_OF = (c: string) => `CASE WHEN ${c}.shards IS NOT NULL AND ${c}.landing_id IS NOT NULL THEN ${c}.landing_id ELSE ${c}.id END`;
/** Whether a whole run's rows hold every shard it has, a shard the line lost included once it passed on its run again (AFK-5099). */
const COMPLETE = (r: string) => `bool_and(${r}.shards IS NULL) OR count(DISTINCT ${r}.shard) = min(${r}.shards)`;
const MS = (interval: string) => `(extract(epoch FROM (${interval})) * 1000)::float8`;
/**
 * When a landing's own work ended (AFK-10415): its end, or for one through a
 * pull request its push to GitHub (`pullRequest.pushedAt`), since the wait
 * for the checks, reviews and merge there is people's and GitHub's, never
 * landing time. `result` is read as JSON only where its text names a pull
 * request, with or without the space Postgres leaves after a key where a
 * write went through jsonb_set.
 */
const DONE_AT = (alias: string) => `CASE WHEN ${alias}.result LIKE '%"pullRequest"%' THEN COALESCE((${alias}.result::jsonb #>> '{pullRequest,pushedAt}')::timestamptz, ${alias}.ended_at) ELSE ${alias}.ended_at END`;
/** A stamp a pod's steps hold, checked before a cast, as `to_pod_ms` checks `podAt`. */
const STAMP = `'^[0-9]{4}-[0-9]{2}-[0-9]{2}T'`;
/**
 * A passing run's pod's steps as the figures `read_landing_speed` gives
 * (AFK-11427): the pod's start (its creation to its first container's
 * start), each container's span by name, and, from a run under the cluster's
 * default runtime alone, where `/proc/pressure` is the node's and the cgroup
 * sees what throttles it, the node's and the cgroup's CPU stall and the
 * cgroup's throttling over its command, in µs; and the client's other check
 * and session pods on its node at the command's start. Null where `col` is.
 */
const RUN_STEPS = (col: string) => `CASE WHEN ${col} IS NOT NULL THEN jsonb_build_object(
          'pod', (SELECT ${MS(`min((st.v->>'startedAt')::timestamptz) - (${col}->>'podAt')::timestamptz`)} FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${col}->'steps') = 'array' THEN ${col}->'steps' ELSE '[]'::jsonb END) AS st(v)
            WHERE ${col}->>'podAt' ~ ${STAMP} AND st.v->>'startedAt' ~ ${STAMP}),
          'spans', (SELECT jsonb_object_agg(st.v->>'name', ${MS("(st.v->>'endedAt')::timestamptz - (st.v->>'startedAt')::timestamptz")}) FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${col}->'steps') = 'array' THEN ${col}->'steps' ELSE '[]'::jsonb END) AS st(v)
            WHERE st.v->>'name' IS NOT NULL AND st.v->>'startedAt' ~ ${STAMP} AND st.v->>'endedAt' ~ ${STAMP}),
          'node', CASE WHEN ${col}->'pressure'->>'kernelOf' = 'node' THEN ${col}->'pressure'->'kernel'->'cpu'->>'someUsec' END,
          'cgroup', CASE WHEN ${col}->'pressure'->>'kernelOf' = 'node' THEN ${col}->'pressure'->'cgroup'->'cpu'->>'someUsec' END,
          'throttled', CASE WHEN ${col}->'pressure'->>'kernelOf' = 'node' THEN ${col}->'pressure'->>'throttledUsec' END,
          'checks', ${col}->'beside'->'start'->>'checks',
          'sessions', ${col}->'beside'->'start'->>'sessions'
        ) END`;
/** A figure `RUN_STEPS` gave, null where it gave none or one that isn't a number. */
function figureOf(x: unknown): number | null {
  if (x == null || x === "") return null;
  const n = Number(x);
  return Number.isFinite(n) ? n : null;
}

/** Each container's span from `RUN_STEPS`' spans, a negative or unreadable one left out. */
function spansOf(o: unknown): Record<string, number> {
  const spans: Record<string, number> = {};
  for (const [k, x] of Object.entries(o && typeof o === "object" ? o : {})) {
    const ms = figureOf(x);
    if (ms !== null && ms >= 0) spans[k] = ms;
  }
  return spans;
}

/** A run's step figures from `RUN_STEPS`' text, null where it had none. */
export function runStepsOf(v: unknown): RunSteps | null {
  if (typeof v !== "string") return null;
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(v) as Record<string, unknown>;
  } catch {
    return null;
  }
  const pod = figureOf(o.pod);
  return { podMs: pod !== null && pod >= 0 ? pod : null, spans: spansOf(o.spans), nodeCpuUsec: figureOf(o.node), cgroupCpuUsec: figureOf(o.cgroup), throttledUsec: figureOf(o.throttled), besideChecks: figureOf(o.checks), besideSessions: figureOf(o.sessions) };
}

const quoted = (xs: readonly string[]) => xs.map((x) => `'${x.replace(/'/g, "''")}'`).join(", ");

function params(windows: readonly StoreWindow[], scope: StoreScope) {
  return {
    windows: JSON.stringify(windows.map((w, i) => ({ i, from: w.from, to: w.to }))),
    products: scope.productIds ? JSON.stringify(scope.productIds) : null,
    repo: scope.repo ?? null,
  };
}

/** What `checkRunsStmt` and `recentRunsStmt` are given: the windows and scope, and each option's default. */
function checkRunParams(windows: readonly StoreWindow[], scope: StoreScope, o: CheckRunReadOptions) {
  return { ...params(windows, scope), loading: o.loading ?? false, memory: JSON.stringify(o.memory ?? []), steps: o.steps ?? false };
}

/**
 * A landing `l`'s figures as rule 2.39 counts them (AFK-5118), per row:
 * `land_ms`, land to landed from the first ask of its run of asks on the
 * branch, on the ask that landed; `queue_ms`, the run's time in the queue,
 * each ask's wait to its start (or its end, where it never started) summed
 * over the run, on the run's newest ask alone, so each wait counts once and
 * the Do's time between an ask's end and the next ask counts in none. A run
 * shares its first ask's `(asked_at, asked_seq)`, which a row that is its own
 * first ask holds NULL; rows written before the columns were backfilled.
 */
const RUN = (alias: string) => `p.product_id = ${alias}.product_id AND p.repo_name = ${alias}.repo_name AND p.ref = ${alias}.ref AND p.branch = ${alias}.branch
        AND COALESCE(p.asked_at, p.created_at) = COALESCE(${alias}.asked_at, ${alias}.created_at) AND COALESCE(p.asked_seq, p.seq) = COALESCE(${alias}.asked_seq, ${alias}.seq)`;
const RUN_FIGURES = (alias: string) => `CASE WHEN ${alias}.state = 'landed' THEN ${MS(`${DONE_AT(alias)} - COALESCE(${alias}.asked_at, ${alias}.created_at)`)} END AS land_ms,
      CASE WHEN NOT EXISTS (SELECT 1 FROM landings p WHERE ${RUN(alias)} AND (p.created_at, p.seq) > (${alias}.created_at, ${alias}.seq))
        THEN (SELECT sum(${MS("COALESCE(p.started_at, p.ended_at) - p.created_at")}) FROM landings p
              WHERE ${RUN(alias)} AND (p.created_at, p.seq) <= (${alias}.created_at, ${alias}.seq) AND COALESCE(p.started_at, p.ended_at) IS NOT NULL) END AS queue_ms`;

/** A store row's text, null where it is none. */
const strOf = (v: unknown) => (v === null || v === undefined ? null : String(v));
/** A store row's time as an ISO string. */
const isoOf = (v: unknown) => (v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString());

/** One `checkRunsStmt` row as the run `checkFigures` reads. */
function checkRunRowOf(r: Record<string, unknown>): CheckRunRow {
  return {
    i: Number(r.i),
    id: String(r.id),
    landingId: strOf(r.landingId),
    landingAt: strOf(r.landingAt),
    shard: num(r.shard),
    shards: num(r.shards),
    productId: String(r.productId),
    repo: String(r.repo),
    name: String(r.name),
    state: String(r.state),
    startedAt: r.startedAt == null ? null : isoOf(r.startedAt),
    endedAt: isoOf(r.endedAt),
    ms: num(r.ms),
    lost: r.lost === true,
    afks: r.afks === true,
    ownLimit: strOf(r.ownLimit),
    files: num(r.files),
    tests: num(r.tests),
    selected: r.selected === true,
    loadMs: num(r.loadMs),
    workMs: num(r.workMs),
    testsMs: num(r.testsMs),
    filesMs: num(r.filesMs),
    timedMs: num(r.timedMs),
    timedWhole: r.timedWhole == null ? null : r.timedWhole === true,
    memAsked: r.memAsked === true,
    hasSetup: r.hasSetup === true,
    checkPeak: num(r.checkPeak),
    checkLimit: num(r.checkLimit),
    setupPeak: num(r.setupPeak),
    setupLimit: num(r.setupLimit),
    setupHeld: r.setupHeld === true,
    cellId: strOf(r.cellId),
    cellName: strOf(r.cellName),
    steps: runStepsOf(r.runSteps),
  };
}

/** How many check runs are mapped before the thread is given back (AFK-8511). */
const RUNS_A_TURN = 2_000;
/** A turn of the event loop, so a request or a timer waiting runs. */
const turn = () => new Promise<void>((r) => setImmediate(r));
const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

export function makeLineSpeed(db: PgDb) {
  const landingsStmt = db.prepare(`
    WITH ${WINDOWS},
    ld AS (
      SELECT w.i, l.state, ${RUN_FIGURES("l")}
      FROM w JOIN landings l ON l.ended_at >= w.f AND l.ended_at < w.t
      WHERE ${COUNTED("l")} AND ${PRODUCTS("l")} AND ${REPO("l")}
    )
    SELECT i, state, count(*)::int AS n,
      percentile_cont(0.5) WITHIN GROUP (ORDER BY land_ms) AS "landP50",
      percentile_cont(0.9) WITHIN GROUP (ORDER BY land_ms) AS "landP90",
      percentile_cont(0.5) WITHIN GROUP (ORDER BY queue_ms) AS "queueP50",
      percentile_cont(0.9) WITHIN GROUP (ORDER BY queue_ms) AS "queueP90",
      GROUPING(state) AS whole
    FROM ld
    GROUP BY GROUPING SETS ((i, state), (i))
  `);

  const landedStmt = db.prepare(`
    SELECT l.product_id AS "productId", l.repo_name AS repo, l.ref, l.ended_at AS "endedAt"
    FROM landings l
    WHERE l.state = 'landed' AND l.ended_at >= @from::timestamptz AND l.ended_at < @to::timestamptz
      AND ${COUNTED("l")} AND ${PRODUCTS("l")} AND ${REPO("l")}
    ORDER BY l.ended_at
  `);

  const landingRepoStmt = db.prepare(`
    WITH ${WINDOWS},
    ld AS (
      SELECT w.i, l.product_id, l.repo_name, l.state, l.started_at, l.ended_at, ${DONE_AT("l")} AS done_at, ${RUN_FIGURES("l")}
      FROM w JOIN landings l ON l.ended_at >= w.f AND l.ended_at < w.t
      WHERE ${COUNTED("l")} AND ${PRODUCTS("l")} AND ${REPO("l")}
    )
    SELECT l.i, l.product_id AS "productId", l.repo_name AS repo, l.state, count(*)::int AS n,
      percentile_cont(0.5) WITHIN GROUP (ORDER BY l.land_ms) AS "landP50",
      percentile_cont(0.9) WITHIN GROUP (ORDER BY l.land_ms) AS "landP90",
      percentile_cont(0.5) WITHIN GROUP (ORDER BY l.queue_ms) AS "queueP50",
      percentile_cont(0.9) WITHIN GROUP (ORDER BY l.queue_ms) AS "queueP90",
      percentile_cont(0.5) WITHIN GROUP (ORDER BY ${MS("l.done_at - l.started_at")}) FILTER (WHERE l.state = 'landed' AND l.started_at IS NOT NULL) AS "runP50",
      percentile_cont(0.9) WITHIN GROUP (ORDER BY ${MS("l.done_at - l.started_at")}) FILTER (WHERE l.state = 'landed' AND l.started_at IS NOT NULL) AS "runP90",
      GROUPING(l.state) AS whole
    FROM ld l
    GROUP BY GROUPING SETS ((l.i, l.product_id, l.repo_name, l.state), (l.i, l.product_id, l.repo_name))
  `);

  const laneStmt = db.prepare(`
    WITH h AS (
      SELECT l.product_id, l.repo_name, date_trunc('hour', l.created_at) AS hr, count(*)::int AS n
      FROM landings l
      WHERE ${COUNTED("l")} AND ${PRODUCTS("l")} AND l.created_at >= @from::timestamptz AND l.created_at < @to::timestamptz
      GROUP BY 1, 2, 3
    ),
    r AS (
      SELECT l.product_id, l.repo_name, percentile_cont(0.5) WITHIN GROUP (ORDER BY ${MS(`${DONE_AT("l")} - l.started_at`)}) AS hold
      FROM landings l
      WHERE ${COUNTED("l")} AND ${PRODUCTS("l")} AND l.started_at >= @from::timestamptz AND l.started_at < @to::timestamptz AND l.ended_at IS NOT NULL
      GROUP BY 1, 2
    )
    SELECT h.product_id AS "productId", h.repo_name AS repo, json_agg(h.n ORDER BY h.hr)::text AS asked, max(r.hold) AS "holdP50"
    FROM h LEFT JOIN r ON r.product_id = h.product_id AND r.repo_name = h.repo_name
    GROUP BY h.product_id, h.repo_name
  `);

  const landedShaStmt = db.prepare(`
    SELECT l.repo_name AS repo, l.ref, l.landed_sha AS sha, ${COUNTED("l")} AS counted
    FROM landings l
    WHERE l.product_id = @product AND l.state = 'landed' AND l.landed_sha IS NOT NULL
    ORDER BY l.ended_at DESC
    LIMIT @limit::int
  `);

  const startToCloseStmt = db.prepare(`
    WITH ${WINDOWS},
    done AS (
      SELECT w.i, t.id, t.closed_at
      FROM w JOIN todos t ON t.state = 'closed' AND t.outcome = 'done' AND t.closed_at >= w.f AND t.closed_at < w.t
      WHERE ${PRODUCTS("t")}
    ),
    first_do AS (
      SELECT s.attach_id AS id, min(s.created_at) AS at
      FROM sessions s
      WHERE s.altitude = 'todo' AND s.mode = 'do' AND s.attach_id IN (SELECT id FROM done)
      GROUP BY s.attach_id
    )
    SELECT d.i, count(*)::int AS todos,
      percentile_cont(0.5) WITHIN GROUP (ORDER BY greatest(0, ${MS("d.closed_at - f.at")})) AS p50,
      percentile_cont(0.9) WITHIN GROUP (ORDER BY greatest(0, ${MS("d.closed_at - f.at")})) AS p90
    FROM done d JOIN first_do f ON f.id = d.id
    GROUP BY d.i
  `);

  // A run's cell and, only where the caller asks (@steps, read_landing_speed
  // alone), a passing run's pod's steps as figures (AFK-11427): never the
  // steps themselves, whose autoscaler words would cross for every run.
  // Each run once, judged (AFK-8511): its output stripped of colour codes and
  // matched against the patterns below in this one pass, so what crosses is a
  // narrow row a run, never its output. A run's output and report don't
  // change once it ends, so a reader may keep a finished day's rows and judge
  // only today's; `checkFigures` in `line-speed.ts` works the figures out.
  // A passing run's report (`tf`) gives its tests (AFK-3328) and its whole
  // mark, and its files' times summed only where the caller asks (@loading,
  // read_landing_speed alone), since afk's report holds ~730 files a run:
  // `timed_ms`, breakdown or none, is the cost a test's (AFK-12401), and
  // `files_ms` the same sum where the breakdown printed (AFK-3897).
  const checkRunsSql = (runsIn: string) => `
    WITH ${WINDOWS},
    -- Materialized, so each run's stripped text is worked out once: inlined,
    -- Postgres strips it again for every pattern that reads it, 7.4 s
    -- against 2.1 s for a week of 15,800 runs (AFK-8511).
    cr AS MATERIALIZED (
      SELECT c.i, c.id, c.landing_id, c.landing_at, c.shard, c.shards, c.product_id, c.repo_name, c.name, c.state, c.started_at, c.ended_at, c.cell_id, c.selected_files, CASE WHEN @steps::boolean AND c.state = 'passed' THEN c.steps END AS steps,
        CASE WHEN c.state IN ('passed', 'failed') THEN regexp_replace(coalesce(c.output, ''), '${ANSI}', '', 'g') END AS text,
        -- afk's, though it ended error (AFK-5386): its pod refused while its cell's agent restarted, or the lander's own scan lost.
        (c.name IN (${LANDER_SCAN.map((n) => `'${n}'`).join(", ")}) OR (c.state = 'error' AND coalesce(c.output, '') ~ '${AGENT_WEBHOOK_OUTPUT}')) AS afks,
        -- Ended killed at its own memory limit (AFK-5465), and the limit: the product's, interrupted or failed.
        CASE WHEN c.state IN ('interrupted', 'failed') AND coalesce(c.output, '') ~ '${OWN_LIMIT_END}' THEN coalesce(substring(c.output from '${OWN_LIMIT_END}'), '') END AS own_limit
      -- The runs in the windows first (OFFSET 0 keeps the planner from
      -- working the patterns above out ahead of the windows' filter, over
      -- every run's output: 1 to 1.5 s on six weeks of runs, AFK-3862).
      FROM (
        SELECT w.i, c.id, c.landing_id, l.ref || '/' || l.branch AS landing_at, c.shard, c.shards, c.product_id, c.repo_name, c.name, c.state, c.started_at, c.ended_at, c.output, c.cell_id, c.steps, c.selected_files
        FROM w JOIN check_runs c ON ${runsIn}
        JOIN landings l ON l.id = c.landing_id AND ${COUNTED("l")}
        -- Only runs that ended and ran (checkColumn, AFK-2560): a skipped run
        -- never ran (AFK-2435), and a stopped one was ended by another's
        -- failure (AFK-2483): no run, no pass, no loss, no time. Nor did a
        -- reused one (AFK-4128), whose landed run's copy was used. Nor did
        -- one that ended still waiting (AFK-8842): its job never left the Mac
        -- service's line, or its pod never had room in its cell, so the
        -- product's code never ran.
        WHERE c.state IN (${quoted(RAN_STATES)}) AND c.reused_from IS NULL AND c.waits_for IS NULL AND ${PRODUCTS("c")} AND ${REPO("c")}
        OFFSET 0
      ) c
    ),
    judged AS (
      SELECT i, id, landing_id, landing_at, shard, shards, product_id, repo_name, name, state, started_at, ended_at, ${MS("ended_at - started_at")} AS ms, cell_id, ${RUN_STEPS("cr.steps")} AS run_steps,
        -- Whether it said it ran only what its change reaches (AFK-11880).
        selected_files IS NOT NULL AS selected,
        -- Its memory lines (AFK-5645), read here in the one pass over its output, only in the windows @memory names.
        mp.k IS NOT NULL AS mem_asked, mp.s > 0 AND mp.k > mp.s AS has_setup, mc.g AS mem_check, ms.g AS mem_setup,
        (state IN (${quoted(LOST_STATES)}) OR (state = 'failed' AND text ~ '${LOST_OUTPUT}') OR own_limit IS NOT NULL) AS lost,
        ((state = 'interrupted' AND own_limit IS NULL) OR afks) AS afks,
        own_limit,
        CASE WHEN state = 'passed' THEN coalesce(m.files[1], m.files[2])::int END AS files, tf.tests,
        -- Its workers' time loading modules, and their whole time, where it printed vitest's breakdown (AFK-3337):
        -- read only where the caller asks (@loading, read_landing_speed alone), and only of a passing run.
        CASE WHEN state = 'passed' THEN dl.ms END AS load_ms,
        CASE WHEN state = 'passed' THEN dw.ms END AS work_ms,
        -- Its tests' time from the same breakdown, and its report's files' times summed (AFK-3897): what no file accounts for.
        CASE WHEN state = 'passed' THEN dt.ms END AS tests_ms,
        CASE WHEN dt.ms IS NOT NULL THEN tf.files_ms END AS files_ms, tf.files_ms AS timed_ms, tf.whole AS timed_whole
      FROM cr LEFT JOIN LATERAL (SELECT regexp_match(cr.text, '${TEST_FILES_LINE}') AS files) m ON true
      LEFT JOIN LATERAL (SELECT t.tests, t.whole, CASE WHEN @loading::boolean THEN (SELECT sum(e.value::float8) FROM jsonb_each_text(t.files) AS e(key, value)) END AS files_ms FROM test_file_times t WHERE t.check_run_id = cr.id AND cr.state = 'passed') tf ON true
      LEFT JOIN LATERAL (SELECT substring(cr.text from '${DURATION_PARTS}') AS parts WHERE @loading::boolean AND cr.state = 'passed') dp ON true
      LEFT JOIN LATERAL (SELECT sum(${PART_MS("x")}) AS ms FROM regexp_matches(dp.parts, '([0-9.]+)(ms|s)', 'g') AS x) dw ON true
      LEFT JOIN LATERAL (SELECT ${PART_MS("x")} AS ms FROM regexp_match(dp.parts, '(?:import|collect) ([0-9.]+)(ms|s)') AS x) dl ON true
      LEFT JOIN LATERAL (SELECT ${PART_MS("x")} AS ms FROM regexp_match(dp.parts, ', tests ([0-9.]+)(ms|s)') AS x) dt ON true
      -- Memory room (AFK-5645), of passing runs, each shard its own container:
      -- the check's own reading is the last memory line after its \`[afk]
      -- check:\` (the whole output where the tail cut that marker), and
      -- setup's the line between \`[afk] setup:\` and \`[afk] check:\`, only
      -- where both survive the tail.
      LEFT JOIN LATERAL (
        SELECT strpos(cr.text, '[afk] setup:') AS s, strpos(cr.text, '[afk] check:') AS k
        WHERE cr.state = 'passed' AND cr.i IN (SELECT value::int FROM json_array_elements_text(@memory::json))
      ) mp ON true
      LEFT JOIN LATERAL (
        ${CHECK_MEMORY("cr.text", "mp.k")}
        WHERE mp.k IS NOT NULL ORDER BY r.n DESC LIMIT 1
      ) mc ON true
      LEFT JOIN LATERAL (SELECT regexp_match(substr(cr.text, mp.s, mp.k - mp.s), '${MEMORY_LINE}') AS g WHERE mp.s > 0 AND mp.k > mp.s) ms ON true
    )
    -- A reading's limit is its \`memory.max\` in GiB, -1 for none, and null
    -- where the run printed no whole line. Setup's peak is its held peak where
    -- its line gives one (AFK-9259), else its \`memory.peak\`.
    SELECT i, id, landing_id AS "landingId", landing_at AS "landingAt", shard, shards, product_id AS "productId", repo_name AS repo, name, state,
      started_at AS "startedAt", ended_at AS "endedAt", ms, lost, afks, own_limit AS "ownLimit", files, tests, selected, cell_id AS "cellId", (SELECT x.name FROM cells x WHERE x.id = judged.cell_id) AS "cellName", run_steps::text AS "runSteps",
      load_ms AS "loadMs", work_ms AS "workMs", tests_ms AS "testsMs", files_ms AS "filesMs", timed_ms AS "timedMs", timed_whole AS "timedWhole",
      mem_asked AS "memAsked", has_setup AS "hasSetup",
      mem_check[1]::float8 AS "checkPeak",
      ${MEMORY_LIMIT("mem_check")} AS "checkLimit",
      coalesce(mem_setup[5], mem_setup[2])::float8 AS "setupPeak",
      coalesce(mem_setup[5] IS NOT NULL, false) AS "setupHeld",
      CASE WHEN coalesce(mem_setup[5], mem_setup[2]) IS NULL THEN NULL WHEN mem_setup[3] IS NOT NULL THEN mem_setup[3]::float8 WHEN mem_setup[4] IS NOT NULL THEN -1 END AS "setupLimit"
    FROM judged
  `;
  const checkRunsStmt = db.prepare(checkRunsSql("c.ended_at >= w.f AND c.ended_at < w.t"));
  // The same read through idx_check_runs_ended_utc (AFK-8894), whose key no
  // other statement names: a heap fetch a page, which serves the last hours'
  // runs from a few hundred pages, but which a finished day or week pays more
  // for cold than the scan above, so only `recent` reads take it.
  const recentRunsStmt = db.prepare(checkRunsSql(`${ENDED_UTC("c")} >= ${UTC("w.f")} AND ${ENDED_UTC("c")} < ${UTC("w.t")}`));

  // A running landing's runs, through idx_landings_state and idx_check_runs_landing (AFK-12250).
  const landingRunsFromStmt = db.prepare(`
    SELECT min(c.started_at) AS at FROM landings l JOIN check_runs c ON c.landing_id = l.id WHERE l.state = 'running'
  `);

  // A scheduled run's own memory reading (AFK-9587): passing runs of kind
  // `schedule`, with no landing, in the windows @memory names, only those
  // that printed a memory line, and only the check's own line, read as
  // `checkRunsStmt` reads it. Their time and outcome are in no figure.
  const scheduledMemoryStmt = db.prepare(`
    WITH ${WINDOWS},
    cr AS MATERIALIZED (
      SELECT w.i, c.id, c.product_id, c.repo_name, c.name, c.sha, c.ended_at, regexp_replace(c.output, '${ANSI}', '', 'g') AS text
      FROM w JOIN check_runs c ON c.ended_at >= w.f AND c.ended_at < w.t
      WHERE w.i IN (SELECT value::int FROM json_array_elements_text(@memory::json))
        AND c.kind = 'schedule' AND c.landing_id IS NULL AND c.state = 'passed' AND c.output LIKE '%[afk] memory:%' AND ${PRODUCTS("c")} AND ${REPO("c")}
    )
    SELECT cr.i, cr.id, cr.product_id AS "productId", cr.repo_name AS repo, cr.name, cr.sha, cr.ended_at AS "endedAt",
      mc.g[1]::float8 AS "checkPeak", ${MEMORY_LIMIT("mc.g")} AS "checkLimit"
    FROM cr CROSS JOIN LATERAL (SELECT strpos(cr.text, '[afk] check:') AS k) mp
    JOIN LATERAL (
      ${CHECK_MEMORY("cr.text", "mp.k")}
      ORDER BY r.n DESC LIMIT 1
    ) mc ON true
  `);

  // Each check's runs with no landing in each window (AFK-11880), by kind: a
  // release gate's whole runs (AFK-11878) and those handed a list, each read
  // apart from a landing's and from each other, as `checkRunsStmt` counts a
  // run that ran. Only `read_landing_speed` asks.
  const apartRunsStmt = db.prepare(`
    WITH ${WINDOWS}
    SELECT w.i, c.product_id AS "productId", c.repo_name AS repo, c.name, c.kind, count(*)::int AS runs,
      count(*) FILTER (WHERE c.state = 'passed')::int AS passed,
      percentile_cont(0.5) WITHIN GROUP (ORDER BY ${MS("c.ended_at - c.started_at")}) FILTER (WHERE c.state = 'passed') AS p50
    FROM w JOIN check_runs c ON c.ended_at >= w.f AND c.ended_at < w.t
    WHERE c.landing_id IS NULL AND c.kind IN ('release', 'listed') AND c.state IN (${quoted(RAN_STATES)}) AND c.reused_from IS NULL AND c.waits_for IS NULL
      AND ${PRODUCTS("c")} AND ${REPO("c")}
    GROUP BY w.i, c.product_id, c.repo_name, c.name, c.kind
  `);

  /**
   * Each check's minutes in each place (AFK-3327): the runs `checkRunsStmt`
   * counts, those a session's landings made that ran, by the place each ran
   * in, with the product's landings that ran checks in the window beside
   * them. A run with no place, recorded before places were or worked out by
   * the lander itself, counts toward the landings but no place. Each check's
   * median time before its command (AFK-4131) is over its runs that
   * recorded one, each pod a sample of its own, and so is its median from
   * the run's start to its pod's creation (AFK-5295): a pod's later members
   * record no time before their command, and their runs start later.
   */
  const placesStmt = db.prepare(`
    WITH ${WINDOWS},
    cr AS (
      SELECT w.i, c.product_id, c.repo_name, c.name, c.place, c.landing_id, ${MS("c.ended_at - c.started_at")} AS ms, c.before_ms,
        CASE WHEN c.before_ms IS NOT NULL AND c.steps->>'podAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T' THEN ${MS("(c.steps->>'podAt')::timestamptz - c.started_at")} END AS to_pod_ms
      FROM w JOIN check_runs c ON c.ended_at >= w.f AND c.ended_at < w.t
      JOIN landings l ON l.id = c.landing_id AND ${COUNTED("l")}
      WHERE c.state IN (${quoted(RAN_STATES)}) AND c.reused_from IS NULL AND c.waits_for IS NULL AND ${PRODUCTS("c")} AND ${REPO("c")}
    ),
    landed AS (
      SELECT i, product_id, count(DISTINCT landing_id)::int AS landings FROM cr GROUP BY i, product_id
    )
    SELECT cr.i, cr.product_id AS "productId", cr.place, cr.repo_name AS repo, cr.name,
      count(*)::int AS runs, sum(cr.ms)::float8 AS ms, min(landed.landings)::int AS landings,
      count(cr.before_ms)::int AS "beforeRuns",
      percentile_cont(0.5) WITHIN GROUP (ORDER BY cr.before_ms) FILTER (WHERE cr.before_ms IS NOT NULL) AS "beforeP50",
      count(cr.to_pod_ms) FILTER (WHERE cr.to_pod_ms >= 0)::int AS "toPodRuns",
      percentile_cont(0.5) WITHIN GROUP (ORDER BY cr.to_pod_ms) FILTER (WHERE cr.to_pod_ms >= 0) AS "toPodP50"
    FROM cr JOIN landed ON landed.i = cr.i AND landed.product_id = cr.product_id
    WHERE cr.place IS NOT NULL
    GROUP BY cr.i, cr.product_id, cr.place, cr.repo_name, cr.name
  `);

  /**
   * Each test file's median time in each window's passing runs of each
   * check (AFK-2361), from the report its lander read. Every file comes
   * back, not the top ones, since a file's rise compares two windows: about
   * 730 rows a window for afk's suite. The runs are a check's whole passing
   * runs (AFK-11880): those a session's landing made that never said they
   * ran only what the change reaches, and the release gate's (AFK-11878). A
   * selected run times only its own files, so it is left out, and every file
   * it didn't time stands as the whole runs left it; a listed run never counts.
   *
   * A window reads one kind of time per check (AFK-3897): whole files where
   * its newest timed run's report marked them so, else spans, and only the
   * runs of that kind. A file is gone where the check's newest passing run
   * in the window didn't time it: a landing's shards are that run together,
   * and only where every shard of it passed and was timed, since each shard
   * times its own files.
   */
  const testFilesStmt = db.prepare(`
    WITH ${WINDOWS},
    -- The window's runs first, so only theirs are expanded, each check
    -- numbered, so the sort behind each median is by two integers and a path:
    -- by product, repo and check it spilled three times the time to disk.
    runs AS MATERIALIZED (
      SELECT w.i, dense_rank() OVER (ORDER BY c.product_id, c.repo_name, c.name)::int AS k, c.product_id, c.repo_name, c.name, c.id, c.ended_at, t.whole,
        ${RUN_OF("c")} AS run, c.shard, c.shards
      FROM w JOIN check_runs c ON c.ended_at >= w.f AND c.ended_at < w.t AND c.state = 'passed'
      LEFT JOIN landings l ON l.id = c.landing_id
      JOIN test_file_times t ON t.check_run_id = c.id
      WHERE ${PRODUCTS("c")} AND ${REPO("c")} AND ${WHOLE_RUN("c", "l")}
    ),
    checks AS (
      SELECT DISTINCT k, product_id, repo_name, name FROM runs
    ),
    kinds AS (
      SELECT DISTINCT ON (i, k) i, k, whole FROM runs ORDER BY i, k, ended_at DESC
    ),
    -- Each run whole, its shards together: complete where every shard of its landing passed and was timed,
    -- a shard the line lost included once it passed on its run again (AFK-5099).
    whole_runs AS (
      SELECT r.i, r.k, r.run, max(r.ended_at) AS ended_at,
        ${COMPLETE("r")} AS complete
      FROM runs r
      GROUP BY r.i, r.k, r.run
    ),
    latest AS (
      SELECT DISTINCT ON (i, k) i, k, run FROM whole_runs WHERE complete ORDER BY i, k, ended_at DESC
    ),
    there AS (
      SELECT DISTINCT r.i, r.k, e.key AS file
      FROM latest x JOIN runs r ON r.i = x.i AND r.k = x.k AND r.run = x.run
      JOIN test_file_times t ON t.check_run_id = r.id, jsonb_object_keys(t.files) AS e(key)
    ),
    files AS (
      SELECT r.i, r.k, e.key AS file, count(*)::int AS runs,
        percentile_cont(0.5) WITHIN GROUP (ORDER BY e.value::float8) AS p50
      FROM runs r JOIN kinds n ON n.i = r.i AND n.k = r.k AND n.whole = r.whole
      JOIN test_file_times t ON t.check_run_id = r.id, jsonb_each_text(t.files) AS e(key, value)
      GROUP BY r.i, r.k, e.key
    )
    SELECT f.i, c.product_id AS "productId", c.repo_name AS repo, c.name, f.file, f.runs, f.p50, n.whole,
      (EXISTS (SELECT 1 FROM latest x WHERE x.i = f.i AND x.k = f.k) AND NOT EXISTS (SELECT 1 FROM there h WHERE h.i = f.i AND h.k = f.k AND h.file = f.file)) AS gone
    FROM files f JOIN checks c USING (k) JOIN kinds n ON n.i = f.i AND n.k = f.k
  `);

  /**
   * The files landings named (AFK-2580), read from `landings.result`, which
   * records each landing's `overlaps` (the other branches in flight whose
   * changes meet its own, as `land` found them, AFK-2565; branches that only
   * shared files far apart are its `shares`, not read here) and, on a conflict,
   * `conflict.files`. An overlap pair is two branches, `s/<ref>/<branch>`
   * each, however many landings recorded it and from whichever side, sharing
   * the union of the files they were recorded sharing. A field of the wrong
   * shape reads as empty rather than failing the read.
   */
  const ARRAY = (x: string) => `CASE WHEN jsonb_typeof(${x}) = 'array' THEN ${x} ELSE '[]'::jsonb END`;
  const BY_REPO = "PARTITION BY i, product_id, repo_name";
  const landingFilesStmt = db.prepare(`
    WITH ${WINDOWS},
    ld AS (
      SELECT w.i, l.product_id, l.repo_name, l.state, 's/' || l.ref || '/' || l.branch AS me, l.result::jsonb AS r
      FROM w JOIN landings l ON l.ended_at >= w.f AND l.ended_at < w.t
      WHERE ${COUNTED("l")} AND ${PRODUCTS("l")} AND ${REPO("l")}
    ),
    conflicted AS (
      SELECT i, product_id, repo_name, f.file, count(*)::int AS n
      FROM ld, jsonb_array_elements_text(${ARRAY("ld.r -> 'conflict' -> 'files'")}) AS f(file)
      WHERE ld.state = 'conflict'
      GROUP BY i, product_id, repo_name, f.file
    ),
    shared AS (
      SELECT DISTINCT ld.i, ld.product_id, ld.repo_name, least(ld.me, o.x ->> 'branch') AS a, greatest(ld.me, o.x ->> 'branch') AS b, f.file
      FROM ld, jsonb_array_elements(${ARRAY("ld.r -> 'overlaps'")}) AS o(x), jsonb_array_elements_text(${ARRAY("o.x -> 'files'")}) AS f(file)
      WHERE o.x ->> 'branch' IS NOT NULL
    ),
    pairs AS (
      SELECT i, product_id, repo_name, a, b, count(*) AS files FROM shared GROUP BY i, product_id, repo_name, a, b
    ),
    overlapped AS (
      SELECT s.i, s.product_id, s.repo_name, s.file, count(*)::int AS n, count(*) FILTER (WHERE p.files = 1)::int AS alone
      FROM shared s JOIN pairs p USING (i, product_id, repo_name, a, b)
      GROUP BY s.i, s.product_id, s.repo_name, s.file
    ),
    ranked AS (
      SELECT 'conflict' AS kind, i, product_id, repo_name, file, n, 0 AS alone,
        row_number() OVER (${BY_REPO} ORDER BY n DESC, file) AS rank, count(*) OVER (${BY_REPO}) AS files
      FROM conflicted
      UNION ALL
      SELECT 'overlap', i, product_id, repo_name, file, n, alone,
        row_number() OVER (${BY_REPO} ORDER BY n DESC, file), count(*) OVER (${BY_REPO})
      FROM overlapped
    )
    SELECT kind, i, product_id AS "productId", repo_name AS repo, file, n, alone, files::int AS files FROM ranked WHERE rank <= @top::int
    UNION ALL
    SELECT 'conflicts', i, product_id, repo_name, NULL, count(*)::int, 0, 0 FROM ld WHERE state = 'conflict' GROUP BY i, product_id, repo_name
    UNION ALL
    SELECT 'pairs', i, product_id, repo_name, NULL, count(*)::int, 0, 0 FROM pairs GROUP BY i, product_id, repo_name
  `);

  /**
   * One check's file times from its newest complete whole run of the repo,
   * every shard of it joined, for the suite reach gate before a Verify round
   * (AFK-14849): a whole run as per-file history reads it, so the times
   * weigh the whole suite, never a landing's selection.
   */
  const newestWholeTimesStmt = db.prepare(`
    WITH runs AS MATERIALIZED (
      SELECT c.id, c.ended_at, ${RUN_OF("c")} AS run, c.shard, c.shards
      FROM check_runs c
      LEFT JOIN landings l ON l.id = c.landing_id
      WHERE c.product_id = @product AND c.repo_name = @repo AND c.name = @check AND c.state = 'passed' AND ${WHOLE_RUN("c", "l")}
        AND EXISTS (SELECT 1 FROM test_file_times t WHERE t.check_run_id = c.id)
    ),
    latest AS (
      SELECT r.run, max(r.ended_at) AS ended_at FROM runs r GROUP BY r.run HAVING ${COMPLETE("r")} ORDER BY max(r.ended_at) DESC LIMIT 1
    )
    SELECT x.run::text AS run, x.ended_at AS "endedAt", e.key AS file, e.value::float8 AS ms
    FROM latest x JOIN runs r ON r.run = x.run
    JOIN test_file_times t ON t.check_run_id = r.id, jsonb_each_text(t.files) AS e(key, value)
  `);

  /**
   * The files each window's landings changed (AFK-3328): the paths each
   * landing that landed named in its confirming `land` call, kept in
   * `landings.request`. A test file is one a report names: each of the
   * repo's checks' latest timed whole run (AFK-11880), a landing's or a
   * release's, that ended before the window's end gives its files, so the
   * set costs one report a check, never every run kept. A repo none of whose
   * checks was ever timed has no row, since nothing says which of its files
   * are tests.
   */
  const changedFilesStmt = db.prepare(`
    WITH ${WINDOWS},
    ld AS (
      SELECT w.i, l.id, l.product_id, l.repo_name, l.request::jsonb -> 'confirm' -> 'paths' AS p
      FROM w JOIN landings l ON l.ended_at >= w.f AND l.ended_at < w.t AND l.state = 'landed'
      WHERE ${COUNTED("l")} AND ${PRODUCTS("l")} AND ${REPO("l")} AND l.request IS NOT NULL
    ),
    -- The run ids first, so the sort never carries a run's files.
    newest AS (
      SELECT DISTINCT ON (w.i, c.product_id, c.repo_name, c.name) w.i, c.product_id, c.repo_name, c.id, c.name, c.landing_id, c.shards
      FROM w JOIN check_runs c ON c.ended_at < w.t
      WHERE ${PRODUCTS("c")} AND ${REPO("c")} AND ((c.kind = 'land' AND c.selected_files IS NULL) OR c.kind = 'release') AND EXISTS (SELECT 1 FROM test_file_times t WHERE t.check_run_id = c.id)
      ORDER BY w.i, c.product_id, c.repo_name, c.name, c.ended_at DESC
    ),
    -- A sharded check's newest report is every shard's of that landing (AFK-4129), as each names its own files.
    latest AS (
      SELECT n.i, n.product_id, n.repo_name, n.id FROM newest n
      UNION
      SELECT n.i, n.product_id, n.repo_name, c.id
      FROM newest n JOIN check_runs c ON n.shards IS NOT NULL AND c.landing_id = n.landing_id AND c.product_id = n.product_id AND c.repo_name = n.repo_name AND c.name = n.name AND c.shards IS NOT NULL
      WHERE EXISTS (SELECT 1 FROM test_file_times t WHERE t.check_run_id = c.id)
    ),
    -- A path is a test file where a latest report names it, looked up by
    -- key (->, since a question mark reads as a parameter): expanding the
    -- reports' files to join them cost seconds. Materialized, so each
    -- path is looked up once for the two counts.
    changed AS MATERIALIZED (
      SELECT ld.i, ld.id, ld.product_id, ld.repo_name,
        EXISTS (
          SELECT 1 FROM latest x JOIN test_file_times t ON t.check_run_id = x.id
          WHERE x.i = ld.i AND x.product_id = ld.product_id AND x.repo_name = ld.repo_name AND t.files -> f.file IS NOT NULL
        ) AS test
      FROM ld CROSS JOIN LATERAL jsonb_array_elements_text(${ARRAY("ld.p")}) AS f(file)
      WHERE EXISTS (SELECT 1 FROM latest x WHERE x.i = ld.i AND x.product_id = ld.product_id AND x.repo_name = ld.repo_name)
    )
    SELECT i, product_id AS "productId", repo_name AS repo, count(DISTINCT id)::int AS landings,
      count(*) FILTER (WHERE test)::int AS "testFiles", count(*) FILTER (WHERE NOT test)::int AS "otherFiles"
    FROM changed
    GROUP BY i, product_id, repo_name
  `);

  /**
   * The todos closed done in each window that made a landing, and how many
   * made none that ended in one of `spoiling`. `line-speed.ts` passes the
   * states it places as conflict or failed.
   */
  const firstTimeStmt = (spoiling: readonly LandingState[]) =>
    db.prepare(`
    WITH ${WINDOWS},
    done AS (
      SELECT w.i, t.id
      FROM w JOIN todos t ON t.state = 'closed' AND t.outcome = 'done' AND t.closed_at >= w.f AND t.closed_at < w.t
      WHERE ${PRODUCTS("t")}
    ),
    landed_by AS (
      SELECT s.attach_id AS id, bool_or(l.state IN (${spoiling.length ? quoted(spoiling) : "NULL"})) AS spoiled
      FROM landings l JOIN sessions s ON s.id = l.session_id AND s.altitude = 'todo'
      WHERE s.attach_id IN (SELECT id FROM done) AND ${REPO("l")}
      GROUP BY s.attach_id
    )
    SELECT d.i, count(*)::int AS todos, count(*) FILTER (WHERE NOT b.spoiled)::int AS "firstTime"
    FROM done d JOIN landed_by b ON b.id = d.id
    GROUP BY d.i
  `);

  /* ---- the parts of Start to close (AFK-2376) ---- */

  // The todos Start to close reads, one row per window each falls in.
  const partTodosStmt = db.prepare(`
    WITH ${WINDOWS},
    done AS (
      SELECT w.i, t.id, t.product_id, t.closed_at
      FROM w JOIN todos t ON t.state = 'closed' AND t.outcome = 'done' AND t.closed_at >= w.f AND t.closed_at < w.t
      WHERE ${PRODUCTS("t")}
    ),
    first_do AS (
      SELECT s.attach_id AS id, min(s.created_at) AS at
      FROM sessions s
      WHERE s.altitude = 'todo' AND s.mode = 'do' AND s.attach_id IN (SELECT id FROM done)
      GROUP BY s.attach_id
    )
    SELECT d.i, d.id, d.product_id AS "productId", f.at AS "firstDoAt", d.closed_at AS "closedAt"
    FROM done d JOIN first_do f ON f.id = d.id
  `);

  const IDS = `SELECT value FROM json_array_elements_text(@ids::json)`;
  const partVerificationsStmt = db.prepare(`
    SELECT v.todo_id AS "todoId", v.created_at AS "createdAt", v.ended_at AS "endedAt"
    FROM verifications v WHERE v.todo_id IN (${IDS})
  `);
  // Its landings as first time counts them: those a session on the todo made.
  const partLandingsStmt = db.prepare(`
    SELECT s.attach_id AS "todoId", l.state, l.created_at AS "createdAt", l.started_at AS "startedAt", l.ended_at AS "endedAt"
    FROM landings l JOIN sessions s ON s.id = l.session_id AND s.altitude = 'todo'
    WHERE s.attach_id IN (${IDS})
  `);

  // Each product's repos with a landing that started in the 14 days to @to,
  // beside its todos closed done in them that had a Do, and the last 100
  // landings each repo started and ended before @to, whatever their end: a
  // lander that speeds up shows within a day (AFK-2471).
  const landersStmt = db.prepare(`
    WITH started AS (
      SELECT l.product_id, l.repo_name, count(*) AS n
      FROM landings l
      WHERE ${COUNTED("l")} AND ${PRODUCTS("l")} AND l.started_at >= @from::timestamptz AND l.started_at < @to::timestamptz
      GROUP BY l.product_id, l.repo_name
    ), done AS (
      SELECT t.product_id, count(*) AS n
      FROM todos t
      WHERE ${PRODUCTS("t")} AND t.state = 'closed' AND t.outcome = 'done'
        AND t.closed_at >= @from::timestamptz AND t.closed_at < @to::timestamptz
        AND EXISTS (SELECT 1 FROM sessions s WHERE s.altitude = 'todo' AND s.attach_id = t.id AND s.mode = 'do')
      GROUP BY t.product_id
    ), recent AS (
      SELECT l.product_id, l.repo_name, l.started_at, l.ended_at, l.result,
        row_number() OVER (PARTITION BY l.product_id, l.repo_name ORDER BY l.started_at DESC, l.seq DESC) AS k
      FROM landings l
      WHERE ${COUNTED("l")} AND ${PRODUCTS("l")} AND l.started_at IS NOT NULL AND l.ended_at < @to::timestamptz
    ), last AS (
      SELECT product_id, repo_name, ${MS(`${DONE_AT("recent")} - started_at`)} AS ms,
        CASE WHEN result::jsonb #>> '{restart,endedAt}' IS NOT NULL
          THEN greatest(${MS("(result::jsonb #>> '{restart,endedAt}')::timestamptz - ended_at")}, 0) END AS restart
      FROM recent WHERE k <= 100
    ), timed AS (
      SELECT product_id, repo_name, avg(ms) AS "landingMs",
        percentile_cont(0.5) WITHIN GROUP (ORDER BY restart) AS "restartMs"
      FROM last GROUP BY product_id, repo_name
    )
    SELECT s.product_id AS "productId", s.repo_name AS repo, s.n AS landings, coalesce(d.n, 0) AS todos,
      x."landingMs", x."restartMs"
    FROM started s
    LEFT JOIN done d ON d.product_id = s.product_id
    LEFT JOIN timed x ON x.product_id = s.product_id AND x.repo_name = s.repo_name
  `);

  const installsStmt = db.prepare(`
    WITH ${WINDOWS}
    SELECT w.i, x.version, x.first_booted_at AS "firstBootedAt"
    FROM w JOIN installs x ON x.first_booted_at >= w.f AND x.first_booted_at < w.t
    ORDER BY w.i, x.first_booted_at
  `);

  const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString());
  const isoOrNull = (v: unknown) => (v === null || v === undefined ? null : iso(v));
  const idsParam = (ids: readonly string[]) => ({ ids: JSON.stringify([...new Set(ids)]) });

  return {
    /** Each window's landings, by the state each ended in, and the times over all of them (`state` null). */
    async landingWindows(windows: readonly StoreWindow[], scope: StoreScope): Promise<LandingWindowRow[]> {
      if (windows.length === 0) return [];
      const rows = (await landingsStmt.all(params(windows, scope))) as (Record<string, unknown> & { whole: number })[];
      return rows.map((r) => ({
        i: Number(r.i),
        state: Number(r.whole) === 1 ? null : (r.state as LandingState),
        n: Number(r.n),
        landP50: num(r.landP50),
        landP90: num(r.landP90),
        queueP50: num(r.queueP50),
        queueP90: num(r.queueP90),
      }));
    },

    /** Each window's landings by product, repo and the state each ended in (AFK-2359, AFK-2559), and the times over all of them (`state` null). */
    async landingRepoWindows(windows: readonly StoreWindow[], scope: StoreScope): Promise<LandingRepoWindowRow[]> {
      if (windows.length === 0) return [];
      const rows = (await landingRepoStmt.all(params(windows, scope))) as Record<string, unknown>[];
      return rows.map((r) => ({
        i: Number(r.i),
        productId: String(r.productId),
        repo: String(r.repo),
        state: Number(r.whole) === 1 ? null : (r.state as LandingState),
        n: Number(r.n),
        landP50: num(r.landP50),
        landP90: num(r.landP90),
        queueP50: num(r.queueP50),
        queueP90: num(r.queueP90),
        runP50: num(r.runP50),
        runP90: num(r.runP90),
      }));
    },

    async firstTimeWindows(windows: readonly StoreWindow[], scope: StoreScope, spoiling: readonly LandingState[]): Promise<FirstTimeWindowRow[]> {
      if (windows.length === 0) return [];
      const rows = (await firstTimeStmt(spoiling).all(params(windows, scope))) as Record<string, unknown>[];
      return rows.map((r) => ({ i: Number(r.i), todos: Number(r.todos), firstTime: Number(r.firstTime) }));
    },

    /**
     * Each window's check runs, one judged row a run (AFK-8511): `loading`
     * (AFK-3337) only where asked, since its parse doubles the statement's
     * text work, and memory room (AFK-5645) only in the windows `memory`
     * names, by their index. `checkFigures` in `line-speed.ts` works the
     * figures out of them. `recent` reads through the index on their end
     * (AFK-8894): for windows of the last hours only.
     */
    async checkRunWindows(windows: readonly StoreWindow[], scope: StoreScope, o: CheckRunReadOptions = {}): Promise<CheckRunRow[]> {
      if (windows.length === 0) return [];
      const rows = (await (o.recent ? recentRunsStmt : checkRunsStmt).all(checkRunParams(windows, scope, o))) as Record<string, unknown>[];
      // Weeks of runs are tens of thousands of rows, so they are mapped
      // `RUNS_A_TURN` at a time and the thread given back between (2.20).
      const out: CheckRunRow[] = [];
      for (let i = 0; i < rows.length; i++) {
        if (i > 0 && i % RUNS_A_TURN === 0) await turn();
        out.push(checkRunRowOf(rows[i]));
      }
      return out;
    },

    /** Each check's runs with no landing in each window, by kind (AFK-11880): a release gate's and those handed a list. */
    async apartRunWindows(windows: readonly StoreWindow[], scope: StoreScope): Promise<ApartRunRow[]> {
      if (windows.length === 0) return [];
      const rows = (await apartRunsStmt.all(params(windows, scope))) as Record<string, unknown>[];
      return rows.map((r) => ({
        i: Number(r.i),
        productId: String(r.productId),
        repo: String(r.repo),
        name: String(r.name),
        kind: r.kind === "listed" ? "listed" : "release",
        runs: Number(r.runs),
        passed: Number(r.passed),
        p50: r.p50 === null ? null : Number(r.p50),
      }));
    },

    /**
     * Each scheduled run's own memory reading in the windows `memory` names,
     * by their index (AFK-9587): only the landing-speed reading's hourly
     * check asks, and `checkFigures` reads them for the check's memory room
     * alone.
     */
    async scheduledMemoryWindows(windows: readonly StoreWindow[], scope: StoreScope, memory: readonly number[]): Promise<ScheduledMemoryRow[]> {
      if (windows.length === 0 || memory.length === 0) return [];
      const rows = (await scheduledMemoryStmt.all({ ...params(windows, scope), memory: JSON.stringify(memory) })) as Record<string, unknown>[];
      return rows.map((r) => ({
        i: Number(r.i),
        id: String(r.id),
        productId: String(r.productId),
        repo: String(r.repo),
        name: String(r.name),
        sha: String(r.sha),
        endedAt: iso(r.endedAt),
        checkPeak: Number(r.checkPeak),
        checkLimit: Number(r.checkLimit),
      }));
    },

    /** Each window's files most often in conflicts and shared by overlap pairs, by product and repo, `top` of each (AFK-2580). */
    async landingFileWindows(windows: readonly StoreWindow[], scope: StoreScope, top: number): Promise<LandingFileWindowRow[]> {
      if (windows.length === 0) return [];
      const rows = (await landingFilesStmt.all({ ...params(windows, scope), top })) as Record<string, unknown>[];
      return rows.map((r) => ({
        kind: r.kind as LandingFileWindowRow["kind"],
        i: Number(r.i),
        productId: String(r.productId),
        repo: String(r.repo),
        file: r.file === null || r.file === undefined ? null : String(r.file),
        n: Number(r.n),
        alone: Number(r.alone),
        files: Number(r.files),
      }));
    },

    /** Each window's minutes by product, place, repo and check, with the product's landings that ran checks (AFK-3327). */
    async placeWindows(windows: readonly StoreWindow[], scope: StoreScope): Promise<PlaceWindowRow[]> {
      if (windows.length === 0) return [];
      const rows = (await placesStmt.all(params(windows, scope))) as Record<string, unknown>[];
      return rows.map((r) => ({
        i: Number(r.i),
        productId: String(r.productId),
        place: String(r.place),
        repo: String(r.repo),
        name: String(r.name),
        runs: Number(r.runs),
        ms: Number(r.ms),
        landings: Number(r.landings),
        beforeRuns: Number(r.beforeRuns),
        beforeP50: num(r.beforeP50),
        toPodRuns: Number(r.toPodRuns),
        toPodP50: num(r.toPodP50),
      }));
    },

    /** Each window's test files by product, repo and check, with their median time in its passing runs (AFK-2361). */
    async testFileWindows(windows: readonly StoreWindow[], scope: StoreScope): Promise<TestFileWindowRow[]> {
      if (windows.length === 0) return [];
      const rows = (await testFilesStmt.all(params(windows, scope))) as Record<string, unknown>[];
      return rows.map((r) => ({
        i: Number(r.i),
        productId: String(r.productId),
        repo: String(r.repo),
        name: String(r.name),
        file: String(r.file),
        runs: Number(r.runs),
        p50: Number(r.p50),
        whole: r.whole === true || Number(r.whole) === 1,
        gone: r.gone === true || Number(r.gone) === 1,
      }));
    },

    /** A check's file times from its newest complete whole run of the repo, and when that run ended; null where none was timed (AFK-14849). */
    async newestWholeTimes(productId: string, repo: string, check: string): Promise<{ run: string; endedAt: string; files: [string, number][] } | null> {
      const rows = (await newestWholeTimesStmt.all({ product: productId, repo, check })) as { run: string; endedAt: string | Date; file: string; ms: number }[];
      if (rows.length === 0) return null;
      const endedAt = rows[0].endedAt instanceof Date ? rows[0].endedAt.toISOString() : String(rows[0].endedAt);
      return { run: rows[0].run, endedAt, files: rows.map((r) => [r.file, Number(r.ms)]) };
    },

    /** Each window's landings that landed by product and repo, with the test files and other files they changed (AFK-3328). */
    async changedFileWindows(windows: readonly StoreWindow[], scope: StoreScope): Promise<ChangedFileWindowRow[]> {
      if (windows.length === 0) return [];
      const rows = (await changedFilesStmt.all(params(windows, scope))) as Record<string, unknown>[];
      return rows.map((r) => ({
        i: Number(r.i),
        productId: String(r.productId),
        repo: String(r.repo),
        landings: Number(r.landings),
        testFiles: Number(r.testFiles),
        otherFiles: Number(r.otherFiles),
      }));
    },

    /** The landings that landed in one window, oldest first: the rows `landingWindows` counts as `landed`. */
    async landedWindow(window: StoreWindow, scope: StoreScope): Promise<LandedRow[]> {
      const rows = (await landedStmt.all({
        from: window.from,
        to: window.to,
        products: scope.productIds ? JSON.stringify(scope.productIds) : null,
        repo: scope.repo ?? null,
      })) as LandedRow[];
      return rows.map((r) => ({ productId: r.productId, repo: r.repo, ref: r.ref, endedAt: String(r.endedAt) }));
    },

    /** Each window's Start to close: a todo has no repo, so `scope.repo` is not read. */
    async startToCloseWindows(windows: readonly StoreWindow[], scope: StoreScope): Promise<StartToCloseWindowRow[]> {
      if (windows.length === 0) return [];
      const rows = (await startToCloseStmt.all(params(windows, { productIds: scope.productIds }))) as Record<string, unknown>[];
      return rows.map((r) => ({ i: Number(r.i), todos: Number(r.todos), p50: num(r.p50), p90: num(r.p90) }));
    },

    /** The todos closed done in each window that had a Do: Start to close's todos, one by one, for its parts. */
    async partTodoWindows(windows: readonly StoreWindow[], scope: StoreScope): Promise<PartTodoRow[]> {
      if (windows.length === 0) return [];
      const rows = (await partTodosStmt.all(params(windows, { productIds: scope.productIds }))) as Record<string, unknown>[];
      return rows.map((r) => ({
        i: Number(r.i),
        id: String(r.id),
        productId: String(r.productId),
        firstDoAt: iso(r.firstDoAt),
        closedAt: iso(r.closedAt),
      }));
    },

    /** Every verification of these todos, in one statement. */
    async partVerifications(todoIds: readonly string[]): Promise<PartVerificationRow[]> {
      if (todoIds.length === 0) return [];
      const rows = (await partVerificationsStmt.all(idsParam(todoIds))) as Record<string, unknown>[];
      return rows.map((r) => ({ todoId: String(r.todoId), createdAt: iso(r.createdAt), endedAt: isoOrNull(r.endedAt) }));
    },

    /** Every landing a session on these todos made, in one statement. */
    async partLandings(todoIds: readonly string[]): Promise<PartLandingRow[]> {
      if (todoIds.length === 0) return [];
      const rows = (await partLandingsStmt.all(idsParam(todoIds))) as Record<string, unknown>[];
      return rows.map((r) => ({
        todoId: String(r.todoId),
        state: r.state as LandingState,
        createdAt: iso(r.createdAt),
        startedAt: isoOrNull(r.startedAt),
        endedAt: isoOrNull(r.endedAt),
      }));
    },

    /** Each product's repo's busy hours in one window and its median hold, in one statement (AFK-2434). */
    async laneHours(window: StoreWindow, productIds: readonly string[] | null): Promise<LaneHourRow[]> {
      const rows = (await laneStmt.all({ from: window.from, to: window.to, products: productIds ? JSON.stringify(productIds) : null })) as Record<string, unknown>[];
      return rows.map((r) => ({
        productId: String(r.productId),
        repo: String(r.repo),
        // As text, so PGlite and Postgres hand back the same thing.
        asked: (JSON.parse(String(r.asked)) as unknown[]).map(Number),
        holdP50: num(r.holdP50),
      }));
    },

    /** One product's landings that landed, newest first, the store's own among them, at most `limit` (AFK-2434). */
    async landedShas(productId: string, limit: number): Promise<LandedShaRow[]> {
      const rows = (await landedShaStmt.all({ product: productId, limit })) as Record<string, unknown>[];
      return rows.map((r) => ({ repo: String(r.repo), ref: String(r.ref), sha: String(r.sha), counted: Boolean(r.counted) }));
    },

    /** Each product's repos as the Roadmap's schedule reads their landers, over the 14 days to `to` (AFK-2471), in one statement. */
    async landerRows(productIds: readonly string[], to: string): Promise<LanderRow[]> {
      if (productIds.length === 0) return [];
      const end = Date.parse(to);
      const rows = (await landersStmt.all({
        products: JSON.stringify(productIds),
        from: new Date(end - 14 * 86_400_000).toISOString(),
        to: new Date(end).toISOString(),
      })) as Record<string, unknown>[];
      return rows.map((r) => ({
        productId: String(r.productId),
        repo: String(r.repo),
        landings: Number(r.landings),
        todos: Number(r.todos),
        landingMs: num(r.landingMs),
        restartMs: num(r.restartMs),
      }));
    },

    /**
     * When the oldest check run of a landing still running started, or null
     * (AFK-12250): until its landing ends, a run's row can still be written
     * with an end before now, as a shared pod's member's is once the pod
     * ends (AFK-5293), and a passing run's test times are written once the
     * landing's checks have all ended (`recordReports`). So `checkRunsStmt`'s
     * rows that end after this can still change, and none before it can.
     */
    async landingRunsFrom(): Promise<string | null> {
      const [r] = (await landingRunsFromStmt.all()) as Record<string, unknown>[];
      return isoOrNull(r?.at);
    },

    /** The versions first booted in each window, oldest first. Installs are the platform's, so no scope narrows them. */
    async installWindows(windows: readonly StoreWindow[]): Promise<InstallWindowRow[]> {
      if (windows.length === 0) return [];
      const rows = (await installsStmt.all(params(windows, { productIds: null }))) as Record<string, unknown>[];
      return rows.map((r) => ({ i: Number(r.i), version: String(r.version), firstBootedAt: iso(r.firstBootedAt) }));
    },
  };
}
