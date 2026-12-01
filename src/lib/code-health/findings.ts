import { codeHealthLimit, LARGE_ASSERTION_BLOCK, limitIn, type SmellKey } from "../code-health-limits";
import { letGo, type FileRow, type FunctionRow, type Report } from "./report";

/**
 * What a code-health reading finds (AFK-10364): the report's figures held
 * to the limits `code-health-limits.ts` decides, and the words the plan's
 * table gives each finding. On a change, a figure is a finding where it is
 * past its limit and the function or file is new, or was lower at the base;
 * on a repo read whole, wherever it is past its limit.
 */

/** A hunk of a file's diff from base to head, as `git diff -U0` heads it: where it starts and how many lines it spans on each side. */
export interface Hunk {
  base: number;
  baseLines: number;
  head: number;
  headLines: number;
}

/** A changed file as the reading reads it: its path at the head, and at the base where it had one (renamed or not), with the hunks between them. */
export interface ChangedFile {
  path: string;
  was: string | null;
  hunks?: Hunk[];
}

/**
 * Where a head line was at the base: its line there where the change left
 * it alone, or the hunk it falls in where the change wrote it.
 */
export function baseLineOf(hunks: readonly Hunk[], line: number): { line: number } | { hunk: Hunk } {
  let shift = 0;
  for (const h of hunks) {
    if (h.headLines > 0 && line >= h.head && line < h.head + h.headLines) return { hunk: h };
    if ((h.headLines > 0 ? h.head + h.headLines : h.head + 1) > line) break;
    shift += h.headLines - h.baseLines;
  }
  return { line: line - shift };
}

export interface Figure {
  key: SmellKey;
  before: number | null;
  after: number;
  limit: number;
}

export interface FunctionFinding {
  path: string;
  line: number;
  name: string;
  isNew: boolean;
  figures: Figure[];
}

export interface FileFinding {
  path: string;
  isNew: boolean;
  figures: Figure[];
}

export interface DuplicateFinding {
  blocks: { path: string; line: number; endLine: number }[];
  lines: number;
}

export interface Findings {
  /** A change, read at its base and head, or a repo read whole at one commit. */
  mode: "change" | "whole";
  functions: FunctionFinding[];
  files: FileFinding[];
  duplicates: DuplicateFinding[];
  /**
   * Files read at the head, and the functions in them; on a change, the
   * functions among them new or changed (AFK-11276), and those of them
   * already past a limit that the change left no worse, with no finding.
   */
  read: { files: number; functions: number; newOrChanged: number; alreadyPast: number };
  /** Paths at the head the reading doesn't measure, by language or because they couldn't be read. */
  unread: { path: string; why: string | null }[];
}

/** lizard's reader names, as the limits' languages name them (CodeScene's). */
const LANGUAGES: Record<string, string> = {
  cpp: "C++",
  java: "Java",
  csharp: "C#",
  javascript: "JavaScript",
  python: "Python",
  objectivec: "Objective-C",
  ruby: "Ruby",
  php: "PHP",
  swift: "Swift",
  scala: "Scala",
  go: "Go",
  rust: "Rust",
  typescript: "TypeScript",
  tsx: "TypeScript",
  vue: "JavaScript",
  kotlin: "Kotlin",
  erlang: "Erlang",
  perl: "Perl",
  dart: "Dart",
};

export const limitLanguage = (lizard: string): string | null => LANGUAGES[lizard] ?? null;

const ANONYMOUS = "(anonymous)";

const FUNCTION_SMELLS: { key: SmellKey; of: (f: FunctionRow) => number | null }[] = [
  { key: "complexity", of: (f) => f.complexity },
  { key: "cognitiveComplexity", of: (f) => f.cognitive },
  { key: "lines", of: (f) => f.lines },
  { key: "arguments", of: (f) => (f.isConstructor ? null : f.arguments) },
  { key: "constructorArguments", of: (f) => (f.isConstructor ? f.arguments : null) },
  { key: "nesting", of: (f) => f.nesting },
  { key: "bumps", of: (f) => f.bumps },
  { key: "conditionOperators", of: (f) => f.conditionOperators },
  { key: "returns", of: (f) => f.returns },
];

