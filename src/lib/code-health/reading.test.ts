import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { CheckContext, CheckOutcome, CheckPlace, ReadOutcome } from "../check-place/shared";
import type { Product, ProductRepo } from "../domain/products";
import { PEAK_MARK, SAY_PEAK } from "../memory-peak";
import { runLocally } from "./local-pod.fixture";
import { CODE_HEALTH_IMAGE, readCodeHealth, readingCheck, READING_EXITS, readingStopped } from "./reading";

/**
 * A code-health reading at a check place (AFK-10364): its pod's own check,
 * its report read into findings, and each way it can end without one ending
 * as `failed` in words, never thrown, and touching nothing a secrets scan
 * beside it gave.
 */

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function fixture(): { dir: string; base: string; head: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-health-reading-"));
  dirs.push(dir);
  git(dir, "init", "-q", "-b", "main");
  const write = (f: string, text: string) => {
    mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    writeFileSync(path.join(dir, f), text);
  };
  write("a.ts", "export function a(x: number) {\n  return x;\n}\n");
  git(dir, "add", "-A");
  git(dir, ...AUTHOR, "commit", "-qm", "base");
  const base = git(dir, "rev-parse", "HEAD");
  write("a.ts", `export function a(x: number) {\n${Array.from({ length: 9 }, (_, i) => `  if (x === ${i}) x++;`).join("\n")}\n  return x;\n}\n`);
  git(dir, "add", "-A");
  git(dir, ...AUTHOR, "commit", "-qm", "head");
  return { dir, base, head: git(dir, "rev-parse", "HEAD") };
}

const product = { id: "p", name: "Fixture", slug: "fixture", clientId: "c", repos: [] } as unknown as Product;
const repo = { name: "fixture" } as unknown as ProductRepo;
const ctxOf = (dir: string) => ({ product, repo, clone: dir, bare: dir, mainSha: "", landingId: null, sessionId: null, trigger: "schedule" as const, shell: {} });

/** A place whose read run is `read`, and whose checks run as `run`, as the secrets scan's do. */
function place(read: CheckPlace["readReport"], run: CheckPlace["run"] = async () => []): CheckPlace {
  return { where: "cell", run, readReport: read } as unknown as CheckPlace;
}

