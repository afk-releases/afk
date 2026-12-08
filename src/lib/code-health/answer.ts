import { addWeeks, boardFormat, weekStart } from "../board-calendar";
import { CODE_HEALTH_LIMITS } from "../code-health-limits";
import type { MainHotspot } from "../domain/code-health";
import type { CodeHealthLandedWeek } from "../domain/metrics-code-health";
import { duplicateLine, fileLine, functionLine, unreadLine, type Findings } from "./findings";
import { LANDINGS_DAYS } from "./hotspots";
import { shareWords } from "./share-words";

/**
 * `read_code_health`'s answer (AFK-10364), in the plan's words: a head
 * counting what was read and found, then the finding's lines a file's at a
 * time, capped with `and N more` last.
 */

/** The most lines an answer lists unless the caller names another. */
export const MOST_LINES = 300;

/** Each limit as the answer's reader meets it, the most that passes, from the one decider. */
export function codeLimitsNote(): string {
  return CODE_HEALTH_LIMITS.map((l) => `${l.key === "constructorArguments" ? "a constructor's arguments" : l.name} ${l.limit}${l.newFilesOnly ? " in a new file" : ""}`).join(", ");
}

const plural = (n: number, one: string, many: string) => `${n.toLocaleString("en-GB")} ${n === 1 ? one : many}`;

/** Each file's lines, its own first and then its functions', the files with the most first on a whole read, in the reading's order on a change. */
function linesByFile(f: Findings, under: string | null): string[] {
  const files = new Map<string, string[]>();
  const add = (path: string, line: string) => files.set(path, [...(files.get(path) ?? []), line]);
  for (const file of f.files) add(file.path, fileLine(file));
  for (const fn of f.functions) add(fn.path, functionLine(fn));
  const order = [...files.entries()].filter(([path]) => under === null || path.startsWith(under));
  if (f.mode === "whole") order.sort((a, b) => b[1].length - a[1].length);
  return order.flatMap(([, lines]) => lines);
}

/**
 * How many hotspots a reading of main lists (AFK-10371): twice the five
 * Metrics shows (`HOTSPOTS`), so the codebase pass's Code health look can
 * home splits past the five a person sees there, and few enough that they
 * sit above the reading's first finding line without crowding it.
 */
export const ANSWER_HOTSPOTS = 10;

/** The week the landed line sums: Metrics' last whole week, Monday to Monday in the board's zone, so the look and Metrics read one figure. */
export function lastWeek(now: Date): { from: Date; to: Date } {
  const to = weekStart(now);
  return { from: addWeeks(to, -1), to };
}

/** The landed week as read, or why it couldn't be. */
export type LandedPart = { failed: string } | { week: CodeHealthLandedWeek; target: number | null };

const percent = (x: number) => `${Number((x * 100).toFixed(1))}%`;

function shareSentence(week: CodeHealthLandedWeek, target: number | null): string {
  const explained = week.explained ? ` (${week.explained.toLocaleString("en-GB")} of them explained)` : "";
  const against = target === null ? "and the Quality register has no accepted Code health target" : `against the Quality register's target of ${percent(target)}`;
  return `${plural(week.newOrChanged, "new or changed function", "new or changed functions")}, ${week.missed.toLocaleString("en-GB")} with a Code health smell${explained}: ${shareWords(week.share!, { target, missed: week.missed })} without one, ${against}.`;
}

/**
 * The register row's figure (AFK-10371): the share of new or changed
 * functions landed in the week without a smell, across the product's
 * repos, since a landing's run names no repo of its own.
 */
export function landedLine(product: string, from: Date, part: LandedPart): string {
  const when = `Landed in the week of ${boardFormat(from, "EEE d MMM yyyy")}, across ${product}'s repos`;
  if ("failed" in part) return `${when}: unread, since afk couldn't read its landings' records: ${part.failed}`;
  const { week, target } = part;
  const runs = week.noReading ? ` ${plural(week.noReading, "landing's run", "landings' runs")} kept no reading, and count nowhere.` : "";
  if (week.share === null) return `${when}: no new or changed function landed, so there is no share to read.${runs}`;
  return `${when}: ${shareSentence(week, target)}${runs}`;
}