/** A test file's large assertion blocks: its runs of asserts at least {@link LARGE_ASSERTION_BLOCK} long. */
export function assertionBlocks(file: FileRow): number {
  const language = limitLanguage(file.language);
  const large = (language && LARGE_ASSERTION_BLOCK.byLanguage[language]) || LARGE_ASSERTION_BLOCK.asserts;
  return file.assertionRuns.filter((run) => run >= large).length;
}

const FILE_SMELLS: { key: SmellKey; of: (f: FileRow) => number }[] = [
  { key: "averageComplexity", of: (f) => Math.round(f.averageComplexity * 10) / 10 },
  { key: "assertionBlocks", of: assertionBlocks },
  { key: "fileLines", of: (f) => f.lines },
  { key: "fileComplexity", of: (f) => f.cognitive },
];

/** The figures past their limits, on a change those no lower at the base, in a language whose limits `language` names. */
function figuresOf<T>(smells: { key: SmellKey; of: (row: T) => number | null }[], after: T, before: T | null, language: string | null, isNew: boolean, mode: Findings["mode"]): Figure[] {
  const out: Figure[] = [];
  for (const smell of smells) {
    const limit = codeHealthLimit(smell.key);
    if (limit.newFilesOnly && (mode === "whole" || !isNew)) continue;
    const value = smell.of(after);
    if (value === null) continue;
    const most = limitIn(limit, language);
    if (value <= most) continue;
    const was = before === null ? null : smell.of(before);
    if (mode === "change" && was !== null && value <= was) continue;
    out.push({ key: smell.key, before: mode === "change" ? was : null, after: value, limit: most });
  }
  return out;
}

/** Whether a function has a figure past its limit that the change left no worse: old code rule 7.2 holds to no worse, and no miss. */
function alreadyPast(after: FunctionRow, before: FunctionRow, language: string | null): boolean {
  return FUNCTION_SMELLS.some(({ key, of }) => {
    const value = of(after);
    const was = of(before);
    return value !== null && was !== null && value > limitIn(codeHealthLimit(key), language) && value <= was;
  });
}

/** Whether a hunk touches a head function: one it writes a line of, or deletes lines inside, below its first line and above its last (a deleting hunk's head is the line before what it took). Every line of a file the change adds, or whose hunks the reading wasn't given, counts as written. */
function written(f: FunctionRow, hunks: readonly Hunk[] | null | undefined): boolean {
  return !hunks || hunks.some((h) => (h.headLines > 0 ? h.head <= f.endLine && f.line < h.head + h.headLines : f.line <= h.head && h.head < f.endLine));
}

/** Whether a function holds exactly its pair's lines, by their digests: moved or renamed, and no line of it new. */
function sameLines(f: FunctionRow, b: FunctionRow): boolean {
  return f.digests.length > 0 && f.digests.length === b.digests.length && overlap(counts(f.digests), counts(b.digests)) === f.digests.length;
}

/**
 * Whether a change's function counts as new or changed (AFK-11276, the
 * tech lead's definition in AFK-11262): new where it has no pair; changed
 * where it has a finding, or a hunk writes a line of it and its lines
 * aren't exactly its pair's, since a move rewrites every line it moves.
 */
function newOrChanged({ f, match, hunks, found }: Judged): boolean {
  return match === null || found || (written(f, hunks) && !sameLines(f, match));
}

/** A head function as the reading judged it: the reading's mode, its pair, its file's hunks (none where the change adds the file), whether it has a finding, and the language its limits are read in. */
interface Judged {
  mode: Findings["mode"];
  f: FunctionRow;
  match: FunctionRow | null;
  hunks: readonly Hunk[] | null | undefined;
  found: boolean;
  language: string | null;
}

/** Count a change's function where it is new or changed, and among those where it is already past a limit and no worse; a repo read whole counts none. */
function tally(read: Findings["read"], judged: Judged): void {
  if (judged.mode === "whole" || !newOrChanged(judged)) return;
  read.newOrChanged++;
  if (judged.found || judged.match === null) return;
  if (alreadyPast(judged.f, judged.match, judged.language)) read.alreadyPast++;
}

