/**
 * afk's `clock-skew` check (AFK-3207): a landing's changed tests run again
 * with the clock moved ahead, so a test that holds a fixed instant against
 * the real clock fails at landing rather than turning main red once its fuse
 * burns down, as three did on 25 Oct, 28 Oct and 20 Nov 2026.
 *
 *   node --import tsx scripts/clock-skew.mts
 *
 * What it runs. The lander names the landing's changed paths in the file
 * `AFK_CHANGED_PATHS` names (AFK-3257). The check takes the test files among
 * them that are still in the tree, then the test files that import a changed
 * helper (`isHelper`: a fixture, a `-testing` or `-stub` module, a `test-`
 * module), found by reading their imports (`importersOf`), never by vitest's
 * `related`, which collects every test file first and took 32 s for one
 * helper. It never follows a changed module of the product itself, whose
 * import reach is most of the suite (AFK-5100). Those files are capped at
 * `CAP_SECONDS` of time, `src/test-shard-times.json`'s for the `app`
 * project's files and `OTHER_TIMES_FILE`'s for the other projects', a file
 * neither names counted at the named files' median, as the suite's sequencer
 * counts it; the first file always runs, and the output names each it leaves
 * out, a `*.postgres.test.ts` among them, which runs only on Postgres. No
 * list, or no test among it, runs nothing and passes.
 *
 * How. Each file runs where the lander's own checks run it (AFK-11142), at
 * one worker with `--retry=0`: in the root config's `app`, `mac`, `guards`,
 * `copies` and `charts` projects, with helm on the PATH as the `charts`
 * check puts it there where a chart test is chosen; a guardrail guard
 * through `GUARDRAILS_CONFIG`, its own config with the moved clock's setup;
 * and a `kube` file against the API server `scripts/kube-api.sh` fetches,
 * one run at a time and once every other file's runs have ended, since
 * each file's fixture starts a server of its own beside its vitest. A fetch
 * that fails as the network's (exit 75) ends the check with 75, and one that
 * fails otherwise fails it, as the `charts` and `kube` checks end on the same
 * faults. A file that ran in none of them, or whose tests all skipped, is
 * named as one this check doesn't read.
 * Each run has `AFK_CLOCK_SHIFT_MS` set, so `src/test-moved-clock.ts` moves
 * every worker's `Date` ahead (AFK-8074), first at `AHEAD`'s 36 hours, then
 * at 400 days, in the pod's zone. A test that fails ahead is run again at an
 * hour ahead and, where it passes there, at the same move, and fails the
 * check where it fails ahead both times and passes at an hour (AFK-15330).
 * A clock the move can't reach (a child process's, a file's mtime, V8's
 * profiler, OpenSSL's) reads the real time, so a test that sets the moved
 * `Date` against one fails at an hour ahead too, and is named rather than
 * failed (AFK-3207's 20 Nov line).
 *
 * A test that fails the check runs once more at the same move back, which
 * only words the verdict: one that passes there holds a fixed instant that
 * the clock passes, and one that fails there too passes only around the
 * present, as a test tied to this year, week or day does. Until AFK-15330
 * the run moved back came first and a test that failed it was only named, so
 * a test tied to the year passed seven runs of this check and turned main red
 * at 00:00 UTC on 1 Jan 2027.
 *
 * What that misreads. A test tied to this day, week or year, run in the last
 * hour of it, fails an hour ahead too, so is only named. And a test that lets
 * a clock the move can't reach differ by more than an hour, but by less than
 * the move, passes at an hour and fails the check, though it is no bomb: the
 * known list below is for those.
 *
 * The zones (AFK-10668). Once the moves and the known run have ended, each
 * file runs again with the clock unmoved and the zone alone moved, to
 * `ZONES`' Pacific/Chatham (UTC+13:45) and Pacific/Honolulu (UTC−10:00), as
 * `pnpm test:moved-clock` moves it, the two zones side by side: a test that
 * asserts the day a UTC instant falls on in UTC fails in one or the other
 * (AFK-8880). A test that fails in a zone is run again in the pod's zone,
 * with `TZ=UTC`, and in the zone again, and fails the check, naming the zone,
 * only where it fails in the zone both times and passes in UTC: one that
 * fails in UTC too fails in every zone, and is named rather than failed, as
 * is one that passed when run again. They run after the moves rather than
 * beside them since the check is bound by its CPU, and two more processes
 * beside the moves' would raise the memory pod `charts-skew` asks on every landing. The
 * check never moves the clock and the zone together, as `pnpm
 * test:moved-clock` does, and a test that only +14:00 or a daylight-saving
 * end turns meets neither zone here (AFK-8880).
 *
 * The known list. `scripts/clock-skew-known.json` names each test that fails
 * ahead or in a zone for a reason that is no bomb, the moves and zones it
 * excuses it at (`at`, by `AHEAD`'s and `ZONES`' ids) and why: a
 * clock the move can't reach, where its timeouts would cost minutes a run
 * (`kiro-engine.test.ts`'s took 380 s at each move), or a deadline that a
 * child's or the kernel's real clock crosses against the moved one, which
 * the steps above can't tell from a bomb. A move leaves out the known tests
 * that name it, so an entry for 400 days hides nothing at 36 hours, where
 * AFK-2553's bomb showed in the same tests whose deadline the 400-day move
 * crosses since its fix. Each known test runs once more, at the nearest move
 * it names with a timeout of 5 s, once the moves have ended, its file's
 * known tests in one of up to three processes side by side, and is named
 * where it fails. A zone excuses nothing at another
 * zone and is no move's nearest: a known test runs once more in each zone its
 * entry names too, beside that zone's run. One whose file ran that passes at
 * any of those, or that no longer exists, fails the check, saying to take
 * that move or zone out of its entry, so the list only shrinks but where a
 * change says why (Verification standard 1.1.4).
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { GUARDRAIL_GUARDS } from "../src/lib/guardrails/vitest.config.mts";
import { parseShardTimes, SHARD_TIMES_FILE, type ShardTimes } from "../src/test-shards.mts";
import { CHART_TESTS, KUBE_TESTS } from "../vitest.config.mts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** The moves ahead every chosen test runs at, each with the words the output names it by. */
export const AHEAD = [
  { id: "36h", ms: 36 * HOUR, words: "36 hours ahead" },
  { id: "400d", ms: 400 * DAY, words: "400 days ahead" },
] as const;

