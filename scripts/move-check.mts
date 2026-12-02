/**
 * The move check Verification standard 1.2.12 asks of a move of code between
 * files (AFK-5965): one script every part runs and its Verify reruns, in
 * place of a check each Do wrote of its own.
 *
 *   npx tsx scripts/move-check.mts --base origin/main --head HEAD \
 *     --from src/lib/cells/sessions.ts [--from …] [--rewrites rewrites.json] [--main origin/main] [--repo .]
 *
 * It reads the diff from where `--head` leaves `--base` (their merge base) to
 * `--head`, renames read as a delete and an add, and prints:
 * - **lost**: each line the diff takes away that the diff doesn't add as
 *   often, after the rewrites, by file and line at the base. A line is read
 *   with its indent trimmed, and a blank line counts for nothing. A line of
 *   an import statement at the base is listed apart, as an import dropped,
 *   since a move rewires imports and loses no code by it.
 * - **new interface**: each line the diff adds that no lost line accounts
 *   for and that is not an import, an `export * from` line, a blank line or
 *   a new file's header comment, by file and line at the head: what the
 *   proof lists.
 * - **exports**: the names each `--from` module exports at the base and at
 *   the head, following its `export * from` lines through the tree at each.
 * - **old paths**: each hit of a `--from` path across `src`, `scripts`,
 *   `.afk` and `plugin` at the head, for the proof to say whether it names
 *   the new files too.
 * - **guardrail paths**: each changed path that `--main`'s
 *   `.afk/guardrails.yaml` names (`origin/main` by default).
 *
 * It exits 1 on a lost line or a changed export, 2 on bad arguments or a
 * `--from` file the base lacks, and 0 otherwise. The rewrites file is a JSON array, each entry
 * `{"literal": "this.live", "with": "live"}` or
 * `{"regexp": "sessionManager\\.(get|has)\\(", "with": "liveSessions.$1("}`,
 * applied in order, each to every line the diff takes away, a caller's
 * included, before the comparison. It reads git alone, so it needs no
 * checkout of either commit. It is a script a session runs, never a check in
 * `.afk/checks.yaml`, since a check gets a tree with no history.
 */
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { guardedAmong, GUARDRAILS_PATH, parseGuardrails } from "../src/lib/guardrails/manifest";
import { CHILD_OUTPUT_BYTES } from "../src/lib/child-output";

export type Rewrite = { literal: string; with: string } | { regexp: string; flags?: string; with: string };

export interface MoveCheckInput {
  repo: string;
  base: string;
  head: string;
  from: string[];
  rewrites?: Rewrite[];
  /** Whose `.afk/guardrails.yaml` names the guardrail files: main's. */
  main?: string;
}

export interface Line {
  file: string;
  line: number;
  text: string;
}

export interface MoveCheck {
  mergeBase: string;
  head: string;
  lost: Line[];
  /** Lines of import statements at the base that no added line gives back: imports rewired, never lost. */
  importsDropped: Line[];
  newInterface: Line[];
  exports: { file: string; base: string[]; head: string[]; added: string[]; removed: string[] }[];
  oldPaths: Line[];
  guardrails: string[];
  ok: boolean;
}

const SEARCHED = ["src", "scripts", ".afk", "plugin"];

/** git in `repo`, its output as text; `scripts/doc-anchors.mts` reads git through it too (AFK-9568). */
export function git(repo: string, args: string[]): string {
  return execFileSync("git", ["-C", path.resolve(repo), ...args], { cwd: tmpdir(), encoding: "utf8", maxBuffer: CHILD_OUTPUT_BYTES });
}

