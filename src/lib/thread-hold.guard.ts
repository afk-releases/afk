import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { onTree, walkTree } from "./tree-walk.guard";

// A plain copy of the compiler's exports, as module-state.test.ts reads them: through the module runner's import, each `ts.isX` a walk calls costs about four times as much.
const TS: typeof ts = { ...ts };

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
  ["src/lib/delivery/cluster-base-tree.fixture.ts", "the bundle's tests' tree, which copies deploy/cluster-base for a run of install.sh (AFK-14793)"],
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
    else if (/\.(ts|tsx|mts)$/.test(name) && !name.endsWith(".d.ts") && !/\.(test|guard)\.(ts|tsx|mts)$/.test(name)) out.push(full);
  }
  return out;
}

const moduleOf = (node: ts.Expression): string | null => {
  let e = node;
  while (TS.isAwaitExpression(e) || TS.isParenthesizedExpression(e)) e = TS.isAwaitExpression(e) ? e.expression : e.expression;
  if (TS.isCallExpression(e) && e.expression.kind === TS.SyntaxKind.ImportKeyword && e.arguments[0] && TS.isStringLiteral(e.arguments[0])) {
    return FS_MODULES.has(e.arguments[0].text) ? e.arguments[0].text : null;
  }
  if (TS.isCallExpression(e) && TS.isIdentifier(e.expression) && e.expression.text === "require" && e.arguments[0] && TS.isStringLiteral(e.arguments[0])) {
    return FS_MODULES.has(e.arguments[0].text) ? e.arguments[0].text : null;
  }
  return null;
};

/** Whether a call's options say `recursive`, or can't be read. */
function recursive(call: ts.CallExpression): boolean {
  // rm(path, options, callback) and rm(path, callback): the options are the second argument where it is an object.
  const options = call.arguments[1];
  if (!options || TS.isArrowFunction(options) || TS.isFunctionExpression(options)) return false;
  if (!TS.isObjectLiteralExpression(options)) return true;
  for (const p of options.properties) {
    if (TS.isSpreadAssignment(p)) return true;
    if (p.name && TS.isIdentifier(p.name) && p.name.text === "recursive") {
      if (TS.isPropertyAssignment(p)) return p.initializer.kind !== TS.SyntaxKind.FalseKeyword;
      return true;
    }
  }
  return false;
}

/** Each call in `text` that holds the thread or the pool for a tree, as `line name`. */
function treeCalls(file: string, text: string, source = TS.createSourceFile(file, text, TS.ScriptTarget.Latest, true)): string[] {
  const named = new Map<string, string>(); // local name → fs function
  const namespaces = new Set<string>(); // a local bound to an fs module, or its `promises`
  const bindPattern = (pattern: ts.ObjectBindingPattern) => {
    for (const el of pattern.elements) {
      const imported = el.propertyName && TS.isIdentifier(el.propertyName) ? el.propertyName.text : TS.isIdentifier(el.name) ? el.name.text : null;
      if (!imported) continue;
      if (TS.isIdentifier(el.name)) {
        if (imported === "promises") namespaces.add(el.name.text);
        else named.set(el.name.text, imported);
      } else if (imported === "promises" && TS.isObjectBindingPattern(el.name)) bindPattern(el.name);
    }
  };
  const collect = (node: ts.Node) => {
    if (TS.isImportDeclaration(node) && TS.isStringLiteral(node.moduleSpecifier) && FS_MODULES.has(node.moduleSpecifier.text) && node.importClause) {
      const clause = node.importClause;
      if (clause.name) namespaces.add(clause.name.text);
      const b = clause.namedBindings;
      if (b && TS.isNamespaceImport(b)) namespaces.add(b.name.text);
      if (b && TS.isNamedImports(b)) {
        for (const el of b.elements) {
          const imported = (el.propertyName ?? el.name).text;
          if (imported === "promises") namespaces.add(el.name.text);
          else named.set(el.name.text, imported);
        }
      }
    }
    if (TS.isVariableDeclaration(node) && node.initializer) {
      const fromFs = moduleOf(node.initializer);
      const fromNs =
        TS.isPropertyAccessExpression(node.initializer) &&
        node.initializer.name.text === "promises" &&
        TS.isIdentifier(node.initializer.expression) &&
        namespaces.has(node.initializer.expression.text);
      if (fromFs || fromNs) {
        if (TS.isIdentifier(node.name)) namespaces.add(node.name.text);
        else if (TS.isObjectBindingPattern(node.name)) bindPattern(node.name);
      }
    }
    TS.forEachChild(node, collect);
  };
  collect(source);

  const calleeName = (callee: ts.Expression): string | null => {
    while (TS.isNonNullExpression(callee) || TS.isParenthesizedExpression(callee)) callee = callee.expression;
    if (TS.isIdentifier(callee)) return named.get(callee.text) ?? null;
    if (!TS.isPropertyAccessExpression(callee)) return null;
    let owner: ts.Expression = callee.expression;
    if (TS.isPropertyAccessExpression(owner) && owner.name.text === "promises") owner = owner.expression;
    if (TS.isIdentifier(owner) && namespaces.has(owner.text)) return callee.name.text;
    if (moduleOf(owner)) return callee.name.text;
    return null;
  };

  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (TS.isCallExpression(node)) {
      const name = calleeName(node.expression);
      if (name && (COPIES.has(name) || (RECURSIVE_ONLY.has(name) && recursive(node)))) {
        found.push(`${source.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${name}`);
      }
    }
    TS.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

const held: string[] = [];
onTree({
  files: () => SCANNED.flatMap((dir) => sourceFiles(path.join(ROOT, dir))).filter((file) => !ALLOWED.has(path.relative(ROOT, file))),
  read: (file, text, source) => held.push(...treeCalls(file, text, source()).map((call) => `${path.relative(ROOT, file)}:${call}`)),
});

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
    walkTree();
    expect(held, "delete a tree with removeTree (remove-tree.ts), never on the server's thread or libuv's pool").toEqual([]);
  });

  it("allows only files that exist", () => {
    for (const rel of ALLOWED.keys()) expect(statSync(path.join(ROOT, rel)).isFile()).toBe(true);
  });
});