export type Move = { id: string; ms: number; words: string };

/** The zones every chosen test runs in with the clock unmoved, one each side of UTC, as `pnpm test:moved-clock` sets them (AFK-10668). */
export const ZONES = [
  { id: "chatham", tz: "Pacific/Chatham", words: "in Pacific/Chatham" },
  { id: "honolulu", tz: "Pacific/Honolulu", words: "in Pacific/Honolulu" },
] as const;

export type Zone = { id: string; tz: string; words: string };

/** The zone a zone's candidates run again in: the pod's, named, since a person's run may sit elsewhere. */
export const POD_ZONE = "UTC";

/** The move that stands for now: a test that fails here too reads a clock the move can't reach. */
export const NEAR = { ms: HOUR, words: "an hour ahead" };

/** The known tests' timeout: long enough for one that has come to pass, short of the suite's 15 s, which most of them reach. */
export const KNOWN_TIMEOUT_MS = 5_000;

/** How many processes the known tests split across, each about 1 GiB at its peak. */
export const KNOWN_RUNS = 3;

/** How much of `src/test-shard-times.json`'s time the chosen files may come to, past the first. */
export const CAP_SECONDS = 90;

/** The known list, beside this script. */
export const KNOWN_FILE = "scripts/clock-skew-known.json";

/** The other projects' times, which `src/test-shard-times.json`, the `app` project's alone, leaves out: their checks' medians (AFK-11142). */
export const OTHER_TIMES_FILE = "scripts/clock-skew-times.json";

/** The guardrail guards' own config with the moved clock's setup, which no root project holds (AFK-9262). */
export const GUARDRAILS_CONFIG = "scripts/clock-skew-guardrails.config.mts";

/** The root config's projects every file but a guardrail guard's and a kube file's runs in. */
export const PROJECTS = ["app", "mac", "guards", "copies", "charts"] as const;

/** The exit the lander reads as the network's, as `scripts/check-fetch.sh` gives it, and runs the landing again (NETWORK_EXIT). */
export const NETWORK_EXIT = 75;

/** Files the check never runs, with why. */
export const LEFT_OUT: Record<string, string> = {
  // It makes its own pool and fails on the kept one this check runs on (AFK-3207's 20 Nov line).
  "src/lib/store/pool.test.ts": "it fails on the kept PGlite pool this check runs on",
};

/** Why the check never runs `file`, or null where it runs it. */
export function leftOutWhy(file: string): string | null {
  if (LEFT_OUT[file]) return LEFT_OUT[file];
  // The `compaction` project, only where the suite runs on Postgres (vitest.config.mts).
  if (/\.postgres\.test\.[mc]?tsx?$/.test(file)) return "it runs only on Postgres, in the compaction project, and this check runs on PGlite";
  // The `browser` project (AFK-14407), whose browser this check's image lacks.
  if (/\.browser\.test\.ts$/.test(file)) return "it drives a browser, which this check's image lacks, in the browser project the scheduled browser check runs";
  return null;
}

/** Where a test file runs: the root config's `PROJECTS`, the guardrail guards' own config, or the `kube` project against an API server. */
export type Place = "projects" | "guardrails" | "kube";

export function placeOf(file: string): Place {
  if (GUARDRAIL_GUARDS.includes(file)) return "guardrails";
  if (KUBE_TESTS.some((glob) => path.posix.matchesGlob(file, glob))) return "kube";
  return "projects";
}

/** Whether `file` renders a chart, so its run needs helm on the PATH. */
export function needsHelm(file: string): boolean {
  return CHART_TESTS.includes(file);
}

/** The directories a test file or helper can sit in, as the suite's projects collect them. */
const ROOTS = ["src", "cell-agent", "mac-agent", "runner", "scripts", "shell-agent", "plugin", "images", "deploy"];

const TEST_FILE = /\.test\.[mc]?tsx?$/;
const MODULE = /\.[mc]?[jt]sx?$/;

export function isTestFile(file: string): boolean {
  return TEST_FILE.test(file);
}

/**
 * A module that only tests import, by its name: `*.fixture.*`, a guard's
 * `*.guard.*` (AFK-12880), `*-testing.*`, `*-stub.*` or `test-*.*`. A changed
 * one brings the test files that import it, directly or through another
 * helper.
 */
