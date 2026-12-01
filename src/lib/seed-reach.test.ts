import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// The hub's fixture seed runs from the hub image (images/hub/Dockerfile), as
// seed/hub-seed.mjs beside the standalone server, not on the suite's
// toolchain (AFK-4880). So every program the seed's own files run must be one
// the image's hub stage installs, and every file they read by its source path
// must be one the server's trace carries there (next.config.ts's
// outputFileTracingIncludes). The calls inside the src/lib modules the seed
// imports are not read here; a pinned copy, which runs the seed in the image,
// proves those.
const ROOT = path.resolve(__dirname, "../..");
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

/** The seed's own files: its two scripts and the e2e and hub-seed-* modules they import, followed. */
function seedFiles(): string[] {
  const seen = new Set<string>();
  const walk = (rel: string) => {
    if (seen.has(rel)) return;
    seen.add(rel);
    for (const [, spec] of read(rel).matchAll(/(?:from|import)\s*\(?\s*["'](\.[^"']+)["']/g)) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec));
      if (!/^(e2e\/|src\/lib\/hub-seed-)/.test(target)) continue;
      const file = [target, `${target}.ts`, `${target}.mts`].find((f) => existsSync(path.join(ROOT, f)) && !f.endsWith("/"));
      if (file) walk(file);
    }
  };
  walk("scripts/hub-seed.mts");
  walk("scripts/seed-tier.mts");
  return [...seen];
}

/** The programs images/hub/Dockerfile's hub stage installs: its apt-get packages and the binaries it installs. */
function hubPrograms(): Set<string> {
  const dockerfile = read("images/hub/Dockerfile");
  const stage = dockerfile.slice(dockerfile.search(/^FROM .* AS hub$/m));
  const programs = new Set<string>();
  for (const [, list] of stage.matchAll(/apt-get install -y --no-install-recommends ([^\\&\n]+)/g)) {
    for (const p of list.trim().split(/\s+/)) programs.add(p);
  }
  for (const [, target] of stage.matchAll(/install -m 755 \S+ (\S+)/g)) programs.add(path.basename(target));
  return programs;
}

const RUNS = new Set(["execFileSync", "execFile", "execSync", "exec", "spawn", "spawnSync"]);

/** Each call that runs a program in a file: its line and the program, or null where it isn't a literal. */
function programCalls(rel: string): { line: number; program: string | null }[] {
  const source = ts.createSourceFile(rel, read(rel), ts.ScriptTarget.Latest, true);
  const out: { line: number; program: string | null }[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && RUNS.has(node.expression.text)) {
      const first = node.arguments[0];
      const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
      // The node binary the base image runs, as hub-seed runs seed-tier.
      const program =
        first && (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first)) ? first.text
        : first && first.getText(source) === "process.execPath" ? "node"
        : null;
      // exec and execSync take a shell line: its program is the first word.
      out.push({ line, program: program && /^exec(Sync)?$/.test(node.expression.text) ? program.split(/\s+/)[0] : program });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

/** Each file a seed file reads by its source path: `new URL("<relative>", import.meta.url)`, repo-relative. */
function sourcePathReads(rel: string): { line: number; file: string }[] {
  const source = ts.createSourceFile(rel, read(rel), ts.ScriptTarget.Latest, true);
  const out: { line: number; file: string }[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isNewExpression(node) && node.expression.getText(source) === "URL" && node.arguments?.length === 2) {
      const [spec, base] = node.arguments;
      if (base.getText(source) === "import.meta.url" && ts.isStringLiteral(spec)) {
        out.push({ line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1, file: path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec.text)) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

/** The globs next.config.ts traces in beside the server, repo-relative. */
function tracedGlobs(): string[] {
  const config = read("next.config.ts");
  const block = config.slice(config.indexOf("outputFileTracingIncludes"));
  return [...block.matchAll(/^\s*"\.\/([^"]+)",/gm)].map(([, glob]) => glob);
}

describe("what the hub's fixture seed reaches in the hub image (AFK-4880)", () => {
  const files = seedFiles();

  it("reads the seed's own files", () => {
    expect(files).toEqual(expect.arrayContaining(["scripts/hub-seed.mts", "scripts/seed-tier.mts", "src/lib/hub-seed-keep.ts", "e2e/journeys-seed.ts"]));
  });

  it("runs only programs the hub image installs", () => {
    const programs = hubPrograms();
    expect([...programs]).toEqual(expect.arrayContaining(["git", "openssl", "kubectl"]));
    programs.add("node");
    const outside = files.flatMap((rel) =>
      programCalls(rel)
        .filter((c) => c.program === null || !programs.has(c.program))
        .map((c) => `${rel}:${c.line} runs ${c.program ?? "a program not written as a literal"}`),
    );
    expect(outside).toEqual([]);
  });

  it("reads by source path only files the server's trace carries beside it", () => {
    const globs = tracedGlobs();
    const reads = files.flatMap((rel) => sourcePathReads(rel).map((r) => ({ ...r, rel })));
    expect(reads.map((r) => r.file)).toContain("src/lib/fixtures/playwright-still-blob.zip");
    const untraced = reads
      .filter((r) => !existsSync(path.join(ROOT, r.file)) || !globs.some((g) => path.matchesGlob(r.file, g)))
      .map((r) => `${r.rel}:${r.line} reads ${r.file}`);
    expect(untraced).toEqual([]);
  });
});
