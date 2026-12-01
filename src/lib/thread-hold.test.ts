import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * Nothing in server code deletes or copies a tree on the server's thread, or
 * on libuv's pool (rule 2.20 of the Verification standard, AFK-2293).
 *
 * The server does its work on one thread. The session scratch sweep deleted
 * each finished session's clone with `rmSync` and `recursive`, and held it 14
 * to 20 s a clone at each hourly pass. `rm` from `node:fs/promises` frees the
 * thread but queues every unlink on libuv's four-thread pool, where Next gzips
 * its answers. So a tree is deleted by `removeTree` (`remove-tree.ts`), an
 * awaited child `rm -rf`, and this refuses any other: a recursive `rmSync`,
 * `rm` or `rmdir` from `node:fs` or `node:fs/promises`, and any `cp` or
 * `cpSync`. Names are resolved, not matched as text, so an alias, a namespace
 * (`fs.rmSync`, `fs.promises.rm`) and a destructured `await import("node:fs")`
 * are caught. Options that can't be read as a literal count as recursive.
 *
 * Scripts and tests may: they are not the server. So are the files below.
 */

const ROOT = path.resolve(__dirname, "../..");
const SCANNED = ["src"];
/** Not server code, though not named as a test: why each may hold the thread. */
const ALLOWED = new Map([
  ["src/test-global-pglite.ts", "the suite's global setup, which deletes its own PGlite directory once the suite ends"],
  ["src/test-global-tmp.ts", "the suite's first global setup, which deletes the run's TMPDIR once the suite ends, and a killed run's at the next"],
  ["src/lib/lander-testing.ts", "the lander's tests' shared world, which copies a template repo for each case (AFK-3333, AFK-4132)"],
  ["src/lib/proposed-deliveries-testing.ts", "the proposed-deliveries tests' shared world, which copies two template repos for each case (AFK-9052)"],
]);

const FS_MODULES = new Set(["fs", "node:fs", "fs/promises", "node:fs/promises"]);
/** A function that takes a tree only when told `recursive`. */
const RECURSIVE_ONLY = new Set(["rm", "rmSync", "rmdir", "rmdirSync"]);
/** A function that copies a tree whatever it is told. */
const COPIES = new Set(["cp", "cpSync"]);

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) sourceFiles(full, out);
    else if (/\.(ts|tsx|mts)$/.test(name) && !name.endsWith(".d.ts") && !/\.test\.(ts|tsx|mts)$/.test(name)) out.push(full);
  }
  return out;
}

const moduleOf = (node: ts.Expression): string | null => {
  let e = node;
  while (ts.isAwaitExpression(e) || ts.isParenthesizedExpression(e)) e = ts.isAwaitExpression(e) ? e.expression : e.expression;
  if (ts.isCallExpression(e) && e.expression.kind === ts.SyntaxKind.ImportKeyword && e.arguments[0] && ts.isStringLiteral(e.arguments[0])) {
    return FS_MODULES.has(e.arguments[0].text) ? e.arguments[0].text : null;
  }
  if (ts.isCallExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === "require" && e.arguments[0] && ts.isStringLiteral(e.arguments[0])) {
    return FS_MODULES.has(e.arguments[0].text) ? e.arguments[0].text : null;
  }
  return null;
};

/** Whether a call's options say `recursive`, or can't be read. */
function recursive(call: ts.CallExpression): boolean {
  // rm(path, options, callback) and rm(path, callback): the options are the second argument where it is an object.
  const options = call.arguments[1];
  if (!options || ts.isArrowFunction(options) || ts.isFunctionExpression(options)) return false;
  if (!ts.isObjectLiteralExpression(options)) return true;
  for (const p of options.properties) {
    if (ts.isSpreadAssignment(p)) return true;
    if (p.name && ts.isIdentifier(p.name) && p.name.text === "recursive") {
      if (ts.isPropertyAssignment(p)) return p.initializer.kind !== ts.SyntaxKind.FalseKeyword;
      return true;
    }
  }
  return false;
}