/** `file` as `rev` holds it, or null where `rev` lacks it. */
export function show(repo: string, rev: string, file: string): string | null {
  try {
    return execFileSync("git", ["-C", path.resolve(repo), "show", `${rev}:${file}`], { cwd: tmpdir(), encoding: "utf8", maxBuffer: CHILD_OUTPUT_BYTES, stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
}

/** Each changed file's taken-away and added lines, by their line numbers at either side. */
export function parseDiff(diff: string): { removed: Line[]; added: Line[]; files: { path: string; added: boolean; deleted: boolean }[] } {
  const removed: Line[] = [];
  const added: Line[] = [];
  const files: { path: string; added: boolean; deleted: boolean }[] = [];
  let oldFile = "";
  let newFile = "";
  let oldAt = 0;
  let newAt = 0;
  // A `--- ` or `+++ ` line is a file's header only before its first hunk: in
  // a hunk it is a line taken away or added, such as an SQL comment's.
  let inHunk = false;
  for (const l of diff.split("\n")) {
    if (l.startsWith("diff --git ")) {
      oldFile = newFile = "";
      inHunk = false;
      continue;
    }
    if (!inHunk && l.startsWith("--- ")) {
      oldFile = l === "--- /dev/null" ? "" : l.slice(6);
      continue;
    }
    if (!inHunk && l.startsWith("+++ ")) {
      newFile = l === "+++ /dev/null" ? "" : l.slice(6);
      files.push({ path: newFile || oldFile, added: !oldFile, deleted: !newFile });
      continue;
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (hunk) {
      inHunk = true;
      oldAt = Number(hunk[1]);
      newAt = Number(hunk[2]);
      continue;
    }
    if (l.startsWith("-") && oldFile) removed.push({ file: oldFile, line: oldAt++, text: l.slice(1) });
    else if (l.startsWith("+") && newFile) added.push({ file: newFile, line: newAt++, text: l.slice(1) });
  }
  return { removed, added, files };
}

export function rewrite(text: string, rewrites: Rewrite[]): string {
  let out = text;
  for (const r of rewrites) {
    if ("literal" in r) out = out.split(r.literal).join(r.with);
    else out = out.replace(new RegExp(r.regexp, r.flags?.includes("g") ? r.flags : `${r.flags ?? ""}g`), r.with);
  }
  return out;
}

const key = (text: string) => text.trim();

/**
 * The 1-based line numbers of `text` that sit in an import statement, an
 * import-equals or an `export * from` line, read with TypeScript's parser, so
 * a dynamic `import()` or a trailing comment opens nothing.
 */
export function importLines(text: string, file = "file.tsx"): Set<number> {
  if (!/\.[cm]?[jt]sx?$/.test(file)) return new Set();
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const held = new Set<number>();
  for (const s of sf.statements) {
    const star = ts.isExportDeclaration(s) && !!s.moduleSpecifier && (!s.exportClause || ts.isNamespaceExport(s.exportClause));
    if (!ts.isImportDeclaration(s) && !ts.isImportEqualsDeclaration(s) && !star) continue;
    const from = sf.getLineAndCharacterOfPosition(s.getStart(sf)).line;
    const to = sf.getLineAndCharacterOfPosition(s.getEnd()).line;
    for (let l = from; l <= to; l++) held.add(l + 1);
  }
  return held;
}

/**
 * The 1-based line numbers of a file's header: its directives ("use client"),
 * the comments above its imports, and the first block of comments above its
 * first statement that is neither an import nor a directive, unless that
 * block is set against the statement with no blank line between, which makes
 * it the statement's own.
 */
export function headerLines(text: string, file = "file.tsx"): Set<number> {
  const held = new Set<number>();
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const lineOf = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const mark = (from: number, to: number) => {
    for (let l = lineOf(from); l <= lineOf(to); l++) held.add(l);
  };
  const directive = (st: ts.Statement) => ts.isExpressionStatement(st) && ts.isStringLiteral(st.expression);
  for (const st of sf.statements) {
    const comments = ts.getLeadingCommentRanges(text, st.getFullStart()) ?? [];
    if (ts.isImportDeclaration(st) || directive(st)) {
      for (const c of comments) mark(c.pos, c.end);
      if (directive(st)) mark(st.getStart(sf), st.getEnd());
      continue;
    }
    // Only the first block of comments is the header: a block after it, such as a section's divider, is moved code,
    // and the comments set against the statement, with no blank line between, are its own.
    let own = comments.length;
    let next = st.getStart(sf);
    while (own > 0 && !/\n[ \t]*\n/.test(text.slice(comments[own - 1].end, next))) {
      own--;
      next = comments[own].pos;
    }
    let first = 0;
    while (first < own && (first === 0 || !/\n[ \t]*\n/.test(text.slice(comments[first - 1].end, comments[first].pos)))) first++;
    for (const c of comments.slice(0, first)) mark(c.pos, c.end);
    break;
  }
  return held;
}

function resolveModule(repo: string, rev: string, from: string, spec: string): string | null {
  if (!spec.startsWith(".")) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), spec));
  const stem = base.replace(/\.(m?[jt]sx?)$/, "");
  for (const c of [base, `${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}/index.ts`, `${stem}/index.tsx`]) {
    if (show(repo, rev, c) !== null) return c;
  }
  return null;
}

/** The names `file` exports at `rev`, through its `export * from` lines. */
export function exportedNames(repo: string, rev: string, file: string, seen = new Set<string>()): string[] {
  if (seen.has(file)) return [];
  seen.add(file);
  const text = show(repo, rev, file);
  if (text === null) return [];
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const names = new Set<string>();
  const exported = (n: ts.Node) => ts.canHaveModifiers(n) && (ts.getModifiers(n) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
  const isDefault = (n: ts.Node) => ts.canHaveModifiers(n) && (ts.getModifiers(n) ?? []).some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
  for (const s of sf.statements) {
    if (ts.isExportDeclaration(s)) {
      const spec = s.moduleSpecifier && ts.isStringLiteral(s.moduleSpecifier) ? s.moduleSpecifier.text : null;
      if (!s.exportClause) {
        const target = spec ? resolveModule(repo, rev, file, spec) : null;
        if (target) {
          for (const n of exportedNames(repo, rev, target, seen)) if (n !== "default") names.add(n);
        } else if (spec) names.add(`* from ${spec}`);
      } else if (ts.isNamespaceExport(s.exportClause)) names.add(s.exportClause.name.text);
      else for (const e of s.exportClause.elements) names.add(e.name.text);
      continue;
    }
    if (ts.isExportAssignment(s)) {
      names.add("default");
      continue;
    }
    if (!exported(s)) continue;
    if (isDefault(s)) names.add("default");
    else if (ts.isVariableStatement(s)) {
      for (const d of s.declarationList.declarations) {
        const walk = (b: ts.BindingName) => {
          if (ts.isIdentifier(b)) names.add(b.text);
          else for (const el of b.elements) if (!ts.isOmittedExpression(el)) walk(el.name);
        };
        walk(d.name);
      }
    } else if ((ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s) || ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s) || ts.isEnumDeclaration(s) || ts.isModuleDeclaration(s)) && s.name) {
      names.add(s.name.text);
    }
  }
  return [...names].sort();
}