/**
 * Pair a file's head functions with its base functions (AFK-10364): first
 * where the diff left a function's first line alone, by that line; then a
 * function whose first line the change wrote, with the one function of its
 * name the base had inside that hunk; then a named function with the nth of
 * its name. An anonymous function pairs only by its place, so one a change
 * adds above another never takes its figures. Returns those left unpaired.
 */
function pair(head: FunctionRow[], base: FunctionRow[], hunks: readonly Hunk[] | null, paired: Map<FunctionRow, FunctionRow>, taken: Set<FunctionRow>): FunctionRow[] {
  const take = (f: FunctionRow, b: FunctionRow) => {
    paired.set(f, b);
    taken.add(b);
  };
  const free = (f: FunctionRow) => base.filter((b) => !taken.has(b) && b.name === f.name);
  if (hunks) {
    const placed = head.map((f) => [f, baseLineOf(hunks, f.line)] as const);
    for (const [f, at] of placed) {
      const b = "line" in at ? free(f).find((b) => b.line === at.line) : undefined;
      if (b) take(f, b);
    }
    for (const [f, at] of placed) {
      if (paired.has(f) || !("hunk" in at)) continue;
      const inside = free(f).filter((b) => b.line >= at.hunk.base && b.line < at.hunk.base + at.hunk.baseLines);
      if (inside.length === 1) take(f, inside[0]);
    }
  }
  for (const f of head) {
    if (paired.has(f) || f.name === ANONYMOUS) continue;
    const b = free(f)[0];
    if (b) take(f, b);
  }
  return head.filter((f) => !paired.has(f));
}

/** Group rows by path, keeping each path's rows in the report's order. */
function byPath<T extends { path: string }>(rows: T[]): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const r of rows) {
    const at = out.get(r.path);
    if (at) at.push(r);
    else out.set(r.path, [r]);
  }
  return out;
}

function byName(rows: FunctionRow[]): Map<string, FunctionRow[]> {
  const out = new Map<string, FunctionRow[]>();
  for (const r of rows) {
    const at = out.get(r.name);
    if (at) at.push(r);
    else out.set(r.name, [r]);
  }
  return out;
}

/** The least share of a function's own lines a base function must hold to be where its body came from (AFK-10594, settled with AFK-10351). */
export const MOVED_SHARE = 2 / 3;

/**
 * How many functions the hub indexes or looks up by their lines before it
 * lets its thread go (Verification standard 2.20), as {@link JUDGE_FILES}
 * does for files. Measured in a Do pod (x86) on 20,000 to 50,000 unpaired
 * functions a side, of 20 to 80 lines each, a quarter of them common
 * (AFK-10594): the longest hold was 43 to 105 ms, against 316 ms with no
 * slice, and the stall line's 500 ms.
 */
export const MOVED_ROWS = 2_000;

/**
 * How many base functions may hold a line before it no longer says where a
 * body came from, as `return null;` doesn't: such a line still counts
 * towards a share, but finds no partner by itself, so a lookup never walks
 * every base function. A lookup walks up to this many holders for each of
 * a function's lines, so the hold grows with it. Measured in a Do pod
 * (x86) on 20,000 unpaired functions a side of 20 lines, each line held by
 * as many functions as the cap allows: the longest hold was 42 ms at 32,
 * 88 ms at 128 and 237 ms at 512, against the stall line's 500 ms. The
 * replay over afk's last 50 landings pairs the same functions at 8, 32,
 * 128 and 512 (AFK-10594), so 32 keeps that worst case under a tenth of
 * the line and changes no pairing seen there.
 */
export const COMMON_LINE = 32;

/** How many of each digest a function's own lines hold. */
function counts(digests: readonly string[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const d of digests) out.set(d, (out.get(d) ?? 0) + 1);
  return out;
}

/** How many of the lines counted in `mine` `theirs` holds too. */
function overlap(mine: Map<string, number>, theirs: Map<string, number>): number {
  let n = 0;
  for (const [d, m] of mine) n += Math.min(m, theirs.get(d) ?? 0);
  return n;
}

interface LineIndex {
  /** The base functions holding each digest. */
  holders: Map<string, FunctionRow[]>;
  /** Each base function's lines, counted. */
  lines: Map<FunctionRow, Map<string, number>>;
}

