/**
 * The doc anchors check (AFK-9568): whether a branch left a doc comment
 * above a declaration it doesn't describe, the fault ten Verify rounds sent
 * back under rule 2.11 in the week to 23 Nov 2026.
 *
 *   npx tsx scripts/doc-anchors.mts [--base origin/main] [--head HEAD] [--repo .] [--json]
 *
 * It reads each file the diff from where `--head` leaves `--base` (their
 * merge base) to `--head` changes, renames followed, a renamed file read
 * against its path at the base, and parses both sides with TypeScript's
 * parser. Every node TypeScript attaches a `/** … *\/` block to is a
 * declaration here, members of classes, interfaces, type literals and
 * object literals included, keyed by its path of names (`RoleWakes.tell`).
 * Blocks are matched across the two sides by their text, two with the same
 * text in one file in order. It lists:
 * - **moved**: a block that sat above one declaration at the base and sits
 *   above another at the head, where the first still exists at the head (a
 *   declaration put between them), or where it is gone and the one now
 *   under the block existed at the base (a delete that leaves its comment on
 *   the next). Where the one now under it is new at the head, it is a
 *   rename, and not listed.
 * - **stacked**: a declaration two blocks sit directly above at the head,
 *   where the same declaration at the base had one or none: one stacked at
 *   the base is main's, however the branch rewords its blocks. In a file the
 *   branch adds, its first doc block, below its imports or above them,
 *   stacked on a declaration's own is the module's comment; in any file, so
 *   is a block a blank line parts from what follows it. Neither counts for
 *   either list.
 *
 * Each by file and line at the head. It exits 1 where it lists one, 2 on
 * bad arguments, and 0 otherwise. It reads git alone, so it needs no
 * checkout of either commit. It is a script a session runs, never a check in
 * `.afk/checks.yaml`, since a check gets a tree with no history, as
 * `scripts/move-check.mts` is, whose git it reads through.
 */
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import ts from "typescript";
import { git, show } from "./move-check.mts";

/** The files whose comments it reads, by extension. */
const READ = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

/** A doc block and the declaration it sits above, as one side of a file holds them. */
export interface Anchor {
  /** The block's text, as written. */
  text: string;
  /** Its first line, 1-based. */
  line: number;
  /** The declaration's path of names. */
  key: string;
  /** The declaration's first line past its comments. */
  declLine: number;
  /** Whether it is the file's first comment, stacked on a declaration's own: the module's. */
  module: boolean;
}

/** A side of a file read: its blocks in order, each declaration's key, and the pairs of blocks stacked on one declaration. */
export interface Read {
  anchors: Anchor[];
  keys: Set<string>;
  stacks: { key: string; upper: Anchor; lower: Anchor }[];
}

export interface Finding {
  kind: "moved" | "stacked";
  file: string;
  line: number;
  says: string;
}

export interface DocAnchors {
  mergeBase: string;
  head: string;
  files: string[];
  findings: Finding[];
  ok: boolean;
}