export function isHelper(file: string): boolean {
  if (isTestFile(file) || !MODULE.test(file)) return false;
  const base = path.posix.basename(file);
  return /\.(fixture|guard)\.[mc]?[jt]sx?$/.test(base) || /-(testing|stub)\.[mc]?[jt]sx?$/.test(base) || /^test-[^/]*\.[mc]?[jt]sx?$/.test(base);
}

/** The paths the list names, one a line, as the lander writes it. */
export function parseChanged(text: string): string[] {
  return text.split("\n").filter((line) => line !== "");
}

const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\bvi\.(?:mock|doMock|importActual)\s*\(\s*|\brequire\s*\(\s*)["'`]([^"'`]+)["'`]/g;

/** The repo paths a module's text imports, resolved from `file`: relative specifiers and `@/`, extension or none. */
export function importsOf(file: string, text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(SPECIFIER)) {
    const spec = m[1];
    if (spec.startsWith(".")) out.push(path.posix.normalize(path.posix.join(path.posix.dirname(file), spec)));
    else if (spec.startsWith("@/")) out.push(`src/${spec.slice(2)}`);
  }
  return out;
}

/** A module path without the extension a specifier may name or leave off. */
function stem(file: string): string {
  return file.replace(/\.[mc]?[jt]sx?$/, "").replace(/\/index$/, "");
}

/**
 * The test files that import one of `helpers`, directly or through a chain of
 * other helpers, read from `modules` (each path with its text). A helper's
 * importer among the helpers joins them; a product module never does.
 */
export function importersOf(helpers: string[], modules: Map<string, string>): string[] {
  const reached = new Set(helpers.map(stem));
  const imports = new Map<string, string[]>();
  for (const [file, text] of modules) imports.set(file, importsOf(file, text).map(stem));
  let grew = true;
  while (grew) {
    grew = false;
    for (const [file, specs] of imports) {
      if (!isHelper(file) || reached.has(stem(file))) continue;
      if (specs.some((s) => reached.has(s))) {
        reached.add(stem(file));
        grew = true;
      }
    }
  }
  return [...imports].filter(([file, specs]) => isTestFile(file) && specs.some((s) => reached.has(s))).map(([file]) => file).sort();
}

export type Chosen = { run: string[]; leftOut: { file: string; why: string }[] };

/**
 * The files to run, in order: the changed tests in the list's order, then the
 * helpers' importers, each once, up to `cap` seconds of `times` past the
 * first, a file `times` doesn't name counted at their median.
 */
export function choose(changedTests: string[], importers: string[], times: ShardTimes, cap = CAP_SECONDS): Chosen {
  const known = Object.values(times).sort((a, b) => a - b);
  const median = known.length === 0 ? 0 : known[Math.floor(known.length / 2)];
  const run: string[] = [];
  const leftOut: { file: string; why: string }[] = [];
  let spent = 0;
  for (const file of [...new Set([...changedTests, ...importers])]) {
    const why = leftOutWhy(file);
    if (why) {
      leftOut.push({ file, why });
      continue;
    }
    const seconds = times[file] ?? median;
    if (run.length > 0 && spent + seconds > cap) {
      leftOut.push({ file, why: `past the cap: ${seconds.toFixed(1)} s more, ${spent.toFixed(1)} of ${cap} s chosen` });
      continue;
    }
    run.push(file);
    spent += seconds;
  }
  return { run, leftOut };
}

/**
 * Where every move starts from: now, or the time `AFK_CLOCK_SKEW_FROM` names,
 * so a landing of the past can be run again at its own time, as AFK-3207's
 * proof ran the three bombs' commits. The lander never sets it.
 */
function baseShift(): number {
  const from = process.env.AFK_CLOCK_SKEW_FROM;
  if (!from) return 0;
  const at = Date.parse(from);
  if (!Number.isFinite(at)) throw new Error(`AFK_CLOCK_SKEW_FROM is not a time: ${from}`);
  return at - Date.now();
}

/** The files the keys name, each once, in their order. */
const filesOf = (keys: Iterable<string>) => [...new Set([...keys].map((k) => k.split(" > ")[0]))];

/** One test's outcome in a run, by its key: the file, then its describes and title, joined by ` > `. */
export type Outcomes = Map<string, "passed" | "failed" | "skipped">;

type JsonReport = { testResults?: { name: string; status: string; message?: string; assertionResults?: { ancestorTitles: string[]; title: string; status: string }[] }[] };

export function testKey(file: string, ancestors: string[], title: string): string {
  return [file, ...ancestors, title].join(" > ");
}

/** The outcome of each test vitest's json report names, and of a file as one key where it failed with no test failing, in a hook or at import, or passed, so a step that runs the file whole reads it. */
export function outcomesOf(report: JsonReport, root: string): Outcomes {
  const out: Outcomes = new Map();
  for (const r of report.testResults ?? []) {
    const file = path.relative(root, r.name).split(path.sep).join("/");
    const tests = r.assertionResults ?? [];
    // A file that failed with no test failing failed outside its tests, in a hook or at import: the file stands as one key.
    if (r.status === "failed" && !tests.some((t) => t.status === "failed")) out.set(file, "failed");
    else if (r.status === "passed") out.set(file, "passed");
    for (const t of tests) {
      if (t.status === "passed" || t.status === "failed") out.set(testKey(file, t.ancestorTitles, t.title), t.status);
      else out.set(testKey(file, t.ancestorTitles, t.title), "skipped");
    }
  }
  return out;
}

/** A known test: its file, its describes and title joined by ` > `, the moves it excuses it at, by `AHEAD`'s ids, and why. */
export type Known = { file: string; test: string; at: string[]; why: string };

export function parseKnown(text: string): Known[] {
  const doc = JSON.parse(text) as { known?: unknown };
  if (!Array.isArray(doc.known)) throw new Error(`${KNOWN_FILE} holds no "known" list`);
  const ids: string[] = [...AHEAD.map((a) => a.id), ...ZONES.map((z) => z.id)];
  for (const k of doc.known as Known[]) {
    if (typeof k?.file !== "string" || typeof k.test !== "string" || typeof k.why !== "string" || !k.why) throw new Error(`${KNOWN_FILE}: each entry names its file, its test, its moves and why`);
    if (!Array.isArray(k.at) || k.at.length === 0 || !k.at.every((m) => ids.includes(m))) throw new Error(`${KNOWN_FILE}: ${k.file} > ${k.test} names its moves in "at" as some of ${ids.join(", ")}`);
  }
  return doc.known as Known[];
}

/** A known entry's key, as `testKey` makes one. */
export function knownKey(k: Known): string {
  return `${k.file} > ${k.test}`;
}

/** What the runs found: the bombs, which fail the check, each `present` where it fails moved back too, and what is named but passes. */
export type Verdict = {
  bombs: { key: string; at: string; zone?: true; present?: true }[];
  named: { key: string; why: string }[];
  stale: { key: string; why: string }[];
};

/**
 * One move's runs: every chosen file ahead, then the tests that failed there
 * an hour ahead (`near`), those that passed that ahead again, and those that
 * failed again moved back. A zone's (`zone` set) run every file in the zone,
 * then those that failed in the pod's zone (`back`), then those that passed
 * there in the zone again, with no `near`.
 */
export type MoveRuns = { words: string; ahead: Outcomes; back: Outcomes; near?: Outcomes; again: Outcomes; zone?: true };

/** Why a test that failed in a run's first step is no bomb there, or null where it is one. */
function whyNamed(run: MoveRuns, key: string): string | null {
  if (run.zone && run.back.get(key) !== "passed") return `fails ${run.words} and in the pod's zone, ${POD_ZONE}, too, so it fails in every zone rather than in one`;
  if (!run.zone && run.near?.get(key) !== "passed") return `fails ${run.words} and ${NEAR.words} too, so it reads a clock the move can't reach (a child process, a file's mtime) rather than a fixed instant`;
  if (run.again.get(key) !== "failed") return `failed ${run.words} once and passed when run again there, so a flake rather than the ${run.zone ? "zone" : "clock"}`;
  return null;
}

/**
 * The verdict from every move's runs and the known tests' run. A test that
 * failed ahead is a bomb where it passed an hour ahead and failed ahead
 * again, whether or not it passed moved back, which only says what kind it
 * is (`present`); one that failed in a zone is a bomb where it passed in the
 * pod's zone and failed in the zone again. Each step runs only what the one
 * before left, so a test missing from a step's outcomes stopped short of it.
 * A test is a bomb where any move finds it one, and named otherwise. A
 * known test that failed is named; one whose file ran that passed, or that
 * no run found, makes its entry stale.
 */
export function judge(runs: MoveRuns[], knownRan: Outcomes, known: Known[], ranFiles: Set<string>, knownZones: Map<string, Outcomes> = new Map()): Verdict {
  const verdict: Verdict = { bombs: [], named: [], stale: [] };
  const named = new Map<string, string>();
  const bombs = new Map<string, Omit<Verdict["bombs"][number], "key">>();
  for (const run of runs) {
    for (const key of failedOf(run.ahead)) {
      if (bombs.has(key)) continue;
      const why = whyNamed(run, key);
      if (why === null) {
        bombs.set(key, { at: run.words, ...(run.zone ? { zone: true } : run.back.get(key) === "passed" ? {} : { present: true }) });
        named.delete(key);
      } else if (!named.has(key)) named.set(key, why);
    }
  }
  for (const [key, at] of bombs) verdict.bombs.push({ key, ...at });
  for (const [key, why] of named) verdict.named.push({ key, why });
  for (const k of known) {
    if (!ranFiles.has(k.file)) continue;
    const key = knownKey(k);
    // Each condition the entry is read at: its nearest move, and every zone it names.
    const near = nearestOf(k);
    const at: { id: string; words: string; outcome: string | undefined }[] = [
      ...(near ? [{ id: near.id, words: near.words, outcome: knownRan.get(key) }] : []),
      ...zonesOf(k).map((z) => ({ id: z.id, words: z.words, outcome: knownZones.get(z.id)?.get(key) })),
    ];
    if (at.some((a) => a.outcome === undefined)) {
      verdict.stale.push({ key, why: `no such test ran in its file: take its entry out of ${KNOWN_FILE}` });
      continue;
    }
    for (const a of at) if (a.outcome === "passed") verdict.stale.push({ key, why: `it passes ${a.words} now: take "${a.id}" out of its entry in ${KNOWN_FILE}` });
    if (at.some((a) => a.outcome === "failed")) verdict.named.push({ key, why: `known ${k.at.map(wordsOf).join(" and ")}: ${k.why}` });
  }
  return verdict;
}

/** The nearest move an entry names, which its own run is at; none where it names only zones. */
export function nearestOf(k: Known): Move | undefined {
  return AHEAD.find((a) => k.at.includes(a.id));
}

/** The zones an entry names, each run on its own. */
export function zonesOf(k: Known): Zone[] {
  return ZONES.filter((z) => k.at.includes(z.id));
}

const wordsOf = (id: string) => [...AHEAD, ...ZONES].find((a) => a.id === id)?.words ?? id;

/** A pattern for vitest's `-t` that matches the named tests, each by its describes and title as vitest joins them. */
export function namePattern(keys: string[]): string {
  const names = [...new Set(keys.map((k) => k.split(" > ").slice(1).join(" ")))];
  return names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
}

/** A pattern for vitest's `-t` that matches every test but the named ones, each by its whole name. */
export function allBut(keys: string[]): string {
  return `^(?!(?:${namePattern(keys)})$)`;
}

/**
 * Where the runs run: the checkout, the run's own scratch directory, the
 * helm and the API server's binaries where a chosen file needs them, and the
 * turn the kube runs take one at a time.
 */
export type Where = { root: string; scratch: string; helm?: string; kubeApi?: string; kubeTurn: { tail: Promise<unknown> } };

/** `work` once every piece of work handed to `turn` before it has ended, however it ended. */
export function inTurn<T>(turn: { tail: Promise<unknown> }, work: () => Promise<T>): Promise<T> {
  const mine = turn.tail.then(work, work);
  turn.tail = mine.catch(() => undefined);
  return mine;
}

/** The vitest arguments and the variables beside them that run a place's files, as the lander's own check for it runs them. */
export function placeRun(place: Place, at: Pick<Where, "helm" | "kubeApi">, env: NodeJS.ProcessEnv): { args: string[]; env: NodeJS.ProcessEnv } {
  if (place === "guardrails") return { args: ["--config", GUARDRAILS_CONFIG], env };
  if (place === "kube") return { args: ["--project", "kube"], env: { ...env, AFK_KUBE_API: at.kubeApi, PATH: `${at.kubeApi}/bin${path.delimiter}${env.PATH ?? ""}` } };
  const args = PROJECTS.flatMap((p) => ["--project", p]);
  // As the `charts` check runs: its helm first on the PATH, and chart-tools.test.ts failing where a tool is missing.
  return { args, env: at.helm ? { ...env, PATH: `${at.helm}/bin${path.delimiter}${env.PATH ?? ""}`, AFK_CHARTS_CHECK: "1" } : env };
}

/**
 * One run: `files` with the clock moved `ms`, only the tests that `pattern`
 * matches where there is one, named `name` in the output, `extra` vitest's
 * further arguments, and `tz` the zone, the pod's where there is none.
 */
type Step = { ms: number; name: string; tz?: string };
type Ask = Step & { files: string[]; pattern: string | null; extra?: string[] };

/**
 * Run an ask at one worker and read each test's outcome, one vitest a place,
 * the kube runs one at a time. Tests' console output shows only for a test
 * that fails (`--silent=passed-only`).
 */
async function runAt(at: Where, ask: Ask): Promise<Outcomes> {
  const byPlace = new Map<Place, string[]>();
  for (const f of ask.files) byPlace.set(placeOf(f), [...(byPlace.get(placeOf(f)) ?? []), f]);
  const ran = await Promise.all(
    [...byPlace].map(([place, files]) => {
      const one = () => runIn(at, place, { ...ask, files, name: byPlace.size > 1 ? `${ask.name}, ${place}` : ask.name });
      return place === "kube" ? inTurn(at.kubeTurn, one) : one();
    }),
  );
  return new Map(ran.flatMap((o) => [...o]));
}

function runIn(at: Where, place: Place, ask: Ask): Promise<Outcomes> {
  const report = path.join(at.scratch, `${ask.name.replace(/[^a-z0-9]+/gi, "-")}.json`);
  const only = ask.pattern ? ["-t", ask.pattern] : [];
  // vitest.config.mts loads the moved clock wherever the variable is set, "0" included, so an unmoved run leaves it unset.
  const base: NodeJS.ProcessEnv = { ...process.env, AFK_CLOCK_SHIFT_MS: String(baseShift() + ask.ms) };
  if (baseShift() + ask.ms === 0) delete base.AFK_CLOCK_SHIFT_MS;
  if (ask.tz) base.TZ = ask.tz;
  const { args: where, env } = placeRun(place, at, base);
  const args = [path.join(at.root, "node_modules/vitest/vitest.mjs"), "run", ...where, "--maxWorkers=1", "--retry=0", "--passWithNoTests", "--silent=passed-only", "--reporter=dot", "--reporter=json", `--outputFile.json=${report}`, ...(ask.extra ?? []), ...only, ...ask.files];
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: at.root, stdio: ["ignore", "inherit", "inherit"], env });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      console.log(`[afk] clock-skew: ${ask.name}: ${ask.files.length} file(s), exit ${code ?? signal}, ${((Date.now() - started) / 1000).toFixed(1)} s`);
      if (!existsSync(report)) return reject(new Error(`vitest wrote no report for ${ask.name} (exit ${code ?? signal})`));
      resolve(outcomesOf(JSON.parse(readFileSync(report, "utf8")) as JsonReport, at.root));
    });
  });
}

