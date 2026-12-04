import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { onTree, walkTree } from "./tree-walk.guard";
import { ROOT, resolveImport, runtimeImports } from "./guardrails/imports";

/**
 * A `.guard.` file is a tree guard, loaded only by the tree guards' test
 * (AFK-12968). Every guard that leaves tests out by the `.test.` name leaves
 * `.guard.` out too, and so does `tsconfig.lib.json`: a server module named
 * `foo.guard.ts` (an auth or route guard, say) would pass the guardrail
 * import guard, the console, thread and module-state guards unexamined. So
 * each `.guard.` file under `src` is loaded by `tree-guards.test.ts` or
 * another `.guard.` file, and by nothing else, read by the run-time imports
 * guardrails/imports.ts reads: `@/` and relative, static, re-exported,
 * `import()` and `require`.
 */

const SCANNED = "src";
const TREE_GUARDS = "src/lib/tree-guards.test.ts";
const GUARD = /\.guard\.[^/]+$/;
const SOURCE = /\.(ts|tsx|mts|js|mjs)$/;

/** A path with its script extension cut, so a specifier written without one, or as `.js`, meets its file. */
const stem = (rel: string) => rel.replace(/\.(ts|tsx|mts|js|mjs)$/, "");

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) sourceFiles(full, out);
    else if (SOURCE.test(name) && !name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

/** Each module under `src`, by repo-relative path, with the specifiers it loads at run time. */
export interface ModuleImports {
  file: string;
  specifiers: string[];
}

/** Each `.guard.` file, by repo-relative path, with every module that loads it. */
function guardLoaders(modules: ModuleImports[]): Map<string, string[]> {
  const guards = new Map(modules.filter((m) => GUARD.test(m.file)).map((m) => [stem(m.file), m.file]));
  const loaders = new Map<string, string[]>([...guards.values()].map((g) => [g, []]));
  const loaded = modules.flatMap(({ file, specifiers }) => specifiers.map((s) => [guards.get(stem(resolveImport(s, path.join(ROOT, file)))), file] as const));
  for (const [guard, file] of loaded) if (guard !== undefined && guard !== file) loaders.get(guard)!.push(file);
  return loaders;
}

/** Each `.guard.` file something other than the tree guards loads, or nothing of them loads, in words. */
export function guardFileFindings(modules: ModuleImports[]): string[] {
  return [...guardLoaders(modules)].flatMap(([guard, from]) => {
    const others = [...new Set(from)].filter((f) => f !== TREE_GUARDS && !GUARD.test(f));
    const out = others.map((other) => `${guard} is loaded by ${other}: a .guard. file is a tree guard, which only ${TREE_GUARDS} and other .guard. files load; rename it`);
    if (from.length === 0) out.push(`${guard} is loaded by no tree guard: rename it, or import it from ${TREE_GUARDS}`);
    return out;
  });
}

// Every module under src and what it loads, read in the walk.
const modules: ModuleImports[] = [];
onTree({
  files: () => sourceFiles(path.join(ROOT, SCANNED)),
  read: (file, _text, source) => modules.push({ file: path.relative(ROOT, file), specifiers: runtimeImports(source()) }),
});

describe(".guard. files (AFK-12968)", () => {
  const tree = (extra: ModuleImports[]) => [
    { file: TREE_GUARDS, specifiers: ["./a.guard", "./walk.guard"] },
    { file: "src/lib/a.guard.ts", specifiers: ["./walk.guard"] },
    { file: "src/lib/walk.guard.ts", specifiers: [] },
    ...extra,
  ];

  it("pass a guard the tree guards' test loads, and one only another guard loads", () => {
    expect(guardFileFindings(tree([]))).toEqual([]);
    expect(guardFileFindings(tree([{ file: "src/lib/b.guard.ts", specifiers: [] }, { file: "src/lib/c.guard.ts", specifiers: ["./b.guard"] }, { file: TREE_GUARDS, specifiers: ["./c.guard"] }]))).toEqual([]);
  });

  it.each([
    ["a relative specifier", "./foo.guard", "src/lib/foo.ts"],
    ["an @/ specifier", "@/lib/foo.guard", "src/lib/foo.ts"],
    ["a .js-written specifier", "./foo.guard.js", "src/lib/foo.ts"],
    ["a path from another directory", "../lib/foo.guard", "src/app/foo.ts"],
  ])("fail one a server module loads by %s", (_what, specifier, from) => {
    expect(guardFileFindings(tree([{ file: "src/lib/foo.guard.ts", specifiers: [] }, { file: TREE_GUARDS, specifiers: ["./foo.guard"] }, { file: from, specifiers: [specifier] }]))).toEqual([
      `src/lib/foo.guard.ts is loaded by ${from}: a .guard. file is a tree guard, which only ${TREE_GUARDS} and other .guard. files load; rename it`,
    ]);
  });

  it("fail one nothing of the tree guards loads", () => {
    expect(guardFileFindings(tree([{ file: "src/lib/foo.guard.ts", specifiers: [] }]))).toEqual([
      `src/lib/foo.guard.ts is loaded by no tree guard: rename it, or import it from ${TREE_GUARDS}`,
    ]);
  });

  it("read import() and a re-export as loads, and a type-only import as none", () => {
    const source = ts.createSourceFile("m.ts", ['await import("./x.guard");', 'export { y } from "./y.guard";', 'import type { Z } from "./z.guard";'].join("\n"), ts.ScriptTarget.Latest, true);
    expect(runtimeImports(source)).toEqual(["./x.guard", "./y.guard"]);
  });

  it("are loaded by the tree guards alone", () => {
    walkTree();
    expect(modules.some((m) => m.file === TREE_GUARDS), "the walk read the tree guards' test").toBe(true);
    expect(guardFileFindings(modules), "a .guard. file is a tree guard: give anything else another name").toEqual([]);
  });
});