/** The reading's hotspots as `hotspotsOf` ranks them, or why the landings behind them couldn't be read. */
export type HotspotsPart = { failed: string } | { hotspots: MainHotspot[]; changedWithFindings: number; filesWithFindings: number };

function hotspotLine(h: MainHotspot): string {
  const found = [h.functions ? plural(h.functions, "function past a limit", "functions past a limit") : null, ...(h.figures ?? [])].filter(Boolean).join(", ");
  return `\`${h.path}\`: ${found}; ${plural(h.landings, "landing", "landings")}, scoring ${((h.functions + h.ownFigures) * h.landings).toLocaleString("en-GB")}`;
}

/** The hotspots, ranked by findings times landings, under a line giving the files list's size: the files with a finding that changed in the days counted. */
export function hotspotLines(part: HotspotsPart): string[] {
  if ("failed" in part) return [`Hotspots: unread, since ${part.failed}.`];
  const listed = part.hotspots.length ? `, the first ${part.hotspots.length} listed by findings times landings` : "";
  const head = `Hotspots: ${part.changedWithFindings.toLocaleString("en-GB")} of the ${plural(part.filesWithFindings, "file", "files")} with a finding changed in the ${LANDINGS_DAYS} days before this reading${listed}.`;
  return [head, ...part.hotspots.map(hotspotLine)];
}

type Read = Extract<import("./reading").Reading, { findings: unknown }>;

/** What the head says was read: the repo at main whole, or a branch against its merge base, and the files and functions read. */
function whatWasRead(repo: string, branch: string | null, reading: Read): string {
  const f = reading.findings;
  const what = branch === null ? `\`${repo}\` at main ${reading.head.slice(0, 7)}, read whole` : `\`${repo}\` branch \`${branch}\` at ${reading.head.slice(0, 7)}, against its merge base with main, ${reading.base?.slice(0, 7)}`;
  const files = branch === null ? plural(f.read.files, "file", "files") : plural(f.read.files, "changed file", "changed files");
  return `${what}: ${files} and ${plural(f.read.functions, "function", "functions")} read`;
}

/** What the head says was found past a limit, and of the duplicated blocks. */
function whatWasFound(f: Findings, branch: string | null): string {
  const found = [f.functions.length ? plural(f.functions.length, "function", "functions") : null, f.files.length ? plural(f.files.length, "file", "files") : null].filter(Boolean);
  const past = found.length ? `${found.join(" and ")} past a Code health limit` : "nothing past a Code health limit";
  if (branch === null) return `${past}. Duplicated blocks are read only on a change, so none is listed.`;
  return `${past}. ${f.duplicates.length ? `${plural(f.duplicates.length, "duplicated block", "duplicated blocks")} the branch adds.` : "No duplicated block the branch adds."}`;
}

/** The files not read, as the head counts them, and the path the lines are narrowed to. */
function whatIsLeft(f: Findings, at: { branch: string | null; path: string | null }): string {
  const { path } = at;
  const unread = f.unread.length ? ` ${plural(f.unread.length, "file", "files")} ${at.branch === null ? "" : "changed and "}not read, listed last.` : "";
  return `${unread}${path ? ` Lines are of files under \`${path}\` alone.` : ""}`;
}

/** The finding lines under `path`, capped at `most` with `and N more` last. */
function shownLines(f: Findings, opts: { path: string | null; most: number }): string[] {
  const under = (p: string) => opts.path === null || p.startsWith(opts.path);
  const lines = [
    ...linesByFile(f, opts.path),
    ...f.duplicates.filter((d) => d.blocks.some((b) => under(b.path))).map(duplicateLine),
    ...f.unread.filter((u) => under(u.path)).map((u) => unreadLine(u, f.mode)),
  ];
  return lines.length > opts.most ? [...lines.slice(0, opts.most), `and ${(lines.length - opts.most).toLocaleString("en-GB")} more`] : lines;
}

/** The answer: its head, the parts a reading of main adds after it (`parts`), then the finding lines. */
export function describeRead(repo: string, branch: string | null, reading: Read, opts: { path: string | null; most: number; parts?: string[] }): string {
  const f = reading.findings;
  const head = `${whatWasRead(repo, branch, reading)}; ${whatWasFound(f, branch)}${whatIsLeft(f, { branch, path: opts.path })}`;
  return [head, ...(opts.parts ?? []), ...shownLines(f, opts)].join("\n");
}