/** What runs an ask: `runAt` at a place, or a test's stand-in. */
type Run = (ask: Ask) => Promise<Outcomes>;

/** Run the tests `keys` name: their files whole where one names a file alone, else only those tests. */
function runKeys(run: Run, keys: string[], step: Step): Promise<Outcomes> {
  if (keys.length === 0) return Promise.resolve(new Map());
  return run({ ...step, files: filesOf(keys), pattern: keys.some((k) => !k.includes(" > ")) ? null : namePattern(keys) });
}

/** The keys that failed in `outcomes`. */
const failedOf = (outcomes: Outcomes) => [...outcomes].filter(([, o]) => o === "failed").map(([k]) => k);

/**
 * One move's runs, one after another: every chosen file ahead but its known
 * tests; then the tests that failed there, an hour ahead; those that passed
 * there, ahead again; and those that failed again, moved back. Each step runs
 * only what the last left, so a test that reads a clock the move can't reach
 * stops at its second run rather than timing out a third time ahead.
 */
export async function move(run: Run, files: string[], a: Move, known: Known[]): Promise<MoveRuns> {
  const here = known.filter((k) => k.at.includes(a.id)).map(knownKey);
  const ahead = await run({ files, pattern: here.length > 0 ? allBut(here) : null, ms: a.ms, name: a.words });
  const failing = failedOf(ahead);
  const near = await runKeys(run, failing, { ms: NEAR.ms, name: `${a.words}'s candidates, ${NEAR.words}` });
  const passedNear = failing.filter((k) => near.get(k) === "passed");
  const again = await runKeys(run, passedNear, { ms: a.ms, name: `${a.words}'s candidates, again` });
  const back = await runKeys(run, passedNear.filter((k) => again.get(k) === "failed"), { ms: -a.ms, name: `${a.words}'s candidates, moved back` });
  return { words: a.words, ahead, back, near, again };
}

