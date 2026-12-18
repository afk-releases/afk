import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as nodeModule from "node:module";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { entries, loadedImports, unnamedImports } from "./node-imports";

// What node runs directly names every module it loads (node-imports.ts). The
// Mac agent's own are its suite's (mac-agent/imports.test.ts, AFK-2436).
// Node's own stripper, which the @types/node afk pins doesn't declare yet.
const { stripTypeScriptTypes } = nodeModule as unknown as { stripTypeScriptTypes: (code: string) => string };
const ROOT = path.resolve(__dirname, "../..");
const ENTRY_DIRS = ["runner", "cell-agent", "shell-agent"];
/** Dynamic imports node never runs, or can't be followed: why each is let through (AFK-2325). */
const ALLOWED = new Map([
  [
    'src/lib/design-origin.ts imports import("./store/bound/designs")',
    "startDesignOrigin's store, which only the server calls; the runner reaches design-origin.ts through runner-uploads.ts for its pure helpers",
  ],
  [
    'src/lib/design-origin.ts imports import("./store/bound/artefact-reviews")',
    "startDesignOrigin's store for an artefact's review page (AFK-14486), which only the server calls",
  ],
  [
    'src/lib/design-origin.ts imports import("./store/bound/doc-versions")',
    "startDesignOrigin's store for an artefact's review page (AFK-14486), which only the server calls",
  ],
  [
    'src/lib/design-origin.ts imports import("./connections/confluence-markdown")',
    "the converter an artefact's review page is drawn with (AFK-14486), which only the server's design origin serves",
  ],
  [
    'runner/runner.mts imports import(pathToFileURL(path.join(found, "sdk.mjs")).href)',
    "loadSdk's SDK, a package file found on disk at run time, which node loads by its full URL",
  ],
]);

describe("what node runs directly names every module it loads (AFK-2300)", () => {
  it("gives each relative import its extension, and each file exists", () => {
    const { misses, seen, used } = unnamedImports(ROOT, entries(ROOT, ENTRY_DIRS), ALLOWED);
    expect(misses).toEqual([]);
    // Each allowance still names a call the walk meets.
    expect([...ALLOWED.keys()].filter((k) => !used.has(k))).toEqual([]);
    // It reached from the runner into src/, through the chain that broke,
    // and through the dynamic import into the research pod (AFK-2325).
    expect([...seen].some((f) => f.endsWith("src/lib/clip-core.ts"))).toBe(true);
    expect([...seen].some((f) => f.endsWith("src/lib/research/worker.ts"))).toBe(true);
  });

  it("strips each module it loads as node does, with no TypeScript only a compiler could erase (AFK-7271)", () => {
    // A parameter property in src/lib/mcp-mend.ts kept every runner on its branch from starting.
    const { seen } = unnamedImports(ROOT, entries(ROOT, ENTRY_DIRS), ALLOWED);
    const refused = [...seen]
      .filter((f) => /\.m?ts$/.test(f))
      .flatMap((f) => {
        try {
          stripTypeScriptTypes(readFileSync(f, "utf8"));
          return [];
        } catch (e) {
          return [`${path.relative(ROOT, f)}: ${e instanceof Error ? e.message : String(e)}`];
        }
      });
    expect(refused).toEqual([]);
    expect([...seen].some((f) => f.endsWith("src/lib/mcp-mend.ts"))).toBe(true);
  });

  it("reads type-only imports as erased, and the rest, dynamic ones included, as loaded", () => {
    const text = [
      'import type { A } from "./a";',
      'export type { B } from "./b";',
      'import { type C } from "./c";',
      'import "./d";',
      'export { e } from "./e.ts";',
      'import x from "node:fs";',
      'const f = () => import("./f");',
      "const g = async () => (await import(`./g.ts`)).g;",
      'type H = typeof import("./h");',
      'const i = () => import("node:fs");',
    ].join("\n");
    expect(loadedImports(path.join(ROOT, "x.ts"), text)).toEqual(["./c", "./d", "./e.ts", 'import("./f")', 'import("./g.ts")']);
  });

  it("refuses a dynamic import without its extension, and one it can't read, unless each is allowed by name (AFK-2325)", () => {
    const root = mkdtempSync(path.join(tmpdir(), "node-imports-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(path.join(root, "entry"));
    const write = (file: string, text: string) => writeFileSync(path.join(root, file), text);
    write(
      "entry/main.mts",
      [
        'import "../server.ts";',
        'export const lazy = () => import("../lazy");',
        'export const server = () => import("../server-only");',
        "export const computed = (p: string) => import(p);",
        "export const other = (q: string) => import(q);",
        'export const named = () => import("../named.ts");',
      ].join("\n"),
    );
    write("named.ts", 'export const deep = () => import("./deep");');
    write("server.ts", "export {};");
    const misses = (allowed?: Map<string, string>) => unnamedImports(root, entries(root, ["entry"]), allowed).misses;

    expect(misses()).toEqual([
      "entry/main.mts imports import(p)",
      "entry/main.mts imports import(q)",
      'entry/main.mts imports import("../lazy")',
      'entry/main.mts imports import("../server-only")',
      // It walked into the module a dynamic import names.
      'named.ts imports import("./deep")',
    ]);

    const allowed = new Map([
      ['entry/main.mts imports import("../server-only")', "only the server calls it"],
      ["entry/main.mts imports import(p)", "a path found at run time"],
    ]);
    const { misses: left, used } = unnamedImports(root, entries(root, ["entry"]), allowed);
    expect(left).toEqual(["entry/main.mts imports import(q)", 'entry/main.mts imports import("../lazy")', 'named.ts imports import("./deep")']);
    expect([...used].sort()).toEqual([...allowed.keys()].sort());

    // An allowance for a dynamic import never lets a static one of the same path through.
    write("entry/main.mts", 'import "../server-only";');
    expect(misses(allowed)).toEqual(['entry/main.mts imports "../server-only"']);
  });
});