/** Each base function holding a line of `f`'s no more than {@link COMMON_LINE} hold, and how many of `f`'s lines it holds. */
function shared(f: FunctionRow, index: LineIndex): Map<FunctionRow, number> {
  const mine = counts(f.digests);
  const out = new Map<FunctionRow, number>();
  for (const d of mine.keys()) {
    const holders = index.holders.get(d) ?? [];
    if (holders.length > COMMON_LINE) continue;
    for (const b of holders) if (!out.has(b)) out.set(b, overlap(mine, index.lines.get(b)!));
  }
  return out;
}

/** The base function holding at least {@link MOVED_SHARE} of `f`'s own lines, the most of them, then nearest its size; or null. */
function closest(f: FunctionRow, hits: Map<FunctionRow, number>): FunctionRow | null {
  const least = f.digests.length * MOVED_SHARE;
  // A line held outweighs any difference in size, which never reaches a million lines.
  const score = (b: FunctionRow, held: number) => held * 1e6 - Math.abs(b.digests.length - f.digests.length);
  let best: FunctionRow | null = null;
  let most = -Infinity;
  for (const [b, held] of hits) {
    if (held < least || score(b, held) <= most) continue;
    best = b;
    most = score(b, held);
  }
  return best;
}

/** Every base function's lines, counted and indexed by digest. */
async function indexOf(base: FunctionRow[]): Promise<LineIndex> {
  const index: LineIndex = { holders: new Map(), lines: new Map() };
  for (const [i, b] of base.entries()) {
    if (i > 0 && i % MOVED_ROWS === 0) await letGo();
    const lines = counts(b.digests);
    index.lines.set(b, lines);
    for (const d of lines.keys()) {
      const holders = index.holders.get(d);
      if (holders) holders.push(b);
      else index.holders.set(d, [b]);
    }
  }
  return index;
}

/**
 * Pair each function a change left unpaired with where it came from
 * (AFK-10594): the base function, in any file the change read and paired
 * or not, holding at least {@link MOVED_SHARE} of its own lines, by their
 * digests. So a renamed function, or a body split out of another, reads
 * against what it was, and one base function may be where several came
 * from, as a split makes several. A function with no such partner stays
 * new.
 */
async function pairMoved(unpaired: FunctionRow[], base: FunctionRow[], paired: Map<FunctionRow, FunctionRow>): Promise<void> {
  if (!unpaired.length) return;
  const index = await indexOf(base);
  for (const [i, f] of unpaired.entries()) {
    if (i > 0 && i % MOVED_ROWS === 0) await letGo();
    const from = closest(f, shared(f, index));
    if (from) paired.set(f, from);
  }
}

/**
 * How many files' functions the hub judges before it lets its thread go
 * (Verification standard 2.20): 200 of afk's 4,641 files, about 4,500 of its
 * 104,865 functions, a slice whose hold sat within the 55 to 90 ms longest
 * hold measured on afk's whole-repo report (`READ_CHARS`), against the
 * stall line's 500 ms.
 */
export const JUDGE_FILES = 200;

/**
 * Hold a report to the limits. `changed` names each file the reading read
 * at the head and where it was at the base; on a whole-repo reading (`mode`
 * whole) every head file is read alone.
 */
