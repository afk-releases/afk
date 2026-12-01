import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

/**
 * Every e2e spec loads under Playwright (AFK-10023).
 *
 * `e2e` runs once a day on main and at no landing (AFK-5518), and Playwright
 * runs no test once one spec fails to load, so a change that stops a spec
 * loading lands green and empties the next daily run. The types can be sound
 * while the load fails: Playwright compiles afk to CommonJS, which refuses a
 * module reading `import.meta` anywhere in a spec's imports (AFK-10022). So
 * this lists e2e's tests as the daily run loads them, with `playwright test
 * --list`, which needs no browser and no server, and fails naming each spec
 * that doesn't load with the loader's error.
 */

const ROOT = path.resolve(__dirname, "../..");
const CLI = createRequire(import.meta.url).resolve("@playwright/test/cli");
// Under test-results, which git ignores, so a fixture's specs resolve @playwright/test from the root.
const SCRATCH = path.join(ROOT, "test-results");
// A cold listing took 5 to 7 s in a Do's pod (1 to 2 CPUs): a share of one CPU in pod `quick` can take several times that.
const LISTING_MS = 90_000;

type Report = {
  suites: { file: string }[];
  errors: { message?: string; stack?: string; location?: { file: string } }[];
};

/** Lists the tests a config's specs hold without running them, as Playwright's JSON report. */
function list(config: string, home: string): Promise<{ report: Report | null; code: number | null; stderr: string }> {
  const { E2E_BASE_URL: _given, ...env } = process.env;
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [CLI, "test", "-c", config, "--list", "--reporter=json"],
      { cwd: ROOT, env: { ...env, E2E_HOME: home, NO_COLOR: "1" }, maxBuffer: 64 * 1024 * 1024, timeout: LISTING_MS },
      (err, stdout, stderr) => {
        let report: Report | null = null;
        try {
          report = JSON.parse(stdout) as Report;
        } catch {
          // No report: the config itself didn't load, and stderr says why.
        }
        resolve({ report, code: err ? ((err as { code?: number }).code ?? 1) : 0, stderr });
      },
    );
  });
}

/**
 * The spec each load error came from: the last spec in its stack, since the
 * error's own place is where the loader stopped, often a module several
 * imports below the spec (delivery/eks.ts, for AFK-10022's two specs).
 */
function unloaded(report: Report, dir: string): string[] {
  return report.errors.map((e) => {
    const frames = [...(e.stack ?? "").matchAll(/\(?((?:\/|[A-Za-z]:\\)[^():\s]+\.spec\.[cm]?[jt]s):\d+:\d+\)?/g)].map((m) => m[1]);
    const file = frames.at(-1) ?? e.location?.file;
    const spec = file ? path.relative(dir, file) : "(no spec in its stack)";
    return `${spec}: ${(e.message ?? "").split("\n")[0]}`;
  });
}

/** The spec files a directory holds, as Playwright's default testMatch takes them. */
const specsIn = (dir: string) => readdirSync(dir).filter((name) => /\.(spec|test)\.[cm]?[jt]sx?$/.test(name)).sort();

const listed = (report: Report) => [...new Set(report.suites.map((s) => s.file))].sort();

const scratch: string[] = [];
const scratchDir = (name: string) => {
  mkdirSync(SCRATCH, { recursive: true });
  const dir = mkdtempSync(path.join(SCRATCH, `${name}-`));
  scratch.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

describe("e2e's specs", () => {
  it(
    "all load, as the daily run loads them",
    async () => {
      const e2e = path.join(ROOT, "e2e");
      const { report, code, stderr } = await list(path.join(e2e, "playwright.config.ts"), scratchDir("e2e-home"));
      expect(report, `e2e/playwright.config.ts didn't load:\n${stderr}`).not.toBeNull();
      expect(unloaded(report!, ROOT), "these e2e specs don't load under Playwright, so the daily e2e run would run no test").toEqual([]);
      expect(code, stderr).toBe(0);
      expect(listed(report!), "every spec in e2e/ is listed").toEqual(specsIn(e2e));
    },
    LISTING_MS + 10_000,
  );

  it(
    "fail it by name where one throws while it loads",
    async () => {
      const dir = scratchDir("e2e-loads");
      writeFileSync(path.join(dir, "playwright.config.ts"), "export default { testDir: __dirname };\n");
      writeFileSync(path.join(dir, "fine.spec.ts"), 'import { test } from "@playwright/test";\ntest("passes", () => {});\n');
      writeFileSync(path.join(dir, "deep.ts"), 'throw new Error("thrown while loading");\nexport const never = 1;\n');
      writeFileSync(path.join(dir, "throws.spec.ts"), 'import { test } from "@playwright/test";\nimport { never } from "./deep";\ntest("never runs", () => void never);\n');
      const { report, code } = await list(path.join(dir, "playwright.config.ts"), dir);
      expect(code).not.toBe(0);
      expect(unloaded(report!, dir)).toEqual(["throws.spec.ts: Error: thrown while loading"]);
    },
    LISTING_MS + 10_000,
  );
});
