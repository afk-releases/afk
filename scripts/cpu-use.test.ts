import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CHECKS_PATH, parseChecks } from "../src/lib/checks";

/**
 * scripts/cpu-use.sh, the wrapper afk's checks run their commands through
 * (AFK-4325): it prints what the container spent and keeps the command's
 * status, so a failing check still fails, and the memory it held (AFK-5293).
 */

const WT = path.resolve(import.meta.dirname, "..");
const SCRIPT = path.join(WT, "scripts/cpu-use.sh");

function run(command: string) {
  return spawnSync("sh", [SCRIPT, command], { cwd: tmpdir(), encoding: "utf8" });
}

describe("cpu-use.sh", () => {
  it("prints the anonymous memory the command held at its peak (AFK-5293)", () => {
    const r = run("node -e 'const b = Buffer.alloc(300 * 1024 ** 2, 1); setTimeout(() => console.log(b.length), 2500)'");
    expect(r.status).toBe(0);
    const m = /\[afk\] memory: anon peak (\d+\.\d\d) GiB/.exec(r.stdout);
    if (!m) return; // a place with no cgroup v2 file says so, as the first test reads
    expect(Number(m[1])).toBeGreaterThanOrEqual(0.29);
  });

  it("names the container's memory limit before the held peak, as the landing-speed reading reads it (AFK-5645)", () => {
    const r = run("true");
    expect(r.status).toBe(0);
    const m = /\[afk\] memory: anon peak [^\n]*; memory\.max ([^;\n]+); held peak [^\n]+$/m.exec(r.stdout);
    if (!m) return; // a place with no cgroup v2 file says so, as the first test reads
    const max = readFileSync("/sys/fs/cgroup/memory.max", "utf8").trim();
    expect(m[1]).toBe(max === "max" ? "max" : `${(Number(max) / 1024 ** 3).toFixed(2)} GiB`);
  });

  it("prints the held peak after the limit, the anon with dirty, writeback and shmem pages, so at no less than the anon (AFK-9259)", () => {
    const r = run("node -e 'const b = Buffer.alloc(200 * 1024 ** 2, 1); setTimeout(() => console.log(b.length), 2500)'");
    expect(r.status).toBe(0);
    const m = /\[afk\] memory: anon peak (\d+\.\d\d) GiB, [^\n]*; held peak (\d+\.\d\d) GiB$/m.exec(r.stdout);
    if (!m) return; // a place with no cgroup v2 file says so, as the first test reads
    expect(Number(m[2])).toBeGreaterThanOrEqual(Number(m[1]));
  });

  it("runs the command with core dumps off, so a crash leaves no core in the checkout (AFK-14815)", () => {
    // From the defect's state: the soft limit raised to the hard one, as the checks' pods had it when a guard's crash left a core in /work.
    const r = spawnSync("sh", ["-c", `ulimit -S -c "$(ulimit -H -c)" 2>/dev/null; ulimit -c; sh ${SCRIPT} 'ulimit -c'`], { cwd: tmpdir(), encoding: "utf8" });
    expect(r.status).toBe(0);
    const [before, inside] = r.stdout.split("\n");
    if (before === "0") return; // a place whose hard limit is 0 writes no core either way, so has nothing to show
    expect(inside).toBe("0");
  });

  it("lets go of its caller's pipe as it exits, with no sampler's sleep still holding it (AFK-14819)", async () => {
    if (!existsSync("/sys/fs/cgroup/memory.stat")) return; // no sampler starts where there is no memory.stat
    // Timed from the wrapper's exit to its pipes closing, so a throttled pod's slow forks before the exit don't count.
    const child = spawn("sh", [SCRIPT, "true"], { cwd: tmpdir(), stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.resume();
    child.stderr.resume();
    let exitedAt = 0;
    child.on("exit", () => (exitedAt = performance.now()));
    const status = await new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
    expect(status).toBe(0);
    expect(performance.now() - exitedAt).toBeLessThan(500);
  });

  it("runs the command, keeps its output and prints one cpu line after it", () => {
    const r = run("echo hello && echo there");
    expect(r.status).toBe(0);
    const lines = r.stdout.trimEnd().split("\n");
    expect(lines.slice(0, 2)).toEqual(["hello", "there"]);
    expect(lines).toHaveLength(4);
    expect(lines[3]).toMatch(/^\[afk\] memory: (anon peak \d+\.\d\d GiB, sampled each second; memory\.peak [^;]+; memory\.max (\d+\.\d\d GiB|max|none); held peak \d+\.\d\d GiB|no cgroup v2 memory\.stat here)$/);
    expect(lines[2]).toMatch(/^\[afk\] cpu: (\d+\.\d s over \d+\.\d s, \d+\.\d\d CPUs; throttled \d+ of \d+ periods, \d+\.\d s; cpu\.max .+|no cgroup v2 cpu\.stat here; cpu\.max .+); \S+$/);
  });

  it("hands the arguments after the command to it, as a still's run appends its test (AFK-5512)", () => {
    // `still-take.ts` appends `<file> --grep '<name>$' --reporter=list,blob` to the check's run line.
    const r = spawnSync("sh", ["-c", `sh ${SCRIPT} 'printf "[%s]"' e2e/a.spec.ts --grep 'a name$' --reporter=list,blob`], { cwd: tmpdir(), encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(r.stdout.startsWith("[e2e/a.spec.ts][--grep][a name$][--reporter=list,blob]")).toBe(true);
  });

  it("exits with the command's own status, so a failing check fails", () => {
    const r = run("echo before; exit 3");
    expect(r.status).toBe(3);
    expect(r.stdout).toMatch(/^before\n\[afk\] cpu: /);
  });

  it("counts the CPU the command spent", () => {
    const r = run("i=0; while [ $i -lt 200000 ]; do i=$((i+1)); done");
    expect(r.status).toBe(0);
    const m = /cpu: (\d+\.\d) s over (\d+\.\d) s, (\d+\.\d\d) CPUs/.exec(r.stdout);
    if (!m) return; // a place with no cgroup v2 file says so, as the first test reads
    expect(Number(m[1])).toBeGreaterThan(0);
    expect(Number(m[3])).toBeGreaterThan(0);
  });

  it("wraps every check's command in afk's checks file, and setup's install", () => {
    const file = parseChecks(readFileSync(path.join(WT, CHECKS_PATH), "utf8"));
    const runs = file.checks.flatMap((c) => (c.run === null ? [] : [[c.name, c.run] as const]));
    expect(runs.length).toBeGreaterThan(0);
    for (const [name, cmd] of runs) expect(`${name}: ${cmd}`).toMatch(new RegExp(`^${name}: sh scripts/cpu-use\\.sh '[^']+'$`));
    expect(file.setup.filter((s) => /\bpnpm(@\S+)? install\b/.test(s))).toEqual([
      "sh scripts/cpu-use.sh 'corepack pnpm@10.34.9 install --frozen-lockfile --ignore-scripts --ignore-pnpmfile --store-dir /cache/pnpm-store'",
    ]);
  });
});