/**
 * One zone's runs, the clock unmoved: every chosen file in the zone but its
 * known tests, then the tests that failed there in the pod's zone, and those
 * that passed there in the zone again.
 */
async function inZone(at: Where, run: string[], z: Zone, known: Known[]): Promise<MoveRuns> {
  const here = known.filter((k) => k.at.includes(z.id)).map(knownKey);
  const ahead = await runAt(at, { files: run, pattern: here.length > 0 ? allBut(here) : null, ms: 0, name: z.words, tz: z.tz });
  const failing = failedOf(ahead);
  const back = await runKeys((ask) => runAt(at, ask), failing, { ms: 0, name: `${z.words}'s candidates, in ${POD_ZONE}`, tz: POD_ZONE });
  const passedBack = failing.filter((k) => back.get(k) === "passed");
  const again = await runKeys((ask) => runAt(at, ask), passedBack, { ms: 0, name: `${z.words}'s candidates, again`, tz: z.tz });
  return { words: z.words, ahead, back, again, zone: true };
}

/** The known tests of the chosen files that name `z`, in it, at the known tests' timeout. */
function knownInZone(at: Where, known: Known[], z: Zone): Promise<Outcomes> {
  const keys = known.filter((k) => k.at.includes(z.id)).map(knownKey);
  return runAt(at, { files: filesOf(keys), pattern: namePattern(keys), ms: 0, name: `the known tests, ${z.words}`, extra: [`--testTimeout=${KNOWN_TIMEOUT_MS}`], tz: z.tz });
}

