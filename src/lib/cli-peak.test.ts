import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { peakWatch, peakWords, statusBytes, type ProcReads } from "./cli-peak";

const MiB = 2 ** 20;

/** A /proc of processes by pid, each with its children and its `VmHWM` and `VmRSS` in MiB, read as the walk reads one. */
function fakeProc(procs: Record<number, { kids?: number[]; hwm: number; rss: number }>): ProcReads & { files: string[] } {
  const files: string[] = [];
  return {
    files,
    read: async (p) => {
      files.push(p);
      const m = /^\/proc\/(\d+)\/(?:task\/\d+\/)?(status|children)$/.exec(p);
      const proc = m ? procs[Number(m[1])] : undefined;
      if (!m || !proc) throw new Error(`ENOENT: ${p}`);
      if (m[2] === "children") return (proc.kids ?? []).join(" ");
      return `Name:\tx\nVmPeak:\t 999999 kB\nVmHWM:\t ${proc.hwm * 1024} kB\nVmRSS:\t ${proc.rss * 1024} kB\n`;
    },
    list: async (p) => {
      files.push(p);
      const m = /^\/proc\/(\d+)\/task$/.exec(p);
      if (!m || !procs[Number(m[1])]) throw new Error(`ENOENT: ${p}`);
      return [m[1]];
    },
  };
}

describe("a one-turn CLI's peak (AFK-9924)", () => {
  it("sums every process of the tree, a grandchild included, and reads only status, children and the task list", async () => {
    const proc = fakeProc({ 10: { kids: [11], hwm: 200, rss: 150 }, 11: { kids: [12], hwm: 50, rss: 40 }, 12: { hwm: 30, rss: 20 }, 99: { hwm: 999, rss: 999 } });
    const tree = peakWatch({ reads: proc, everyMs: 60_000 });
    tree.watch(10);
    const peak = await tree.read();
    await tree.stop();
    expect(peak).toEqual({ hwmBytes: 280 * MiB, rssBytes: 210 * MiB, samples: 2, most: 3, seen: 3 });
    expect(proc.files.every((f) => /^\/proc\/\d+\/(status|task|task\/\d+\/children)$/.test(f))).toBe(true);
    expect(proc.files.some((f) => f.startsWith("/proc/99"))).toBe(false);
  });

  it("keeps a spike between two walks, and a child that has since ended, through each process's VmHWM", async () => {
    const procs: Record<number, { kids?: number[]; hwm: number; rss: number }> = { 10: { kids: [11], hwm: 100, rss: 100 }, 11: { hwm: 40, rss: 40 } };
    const tree = peakWatch({ reads: fakeProc(procs), everyMs: 60_000 });
    tree.watch(10);
    await tree.read();
    // Between walks the root spiked to 300 and fell back, and its child ended.
    procs[10] = { hwm: 300, rss: 90 };
    delete procs[11];
    const peak = await tree.read();
    expect(peak).toMatchObject({ hwmBytes: 340 * MiB, rssBytes: 140 * MiB, most: 2, seen: 2 });
    await tree.stop();
  });

  it("reads no peak where there is no /proc, as on a Mac, and none where no CLI was watched", async () => {
    const tree = peakWatch({ reads: fakeProc({}), everyMs: 60_000 });
    tree.watch(10);
    expect(await tree.read()).toBeNull();
    expect(await tree.stop()).toBeNull();
    // Watched, though nothing was read: so a call's line still says no peak was read.
    expect(tree.watched).toBe(true);
    expect(peakWords("kiro-cli", null)).toBe("no peak was read of kiro-cli's process tree");
    const never = peakWatch({ reads: fakeProc({ 10: { hwm: 1, rss: 1 } }) });
    never.watch(undefined);
    expect(never.watched).toBe(false);
    expect(await never.read()).toBeNull();
  });

  it("says the peak in MiB, with the summed RSS, the processes at once and the samples", () => {
    expect(peakWords("Claude Code", { hwmBytes: 231.4 * MiB, rssBytes: 207.6 * MiB, samples: 9, most: 1, seen: 1 })).toBe(
      "Claude Code's process tree peaked at 231 MiB (summed VmHWM of 1 process; summed VmRSS at most 208 MiB, 1 at once, over 9 samples)",
    );
    expect(statusBytes("VmHWM:\t  2048 kB\nVmRSS:\t 1024 kB\n", "VmRSS")).toBe(1024 * 1024);
    expect(statusBytes("Name:\tkthreadd\n", "VmHWM")).toBeNull();
  });

  it.runIf(existsSync("/proc/self/status"))("reads a real grandchild's spike that no walk saw", async () => {
    // A shell, and under it a node that fills 96 MiB, lets it go, collects, and waits: its VmRSS falls, its VmHWM keeps it.
    const script = "(() => { Buffer.alloc(96 * 2 ** 20, 1)[0] = 2; })(); setTimeout(() => { globalThis.gc(); process.stdout.write('done\\n'); setTimeout(() => {}, 3_000); }, 50);";
    const child = spawn("sh", ["-c", `"${process.execPath}" --expose-gc -e "${script}"; :`], { cwd: tmpdir(), stdio: ["ignore", "pipe", "inherit"] });
    try {
      const tree = peakWatch({ everyMs: 60_000 });
      tree.watch(child.pid);
      await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
      const peak = await tree.read();
      await tree.stop();
      expect(peak!.seen).toBe(2);
      expect(peak!.hwmBytes).toBeGreaterThan(96 * MiB);
      expect(peak!.hwmBytes - peak!.rssBytes).toBeGreaterThan(48 * MiB);
    } finally {
      // The node under the shell ends by itself within seconds.
      child.kill("SIGKILL");
    }
  });
});
