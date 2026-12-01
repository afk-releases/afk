import { spawn } from "node:child_process";
import type { MainHotspot } from "../domain/code-health";
import { figureWords, type Findings } from "./findings";
import { letGo } from "./report";

/**
 * The files at main to split first (AFK-11278, the code-health plan's C3),
 * as the Code health files list ranks them: a file's findings at main (its
 * functions past a limit and its own figures past a limit) times its
 * landings in the 28 days before the reading. A landing is a distinct pair
 * of the `Afk-Todo` and `Afk-Session` trailers the lander writes, among
 * main's commits that changed the file, and a commit with neither counts as
 * a landing of its own, so a repo landed by hand still ranks.
 */

/** How far back a file's landings are counted. */
export const LANDINGS_DAYS = 28;

/** How many hotspots a reading keeps: as many as Metrics shows. */
export const HOTSPOTS = 5;

/** How many lines of the log the hub reads before it lets its thread go (rule 2.20): about a tenth of afk's 28 days. */
export const LOG_LINES = 2_000;

/**
 * How long the log may run on the bare before the reading gives up on it,
 * so a wedged git fails the reading with why rather than leaving its mark to
 * go stale. Over afk's main the 28 days' log took 255 to 288 ms in
 * AFK-11278's pass, so a minute is some 200 times that, and still a tenth of
 * `HUB_SIDE_MS` (main-sweep.ts), the hub's part a running mark allows.
 */
export const LOG_TIMEOUT_MS = 60_000;

/** How much of git's complaint a failed log keeps: enough to fill the `why` a failed reading keeps, never a runaway stderr held on the hub. */
export const LOG_STDERR_CHARS = 2_000;

const COMMIT = "\x1e";
const FIELD = "\x1f";

/** The log's arguments: each commit since `since` on `sha`'s history, headed by its sha and its two trailers, then the paths it changed. */
export function logArgs(sha: string, since: string): string[] {
  return [
    "-c",
    "core.quotePath=false",
    "log",
    `--since=${since}`,
    `--format=${COMMIT}%H${FIELD}%(trailers:key=Afk-Todo,valueonly,separator=%x2c)${FIELD}%(trailers:key=Afk-Session,valueonly,separator=%x2c)`,
    "--name-only",
    sha,
    "--",
  ];
}

/** Each path's landings in a log `logArgs` wrote, read a slice at a time so the thread goes between slices. */
export async function landingsOfLog(chunks: AsyncIterable<string>): Promise<Map<string, number>> {
  const byPath = new Map<string, Set<string>>();
  let landing = "";
  let rest = "";
  let lines = 0;
  const take = async (line: string) => {
    if (++lines % LOG_LINES === 0) await letGo();
    if (line.startsWith(COMMIT)) {
      const [sha, todo, session] = line.slice(1).split(FIELD);
      landing = todo || session ? `${todo}${FIELD}${session}` : `${COMMIT}${sha}`;
    } else if (line !== "" && landing !== "") {
      const keys = byPath.get(line) ?? new Set<string>();
      keys.add(landing);
      byPath.set(line, keys);
    }
  };
  for await (const chunk of chunks) {
    const parts = (rest + chunk).split("\n");
    rest = parts.pop() ?? "";
    for (const line of parts) await take(line);
  }
  if (rest !== "") await take(rest);
  return new Map([...byPath].map(([path, keys]) => [path, keys.size]));
}

/**
 * Each path's landings in the 28 days before `at`, from one `git log` run
 * on the repo's bare as a child process, never in the lander's clone, its
 * output read as it comes. Why, where the log couldn't run or finish.
 */
export async function landingsByPath(bare: string, sha: string, at: Date): Promise<Map<string, number> | { failed: string }> {
  const since = new Date(at.getTime() - LANDINGS_DAYS * 86_400_000).toISOString();
  const child = spawn("git", logArgs(sha, since), { cwd: bare, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (d: string) => {
    if (stderr.length < LOG_STDERR_CHARS) stderr += d;
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), LOG_TIMEOUT_MS);
  const ended = new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>((resolve) => {
    child.on("error", (error) => resolve({ code: null, signal: null, error }));
    child.on("close", (code, signal) => resolve({ code, signal }));
  });
  try {
    child.stdout.setEncoding("utf8");
    const landings = await landingsOfLog(child.stdout as AsyncIterable<string>);
    const end = await ended;
    if (end.error) return { failed: `afk couldn't run git log on the repo's bare: ${end.error.message}` };
    if (end.signal) return { failed: `git log over the last ${LANDINGS_DAYS} days ran past ${LOG_TIMEOUT_MS / 1000} s, so afk stopped it` };
    if (end.code !== 0) return { failed: `git log over the last ${LANDINGS_DAYS} days exited ${end.code}: ${stderr.trim()}` };
    return landings;
  } finally {
    clearTimeout(timer);
  }
}

/** A reading's hotspots, ranked, how many files with a finding changed in the 28 days, and how many hold one at all. */
export function hotspotsOf(
  f: Pick<Findings, "functions" | "files">,
  landings: ReadonlyMap<string, number>,
  most = HOTSPOTS,
): { hotspots: MainHotspot[]; changedWithFindings: number; filesWithFindings: number } {
  const files = new Map<string, MainHotspot>();
  const of = (path: string) => files.get(path) ?? files.set(path, { path, functions: 0, ownFigures: 0, landings: landings.get(path) ?? 0 }).get(path)!;
  for (const fn of f.functions) of(fn.path).functions++;
  for (const file of f.files) {
    const h = of(file.path);
    h.ownFigures += file.figures.length;
    h.figures = [...(h.figures ?? []), ...file.figures.map(figureWords)];
  }
  const changed = [...files.values()].filter((h) => h.landings > 0);
  const score = (h: MainHotspot) => (h.functions + h.ownFigures) * h.landings;
  const hotspots = changed.sort((a, b) => score(b) - score(a) || a.path.localeCompare(b.path)).slice(0, most);
  return { hotspots, changedWithFindings: changed.length, filesWithFindings: files.size };
}