/**
 * The known tests of the chosen files, each at the nearest move its entry
 * names, at a timeout of `KNOWN_TIMEOUT_MS`, split across `KNOWN_RUNS`
 * processes side by side: most wait out a clock the move can't reach rather
 * than work (10 s a test in `kiro-engine.test.ts`, at 0.18 CPUs), and one
 * file's tests run one after another in one process. A file's known tests
 * all go to one process (`knownGroups`), since each process that runs a file
 * sets it up whole: `seed-tier.test.ts`'s three, dealt into two processes
 * beside the two moves, held 6.86 GiB at once (AFK-11142).
 */
async function knownRun(at: Where, known: Known[]): Promise<Outcomes> {
  const groups = AHEAD.flatMap((a) => knownGroups(known.filter((k) => nearestOf(k)?.id === a.id), known.length).map((keys) => ({ move: a, keys })));
  const ran = await Promise.all(groups.map((g, i) => runAt(at, { files: filesOf(g.keys), pattern: namePattern(g.keys), ms: g.move.ms, name: `the known tests, ${i + 1} of ${groups.length}, ${g.move.words}`, extra: [`--testTimeout=${KNOWN_TIMEOUT_MS}`] })));
  const out: Outcomes = new Map();
  for (const outcomes of ran) for (const [k, o] of outcomes) if (o !== "skipped" || !out.has(k)) out.set(k, o);
  return out;
}

/**
 * The keys of `here`, the known tests at one move, dealt by file into at most
 * their share of `KNOWN_RUNS` out of `all` known tests, each file's keys in
 * one group, in order.
 */