/** Each call in `text` that holds the thread or the pool for a tree, as `line name`. */
function treeCalls(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const named = new Map<string, string>(); // local name → fs function
  const namespaces = new Set<string>(); // a local bound to an fs module, or its `promises`
  const bindPattern = (pattern: ts.ObjectBindingPattern) => {
    for (const el of pattern.elements) {
      const imported = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : ts.isIdentifier(el.name) ? el.name.text : null;
      if (!imported) continue;
      if (ts.isIdentifier(el.name)) {
        if (imported === "promises") namespaces.add(el.name.text);
        else named.set(el.name.text, imported);
      } else if (imported === "promises" && ts.isObjectBindingPattern(el.name)) bindPattern(el.name);
    }
  };
  const collect = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && FS_MODULES.has(node.moduleSpecifier.text) && node.importClause) {
      const clause = node.importClause;
      if (clause.name) namespaces.add(clause.name.text);
      const b = clause.namedBindings;
      if (b && ts.isNamespaceImport(b)) namespaces.add(b.name.text);
      if (b && ts.isNamedImports(b)) {
        for (const el of b.elements) {
          const imported = (el.propertyName ?? el.name).text;
          if (imported === "promises") namespaces.add(el.name.text);
          else named.set(el.name.text, imported);
        }
      }
    }
    if (ts.isVariableDeclaration(node) && node.initializer) {
      const fromFs = moduleOf(node.initializer);
      const fromNs =
        ts.isPropertyAccessExpression(node.initializer) &&
        node.initializer.name.text === "promises" &&
        ts.isIdentifier(node.initializer.expression) &&
        namespaces.has(node.initializer.expression.text);
      if (fromFs || fromNs) {
        if (ts.isIdentifier(node.name)) namespaces.add(node.name.text);
        else if (ts.isObjectBindingPattern(node.name)) bindPattern(node.name);
      }
    }
    ts.forEachChild(node, collect);
  };
  collect(source);

  const calleeName = (callee: ts.Expression): string | null => {
    while (ts.isNonNullExpression(callee) || ts.isParenthesizedExpression(callee)) callee = callee.expression;
    if (ts.isIdentifier(callee)) return named.get(callee.text) ?? null;
    if (!ts.isPropertyAccessExpression(callee)) return null;
    let owner: ts.Expression = callee.expression;
    if (ts.isPropertyAccessExpression(owner) && owner.name.text === "promises") owner = owner.expression;
    if (ts.isIdentifier(owner) && namespaces.has(owner.text)) return callee.name.text;
    if (moduleOf(owner)) return callee.name.text;
    return null;
  };

  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const name = calleeName(node.expression);
      if (name && (COPIES.has(name) || (RECURSIVE_ONLY.has(name) && recursive(node)))) {
        found.push(`${source.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${name}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

describe("nothing holds the server's thread for a tree (rule 2.20)", () => {
  it("finds every way of naming a tree delete or copy", () => {
    const src = `
      import { rmSync, rm as remove, cpSync } from "node:fs";
      import * as fs from "node:fs";
      import fsp from "node:fs/promises";
      import { promises as p } from "fs";
      rmSync(a, { recursive: true, force: true });
      rmSync(a, { force: true });
      rmSync(a, opts);
      remove(a, { recursive: true }, () => {});
      cpSync(a, b);
      fs.rmSync(a, { ...o });
      fs.promises.rm(a, { recursive: true });
      fsp.rm(a, { recursive: false });
      p.cp(a, b);
      async function f() {
        const { rm } = await import("node:fs/promises");
        await rm(a, { force: true, recursive: true });
        const { promises: { rmdir } } = await import("node:fs");
        await rmdir(a, { recursive: true });
        await (await import("node:fs/promises")).rm(a, { recursive: true });
      }
      function rmSyncLocal() {}
      other.rmSync(a, { recursive: true });
    `;
    expect(treeCalls("sample.ts", src)).toEqual(["6 rmSync", "8 rmSync", "9 rm", "10 cpSync", "11 rmSync", "12 rm", "14 cp", "17 rm", "19 rmdir", "20 rm"]);
  });

  it("refuses one in server code, but for the files it allows", () => {
    const held: string[] = [];
    for (const dir of SCANNED) {
      for (const file of sourceFiles(path.join(ROOT, dir))) {
        const rel = path.relative(ROOT, file);
        if (ALLOWED.has(rel)) continue;
        for (const call of treeCalls(file, readFileSync(file, "utf8"))) held.push(`${rel}:${call}`);
      }
    }
    expect(held, "delete a tree with removeTree (remove-tree.ts), never on the server's thread or libuv's pool").toEqual([]);
  });

  it("allows only files that exist", () => {
    for (const rel of ALLOWED.keys()) expect(statSync(path.join(ROOT, rel)).isFile()).toBe(true);
  });
});
