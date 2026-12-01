import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Nothing imports date-fns through its barrel (AFK-489).
 *
 * Importing a function from the package's root, `"date-fns"`, loads every one
 * of date-fns's ~250 modules. Next trims that in a build, but vitest loads the barrel natively
 * and afresh in every test file, and the domain model reached nearly all of them:
 * at 276 files it was 85 s of the PGlite suite's 148 s of import, about 450 ms
 * a file. Each function has its own entry, `date-fns/format`, which loads only
 * what that function needs.
 */

const ROOT = path.resolve(__dirname, "../..");
const SCANNED = ["src", "scripts", "runner"];

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) sourceFiles(full, out);
    else if (/\.(ts|tsx|mts|js|mjs)$/.test(name) && !name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

describe("date-fns imports", () => {
  it("names a function's own entry, never the barrel", () => {
    const offenders = SCANNED.flatMap((dir) => sourceFiles(path.join(ROOT, dir)))
      .filter((file) => /from\s+["']date-fns["']|import\(\s*["']date-fns["']\s*\)/.test(readFileSync(file, "utf8")))
      .map((file) => path.relative(ROOT, file));
    expect(offenders).toEqual([]);
  });
});