export async function findingsOf(report: Report, mode: Findings["mode"], changed: ChangedFile[] = []): Promise<Findings> {
  const head = { files: byPath(report.files.filter((f) => f.side === "head")), functions: byPath(report.functions.filter((f) => f.side === "head")) };
  const base = { files: byPath(report.files.filter((f) => f.side === "base")), functions: byPath(report.functions.filter((f) => f.side === "base")) };
  const was = new Map(changed.map((c) => [c.path, c.was]));
  const hunks = new Map(changed.map((c) => [c.path, c.hunks ?? null]));
  const paired = new Map<FunctionRow, FunctionRow>();
  const taken = new Set<FunctionRow>();
  const unpaired: FunctionRow[] = [];
  let judged = 0;
  for (const [path, functions] of head.functions) {
    if (++judged % JUDGE_FILES === 0) await letGo();
    const at = was.get(path) ?? null;
    unpaired.push(...pair(functions, at === null ? [] : (base.functions.get(at) ?? []), at === null ? null : (hunks.get(path) ?? null), paired, taken));
  }
  // A function moved between the changed files keeps its name: paired where exactly one unpaired base function has it.
  const loose = byName([...base.functions.values()].flat().filter((f) => !taken.has(f) && f.name !== ANONYMOUS));
  for (const f of unpaired) {
    const same = f.name === ANONYMOUS ? undefined : loose.get(f.name);
    if (same?.length === 1) paired.set(f, same[0]);
  }
  await pairMoved(unpaired.filter((f) => !paired.has(f)), [...base.functions.values()].flat(), paired);
  const out: Findings = { mode, functions: [], files: [], duplicates: [], read: { files: head.files.size, functions: 0, newOrChanged: 0, alreadyPast: 0 }, unread: [] };
  for (const [path, files] of head.files) {
    if (++judged % JUDGE_FILES === 0) await letGo();
    const file = files[0];
    const language = limitLanguage(file.language);
    const at = was.get(path) ?? null;
    const isNew = mode === "change" && at === null;
    const before = at === null ? null : (base.files.get(at)?.[0] ?? null);
    const fileFigures = figuresOf(FILE_SMELLS, file, before, language, isNew, mode);
    if (fileFigures.length) out.files.push({ path, isNew, figures: fileFigures });
    for (const f of head.functions.get(path) ?? []) {
      out.read.functions++;
      const match = paired.get(f) ?? null;
      const figures = figuresOf(FUNCTION_SMELLS, f, match, language, mode === "change" && match === null, mode);
      if (figures.length) out.functions.push({ path, line: f.line, name: f.name, isNew: mode === "change" && match === null, figures });
      tally(out.read, { mode, f, match, hunks: hunks.get(path), found: figures.length > 0, language });
    }
  }
  out.duplicates = addedDuplicates(report);
  out.unread = [
    ...report.unread.filter((u) => u.side === "head").map((u) => ({ path: u.path, why: null })),
    ...report.errors.filter((e) => e.side === "head").map((e) => ({ path: e.path, why: e.why })),
  ];
  return out;
}

/**
 * The duplicated blocks the change adds: each group at the head with a
 * block whose lines (by their digest) the base's groups held fewer copies
 * of, so a new group, or a copy added to one, is the change's, and a group
 * the base already had isn't, however its lines moved. A block that
 * overlaps another of its group in the same file, as a repeated table's
 * rows do, isn't a copy of it, and only blocks longer than the limit count.
 */
function addedDuplicates(report: Report): DuplicateFinding[] {
  const most = codeHealthLimit("duplicatedLines").limit;
  const groups = (side: "base" | "head") => {
    const out = new Map<number, Report["duplicates"]>();
    for (const d of report.duplicates.filter((d) => d.side === side)) {
      const blocks = out.get(d.group) ?? [];
      const overlaps = blocks.some((b) => b.path === d.path && b.line <= d.endLine && d.line <= b.endLine);
      if (!overlaps) out.set(d.group, [...blocks, d]);
    }
    return [...out.values()].filter((blocks) => blocks.length > 1 && blocks.every((b) => b.endLine - b.line + 1 > most));
  };
  const copies = (groups: Report["duplicates"][]) => {
    const n = new Map<string, number>();
    for (const b of groups.flat()) n.set(b.digest, (n.get(b.digest) ?? 0) + 1);
    return n;
  };
  const head = groups("head");
  const had = copies(groups("base"));
  const has = copies(head);
  return head
    .filter((blocks) => blocks.some((b) => has.get(b.digest)! > (had.get(b.digest) ?? 0)))
    .map((blocks) => ({ blocks: blocks.map(({ path, line, endLine }) => ({ path, line, endLine })), lines: blocks[0].endLine - blocks[0].line + 1 }));
}

/* ---------- the words (the plan's table, AFK-10353) ---------- */

/** Smells that read as a count of things ("96 lines"); the rest read as a measure ("complexity 14"). */
const COUNTED = new Set<SmellKey>(["lines", "arguments", "constructorArguments", "bumps", "conditionOperators", "returns", "assertionBlocks", "fileLines", "duplicatedLines"]);

