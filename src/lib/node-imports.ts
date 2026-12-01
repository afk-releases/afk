import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

/*
 * What node runs directly, with its own type stripping: a session's runner
 * (`runner/`), a cell's, a Mac's and a shell pod's agents. Node resolves only
 * what is named exactly, so a relative import without its `.ts` is
 * ERR_MODULE_NOT_FOUND and the process dies before it is up. On 24 Oct 2026
 * `./remove-tree` (AFK-2293) did that to every Do on the integration tier,
 * through runner.mts → runner-uploads.ts → clip-core.ts (AFK-2300). Next
 * bundles the server's own imports, so only this graph needs the names.
 *
 * The app's suite reads the runner's, the cell's and the shell pod's
 * (`runner-imports.test.ts`), and the Mac agent's own suite reads its own
 * (`mac-agent/imports.test.ts`), so each reads only what its check declares
 * (AFK-2436).
 */

/** The modules node runs directly in each of `dirs`, under `root`. */
export function entries(root: string, dirs: string[]): string[] {
  return dirs.flatMap((dir) =>
    readdirSync(path.join(/*turbopackIgnore: true*/ root, dir))
      .filter((f) => /\.(mts|mjs)$/.test(f) && !/\.(test|fixture)\./.test(f))
      .map((f) => path.join(/*turbopackIgnore: true*/ root, dir, f)),
  );
}

/**
 * The relative specifiers a module loads, read through the AST. `import type`
 * and `export type` are erased; `import { type A }` is not, so it still loads
 * its module. A dynamic `import()` is read wherever it sits, as
 * `import("<spec>")`, apart from a static import's bare `<spec>`, so an
 * allowance for one never lets the other through (AFK-2325). A `typeof
 * import("…")` is a type, which node's stripper erases, so it is left out.
 */
export function loadedImports(file: string, text = readFileSync(/*turbopackIgnore: true*/ file, "utf8")): string[] {
  return readImports(file, text).loaded.map(({ spec, dynamic }) => (dynamic ? `import(${JSON.stringify(spec)})` : spec));
}

/**
 * What a module imports. `loaded`: each relative specifier, static or a
 * dynamic `import()` of a literal (a template with no substitutions counts).
 * `computed`: the source text of each `import()` whose specifier isn't a
 * literal, which no walk can follow.
 */
export function readImports(file: string, text = readFileSync(/*turbopackIgnore: true*/ file, "utf8")): { loaded: { spec: string; dynamic: boolean }[]; computed: string[] } {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const loaded: { spec: string; dynamic: boolean }[] = [];
  const computed: string[] = [];
  for (const stmt of source.statements) {
    let spec: ts.Expression | undefined;
    if (ts.isImportDeclaration(stmt) && !stmt.importClause?.isTypeOnly) spec = stmt.moduleSpecifier;
    if (ts.isExportDeclaration(stmt) && !stmt.isTypeOnly) spec = stmt.moduleSpecifier;
    if (spec && ts.isStringLiteral(spec) && spec.text.startsWith(".")) loaded.push({ spec: spec.text, dynamic: false });
  }
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const arg = node.arguments[0];
      if (arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg))) {
        if (arg.text.startsWith(".")) loaded.push({ spec: arg.text, dynamic: true });
      } else computed.push(node.getText(source));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { loaded, computed };
}

/**
 * Each import node would fail to resolve from `entryFiles`, and every module
 * the walk reached. A miss reads `<file> imports "<spec>"` for a static
 * import, `<file> imports import("<spec>")` for a dynamic one, and `<file>
 * imports <the call>` for one whose specifier isn't a literal. `allowed` maps
 * a miss, exactly as it reads, to why node never runs it: an allowed miss is
 * neither refused nor walked into, and `used` lists the allowances it met.
 */
export function unnamedImports(
  root: string,
  entryFiles: string[],
  allowed: ReadonlyMap<string, string> = new Map(),
): { misses: string[]; seen: Set<string>; used: Set<string> } {
  const seen = new Set<string>();
  const misses: string[] = [];
  const used = new Set<string>();
  const allows = (line: string) => allowed.has(line) && Boolean(used.add(line));
  const walk = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const from = path.relative(root, file);
    const { loaded, computed } = readImports(file);
    for (const call of computed) if (!allows(`${from} imports ${call}`)) misses.push(`${from} imports ${call}`);
    for (const { spec, dynamic } of loaded) {
      const line = `${from} imports ${dynamic ? `import(${JSON.stringify(spec)})` : JSON.stringify(spec)}`;
      if (allows(line)) continue;
      const target = path.resolve(/*turbopackIgnore: true*/ path.dirname(file), spec);
      if (!/\.(ts|mts|mjs|js|json)$/.test(spec) || !existsSync(/*turbopackIgnore: true*/ target)) {
        misses.push(line);
        continue;
      }
      if (/\.(ts|mts|mjs|js)$/.test(target)) walk(target);
    }
  };
  for (const entry of entryFiles) walk(entry);
  return { misses, seen, used };
}