export function knownGroups(here: Known[], all: number): string[][] {
  const files = [...new Set(here.map((k) => k.file))];
  const count = Math.max(1, Math.round((KNOWN_RUNS * here.length) / Math.max(1, all)));
  return splitInto(files, count).map((some) => here.filter((k) => some.includes(k.file)).map(knownKey));
}

/** `items` dealt into at most `count` groups of near equal size, in order, none empty. */
export function splitInto<T>(items: T[], count: number): T[][] {
  const n = Math.min(count, items.length);
  return Array.from({ length: n }, (_, i) => items.slice(Math.floor((i * items.length) / n), Math.floor(((i + 1) * items.length) / n)));
}

/**
 * The chosen files this check didn't read, with why: one no run's outcomes
 * name, which ran in no place this check runs, and one whose every test
 * skipped, as a chart test does without helm.
 */
export function unreadOf(run: string[], outcomes: Outcomes[]): { file: string; why: string }[] {
  const seen = new Map<string, Set<string>>();
  for (const [key, outcome] of outcomes.flatMap((o) => [...o])) seen.set(key.split(" > ")[0], (seen.get(key.split(" > ")[0]) ?? new Set()).add(outcome));
  return run.flatMap((file) => {
    const why = unreadWhy(seen.get(file));
    return why ? [{ file, why }] : [];
  });
}

/** Why a file whose outcomes are `got` went unread, or null where a test of it passed or failed. */
function unreadWhy(got: Set<string> | undefined): string | null {
  if (!got) return `it ran in none of the projects this check runs (${PROJECTS.join(", ")}, kube and the guardrail guards' own config)`;
  return got.has("passed") || got.has("failed") ? null : "every test in it skipped";
}

/** What one phase's runs read: each move's and zone's, and the known tests' at their nearest move and in each zone they name. */
type Phase = { runs: MoveRuns[]; knownRan: Outcomes; knownZones: Map<string, Outcomes> };

/**
 * The moves side by side, then the known tests' run, then the zones, over
 * `files`. The known tests run once the moves have ended rather than beside
 * them, as they did until AFK-11142: each process that runs a file sets it up
 * whole, and `seed-tier.test.ts`'s seed holds about 2 GiB, so its two moves
 * and its known run side by side held 6.34 GiB, past the 6400m `memory:`.
 */
async function phase(at: Where, files: string[], known: Known[]): Promise<Phase> {
  // The two moves run side by side: a test that times out against a clock the move can't reach waits rather than works.
  const moves = await Promise.all(AHEAD.map((a) => move((ask) => runAt(at, ask), files, a, known)));
  const knownRan = await knownRun(at, known);
  // Then the zones, side by side, once the moves have ended: the check is bound by its CPU.
  const [zones, knownZoned] = await Promise.all([
    Promise.all(ZONES.map((z) => inZone(at, files, z, known))),
    Promise.all(ZONES.map(async (z) => [z.id, await knownInZone(at, known, z)] as const)),
  ]);
  return { runs: [...moves, ...zones], knownRan, knownZones: new Map(knownZoned) };
}

/**
 * Fetch what the chosen files need: helm for a chart test, as the `charts`
 * check fetches it, and the API server for a kube file, as `kube-bins`
 * does. Hands back the exit the check ends with where a fetch failed: the
 * network's where the script's was, and otherwise a throw, as the `charts`
 * and `kube` checks fail on the same fault; null where all is fetched.
 */
export function fetchTools(at: Where, run: string[]): number | null {
  const wanted = [
    { want: run.some(needsHelm), script: "scripts/helm-bin.sh", dir: path.join(toolsDir(at.scratch), "helm"), set: (dir: string) => (at.helm = dir) },
    { want: run.some((f) => placeOf(f) === "kube"), script: "scripts/kube-api.sh", dir: path.join(toolsDir(at.scratch), "kube-api"), set: (dir: string) => (at.kubeApi = dir) },
  ];
  for (const w of wanted.filter((w) => w.want)) {
    const code = fetchInto(at.root, w.script, w.dir);
    if (code === NETWORK_EXIT) return NETWORK_EXIT;
    if (code !== 0) throw new Error(`${w.script} exited ${code}`);
    w.set(w.dir);
  }
  return null;
}

/** Every phase's runs over `run`: the kube files' last, once the rest have ended, since each starts an API server of its own beside its vitest. */
async function readAll(at: Where, run: string[], known: Known[]): Promise<Phase> {
  const phases: Phase[] = [];
  for (const files of [run.filter((f) => placeOf(f) !== "kube"), run.filter((f) => placeOf(f) === "kube")]) if (files.length > 0) phases.push(await phase(at, files, known.filter((k) => files.includes(k.file))));
  return {
    runs: phases.flatMap((p) => p.runs),
    knownRan: new Map(phases.flatMap((p) => [...p.knownRan])),
    knownZones: new Map(ZONES.map((z) => [z.id, new Map(phases.flatMap((p) => [...(p.knownZones.get(z.id) ?? [])]))] as const)),
  };
}

/** A bomb in words: what it passes at, where it fails, and what that says of it. */
export function bombSaid(b: Verdict["bombs"][number]): string {
  if (b.zone) return `a zone-bound test: ${b.key} passes in ${POD_ZONE}, and fails ${b.at} twice with the clock unmoved, so it reads a day or a time in the pod's zone`;
  const told = `a clock bomb: ${b.key} passes ${NEAR.words}, and fails ${b.at} twice`;
  return b.present
    ? `${told} and the same move back, so it passes only around now, as a test tied to this year, week or day does: set the clock it needs, or, where it allows a clock the move can't reach more than an hour, name it in ${KNOWN_FILE} with why`
    : `${told}, and passes the same move back, so it holds a fixed instant against the real clock`;
}

