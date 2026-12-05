import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { attestationsLine, tailOf } from "../../cell-agent/agent.mts";
import { processes, split } from "../../images/hub/build-memory.mjs";
import { BUILD_PEAK_MARK, buildPeakOf, tailKeepingPeaks } from "./build-memory";

/**
 * The hub image's build logs its memory (AFK-4216): the step's wrapper, and
 * the cuts that keep its peak line ahead of a log's tail, on the cell
 * agent's side and the hub's.
 */

const sh = promisify(execFile);
const WRAPPER = path.join(import.meta.dirname, "../../images/hub/build-memory.mjs");
const peakLine = `#14 312.5 ${BUILD_PEAK_MARK} build 6.10 GiB at 4m10s (page data)`;
// Each release image's attestation line, as the cell agent writes it (AFK-13209).
const attested = (name: string) => attestationsLine(name, "sha256:aaa", { digest: "sha256:aaa", after: ["arm64", "amd64"].map((a) => `pkg:docker/release/${name}@0cdc59d?platform=linux%2F${a}`) });
const long = (n: number) => Array.from({ length: n }, (_, i) => `#20 ${i} building the shell image, line ${i}`).join("\n");

describe("a build's log cut to its tail", () => {
  for (const [who, cut] of [["the hub", tailKeepingPeaks], ["the cell agent", tailOf]] as const) {
    it(`keeps the hub image's peak line ahead of the tail at ${who}`, () => {
      const log = `${long(5)}\n${peakLine}\n${long(2000)}`;
      const kept = cut(log, 16_000);
      // As before, the tail and its ellipsis.
      expect(kept.length).toBeLessThanOrEqual(16_001);
      expect(kept.startsWith(`${peakLine}\n…`)).toBe(true);
      expect(kept.endsWith(log.slice(-1000))).toBe(true);
    });

    it(`keeps a peak line the cut falls inside whole, the tail starting after it, at ${who}`, () => {
      const peak = `#18 131.0 ${BUILD_PEAK_MARK} build 6.91 GiB at 1m20s (page data); beside it at most 0.14 GiB; page data took 0m12s`;
      const after = long(400);
      const log = `${long(50)}\n${peak}\n${after}`;
      // The cut falls inside the peak line.
      const max = after.length + 40;
      const kept = cut(log, max);
      expect(kept.startsWith(`${peak}\n…`)).toBe(true);
      expect(kept.split("\n").filter((l) => l.includes(BUILD_PEAK_MARK))).toEqual([peak]);
      expect(kept.endsWith(after.slice(-100))).toBe(true);
      expect(buildPeakOf(kept)).toBe(peak.slice(peak.indexOf(BUILD_PEAK_MARK)));
    });

    it(`keeps nothing of the tail where the peak lines fill it, at ${who}`, () => {
      const peaks = Array.from({ length: 80 }, (_, i) => `${BUILD_PEAK_MARK} ${"x".repeat(200)} ${i}`).join("\n");
      const log = `${peaks}\n${long(100)}`;
      const kept = cut(log, 2_000);
      expect(kept.length).toBeLessThan(log.length);
      expect(kept.endsWith("\n…")).toBe(true);
    });

    it(`keeps the agent's ▶ and ⏱ lines ahead of the tail, in order with the peak line, at ${who} (AFK-5146)`, () => {
      const timing = "⏱ hub took 12m03s: 11m50s in its steps, 13.0s in export and push; linux/arm64 3 ran, 30 cached, 0 pulled; slowest: [linux/arm64 build 7/9] RUN pnpm build 75.2s";
      const log = `▶ the cell's BuildKit is pod buildkit-1 on node node-a\n▶ building hub\n${peakLine}\n${long(5)}\n${timing}\n▶ building runner\n${long(2000)}`;
      const kept = cut(log, 16_000);
      expect(kept.length).toBeLessThanOrEqual(16_001);
      expect(kept.startsWith(`▶ the cell's BuildKit is pod buildkit-1 on node node-a\n▶ building hub\n${peakLine}\n${timing}\n▶ building runner\n…`)).toBe(true);
      expect(kept.endsWith(log.slice(-1000))).toBe(true);
      // A line that only mentions the marks is cut as before.
      expect(cut(`x ▶ y\n${long(2000)}`, 16_000)).toBe(`…${long(2000).slice(-16_000)}`);
    });

    it(`keeps every release image's attestation line ahead of the tail, at ${who} (AFK-13209)`, () => {
      const log = `▶ building hub\n${long(500)}\n${attested("hub")}\n▶ building runner\n${long(500)}\n${attested("runner")}\n${long(2000)}\n${attested("shell")}`;
      const kept = cut(log, 16_000);
      expect(kept.length).toBeLessThanOrEqual(16_001);
      expect(kept.startsWith(`▶ building hub\n${attested("hub")}\n▶ building runner\n${attested("runner")}\n…`)).toBe(true);
      expect(kept.endsWith(`\n${attested("shell")}`)).toBe(true);
      // Another ✓ line, or one only mentioning the mark, is cut as before.
      expect(cut(`✓ signed\nx${attested("hub")}\n${long(2000)}`, 16_000)).toBe(`…${long(2000).slice(-16_000)}`);
    });

    it(`cuts as before where no peak line falls before the cut, at ${who}`, () => {
      const log = long(2000);
      expect(cut(log, 16_000)).toBe(`…${log.slice(-16_000)}`);
      expect(cut("short", 16_000)).toBe("short");
    });
  }

  it("keeps a peak line through a second cut, as release.ts cuts what the agent cut", () => {
    const once = tailOf(`${peakLine}\n${long(3000)}`, 16_000);
    expect(buildPeakOf(tailKeepingPeaks(`${once}\n✓ signed`, 12_000))).toBe(peakLine.slice(peakLine.indexOf(BUILD_PEAK_MARK)));
  });

  it("keeps every attestation line through a second cut, as release.ts cuts what the agent cut (AFK-13209)", () => {
    const once = tailOf(`${attested("hub")}\n${long(500)}\n${attested("runner")}\n${long(3000)}`, 16_000);
    const twice = tailKeepingPeaks(`${once}\n✓ signed`, 12_000);
    expect(twice.split("\n").filter((l) => l.startsWith("✓ ") && l.includes("attestations"))).toEqual([attested("hub"), attested("runner")]);
    expect(twice.endsWith("\n✓ signed")).toBe(true);
  });

  it("reads the last peak line from its mark on, and nothing where there is none", () => {
    expect(buildPeakOf(`${peakLine}\nmore\n#30 1.0 ${BUILD_PEAK_MARK} build 1.00 GiB`)).toBe(`${BUILD_PEAK_MARK} build 1.00 GiB`);
    expect(buildPeakOf("no build here")).toBeUndefined();
    expect(buildPeakOf(null)).toBeUndefined();
  });
});

