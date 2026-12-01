import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { openStore } from "./index";
import { TEST_DB } from "./test-store";

/**
 * Nothing calls the store synchronously (AFK-655, P9 of AFK-634's plan).
 *
 * The store's surface is asynchronous, and on Postgres a missed `await` on a
 * write is a race: the caller carries on before the write lands. This reads every
 * source file outside the store and refuses a call to a store function whose
 * promise is dropped.
 *
 * A call is consumed when it is awaited, returned (the promise passes to a
 * caller that awaits it), handed to `Promise.all`, or chained with `.then`,
 * itself or as a branch of a conditional that is.
 * Names come from the store itself, so a function joins the check the moment
 * its module's surface is asynchronous. Inside `src/lib/store` the modules
 * call one another's synchronous internals, which are not the surface.
 */

const ROOT = path.resolve(__dirname, "../../..");
const SCANNED = ["src", "scripts", "runner"];
const STORE_DIR = path.join(ROOT, "src/lib/store") + path.sep;

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) sourceFiles(full, out);
    else if (/\.(ts|tsx|mts)$/.test(name) && !name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

function asyncNames(): Set<string> {
  const store = openStore(TEST_DB);
  const names = new Set<string>();
  for (const [name, value] of Object.entries(store)) {
    if (typeof value === "function" && value.constructor.name === "AsyncFunction") names.add(name);
  }
  return names;
}

/** The names a file imports from the store: its index, a store module, or an area's binding under `store/bound/` (AFK-5228). */
function storeImports(source: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    if (!/(^|\/)store(\/.+)?$/.test(statement.moduleSpecifier.text)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) names.add(element.name.text);
    }
  }
  return names;
}

/**
 * The store function a call reaches, if it plainly reaches one: a name
 * imported from the store, or a method of that name on any object (a store
 * a script opened, or a sweep's world of them). A local function that only
 * shares a store function's name is not one.
 */
function calleeName(call: ts.CallExpression, imported: Set<string>): string | undefined {
  let callee: ts.Expression = call.expression;
  while (ts.isNonNullExpression(callee) || ts.isParenthesizedExpression(callee)) callee = callee.expression;
  if (ts.isIdentifier(callee)) return imported.has(callee.text) ? callee.text : undefined;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return undefined;
}

function consumed(call: ts.CallExpression): boolean {
  let node: ts.Node = call;
  // A branch of a conditional is consumed where the conditional is.
  while (
    ts.isParenthesizedExpression(node.parent) ||
    ts.isAsExpression(node.parent) ||
    (ts.isConditionalExpression(node.parent) && node.parent.condition !== node)
  ) {
    node = node.parent;
  }
  const parent = node.parent;
  if (ts.isAwaitExpression(parent) || ts.isReturnStatement(parent)) return true;
  if (ts.isArrowFunction(parent) && parent.body === node) return true;
  if (ts.isPropertyAccessExpression(parent) && /^(then|catch|finally)$/.test(parent.name.text)) return true;
  const list = ts.isArrayLiteralExpression(parent) ? parent.parent : parent;
  return (
    ts.isCallExpression(list) &&
    ts.isPropertyAccessExpression(list.expression) &&
    list.expression.expression.getText() === "Promise"
  );
}

function droppedCalls(names: Set<string>): string[] {
  const dropped: string[] = [];
  for (const dir of SCANNED) {
    for (const file of sourceFiles(path.join(ROOT, dir))) {
      if (file.startsWith(STORE_DIR)) continue;
      const text = readFileSync(file, "utf8");
      const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
      const imported = storeImports(source);
      const visit = (node: ts.Node) => {
        if (ts.isCallExpression(node)) {
          const name = calleeName(node, imported);
          if (name && names.has(name) && !consumed(node)) {
            const { line } = source.getLineAndCharacterOfPosition(node.getStart());
            dropped.push(`${path.relative(ROOT, file)}:${line + 1} ${name}`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
  }
  return dropped;
}

describe("the store's asynchronous surface", () => {
  it("hands out functions that return promises", async () => {
    const store = openStore(TEST_DB);
    const read = store.listPushDevices();
    expect(read).toBeInstanceOf(Promise);
    expect(Array.isArray(await read)).toBe(true);
  });

  it("is never called without its promise being awaited", () => {
    expect(droppedCalls(asyncNames())).toEqual([]);
  });
});