/** Say the verdict, and hand back the check's exit. */
function sayVerdict(verdict: Verdict, ran: number): number {
  for (const n of verdict.named) console.log(`[afk] clock-skew: named, not failed: ${n.key}: ${n.why}`);
  for (const s of verdict.stale) console.log(`[afk] clock-skew: stale entry: ${s.key}: ${s.why}`);
  for (const b of verdict.bombs) console.log(`[afk] clock-skew: ${bombSaid(b)} (Verification standard 2.2)`);
  if (verdict.bombs.length > 0 || verdict.stale.length > 0) {
    const zoned = verdict.bombs.filter((b) => b.zone).length;
    console.log(`[afk] clock-skew: failed: ${verdict.bombs.length - zoned} test(s) fail with the clock moved ahead, ${zoned} with the zone moved, ${verdict.stale.length} stale known entr${verdict.stale.length === 1 ? "y" : "ies"}`);
    return 1;
  }
  console.log(`[afk] clock-skew: passed: ${ran} file(s) at ${AHEAD.map((a) => a.words).join(" and ")}, and ${ZONES.map((z) => z.words).join(" and ")}, ${verdict.named.length} test(s) named`);
  return 0;
}

/** The directory the fetched tools go under: the check pod's own `/cache`, as the `charts` and `kube` checks fetch into, where there is one, else the run's scratch. */
function toolsDir(scratch: string): string {
  return existsSync("/cache") ? "/cache" : scratch;
}

/** Run one of the fetch scripts into `dir`, and hand back its exit. */
function fetchInto(root: string, script: string, dir: string): number {
  const r = spawnSync("sh", [path.join(root, script), dir], { cwd: root, stdio: "inherit" });
  return r.status ?? 1;
}

/** Every module under the roots, with its text, for the import scan. */
function readModules(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string) => {
    for (const name of readdirSync(path.join(root, dir))) {
      if (name === "node_modules" || name.startsWith(".")) continue;
      const rel = `${dir}/${name}`;
      const st = statSync(path.join(root, rel));
      if (st.isDirectory()) walk(rel);
      else if (MODULE.test(name)) out.set(rel, readFileSync(path.join(root, rel), "utf8"));
    }
  };
  for (const dir of ROOTS) if (existsSync(path.join(root, dir))) walk(dir);
  return out;
}

async function main(): Promise<number> {
  const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
  const list = process.env.AFK_CHANGED_PATHS;
  if (!list || !existsSync(list)) {
    console.log("[afk] clock-skew: no list of the landing's changed paths (AFK_CHANGED_PATHS), so nothing to run");
    return 0;
  }
  const changed = parseChanged(readFileSync(list, "utf8")).filter((f) => existsSync(path.join(root, f)));
  const tests = changed.filter(isTestFile);
  const helpers = changed.filter(isHelper);
  if (tests.length === 0 && helpers.length === 0) {
    console.log(`[afk] clock-skew: the landing changes no test, fixture or helper still in the tree (${changed.length} path(s) there), so nothing to run`);
    return 0;
  }
  const importers = helpers.length > 0 ? importersOf(helpers, readModules(root)) : [];
  if (helpers.length > 0) console.log(`[afk] clock-skew: changed helpers ${helpers.join(", ")}, imported by ${importers.length} test file(s)`);
  const times = { ...parseShardTimes(readFileSync(path.join(root, SHARD_TIMES_FILE), "utf8")), ...parseShardTimes(readFileSync(path.join(root, OTHER_TIMES_FILE), "utf8"), OTHER_TIMES_FILE) };
  const chosen = choose(tests, importers, times);
  for (const l of chosen.leftOut) console.log(`[afk] clock-skew: left out ${l.file}: ${l.why}`);
  const run = chosen.run;
  if (run.length === 0) {
    console.log("[afk] clock-skew: nothing left to run");
    return 0;
  }
  const scratch = mkdtempSync(path.join(tmpdir(), "afk-clock-skew-"));
  try {
    const at: Where = { root, scratch, kubeTurn: { tail: Promise.resolve() } };
    const fetched = fetchTools(at, run);
    if (fetched !== null) return fetched;
    console.log(`[afk] clock-skew: running ${run.join(", ")} at ${AHEAD.map((a) => a.words).join(" and ")}, side by side, then ${ZONES.map((z) => z.words).join(" and ")}, the kube files last`);
    const known = parseKnown(readFileSync(path.join(root, KNOWN_FILE), "utf8"));
    const { runs, knownRan, knownZones } = await readAll(at, run, known);
    const unread = unreadOf(run, [...runs.map((r) => r.ahead), knownRan, ...knownZones.values()]);
    for (const u of unread) console.log(`[afk] clock-skew: ${u.file}: ${u.why}, so this check doesn't read it`);
    const ran = new Set(run.filter((f) => !unread.some((u) => u.file === f)));
    const verdict = judge(runs, knownRan, known, ran, knownZones);
    return sayVerdict(verdict, ran.size);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(await main());