describe("images/hub/build-memory.mjs", () => {
  it("passes the command's output through, samples it, and ends with its peak and page data's time", async () => {
    const script = `console.log("Creating an optimized production build"); const keep = [];
      setTimeout(() => { console.log("Collecting page data using 1 worker"); keep.push(Buffer.alloc(64e6, 1)); }, 300);
      setTimeout(() => console.log("Generating static pages (0/3)"), 1600);`;
    const { stdout } = await sh("node", [WRAPPER, process.execPath, "-e", script], { env: { ...process.env, AFK_BUILD_MEMORY_SECONDS: "1" } });
    const lines = stdout.trim().split("\n");
    expect(lines).toContain("Collecting page data using 1 worker");
    expect(lines.filter((l) => l.startsWith("afk build memory: ")).length).toBeGreaterThanOrEqual(2);
    expect(lines.find((l) => l.includes("page data: "))).toMatch(/build \d+\.\d\d GiB in \d+ processes \(largest/);
    const peak = lines.at(-1)!;
    expect(peak.startsWith(BUILD_PEAK_MARK)).toBe(true);
    expect(peak).toMatch(/build \d+\.\d\d GiB at \dm\d\ds/);
    expect(peak).toMatch(/beside it at most/);
    expect(peak).toMatch(/the two together at most \d+\.\d\d GiB/);
    expect(peak).toMatch(/page data took 0m0[1-2]s;/);
    expect(peak).toMatch(/exited 0 after/);
  });

  it("samples more often than it prints where AFK_BUILD_MEMORY_SAMPLE_SECONDS says, and the peak line holds what only a sample saw (AFK-5268)", async () => {
    // 200 MB held from 1.2 s to 2.6 s: past the reading printed at 0 s and gone before the next, at 3 s.
    const script = `console.log("Creating an optimized production build"); let keep = null;
      setTimeout(() => { keep = Buffer.alloc(200e6, 1); }, 1200);
      setTimeout(() => { keep = null; globalThis.gc?.(); }, 2600);
      setTimeout(() => {}, 3400);`;
    const { stdout } = await sh("node", [WRAPPER, process.execPath, "--expose-gc", "-e", script], { env: { ...process.env, AFK_BUILD_MEMORY_SECONDS: "3", AFK_BUILD_MEMORY_SAMPLE_SECONDS: "1" } });
    const lines = stdout.trim().split("\n");
    const readings = lines.filter((l) => l.startsWith("afk build memory: "));
    expect(readings.length).toBe(2);
    const gibOf = (l: string) => Number(/build (\d+\.\d\d) GiB/.exec(l)![1]);
    const peak = lines.at(-1)!;
    expect(peak.startsWith(BUILD_PEAK_MARK)).toBe(true);
    expect(gibOf(peak)).toBeGreaterThan(Math.max(...readings.map(gibOf)) + 0.1);
    expect(peak).toMatch(/at 0m0[12]s \(compiling\)/);
  });

  it("names the container's memory.max in the peak line only where it reads a number", async () => {
    const { stdout } = await sh("node", [WRAPPER, process.execPath, "-e", ""]);
    const peak = stdout.trim().split("\n").at(-1)!;
    const max = (() => {
      try {
        return readFileSync("/sys/fs/cgroup/memory.max", "utf8").trim();
      } catch {
        return null;
      }
    })();
    if (max && /^\d+$/.test(max)) expect(peak).toContain(`; memory.max ${(Number(max) / 2 ** 30).toFixed(2)} GiB;`);
    else expect(peak).not.toContain("memory.max ");
  });

  it("writes its peak line to AFK_BUILD_MEMORY_PEAK_FILE too where that is set, and nowhere where it isn't (AFK-13041)", async () => {
    const d = mkdtempSync(path.join(tmpdir(), "afk-build-peak-"));
    const file = path.join(d, "peak");
    const { stdout } = await sh("node", [WRAPPER, process.execPath, "-e", ""], { env: { ...process.env, AFK_BUILD_MEMORY_PEAK_FILE: file } });
    const peak = stdout.trim().split("\n").at(-1)!;
    expect(peak.startsWith(BUILD_PEAK_MARK)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(`${peak}\n`);
    const env = { ...process.env };
    delete env.AFK_BUILD_MEMORY_PEAK_FILE;
    await sh("node", [WRAPPER, process.execPath, "-e", ""], { env, cwd: d });
    expect(readdirSync(d)).toEqual(["peak"]);
    rmSync(d, { recursive: true, force: true });
  });

  it("exits as the command does where the peak file can't be written (AFK-13041)", async () => {
    const env = { ...process.env, AFK_BUILD_MEMORY_PEAK_FILE: path.join(tmpdir(), "afk-no-such-dir", "x", "peak") };
    const failed = await sh("node", [WRAPPER, process.execPath, "-e", "process.exit(3)"], { env }).catch((e) => e);
    expect(failed.code).toBe(3);
    expect(String(failed.stdout).trim().split("\n").at(-1)).toMatch(new RegExp(`^${BUILD_PEAK_MARK}.*exited 3 after`));
    const passed = await sh("node", [WRAPPER, process.execPath, "-e", ""], { env });
    expect(passed.stdout.trim().split("\n").at(-1)).toMatch(new RegExp(`^${BUILD_PEAK_MARK}.*exited 0 after`));
  });

  it("exits as the command does, a failure leaving its peak line", async () => {
    const failed = await sh("node", [WRAPPER, process.execPath, "-e", "process.exit(3)"]).catch((e) => e);
    expect(failed.code).toBe(3);
    expect(String(failed.stdout).trim().split("\n").at(-1)).toMatch(new RegExp(`^${BUILD_PEAK_MARK}.*exited 3 after`));
  });
});

/**
 * A fake /proc (AFK-4436): each process's status, cmdline and stat, its
 * layout being stat's startcode, endcode, startstack (fields 26 to 28) and
 * start_data to env_end (45 to 51), which the kernel reads from its mm.
 */
function fakeProc(procs: { pid: number; ppid: number; cmdline: string[]; rssKb: number; fileKb?: number; layout: number[] | "zeroed" }[]) {
  const root = mkdtempSync(path.join(tmpdir(), "afk-fake-proc-"));
  for (const p of procs) {
    const dir = path.join(root, String(p.pid));
    mkdirSync(dir);
    writeFileSync(path.join(dir, "status"), `Name:\t${p.cmdline[0]}\nPPid:\t${p.ppid}\nVmRSS:\t${p.rssKb} kB\nRssAnon:\t${p.rssKb - (p.fileKb ?? 0)} kB\nRssFile:\t${p.fileKb ?? 0} kB\nRssShmem:\t0 kB\n`);
    writeFileSync(path.join(dir, "cmdline"), p.cmdline.map((a) => `${a}\0`).join(""));
    const [code, end, stack, ...data] = p.layout === "zeroed" ? [1, 1, 0, 0, 0, 0, 0, 0, 0, 0] : p.layout;
    // Fields 3 to 25, then 26 to 28, 29 to 44, then 45 to 51 and 52; the name holds a space and a parenthesis.
    const fields = ["S", p.ppid, ...Array(21).fill(0), code, end, stack, ...Array(16).fill(0), ...data, 0];
    writeFileSync(path.join(dir, "stat"), `${p.pid} (${p.cmdline[0]} (x)) ${fields.join(" ")}\n`);
  }
  return root;
}

describe("images/hub/build-memory.mjs counting each address space once", () => {
  const GiB = 2 ** 20; // in kB
  const node = ["/usr/local/bin/node", "next", "build"];
  const layout = (n: number) => Array.from({ length: 10 }, (_, i) => 0x5000_0000 + n * 0x1000 + i);
  const count = (procs: Parameters<typeof fakeProc>[0], root = 10, self = 1) => {
    const dir = fakeProc(procs);
    try {
      return split(processes(dir), root, self);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("counts once a child spawned and not yet exec'd, which has its parent's cmdline, VmRSS and layout", () => {
    // A vfork or CLONE_VM child reads its parent's mm; a fork child a copy of it until exec.
    const { build } = count([
      { pid: 10, ppid: 1, cmdline: ["pnpm", "build"], rssKb: 0.125 * GiB, layout: layout(1) },
      { pid: 11, ppid: 10, cmdline: node, rssKb: 6 * GiB, fileKb: 0.25 * GiB, layout: layout(2) },
      { pid: 12, ppid: 11, cmdline: node, rssKb: 6 * GiB, fileKb: 0.25 * GiB, layout: layout(2) },
    ]);
    expect(build.total).toBe(6.125 * GiB * 1024);
    expect(build.count).toBe(2);
    expect(build.leftOut).toBe(1);
    expect(build.shared).toBe(0.25 * GiB * 1024);
  });

  it("counts twice a child that has exec'd the same binary with the same argv, its layout moved", () => {
    const { build } = count([
      { pid: 10, ppid: 1, cmdline: node, rssKb: 6 * GiB, layout: layout(1) },
      { pid: 11, ppid: 10, cmdline: node, rssKb: 1 * GiB, layout: layout(3) },
    ]);
    expect(build.total).toBe(7 * GiB * 1024);
    expect(build.leftOut).toBe(0);
  });

  it("counts a child with another cmdline, and lets cmdline alone decide where the kernel zeroes the layout", () => {
    const { build, beside } = count([
      { pid: 10, ppid: 1, cmdline: node, rssKb: 6 * GiB, layout: "zeroed" },
      { pid: 11, ppid: 10, cmdline: node, rssKb: 6 * GiB, layout: "zeroed" },
      { pid: 12, ppid: 10, cmdline: ["/usr/local/bin/node", "worker.js"], rssKb: 2 * GiB, layout: "zeroed" },
      // Beside the build, the same: buildkitd and a child of it not yet exec'd.
      { pid: 20, ppid: 2, cmdline: ["buildkitd"], rssKb: 0.5 * GiB, layout: layout(5) },
      { pid: 21, ppid: 20, cmdline: ["buildkitd"], rssKb: 0.5 * GiB, layout: layout(5) },
    ]);
    expect(build.total).toBe(8 * GiB * 1024);
    expect([build.leftOut, build.unread]).toEqual([1, 3]);
    expect(beside.total).toBe(0.5 * GiB * 1024);
    expect([beside.leftOut, beside.unread]).toEqual([1, 0]);
  });
});
