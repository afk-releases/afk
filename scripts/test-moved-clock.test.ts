import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

/**
 * scripts/test-moved-clock.sh, what `pnpm test:moved-clock` runs (AFK-8880):
 * the files with the clock moved, once east of UTC and once west of it,
 * against a stand-in `vitest` that prints how it was run and fails in the
 * zones a test names.
 */

const SCRIPT = path.resolve(import.meta.dirname, "test-moved-clock.sh");
const bin = mkdtempSync(path.join(tmpdir(), "moved-clock-"));
writeFileSync(path.join(bin, "vitest"), `#!/bin/sh\necho "vitest TZ=$TZ shift=$AFK_CLOCK_SHIFT_MS $*"\ncase " $FAIL_IN " in *" $TZ "*) exit 1;; esac\n`);
chmodSync(path.join(bin, "vitest"), 0o755);
afterAll(() => rmSync(bin, { recursive: true, force: true }));

function run(failIn: string, ...args: string[]) {
  return spawnSync("sh", [SCRIPT, ...args], { cwd: bin, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAIL_IN: failIn } });
}

describe("test-moved-clock.sh", () => {
  it("runs the files at Chatham then Honolulu, the clock moved and no retry, and passes where both pass", () => {
    const r = run("", "src/a.test.ts", "-t", "a case");
    expect(r.status).toBe(0);
    expect(r.stdout.split("\n").filter((l) => l.startsWith("vitest "))).toEqual([
      "vitest TZ=Pacific/Chatham shift=300180000 run --retry=0 src/a.test.ts -t a case",
      "vitest TZ=Pacific/Honolulu shift=300180000 run --retry=0 src/a.test.ts -t a case",
    ]);
    expect(r.stdout.trimEnd().split("\n").at(-1)).toBe("[afk] test:moved-clock: passed in Pacific/Chatham and Pacific/Honolulu");
  });

  it("runs Honolulu after Chatham fails, fails, and names the zone that failed last", () => {
    const r = run("Pacific/Chatham", "src/a.test.ts");
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("vitest TZ=Pacific/Honolulu");
    expect(r.stdout.trimEnd().split("\n").at(-1)).toBe("[afk] test:moved-clock: failed in Pacific/Chatham");
  });

  it("names both zones where both fail, and only Honolulu where it alone fails", () => {
    expect(run("Pacific/Chatham Pacific/Honolulu").stdout.trimEnd().split("\n").at(-1)).toBe("[afk] test:moved-clock: failed in Pacific/Chatham Pacific/Honolulu");
    const west = run("Pacific/Honolulu");
    expect(west.status).toBe(1);
    expect(west.stdout.trimEnd().split("\n").at(-1)).toBe("[afk] test:moved-clock: failed in Pacific/Honolulu");
  });
});