/** The searches that find a path named in code or prose: the path, its file name, and its last directory and stem, as an import writes them. */
function pathNeedles(file: string): string[] {
  const stem = file.replace(/\.(m?[jt]sx?)$/, "");
  const parts = stem.split("/");
  const needles = new Set([file, path.posix.basename(file)]);
  if (parts.length >= 2) needles.add(parts.slice(-2).join("/"));
  const name = parts[parts.length - 1];
  needles.add(`./${name}"`);
  needles.add(`./${name}'`);
  needles.add(`./${name}.`);
  return [...needles];
}

export function moveCheck(input: MoveCheckInput): MoveCheck {
  const { repo, from } = input;
  const rewrites = input.rewrites ?? [];
  const head = git(repo, ["rev-parse", input.head]).trim();
  const mergeBase = git(repo, ["merge-base", input.base, head]).trim();
  const missing = from.filter((f) => show(repo, mergeBase, f) === null);
  if (missing.length) throw new Error(`${missing.join(", ")}: not at ${mergeBase.slice(0, 12)}, so nothing moved from it`);
  const { removed, added, files } = parseDiff(git(repo, ["diff", "--no-renames", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", "-U0", mergeBase, head]));

  // Every line taken away, rewritten, is owed back by a line added as often.
  const owed = new Map<string, Line[]>();
  for (const r of removed) {
    const k = key(rewrite(r.text, rewrites));
    if (!k) continue;
    owed.set(k, [...(owed.get(k) ?? []), r]);
  }
  // An added import or new file's header gives back nothing: it is exempt before the matching, so it consumes no lost line.
  const newFiles = new Set(files.filter((f) => f.added).map((f) => f.path));
  const exempt = new Map<string, { imports: Set<number>; header: Set<number> }>();
  const exemptOf = (file: string) => {
    let e = exempt.get(file);
    if (!e) {
      const text = show(repo, head, file) ?? "";
      e = { imports: importLines(text, file), header: newFiles.has(file) ? headerLines(text, file) : new Set() };
      exempt.set(file, e);
    }
    return e;
  };
  const isExempt = (a: Line) => {
    const e = exemptOf(a.file);
    return e.imports.has(a.line) || e.header.has(a.line);
  };
  const newInterface: Line[] = [];
  for (const a of added) {
    const k = key(a.text);
    if (!k || isExempt(a)) continue;
    const waiting = owed.get(k);
    if (waiting?.length) waiting.shift();
    else newInterface.push(a);
  }
  // A line of an import statement at the base that nothing gives back is a dropped import, rewired rather than lost.
  const baseImports = new Map<string, Set<number>>();
  const importAtBase = (l: Line) => {
    if (!baseImports.has(l.file)) baseImports.set(l.file, importLines(show(repo, mergeBase, l.file) ?? "", l.file));
    return baseImports.get(l.file)!.has(l.line);
  };
  const unmatched = [...owed.values()].flat().sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  const lost = unmatched.filter((l) => !importAtBase(l));
  const importsDropped = unmatched.filter(importAtBase);

  const exports = from.map((file) => {
    const b = exportedNames(repo, mergeBase, file);
    const h = exportedNames(repo, head, file);
    return { file, base: b, head: h, added: h.filter((n) => !b.includes(n)), removed: b.filter((n) => !h.includes(n)) };
  });

  const oldPaths: Line[] = [];
  const needles = from.flatMap(pathNeedles);
  let hits = "";
  try {
    hits = git(repo, ["grep", "-n", "-F", ...needles.flatMap((n) => ["-e", n]), head, "--", ...SEARCHED]);
  } catch {
    // git grep exits 1 where nothing matches.
  }
  for (const l of hits.split("\n")) {
    const m = /^[0-9a-f]+:([^:]+):(\d+):(.*)$/.exec(l);
    if (m) oldPaths.push({ file: m[1], line: Number(m[2]), text: m[3] });
  }

  const manifest = show(repo, input.main ?? "origin/main", GUARDRAILS_PATH) ?? show(repo, mergeBase, GUARDRAILS_PATH);
  const changed = [...new Set(files.map((f) => f.path))];
  const guardrails = manifest ? guardedAmong(changed, parseGuardrails(manifest)) : guardedAmong(changed, []);

  const ok = lost.length === 0 && exports.every((e) => e.added.length === 0 && e.removed.length === 0);
  return { mergeBase, head, lost, importsDropped, newInterface, exports, oldPaths, guardrails, ok };
}

export function report(r: MoveCheck, input: MoveCheckInput): string {
  const out: string[] = [];
  const at = (l: Line) => `  ${l.file}:${l.line}: ${l.text}`;
  out.push(`move check: ${r.mergeBase.slice(0, 12)}..${r.head.slice(0, 12)}, from ${input.from.join(", ")}, ${input.rewrites?.length ?? 0} rewrite(s)`);
  out.push("", `lost (${r.lost.length}): lines taken away that no added line gives back`);
  out.push(...r.lost.map(at));
  out.push("", `imports dropped (${r.importsDropped.length}): import lines at the base that no added line gives back`);
  out.push(...r.importsDropped.map(at));
  out.push("", `new interface (${r.newInterface.length}): lines added that no lost line accounts for`);
  out.push(...r.newInterface.map(at));
  out.push("", "exports");
  for (const e of r.exports) {
    out.push(`  ${e.file}: ${e.base.length} at the base, ${e.head.length} at the head${e.added.length || e.removed.length ? "" : ", the same"}`);
    if (e.removed.length) out.push(`    gone: ${e.removed.join(", ")}`);
    if (e.added.length) out.push(`    new: ${e.added.join(", ")}`);
  }
  out.push("", `old paths (${r.oldPaths.length}) across ${SEARCHED.join(", ")} at the head`);
  out.push(...r.oldPaths.map(at));
  out.push("", `guardrail paths (${r.guardrails.length}) the change touches, by ${input.main ?? "origin/main"}'s ${GUARDRAILS_PATH}`);
  out.push(...r.guardrails.map((p) => `  ${p}`));
  out.push("", r.ok ? "ok: every lost line is given back, and every export stands" : "FAILED: a lost line or a changed export, above");
  return out.join("\n");
}

const HELP = "usage: move-check --base <rev> --head <rev> --from <file> [--from <file> …] [--rewrites <file.json>] [--main <rev>] [--repo <dir>] [--json]";

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const { values } = parseArgs({
    options: {
      base: { type: "string" },
      head: { type: "string", default: "HEAD" },
      from: { type: "string", multiple: true },
      rewrites: { type: "string" },
      main: { type: "string" },
      repo: { type: "string", default: "." },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help || !values.base || !values.from?.length) {
    console.error(HELP);
    process.exit(values.help ? 0 : 2);
  }
  const input: MoveCheckInput = {
    repo: values.repo!,
    base: values.base,
    head: values.head!,
    from: values.from,
    rewrites: values.rewrites ? (JSON.parse(readFileSync(values.rewrites, "utf8")) as Rewrite[]) : [],
    main: values.main,
  };
  let r: MoveCheck;
  try {
    r = moveCheck(input);
  } catch (e) {
    console.error(`move-check: ${(e as Error).message}`);
    process.exit(2);
  }
  console.log(values.json ? JSON.stringify(r, null, 2) : report(r, input));
  process.exit(r.ok ? 0 : 1);
}