function scriptKind(file: string): ts.ScriptKind {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (file.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (/\.(js|mjs|cjs)$/.test(file)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/** A node's own name, where it has one TypeScript can say. */
function nameOf(node: ts.Node, source: ts.SourceFile): string | null {
  if (ts.isVariableStatement(node)) return node.declarationList.declarations.map((d) => d.name.getText(source)).join(",");
  const named = (node as { name?: ts.Node }).name;
  if (named) return named.getText(source);
  if (ts.isConstructorDeclaration(node)) return "constructor";
  return null;
}

/** An unnamed node's key: its kind and its first line, trimmed. */
function unnamedKey(node: ts.Node, source: ts.SourceFile): string {
  const first = source.text.slice(node.getStart(source), node.end).split("\n")[0].trim();
  return `${ts.SyntaxKind[node.kind]}(${first})`;
}

/**
 * Every doc block in `text` with the declaration under it, keyed by its path
 * of names. `added`: the branch adds the file, so its first doc block stacked
 * on a declaration's own is the module's.
 */
export function readAnchors(text: string, file: string, added = false): Read {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind(file));
  const anchors: Anchor[] = [];
  const keys = new Set<string>();
  const stacks: Read["stacks"] = [];
  const lineOf = (pos: number) => source.getLineAndCharacterOfPosition(pos).line + 1;
  // The file's first doc block, below its imports or above them: a module's comment where another sits under it.
  let fileFirst = Infinity;
  const first = (node: ts.Node) => {
    for (const d of (node as { jsDoc?: ts.JSDoc[] }).jsDoc ?? []) fileFirst = Math.min(fileFirst, d.getStart(source));
    ts.forEachChild(node, first);
  };
  ts.forEachChild(source, first);
  const visit = (node: ts.Node, trail: string[]) => {
    const own = nameOf(node, source);
    // A block a blank line parts from what follows it is loose, as a module's comment is, and describes no declaration.
    const start = node.getStart(source);
    const docs = ((node as { jsDoc?: ts.JSDoc[] }).jsDoc ?? []).filter((d, i, all) => !/\n[ \t]*\n/.test(text.slice(d.end, i + 1 < all.length ? all[i + 1].getStart(source) : start)));
    let path = trail;
    if (docs.length || own) {
      const key = [...trail, own ?? unnamedKey(node, source)].join(".");
      keys.add(key);
      path = [...trail, own ?? unnamedKey(node, source)];
      const declLine = lineOf(start);
      const mine = docs.map((d) => ({
        text: text.slice(d.getStart(source), d.end),
        line: lineOf(d.getStart(source)),
        key,
        declLine,
        module: added && docs.length > 1 && d === docs[0] && d.getStart(source) === fileFirst,
      }));
      anchors.push(...mine);
      const counted = mine.filter((a) => !a.module);
      for (let i = 0; i + 1 < counted.length; i++) stacks.push({ key, upper: counted[i], lower: counted[i + 1] });
    }
    ts.forEachChild(node, (child) => visit(child, path));
  };
  ts.forEachChild(source, (child) => visit(child, []));
  anchors.sort((a, b) => a.line - b.line);
  return { anchors, keys, stacks };
}

/** The blocks of one side by their text, each text's in order. */
function byText(read: Read): Map<string, Anchor[]> {
  const out = new Map<string, Anchor[]>();
  for (const a of read.anchors) {
    if (a.module) continue;
    const list = out.get(a.text) ?? [];
    list.push(a);
    out.set(a.text, list);
  }
  return out;
}

/** The first line of a block, cut, as a finding quotes it. */
function quoteOf(text: string): string {
  const first = text.replace(/^\/\*\*\s*/, "").split("\n").map((l) => l.replace(/^\s*\*\s?/, "").trim()).find(Boolean) ?? "";
  return first.length > 60 ? `${first.slice(0, 57)}...` : first;
}

/** What one file's change did to its doc blocks: `base` null where the branch adds the file. */
export function anchorFindings(base: string | null, head: string, file: string, baseFile = file): Finding[] {
  const at = readAnchors(head, file, base === null);
  const was = base === null ? null : readAnchors(base, baseFile);
  const findings: Finding[] = [];
  if (was) {
    const before = byText(was);
    for (const [text, now] of byText(at)) {
      const then = before.get(text) ?? [];
      for (let i = 0; i < Math.min(then.length, now.length); i++) {
        const x = then[i].key;
        const y = now[i].key;
        if (x === y) continue;
        const stays = at.keys.has(x);
        // Gone, and what now sits under the block is new: a rename that kept its comment.
        if (!stays && !was.keys.has(y)) continue;
        findings.push({
          kind: "moved",
          file,
          line: now[i].line,
          says: stays
            ? `the comment that described \`${x}\` at the base ("${quoteOf(text)}") sits above \`${y}\` (line ${now[i].declLine}), and \`${x}\` is still here`
            : `the comment that described \`${x}\` at the base ("${quoteOf(text)}") sits above \`${y}\` (line ${now[i].declLine}), which was here at the base while \`${x}\` is gone`,
        });
      }
    }
  }
  // A declaration main already stacked stays main's, however the branch rewords its blocks.
  const stacked = new Set((was?.stacks ?? []).map((s) => s.key));
  for (const s of at.stacks) {
    if (stacked.has(s.key)) continue;
    findings.push({
      kind: "stacked",
      file,
      line: s.upper.line,
      says: `two doc comments sit above \`${s.key}\` (line ${s.lower.declLine}), at lines ${s.upper.line} and ${s.lower.line}`,
    });
  }
  return findings.sort((a, b) => a.line - b.line);
}

/** Each changed file the check reads, with its path at the base where it had one. */
export function changedFiles(repo: string, mergeBase: string, head: string): { base: string | null; head: string }[] {
  const out: { base: string | null; head: string }[] = [];
  for (const line of git(repo, ["diff", "--name-status", "-M", "--no-ext-diff", mergeBase, head]).split("\n")) {
    if (!line) continue;
    const [status, ...paths] = line.split("\t");
    const to = paths[paths.length - 1];
    if (status.startsWith("D") || !READ.test(to)) continue;
    out.push({ base: status.startsWith("A") ? null : paths[0], head: to });
  }
  return out;
}

export function docAnchors(input: { repo: string; base: string; head: string }): DocAnchors {
  const head = git(input.repo, ["rev-parse", input.head]).trim();
  const mergeBase = git(input.repo, ["merge-base", input.base, head]).trim();
  const files = changedFiles(input.repo, mergeBase, head);
  const findings: Finding[] = [];
  for (const f of files) {
    const after = show(input.repo, head, f.head);
    if (after === null) continue;
    const before = f.base === null ? null : show(input.repo, mergeBase, f.base);
    findings.push(...anchorFindings(before, after, f.head, f.base ?? f.head));
  }
  return { mergeBase, head, files: files.map((f) => f.head), findings, ok: findings.length === 0 };
}

export function report(r: DocAnchors): string {
  const out = [`doc anchors: ${r.mergeBase.slice(0, 12)}..${r.head.slice(0, 12)}, ${r.files.length} file(s) read`];
  for (const f of r.findings) out.push(`${f.kind}: ${f.file}:${f.line}: ${f.says}`);
  out.push(r.ok ? "ok: every doc comment sits above the declaration it described" : `${r.findings.length} to put right`);
  return out.join("\n");
}

const HELP = "usage: doc-anchors [--base <rev>, origin/main by default] [--head <rev>] [--repo <dir>] [--json]";

/**
 * The command, as its exit code: 0 clean, 1 where it lists a comment, 2 on a
 * bad argument or a revision git can't read. `say` and `warn` take what it
 * prints to stdout and stderr.
 */
export function main(argv: string[], say: (line: string) => void = console.log, warn: (line: string) => void = console.error): number {
  let values: { base?: string; head?: string; repo?: string; json?: boolean; help?: boolean };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        base: { type: "string", default: "origin/main" },
        head: { type: "string", default: "HEAD" },
        repo: { type: "string", default: "." },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    }));
  } catch (e) {
    warn(`doc-anchors: ${(e as Error).message}`);
    warn(HELP);
    return 2;
  }
  if (values.help) {
    warn(HELP);
    return 0;
  }
  let r: DocAnchors;
  try {
    r = docAnchors({ repo: values.repo!, base: values.base!, head: values.head! });
  } catch (e) {
    warn(`doc-anchors: ${(e as Error).message}`);
    return 2;
  }
  say(values.json ? JSON.stringify(r, null, 2) : report(r));
  return r.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exit(main(process.argv.slice(2)));
}
