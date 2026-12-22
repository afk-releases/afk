import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

/**
 * A module's runtime imports, as the bundler and Node load them: shared by
 * the browser bundle's guard (AFK-1167) and the guardrail import ratchet
 * (AFK-2036), so both read one graph.
 *
 * Type-only imports are erased before bundling, so they are not followed:
 * `import type`, `export type`, and a named import whose every specifier is
 * `type`. Packages are not walked into, only named.
 */

export const ROOT = path.resolve(__dirname, "../../..");
const SRC = path.join(ROOT, "src");
const EXTENSIONS = [".ts", ".tsx", ".mts", ".js", ".mjs"];

/** The specifiers a module loads at runtime: static, re-exported and dynamic. */
export function runtimeImports(source: ts.SourceFile): string[] {
  const out: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const erased =
        clause?.isTypeOnly ||
        (clause &&
          !clause.name &&
          clause.namedBindings &&
          ts.isNamedImports(clause.namedBindings) &&
          clause.namedBindings.elements.length > 0 &&
          clause.namedBindings.elements.every((e) => e.isTypeOnly));
      if (!erased) out.push(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.exportClause;
      const erased =
        node.isTypeOnly ||
        (clause && ts.isNamedExports(clause) && clause.elements.length > 0 && clause.elements.every((e) => e.isTypeOnly));
      if (!erased) out.push(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require")) &&
      node.arguments[0] &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      out.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

/**
 * A specifier as a repo-relative file, or as the package it names. A
 * relative specifier written `.js` for a `.ts` or `.mts` file, as Node's
 * ESM resolution has it, resolves to that file.
 */
export function resolveImport(specifier: string, from: string): string {
  let base: string | null = null;
  if (specifier.startsWith("@/")) base = path.join(SRC, specifier.slice(2));
  else if (specifier.startsWith(".")) base = path.resolve(path.dirname(from), specifier);
  if (base === null) return specifier;
  const stem = base.replace(/\.(m?js)$/, "");
  const candidates = [
    base,
    ...EXTENSIONS.map((ext) => base + ext),
    ...(stem !== base ? [stem + ".ts", stem + ".mts", stem + ".tsx"] : []),
    ...EXTENSIONS.map((ext) => path.join(base, "index" + ext)),
  ];
  const found = candidates.find((c) => existsSync(c) && statSync(c).isFile());
  return path.relative(ROOT, found ?? base);
}

/** A module parsed afresh, by absolute path, kept by nobody: for a reader that keeps what it reads of the tree, not the tree. */
export function parseFile(file: string): ts.SourceFile {
  const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : /\.m?js$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  return ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, false, kind);
}

const parsed = new Map<string, ts.SourceFile>();

/** A module parsed once per run, by absolute path. */
export function parseModule(file: string): ts.SourceFile {
  let source = parsed.get(file);
  if (!source) parsed.set(file, (source = parseFile(file)));
  return source;
}
