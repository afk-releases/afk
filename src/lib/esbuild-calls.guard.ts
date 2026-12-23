import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { esbuildTakes, isEsbuild, isLoad, requiredBy, type Takes } from "./esbuild-takes.guard";
import { onTree, walkTree } from "./tree-walk.guard";

// A plain copy of the compiler's exports, as module-state.test.ts reads them: through the module runner's import, each `ts.isX` a walk calls costs about four times as much.
const TS: typeof ts = { ...ts };

/**
 * esbuild's service child reads no repo file in a recorded run (AFK-14875).
 * The read recorder leaves the child unrecorded where esbuild's own JS API
 * starts it (`isEsbuildService` in src/lib/read-recorder-children.mts), which
 * is sound only while every call through that API hands esbuild the source on
 * its stdin, as `transform` and `transformSync` do. A `build`, `buildSync` or
 * `context` call reads repo files through the same child, which no record
 * holds, so a narrowed `suite` run could skip a test file a change reaches.
 * Two ways in are held here: a module of the repo's own that imports esbuild
 * at run time, test files included, since the recorded suite runs them; and
 * an installed tsx whose dist takes from esbuild anything but its transforms
 * and version, read from its syntax so a minified bundle is read as it is,
 * and refused where any use can't be read.
 */

const ROOT = path.resolve(__dirname, "../..");
const SCANNED = ["src", "scripts", "plugin"];
const SOURCE = /\.(ts|tsx|mts|cts|js|mjs|cjs)$/;
const CAVEAT = "it would start esbuild's service, which reads repo files no record holds: see isEsbuildService's caveat in src/lib/read-recorder-children.mts";

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) sourceFiles(full, out);
    else if (SOURCE.test(name) && !name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

/** The module a node loads at run time, where it loads one: an import or re-export but a type-only one, `import x = require()`, `import()` or `require()`. */
function loads(n: ts.Node): ts.Node | undefined {
  if (TS.isImportDeclaration(n)) return n.importClause?.isTypeOnly ? undefined : n.moduleSpecifier;
  if (TS.isExportDeclaration(n)) return n.isTypeOnly ? undefined : n.moduleSpecifier;
  if (TS.isImportEqualsDeclaration(n)) return n.isTypeOnly ? undefined : requiredBy(n);
  return isLoad(n) ? n.arguments[0] : undefined;
}

/** Each line of a module that loads esbuild, or a path in it, at run time. */
export function esbuildImports(file: string, text: string, source = TS.createSourceFile(file, text, TS.ScriptTarget.Latest, true)): number[] {
  const lines: number[] = [];
  const visit = (n: ts.Node): void => {
    if (isEsbuild(loads(n))) lines.push(source.getLineAndCharacterOfPosition(n.getStart(source)).line + 1);
    TS.forEachChild(n, visit);
  };
  visit(source);
  return lines;
}

/** The members of esbuild's API that read files themselves rather than the source handed on stdin. */
const READING = new Set(["build", "buildSync", "context"]);

/** What each of the dist's files that names esbuild takes from it, by its path in the dist. */
function distTakes(dist: string): [string, Takes][] {
  const files = (readdirSync(dist, { recursive: true }) as string[]).filter((f) => /\.(js|mjs|cjs)$/.test(f)).sort();
  return files.flatMap((rel) => {
    const text = readFileSync(path.join(dist, rel), "utf8");
    return text.includes("esbuild") ? [[rel, esbuildTakes(rel, text)] as [string, Takes]] : [];
  });
}

/** The installed tsx at `dir`: its version, each call its dist makes to esbuild that the read recorder can't see past, in words, and every member it takes. */
export function tsxFindings(dir: string): { version: string; findings: string[]; members: string[] } {
  const pkg = path.join(dir, "package.json");
  if (!existsSync(pkg)) return { version: "none", findings: [`no tsx at ${dir}`], members: [] };
  const version = String((JSON.parse(readFileSync(pkg, "utf8")) as { version?: unknown }).version);
  const dist = path.join(dir, "dist");
  if (!existsSync(dist)) return { version, findings: [`tsx ${version} has no dist at ${dist}`], members: [] };
  const takes = distTakes(dist);
  const findings = takes.flatMap(([rel, t]) => [
    ...t.members.filter((m) => READING.has(m)).map((m) => `tsx ${version} dist/${rel} calls esbuild's ${m}`),
    ...t.unread.map((u) => `tsx ${version} dist/${rel} takes from esbuild what the guard can't read (${u})`),
  ]);
  const members = [...new Set(takes.flatMap(([, t]) => t.members))].sort();
  if (members.length === 0) findings.push(`tsx ${version}'s dist takes nothing from esbuild, so the guard read none of its calls`);
  return { version, findings, members };
}

const imports: string[] = [];
onTree({
  files: () => SCANNED.flatMap((dir) => sourceFiles(path.join(ROOT, dir))),
  read: (file, text, source) => {
    if (text.includes("esbuild")) imports.push(...esbuildImports(file, text, source()).map((line) => `${path.relative(ROOT, file)}:${line}`));
  },
});

describe("esbuild's calls the read recorder can't see (AFK-14875)", () => {
  it("are made by no module under src, scripts or plugin", () => {
    walkTree();
    expect(imports, `no module imports esbuild: ${CAVEAT}`).toEqual([]);
  });

  it("are made by no file of the installed tsx's dist, which takes only esbuild's transforms", () => {
    const tsx = tsxFindings(path.join(ROOT, "node_modules/tsx"));
    expect(tsx.findings, `tsx ${tsx.version} calls esbuild past its transforms: ${CAVEAT}`).toEqual([]);
    expect(tsx.members).toEqual(expect.arrayContaining(["transform", "transformSync"]));
  });

  it("finds every run-time form of an import of esbuild, and passes a type-only one", () => {
    const text = [
      'import { build } from "esbuild";',
      'import "esbuild";',
      'import * as e from "esbuild/lib/main.js";',
      'export { transform } from "esbuild";',
      'export * from "esbuild";',
      'import x = require("esbuild");',
      'const m = await import("esbuild");',
      'const r = require("esbuild");',
      'import type { BuildOptions } from "esbuild";',
      'export type { Plugin } from "esbuild";',
      'import type z = require("esbuild");',
      'const s = "esbuild"; import y from "esbuild-wasm";',
    ].join("\n");
    expect(esbuildImports("m.ts", text)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("reads what a file takes from esbuild, minified or not", () => {
    const takes = (text: string) => esbuildTakes("d.mjs", text);
    expect(takes('import{version as V,transformSync as F,transform as Z}from"esbuild";F(a);').members).toEqual(["transform", "transformSync", "version"]);
    expect(takes('const{transformSync:C}=await import("esbuild");')).toEqual({ members: ["transformSync"], unread: [] });
    expect(takes('var a=require("x"),Ne=require("esbuild");Ne.transformSync(s);Ne["version"];')).toEqual({ members: ["transformSync", "version"], unread: [] });
    expect(takes('require("a"),require("esbuild"),require("b");require("esbuild");import"esbuild";')).toEqual({ members: [], unread: [] });
    expect(takes('import{buildSync}from"esbuild";').members).toEqual(["buildSync"]);
    expect(takes('import*as e from"esbuild";e.context(o);').members).toEqual(["context"]);
    expect(takes('let n;n=require("esbuild");n.build(o);')).toEqual({ members: ["build"], unread: [] });
    expect(takes('require("esbuild").build(o);').members).toEqual(["build"]);
    expect(takes('import e = require("esbuild");e.build(o);').members).toEqual(["build"]);
    expect(takes('import type E from "esbuild";import{type Plugin,transform}from"esbuild";E.build(o);')).toEqual({ members: ["transform"], unread: [] });
    expect(takes('const e=require("esbuild");const{e:x}=o;o.e;({e:1});e.transform(s);')).toEqual({ members: ["transform"], unread: [] });
  });

  it("can't read a namespace passed on whole, a computed member, a rest binding, a whole re-export or a load it can't follow", () => {
    const unread = (text: string) => esbuildTakes("d.cjs", text).unread.length;
    expect(unread('const e=require("esbuild");run(e);')).toBe(1);
    expect(unread('const e=require("esbuild");e[k](o);')).toBe(1);
    expect(unread('const{transform,...rest}=require("esbuild");')).toBe(1);
    expect(unread('export*from"esbuild";')).toBe(1);
    expect(unread('wrap(require("esbuild"));')).toBe(1);
    expect(unread('import("esbuild").then((m)=>m.build(o));')).toBe(1);
    expect(unread('const e=require("esbuild");export{e};')).toBe(1);
  });

  it("fails on a tsx that calls build, buildSync or context, takes nothing it can read, or is missing", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "esbuild-guard-"));
    try {
      const tsx = (files: Record<string, string> | null) => {
        rmSync(dir, { recursive: true, force: true });
        mkdirSync(dir, { recursive: true });
        writeFileSync(path.join(dir, "package.json"), '{"version":"9.9.9"}');
        if (files === null) return tsxFindings(dir).findings;
        for (const [rel, text] of Object.entries(files)) {
          mkdirSync(path.dirname(path.join(dir, "dist", rel)), { recursive: true });
          writeFileSync(path.join(dir, "dist", rel), text);
        }
        return tsxFindings(dir).findings;
      };
      expect(tsx({ "a.mjs": 'import{transformSync}from"esbuild";', "cjs/b.cjs": 'const e=require("esbuild");e.transform(s);' })).toEqual([]);
      expect(tsx({ "a.mjs": 'import{transformSync,build}from"esbuild";' })).toEqual(["tsx 9.9.9 dist/a.mjs calls esbuild's build"]);
      expect(tsx({ "cjs/b.cjs": 'const e=require("esbuild");e.buildSync(o);' })).toEqual(["tsx 9.9.9 dist/cjs/b.cjs calls esbuild's buildSync"]);
      expect(tsx({ "c.mjs": 'const{context:x,transform}=await import("esbuild");' })).toEqual(["tsx 9.9.9 dist/c.mjs calls esbuild's context"]);
      expect(tsx({ "d.cjs": 'const e=require("esbuild");go(e);' })).toEqual(["tsx 9.9.9 dist/d.cjs takes from esbuild what the guard can't read (esbuild's namespace e passed on whole: go(e))", "tsx 9.9.9's dist takes nothing from esbuild, so the guard read none of its calls"]);
      expect(tsx({ "e.mjs": "export const transform = (s) => s;" })).toEqual(["tsx 9.9.9's dist takes nothing from esbuild, so the guard read none of its calls"]);
      expect(tsx(null)).toEqual([`tsx 9.9.9 has no dist at ${path.join(dir, "dist")}`]);
      expect(tsxFindings(path.join(dir, "gone")).findings).toEqual([`no tsx at ${path.join(dir, "gone")}`]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
