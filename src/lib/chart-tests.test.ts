import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CHART_TESTS } from "../../vitest.config.mts";

/**
 * Every test that skips without helm is in the `charts` project (AFK-6789).
 *
 * The suite's image has no helm, so a chart test left in `app` skips on every
 * landing and holds nothing: AFK-6718's values change broke
 * hub-backups-chart.test.ts on main unseen. The `charts` check runs the
 * project with helm on its PATH, so a file that gates on helm belongs in
 * `CHART_TESTS` (vitest.config.mts), and an entry there names a file that is.
 */

const ROOT = path.resolve(__dirname, "../..");
/** Not vitest's: e2e/ is Playwright's, docs/ holds no code, mac-agent/ is the Mac agent's own project. */
const SKIPPED = new Set(["node_modules", "e2e", "docs", "mac-agent"]);
/** How a test file gates a test or a block on helm being on the machine. */
const HELM_GATE = /\.(skipIf\(\s*!\s*helm\b|runIf\(\s*helm\b)/;

function testFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIPPED.has(name) || name.startsWith(".")) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) testFiles(full, out);
    else if (/\.test\.m?ts$/.test(name)) out.push(path.relative(ROOT, full).split(path.sep).join("/"));
  }
  return out;
}

describe("the charts project", () => {
  it("lists every test file that skips without helm", () => {
    const gated = testFiles(ROOT).filter((f) => HELM_GATE.test(readFileSync(path.join(ROOT, f), "utf8")));
    expect(gated.length).toBeGreaterThan(0);
    expect(gated.filter((f) => !CHART_TESTS.includes(f))).toEqual([]);
  });

  it("lists only files that are there", () => {
    expect(CHART_TESTS.filter((f) => !existsSync(path.join(ROOT, f)))).toEqual([]);
  });
});
