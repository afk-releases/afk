/**
 * The names a landing's diff adds or removes (AFK-10938, `read_sweep`):
 * top-level or exported declarations and keys on one side of the diff
 * alone, which are what a document's sentence goes untrue about. A
 * function's locals, which no document names, are never read.
 */

/** The shortest name of a diff's that a sentence is matched on: shorter ones (`run`, `read`) are words as often as names. */
export const NAME_MIN = 5;

/** A diff's names on each side. */
export interface DiffNames {
  added: Set<string>;
  removed: Set<string>;
}

/** Each kind of file's declarations, by its path: each pattern global, its first group that matched the name. */
const READERS: { kind: RegExp; decl: RegExp }[] = [
  { kind: /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/, decl: /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|const|let|var|class|interface|type|enum|namespace)\s+([A-Za-z_$][\w$]*)/g },
  { kind: /\.sql$/, decl: /\b(?:CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX|VIEW|FUNCTION|TRIGGER|SEQUENCE)(?:\s+IF\s+NOT\s+EXISTS)?|ADD\s+COLUMN(?:\s+IF\s+NOT\s+EXISTS)?|DROP\s+(?:TABLE|COLUMN|INDEX)(?:\s+IF\s+EXISTS)?|RENAME\s+(?:COLUMN\s+\w+\s+)?TO)\s+([A-Za-z_]\w*)/gi },
  // A key at the top level or the one below it, as a chart's values name `gateway.memoryLimit`.
  { kind: /\.ya?ml$/, decl: /^(?: {2})?([A-Za-z_][\w-]*):(?:\s|$)/g },
  { kind: /\.tf$/, decl: /^(?:resource|data)\s+"[^"]+"\s+"([^"]+)"|^(?:variable|output|module)\s+"([^"]+)"/g },
  { kind: /\.sh$/, decl: /^(?:function\s+)?([A-Za-z_]\w*)\s*\(\)\s*\{|^(?:export\s+)?([A-Z_][A-Z0-9_]*)=/g },
  { kind: /\.py$/, decl: /^(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)|^([A-Z_][A-Z0-9_]*)\s*=/g },
];

/** The pathspecs a landing's diff is read over: the files whose declarations `declared` reads. */
export const DIFF_PATHSPECS = ["*.ts", "*.tsx", "*.mts", "*.cts", "*.js", "*.jsx", "*.mjs", "*.cjs", "*.sql", "*.yaml", "*.yml", "*.tf", "*.sh", "*.py"];

const nameOf = (m: RegExpMatchArray) => m.slice(1).find(Boolean) ?? "";

/** The names one line declares, read by its file's kind. */
export function declared(path: string, line: string): string[] {
  const reader = READERS.find((r) => r.kind.test(path));
  return reader ? [...line.matchAll(reader.decl)].map(nameOf).filter(Boolean) : [];
}

const HEADER_PATH = /^(?:\+\+\+|---) (?:[ab]\/)?(.*)$/;

/** The path a file header names, or `path` where it names none: a deleted file's `+++` is /dev/null, so its lines are read by the path it had. */
function headerPath(line: string, path: string): string {
  const m = HEADER_PATH.exec(line);
  return m && m[1] !== "/dev/null" ? m[1] : path;
}

/**
 * A unified diff's declared names on its added and removed lines. A file's
 * header runs from its `diff --git` line to its first hunk, so a removed
 * SQL comment (`--- …` once its `-` is added) is never read as one.
 */
export function diffNames(diff: string): DiffNames {
  const names: DiffNames = { added: new Set(), removed: new Set() };
  const sides: Record<string, Set<string>> = { "+": names.added, "-": names.removed };
  let path = "";
  let header = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) header = true;
    else if (line.startsWith("@@")) header = false;
    else if (header) path = headerPath(line, path);
    else for (const n of declared(path, line.slice(1))) sides[line[0]]?.add(n);
  }
  return names;
}

const only = (a: Set<string>, b: Set<string>) => [...a].filter((n) => !b.has(n));

/** The names on one side alone, at least `NAME_MIN` long, sorted: added, removed or renamed, never a line merely edited. */
export function oneSided({ added, removed }: DiffNames): string[] {
  return [...new Set([...only(added, removed), ...only(removed, added)])].filter((n) => n.length >= NAME_MIN).sort();
}
