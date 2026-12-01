import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * Every file outside mac-agent/ whose imports reach it is the Mac agent's
 * program's, and no program of the app's (AFK-9785).
 *
 * tsconfig.json is the program `next build` type-checks, under Next's global
 * types, where the Mac agent doesn't type-check: AFK-9659's
 * mac-refusal-words.test.ts, missing from its exclude, took mac-agent/agent.mts
 * and helper.mts into it and broke the local sample's hub image, the only
 * build that runs Next's check. So a file that imports into mac-agent/,
 * directly or through other files, is in tsconfig.json's exclude and
 * tsconfig.tests.json's, and in mac-agent/tsconfig.json's include, where
 * `mac-types` checks it.
 */

const ROOT = path.resolve(__dirname, "../..");
const MAC = "mac-agent/";
/** Not the app's: dependencies, docs, the chart's files, and the Mac agent itself. */
const SKIPPED = new Set(["node_modules", "docs", "deploy/integration/chart/files", "mac-agent"]);
const SOURCE = /\.(ts|tsx|mts)$/;
/** A static import or re-export, a side-effect import, or a dynamic `import(...)`. */
const IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|^\s*import\s+)["']([^"']+)["']/gm;

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (SKIPPED.has(rel(full)) || name.startsWith(".")) continue;
    if (statSync(full).isDirectory()) sources(full, out);
    else if (SOURCE.test(name)) out.push(rel(full));
  }
  return out;
}

function rel(full: string): string {
  return path.relative(ROOT, full).split(path.sep).join("/");
}

/** The repo file a relative or `@/` specifier names, where it names one. */
function resolve(from: string, spec: string): string | null {
  const base = spec.startsWith("@/") ? path.join(ROOT, "src", spec.slice(2)) : spec.startsWith(".") ? path.resolve(ROOT, path.dirname(from), spec) : null;
  if (!base) return null;
  for (const c of [base, `${base}.ts`, `${base}.tsx`, `${base}.mts`, path.join(base, "index.ts")]) {
    if (existsSync(c) && statSync(c).isFile()) return rel(c);
  }
  return null;
}

/** The files a tsconfig's program takes as roots, as tsc reads its include and exclude. */
function roots(config: string): Set<string> {
  const file = path.join(ROOT, config);
  const { config: json } = ts.readConfigFile(file, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(json, ts.sys, path.dirname(file), undefined, file);
  return new Set(parsed.fileNames.map((f) => rel(f)));
}

/** Every file outside mac-agent/ that reaches it, directly or through other files outside it. */
function reachingMac(): string[] {
  const imports = new Map<string, string[]>();
  for (const f of sources(ROOT)) {
    const text = readFileSync(path.join(ROOT, f), "utf8");
    imports.set(f, [...text.matchAll(IMPORT)].map((m) => resolve(f, m[1])).filter((t): t is string => t !== null));
  }
  const reaches = new Set([...imports].filter(([, to]) => to.some((t) => t.startsWith(MAC))).map(([f]) => f));
  for (let grew = true; grew; ) {
    grew = false;
    for (const [f, to] of imports) {
      if (!reaches.has(f) && to.some((t) => reaches.has(t))) {
        reaches.add(f);
        grew = true;
      }
    }
  }
  return [...reaches].sort();
}

describe("the files that reach mac-agent/", () => {
  const reaching = reachingMac();

  it("are found", () => {
    expect(reaching).toContain("src/lib/mac-service/forwards.test.ts");
  });

  it("are in no program the app's typecheck or Next's build reads", () => {
    for (const config of ["tsconfig.json", "tsconfig.tests.json"]) {
      const taken = roots(config);
      expect(reaching.filter((f) => taken.has(f)).map((f) => `${config}: ${f}`)).toEqual([]);
    }
  });

  it("are in the Mac agent's program", () => {
    const taken = roots("mac-agent/tsconfig.json");
    expect(reaching.filter((f) => !taken.has(f))).toEqual([]);
  });
});
