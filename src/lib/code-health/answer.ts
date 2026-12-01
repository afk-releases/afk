import { CODE_HEALTH_LIMITS } from "../code-health-limits";
import { duplicateLine, fileLine, functionLine, unreadLine, type Findings } from "./findings";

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

export function describeRead(repo: string, branch: string | null, reading: Extract<import("./reading").Reading, { findings: unknown }>, opts: { path: string | null; most: number }): string {
  const f = reading.findings;
  const what = branch === null ? `\`${repo}\` at main ${reading.head.slice(0, 7)}, read whole` : `\`${repo}\` branch \`${branch}\` at ${reading.head.slice(0, 7)}, against its merge base with main, ${reading.base?.slice(0, 7)}`;
  const read = `${plural(f.read.files, branch === null ? "file" : "changed file", branch === null ? "files" : "changed files")} and ${plural(f.read.functions, "function", "functions")} read`;
  const found = [f.functions.length ? plural(f.functions.length, "function", "functions") : null, f.files.length ? plural(f.files.length, "file", "files") : null].filter(Boolean);
  const past = found.length ? `${found.join(" and ")} past a Code health limit` : "nothing past a Code health limit";
  const dups = branch === null ? "Duplicated blocks are read only on a change, so none is listed." : f.duplicates.length ? `${plural(f.duplicates.length, "duplicated block", "duplicated blocks")} the branch adds.` : "No duplicated block the branch adds.";
  const unread = f.unread.length ? ` ${plural(f.unread.length, "file", "files")} ${branch === null ? "" : "changed and "}not read, listed last.` : "";
  const head = `${what}: ${read}; ${past}. ${dups}${unread}${opts.path ? ` Lines are of files under \`${opts.path}\` alone.` : ""}`;
  const under = (p: string) => opts.path === null || p.startsWith(opts.path);
  const lines = [
    ...linesByFile(f, opts.path),
    ...f.duplicates.filter((d) => d.blocks.some((b) => under(b.path))).map(duplicateLine),
    ...f.unread.filter((u) => under(u.path)).map((u) => unreadLine(u, f.mode)),
  ];
  const shown = lines.length > opts.most ? [...lines.slice(0, opts.most), `and ${(lines.length - opts.most).toLocaleString("en-GB")} more`] : lines;
  return [head, ...shown].join("\n");
}
