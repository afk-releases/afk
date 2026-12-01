import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checker, summary, typecheck } from "./typecheck.mjs";

/**
 * scripts/typecheck.mjs, which `pnpm typecheck` and the `types` and
 * `mac-types` checks run (AFK-8638). Most cases run a stand-in for the
 * checker, a shell script that acts on the name of the config it is given,
 * so a pass, a failure and a signal can each be made; one runs TypeScript
 * 7's own checker over a fixture of two programs.
 */

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

function dir(files: Record<string, string>): string {
  const at = mkdtempSync(path.join(tmpdir(), "typecheck-"));
  dirs.push(at);
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(at, name), text);
  return at;
}

const FIGURES = "Files:              12\nLines:           3456\nMemory used:    7890K\nCheck time:      0.5s\nTotal time:      0.9s\n";

/** A stand-in checker: `-p fail.json` prints an error, `-p signal.json` ends on SIGTERM, anything else passes. */
function standIn(): { exe: string; cwd: string } {
  const cwd = dir({
    "checker.sh": `#!/bin/sh
case "$2" in
  fail.json) echo "a.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'."; printf '${FIGURES}'; exit 2 ;;
  signal.json) kill -TERM $$ ;;
  *) printf '${FIGURES}' ;;
esac
`,
  });
  chmodSync(path.join(cwd, "checker.sh"), 0o755);
  return { exe: path.join(cwd, "checker.sh"), cwd };
}

async function lines(configs: string[], at: { exe: string; cwd: string }): Promise<{ code: number; out: string[] }> {
  const out: string[] = [];
  const code = await typecheck(configs, { ...at, log: (s: string) => out.push(...s.split("\n")) });
  return { code, out };
}

describe("scripts/typecheck.mjs (AFK-8638)", () => {
  it("passes where every program passes, printing each one's size, time and line", async () => {
    const { code, out } = await lines(["a.json", "b.json"], standIn());
    expect(code).toBe(0);
    expect(out.filter((l) => l.startsWith("typecheck:")).map((l) => l.replace(/, .*/, ""))).toEqual(["typecheck: a.json passed", "typecheck: b.json passed"]);
    expect(out.filter((l) => /^(Files|Memory used|Total time):/.test(l))).toHaveLength(6);
  });

  it("fails where one program fails, and still runs and prints the one after it", async () => {
    const { code, out } = await lines(["fail.json", "b.json"], standIn());
    expect(code).toBe(1);
    expect(out).toContain("a.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'.");
    expect(out.filter((l) => l.startsWith("typecheck:")).map((l) => l.replace(/, .*/, ""))).toEqual(["typecheck: fail.json failed", "typecheck: b.json passed"]);
  });

  it("fails a program whose checker ends on a signal, saying so", async () => {
    const { code, out } = await lines(["signal.json"], standIn());
    expect(code).toBe(1);
    expect(out).toContain("typecheck: signal.json ended on SIGTERM");
    expect(out.at(-1)).toMatch(/^typecheck: signal\.json failed, /);
  });

  it("fails where the checker can't be started", async () => {
    const { code, out } = await lines(["a.json"], { exe: "/nonexistent/tsc", cwd: tmpdir() });
    expect(code).toBe(1);
    expect(out.at(-1)).toMatch(/^typecheck: a\.json failed, no resident peak read$/);
  });

  it("keeps every error and only the size and time of the checker's figures", () => {
    const out = `src/x.ts(3,1): error TS2554: Expected 1 arguments, but got 0.\n${FIGURES}`;
    expect(summary("tsconfig.lib.json", { out, ok: false, peak: 2048 }).split("\n")).toEqual([
      "src/x.ts(3,1): error TS2554: Expected 1 arguments, but got 0.",
      "Files:              12",
      "Memory used:    7890K",
      "Total time:      0.9s",
      "typecheck: tsconfig.lib.json failed, a resident peak of 2 MiB",
    ]);
  });

  it("names the platform package a missing checker needs", () => {
    expect(() => checker(dir({ "package.json": "{}" }), "aix", "ppc64")).toThrow("@typescript/typescript-aix-ppc64 is not installed");
  });

  it("runs TypeScript 7's checker over each program, failing on the one with an error", async () => {
    const cwd = dir({
      "good.ts": "export const n: number = 1;\n",
      "bad.ts": 'export const n: number = "one";\n',
      "good.json": JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [] }, files: ["good.ts"] }),
      "bad.json": JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [] }, files: ["bad.ts"] }),
    });
    const { code, out } = await lines(["bad.json", "good.json"], { exe: checker(), cwd });
    expect(code).toBe(1);
    expect(out.find((l) => l.includes("error TS"))).toBe("bad.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.");
    expect(out.filter((l) => l.startsWith("typecheck:")).map((l) => l.replace(/, .*/, ""))).toEqual(["typecheck: bad.json failed", "typecheck: good.json passed"]);
    expect(out.at(-1)).toMatch(/^typecheck: good\.json passed, (a resident peak of \d+ MiB|no resident peak read)$/);
  });
});