describe("a code-health reading at a check place", () => {
  it("runs one check of its own in the pinned interpreter, with no setup, on the cell's own pool, over the hub's tree", async () => {
    const { dir, base, head } = fixture();
    const asked: { ctx: CheckContext; image: string | null; run: string | null; cellPool?: boolean; setup?: boolean }[] = [];
    const r = await readCodeHealth(
      place(async (ctx, file, check) => {
        asked.push({ ctx, image: check.image, run: check.run, cellPool: check.cellPool, setup: check.setup });
        expect(file.setup).toEqual([]);
        return runLocally(dir, ctx.tree!.sha, check);
      }),
      ctxOf(dir),
      head,
      base,
    );
    if ("failed" in r) throw new Error(r.failed);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ image: CODE_HEALTH_IMAGE, cellPool: true, setup: false });
    expect(asked[0].ctx.sha).toBe(head);
    expect(asked[0].ctx.tree?.sha).not.toBe(head);
    expect(asked[0].run).toBe("cd /tmp && exec python3 -I /work/tool/code_health.py /work/read.list /work/code-health.csv --duplicates --digests");
    expect(CODE_HEALTH_IMAGE).toMatch(/^python:3\.13\.18-slim@sha256:[0-9a-f]{64}$/);
    expect(r.findings.functions.map((f) => [f.name, f.figures.map((g) => [g.key, g.before, g.after])])).toEqual([["a", [["complexity", 1, 10]]]]);
  });

  it("reads a repo whole without duplicates or digests, given the longer time", () => {
    expect(readingCheck("whole").check.run).not.toMatch(/--duplicates|--digests/);
    expect(readingCheck("whole").check.timeoutMs).toBeGreaterThan(readingCheck("change").check.timeoutMs);
  });

  it("says a whole reading's pod peak as it ends, keeping the script's exit, and keeps it on the reading; a change's says none", async () => {
    const { dir, base, head } = fixture();
    expect(readingCheck("whole").check.run).toBe(`cd /tmp && python3 -I /work/tool/code_health.py /work/read.list /work/code-health.csv; s=$?; ${SAY_PEAK}; exit $s`);
    expect(readingCheck("change").check.run).not.toContain(PEAK_MARK);
    const stopped = await runLocally(dir, head, { run: readingCheck("whole").check.run!.replace("python3 -I", "false"), report: "x" });
    expect(stopped).toMatchObject({ state: "failed", exitCode: 1 });
    const whole = await readCodeHealth(
      place(async (ctx, _file, check) => {
        const out = await runLocally(dir, ctx.tree!.sha, check);
        // The suite's machine says its own peak; the cell's pod says the pod's.
        return { ...out, output: `${PEAK_MARK} 197132288\n` };
      }),
      ctxOf(dir),
      head,
      null,
    );
    expect(whole).toMatchObject({ head, base: null, peakBytes: 197132288 });
    const change = await readCodeHealth(place(async (ctx, _file, check) => ({ ...(await runLocally(dir, ctx.tree!.sha, check)), output: `${PEAK_MARK} 1\n` })), ctxOf(dir), head, base);
    expect(change).not.toHaveProperty("peakBytes");
  });

  const ended: [string, ReadOutcome, RegExp][] = [
    ["killed at its limit", { state: "failed", output: "", report: null, killed: "the pod was killed at its 512 MiB limit" }, /couldn't finish, as the pod was killed at its 512 MiB limit/],
    ["timed out", { state: "timed_out", output: "", report: null }, /timed out before it finished/],
    ["kept waiting for room", { state: "error", output: "", report: null, room: true }, /waited for room in its cell past its bound/],
    ["couldn't be run by its place", { state: "error", output: "the cell agent didn't answer", report: null }, /^the code-health reading couldn't run:\nthe cell agent didn't answer$/],
    ["stopped where lizard wouldn't import", { state: "failed", output: "", report: null, exitCode: 4 }, /exit 4: lizard's modules wouldn't import from the wheels/],
    ["stopped by afk's script", { state: "failed", output: "", report: { missing: "none" }, exitCode: 3 }, /exit 3: afk's script couldn't read its list or write its report/],
    ["passed with no report", { state: "passed", output: "", report: { missing: "the check wrote no report at code-health.csv" } }, /gave no report \(the check wrote no report/],
    ["passed with a garbled report", { state: "passed", output: "", report: { text: '"function","head"\n' } }, /isn't one the hub reads/],
  ];

  for (const [how, outcome, words] of ended) {
    it(`ends failed, in words, where its pod ${how}`, async () => {
      const { dir, base, head } = fixture();
      const r = await readCodeHealth(place(async () => outcome), ctxOf(dir), head, base);
      expect("failed" in r && r.failed).toMatch(words);
    });
  }

  it("ends failed where its place throws, rather than throwing itself", async () => {
    const { dir, base, head } = fixture();
    const r = await readCodeHealth(place(async () => { throw new Error("the cell's agent is gone"); }), ctxOf(dir), head, base);
    expect(r).toEqual({ failed: "the code-health reading couldn't run: the cell's agent is gone" });
  });

  it("leaves a secrets scan run beside it as gitleaks gave it, whether the reading is killed, times out or fails", async () => {
    const { dir, base, head } = fixture();
    const found: CheckOutcome = { name: "secrets", state: "failed", output: "Finding: aws-access-token", exitCode: 42 };
    for (const outcome of ended.map(([, o]) => o)) {
      const at = place(async () => outcome, async () => [{ ...found }]);
      const [secrets, reading] = await Promise.all([at.run(ctxOf(dir) as unknown as CheckContext, { checks: [] } as never, []), readCodeHealth(at, ctxOf(dir), head, base)]);
      expect(secrets).toEqual([found]);
      expect("failed" in reading).toBe(true);
    }
  });

  it("names each exit the script can take, none of them lizard's own", () => {
    expect(Object.keys(READING_EXITS)).toEqual(["1", "3", "4"]);
    expect(readingStopped({ state: "failed", exitCode: 137 })).toBe("stopped with exit 137");
  });
});
