/**
 * The doc anchors reading (AFK-9568): each doc comment a change leaves above
 * a declaration it doesn't describe, read from the text of a file at the base
 * and at the head with TypeScript's parser. `scripts/doc-anchors.mts` says
 * what it lists and runs it over git for a session; a change Verify's ask
 * runs it in `worker.mts`, before the round (AFK-12957). It reads no git
 * itself, and is run by Node's type stripping in the worker, so it imports
 * by `.ts` path; what the server reads of it without TypeScript's parser is
 * `report.ts`.
 */
import ts from "typescript";
import type { Finding } from "./report.ts";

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
