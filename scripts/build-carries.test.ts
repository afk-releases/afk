import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { dynamicWarnings, firstTypeError, globRegExp, strays, verdict } from "./build-carries.mjs";

/**
 * scripts/build-carries.mjs (AFK-3758): what `pnpm build` and serve.sh run
 * `next build` through, which fails a build that traces more of the repo
 * than next.config.ts's outputFileTracingIncludes names.
 */

const sh = promisify(execFile);
const WRAPPER = path.join(import.meta.dirname, "build-carries.mjs");

// As Next 16 prints a Turbopack warning (formatIssue in next/dist/shared/lib/turbopack/utils.js), colours included.
const WARNING = [
  "./src/lib/pod-peaks.ts:59:63",
  "\x1b[1m\x1b[33mWarning\x1b[39m: Dynamic filesystem access causes tracing of the whole project\x1b[22m",
  "  57 |   const names = ...",
  "> 59 |   for (const name of names) sidecars[name] = readBytes(path.join(dirs.meter, name), read);",
  "",
  "Import trace:",
  "  App Route:",
  "    ./src/lib/pod-peaks.ts",
  "    ./src/app/api/cells/route.ts",
  "",
].join("\n");

describe("a build's output read for Dynamic filesystem access", () => {
  it("names each warning by the file and line of its header, not its import traces", () => {
    const second = WARNING.replace("./src/lib/pod-peaks.ts:59:63", "./src/lib/screens.ts:135:30");
    expect(dynamicWarnings(`▲ Next.js 16\n${WARNING}${second}✓ Compiled`)).toEqual(["src/lib/pod-peaks.ts:59", "src/lib/screens.ts:135"]);
  });

  it("reads none in a clean build", () => {
    expect(dynamicWarnings("▲ Next.js 16\n✓ Compiled successfully in 48s\n./src/lib/x.ts:1:1\nWarning: something else\n")).toEqual([]);
  });
});

describe("the standalone's files read against the globs Next built with", () => {
  const globs = ["./plugin/**", "./runner/*.{mts,mjs}", "./src/lib/clip-core.ts", "./src/lib/store/pg-migrations/**", "./node_modules/.pnpm/sharp@1/node_modules/@img/**"];

  it("matches a brace glob, a ** glob with dotfiles under it, and a file named outright", () => {
    expect(globRegExp("./runner/*.{mts,mjs}").test("runner/runner.mts")).toBe(true);
    expect(globRegExp("./runner/*.{mts,mjs}").test("runner/aws-session.mjs")).toBe(true);
    expect(globRegExp("./runner/*.{mts,mjs}").test("runner/runner.test.ts")).toBe(false);
    expect(globRegExp("./runner/*.{mts,mjs}").test("runner/deep/x.mts")).toBe(false);
    expect(globRegExp("./plugin/**").test("plugin/afk/.claude-plugin/plugin.json")).toBe(true);
    expect(globRegExp("./src/lib/clip-core.ts").test("src/lib/clip-coreXts")).toBe(false);
  });

  it("lets through what Next writes itself, and names every other file no glob matches", () => {
    const files = [
      "server.js",
      "package.json",
      "plugin/afk/skills/do-todo/SKILL.md",
      "runner/runner.mts",
      "src/lib/clip-core.ts",
      "src/lib/store/pg-migrations/README.md",
      ".git/HEAD",
      "docs/store/architecture/releasing-afk.md",
      "src/lib/lander.ts",
      "next.config.ts",
    ];
    expect(strays(files, globs)).toEqual([".git/HEAD", "docs/store/architecture/releasing-afk.md", "src/lib/lander.ts", "next.config.ts"]);
  });
});

describe("the verdict", () => {
  it("is nothing for a build that carries only what it should", () => {
    expect(verdict([], [])).toEqual([]);
  });

  it("names the warnings, the strays by count with the first few, and the remedy, in a few lines", () => {
    const stray = Array.from({ length: 40 }, (_, i) => `docs/f${i}.md`).concat([".git/HEAD"]);
    const lines = verdict(["src/lib/pod-peaks.ts:59"], stray);
    expect(lines).toHaveLength(5);
    expect(lines[1]).toContain("src/lib/pod-peaks.ts:59");
    expect(lines[2]).toContain("41 repo files");
    expect(lines[2]).toContain("docs, .git");
    expect(lines[3]).toContain("and 36 more");
    expect(lines[4]).toContain("turbopackIgnore");
    expect(lines[4]).toContain("What a build carries");
  });
});

describe("a failed build's first type error", () => {
  it("is its header and the lines under it", () => {
    const out = `${WARNING}Failed to compile.\n\n./src/lib/a.ts:3:7\nType error: Type 'string' is not assignable to type 'number'.\n\n  1 | x\n> 3 | const n: number = "";\n\nNext.js build worker exited with code: 1\n`;
    expect(firstTypeError(out)).toBe("./src/lib/a.ts:3:7\nType error: Type 'string' is not assignable to type 'number'.");
  });

  it("is none where the build failed otherwise", () => {
    expect(firstTypeError("Error: something\n")).toBeNull();
  });
});

describe("the wrapper around a build", () => {
  function tree(standalone: string[]): string {
    const d = mkdtempSync(path.join(tmpdir(), "afk-build-carries-"));
    const config = { config: { outputFileTracingIncludes: { "/**": ["./runner/*.{mts,mjs}"] } } };
    mkdirSync(path.join(d, ".next"), { recursive: true });
    writeFileSync(path.join(d, ".next/required-server-files.json"), JSON.stringify(config));
    for (const f of ["server.js", "node_modules/next/x.js", ".next/server/app.js", ...standalone]) {
      mkdirSync(path.dirname(path.join(d, ".next/standalone", f)), { recursive: true });
      writeFileSync(path.join(d, ".next/standalone", f), "");
    }
    return d;
  }
  const run = async (d: string, script: string) =>
    sh(process.execPath, [WRAPPER, process.execPath, "-e", script], { cwd: d }).then(
      (r) => ({ code: 0, out: r.stdout + r.stderr }),
      (e: { code: number; stdout: string; stderr: string }) => ({ code: e.code, out: e.stdout + e.stderr }),
    );

  it("passes a clean build, and ends on saying so", async () => {
    const d = tree(["runner/runner.mts"]);
    try {
      const r = await run(d, "console.log('✓ Compiled')");
      expect(r.code).toBe(0);
      expect(r.out.trim().split("\n").at(-1)).toContain("only what next.config.ts names");
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("fails a build that printed the warning or carries a stray, with the verdict last", async () => {
    const d = tree(["runner/runner.mts", ".git/HEAD"]);
    try {
      const r = await run(d, `process.stderr.write(${JSON.stringify(WARNING)})`);
      expect(r.code).toBe(1);
      const tail = r.out.trim().split("\n").slice(-5).join("\n");
      expect(tail).toContain("src/lib/pod-peaks.ts:59");
      expect(tail).toContain(".git/HEAD");
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("keeps a failed build's exit code, and ends on its first type error", async () => {
    const d = tree([]);
    try {
      const r = await run(d, `console.error(${JSON.stringify(`${WARNING}./src/lib/a.ts:3:7\nType error: no.\n\nmore`)}); process.exit(3)`);
      expect(r.code).toBe(3);
      expect(r.out.trim().split("\n").slice(-2).join("\n")).toBe("./src/lib/a.ts:3:7\nType error: no.");
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});