const number = (key: SmellKey, n: number) => (codeHealthLimit(key).step < 1 ? n.toFixed(1) : n.toLocaleString("en-GB"));

/** One figure in the table's words: `complexity 107 → 109 (limit 8)`, `96 lines (limit 69)`. */
export function figureWords(f: Figure): string {
  const name = codeHealthLimit(f.key).name;
  const value = f.before === null ? number(f.key, f.after) : `${number(f.key, f.before)} → ${number(f.key, f.after)}`;
  return `${COUNTED.has(f.key) ? `${value} ${name}` : `${name} ${value}`} (limit ${number(f.key, f.limit)})`;
}

const named = (name: string) => (name === ANONYMOUS ? "an anonymous function" : `\`${name}\``);

export function functionLine(f: FunctionFinding): string {
  return `\`${f.path}:${f.line}\` ${named(f.name)}: ${[...(f.isNew ? ["new"] : []), ...f.figures.map(figureWords)].join(", ")}`;
}

export function fileLine(f: FileFinding): string {
  return `\`${f.path}\`: ${[...(f.isNew ? ["new"] : []), ...f.figures.map(figureWords)].join(", ")}`;
}

export function duplicateLine(d: DuplicateFinding): string {
  const at = d.blocks.map((b) => `\`${b.path}:${b.line}-${b.endLine}\``);
  const rest = at.slice(1);
  const others = rest.length < 2 ? rest.join("") : `${rest.slice(0, -1).join(", ")} and ${rest[rest.length - 1]}`;
  return `${at[0]} repeats ${others}, ${d.lines.toLocaleString("en-GB")} lines`;
}

export function unreadLine(u: Findings["unread"][number], mode: Findings["mode"]): string {
  return `\`${u.path}\`: ${mode === "change" ? "changed, and " : ""}not read (${u.why ?? "the reading doesn't measure this language"})`;
}

/** The first words a clean reading starts with, which a reader counts it clean by. */
export const NOTHING_FOUND = "nothing found: no function taken past a Code health limit";

const plural = (n: number, one: string, many: string) => `${n.toLocaleString("en-GB")} ${n === 1 ? one : many}`;

/** Each line of the findings, a file's at a time in the order the report read them: its file line, its functions, then the duplicated blocks and the files not read. */
export function findingLines(f: Findings): string[] {
  const paths = [...new Set([...f.files.map((x) => x.path), ...f.functions.map((x) => x.path)])];
  const lines: string[] = [];
  for (const path of paths) {
    for (const file of f.files.filter((x) => x.path === path)) lines.push(fileLine(file));
    for (const fn of f.functions.filter((x) => x.path === path)) lines.push(functionLine(fn));
  }
  return [...lines, ...f.duplicates.map(duplicateLine), ...f.unread.map((u) => unreadLine(u, f.mode))];
}

/**
 * The finding's head: how many functions and files are past a limit and
 * how many duplicated blocks the change adds, each only where it isn't
 * nought, or {@link NOTHING_FOUND} where the reading read every file and
 * found nothing. A change with files it couldn't read never reads clean.
 */
export function findingHead(f: Findings): string {
  const past = [f.functions.length ? plural(f.functions.length, "function", "functions") : null, f.files.length ? plural(f.files.length, "file", "files") : null].filter(Boolean).join(" and ");
  const parts = [past ? `${past} past a Code health limit` : null, f.duplicates.length ? plural(f.duplicates.length, "duplicated block", "duplicated blocks") : null].filter(Boolean);
  const unread = f.unread.length ? plural(f.unread.length, "file", "files") : null;
  if (!parts.length) return unread ? `no function taken past a Code health limit in the files read, and ${unread} not read:` : NOTHING_FOUND;
  return `${parts.join(", and ")}${unread ? `, with ${unread} not read` : ""}, for the reviewers to weigh:`;
}

/** The finding whole, its lines capped at `most` with `and N more` last, so the head survives any cut after it. */
export function describeFindings(f: Findings, most: number): string {
  const lines = findingLines(f);
  const shown = lines.length > most ? [...lines.slice(0, most), `and ${(lines.length - most).toLocaleString("en-GB")} more`] : lines;
  return [findingHead(f), ...shown].join("\n");
}
