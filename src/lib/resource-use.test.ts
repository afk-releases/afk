import { describe, expect, it } from "vitest";
import { CpuWaitSampler, parseCpuTime, summarise, UseSampler } from "./resource-use";

describe("parseCpuTime", () => {
  it("reads macOS's MMM:SS.ss and procps's [DD-]HH:MM:SS", () => {
    expect(parseCpuTime("0:00.01")).toBe(0.01);
    expect(parseCpuTime("620:25.50")).toBe(37225.5);
    expect(parseCpuTime("01:02:03")).toBe(3723);
    expect(parseCpuTime("2-00:00:01")).toBe(172801);
    expect(parseCpuTime("-")).toBeNaN();
  });
});

describe("UseSampler (AFK-13337)", () => {
  const t0 = Date.parse("2026-10-11T10:00:00.000Z");
  // A cell pod's cgroup: `usage_usec` and a 2-core `cpu.max`.
  const cg = (usageS: number | null, limitCores: number | null = 2) => ({ usageUsec: usageS === null ? null : usageS * 1e6, limitCores });

  // The expectation this replaces had a process first seen count all its CPU,
  // as "what it used since it started": a runner's first sample, or a process
  // joining the tree late, then read its whole past life as one interval.
  it("counts a process from its second sample, so one joining with 300 CPU-seconds behind it adds none of them", () => {
    const sampler = new UseSampler(false);
    sampler.baseline([{ key: "runner@1", cpuS: 4, rssBytes: 100 }], null, t0);
    expect(
      sampler.sample(
        [
          { key: "runner@1", cpuS: 4.5, rssBytes: 100 },
          { key: "2@a", cpuS: 300, rssBytes: 50 },
        ],
        null,
        t0 + 10_000,
      ),
    ).toEqual({ at: "2026-10-11T10:00:10.000Z", intervalS: 10, cpuS: 0.5, rssBytes: 150 });
    expect(
      sampler.sample(
        [
          { key: "runner@1", cpuS: 4.6, rssBytes: 100 },
          { key: "2@a", cpuS: 303, rssBytes: 50 },
        ],
        null,
        t0 + 20_000,
      ).cpuS,
    ).toBe(3.1);
    // 2's pid reused by another process: a new key, counted from its next sample.
    expect(sampler.sample([{ key: "2@b", cpuS: 120, rssBytes: 10 }], null, t0 + 30_000).cpuS).toBe(0);
  });

  it("never counts again what a long-lived process used before it left the readings and came back", () => {
    // A process 18 h into its life, at one core, missing from one sample a
    // minute for ten minutes, as the sample's recounts read (AFK-13337).
    const sampler = new UseSampler(false);
    const cpuAt = (s: number) => 1000 + s;
    sampler.baseline([{ key: "7@a", cpuS: cpuAt(0), rssBytes: 1 }], null, t0);
    const samples = [];
    for (let s = 10; s <= 600; s += 10) {
      const gone = s % 60 === 0;
      samples.push(sampler.sample(gone ? [] : [{ key: "7@a", cpuS: cpuAt(s), rssBytes: 1 }], null, t0 + s * 1000));
    }
    const sum = samples.reduce((n, x) => n + x.cpuS, 0);
    // It used 600 CPU-seconds. Each of the ten absences leaves out its own
    // 10 s, and each of the nine returns its first 10 s: nothing counted twice.
    expect(sum).toBeCloseTo(600 - 10 * 10 - 9 * 10, 6);
    expect(Math.max(...samples.map((x) => x.cpuS))).toBe(10);
  });

  it("reads a runner's first sample from its baseline, on the tree and on its cgroup", () => {
    const tree = new UseSampler(false);
    // The runner's own start-up, 6 CPU-seconds, is behind the baseline.
    tree.baseline([{ key: "runner@1", cpuS: 6, rssBytes: 100 }], null, t0);
    expect(tree.sample([{ key: "runner@1", cpuS: 6.25, rssBytes: 100 }], null, t0 + 10_000)).toEqual({ at: "2026-10-11T10:00:10.000Z", intervalS: 10, cpuS: 0.25, rssBytes: 100 });

    const pod = new UseSampler(true);
    pod.baseline([{ key: "runner@1", cpuS: 6, rssBytes: 100 }], cg(27.4), t0);
    expect(pod.sample([{ key: "runner@1", cpuS: 30, rssBytes: 100 }, { key: "2@a", cpuS: 200, rssBytes: 1 }], cg(31.4), t0 + 10_000)).toEqual({ at: "2026-10-11T10:00:10.000Z", intervalS: 10, cpuS: 4, rssBytes: 101 });
  });

  it("counts nothing from a first sample with no baseline", () => {
    expect(new UseSampler(false).sample([{ key: "runner@1", cpuS: 27.4, rssBytes: 1 }], null, t0).cpuS).toBe(0);
    expect(new UseSampler(true).sample([], cg(27.4), t0).cpuS).toBe(0);
  });

  it("never reads more cores than cpu.max allows over the interval it reports, on either source", () => {
    const pod = new UseSampler(true);
    pod.baseline([], cg(0), t0);
    expect(pod.sample([], cg(35), t0 + 10_000)).toMatchObject({ intervalS: 10, cpuS: 20 });
    // A resize to one core holds from the sample that reads it.
    expect(pod.sample([], cg(55, 1), t0 + 20_000).cpuS).toBe(10);
    // No quota, no cap.
    expect(pod.sample([], cg(85, null), t0 + 30_000).cpuS).toBe(30);

    const tree = new UseSampler(false);
    tree.baseline([{ key: "1@a", cpuS: 0, rssBytes: 1 }], cg(null, 0.5), t0);
    expect(tree.sample([{ key: "1@a", cpuS: 9, rssBytes: 1 }], cg(null, 0.5), t0 + 10_000).cpuS).toBe(5);
  });

  it("keeps its cgroup through a failed read, and never falls back to the tree for that life", () => {
    const pod = new UseSampler(true);
    pod.baseline([{ key: "1@a", cpuS: 0, rssBytes: 1 }], cg(10), t0);
    expect(pod.sample([{ key: "1@a", cpuS: 1, rssBytes: 1 }], cg(11), t0 + 10_000).cpuS).toBe(1);
    expect(pod.sample([{ key: "1@a", cpuS: 50, rssBytes: 1 }], null, t0 + 20_000).cpuS).toBe(0);
    // The next delta runs from the last good reading, capped at the 10 s it reports.
    expect(pod.sample([{ key: "1@a", cpuS: 51, rssBytes: 1 }], cg(41), t0 + 30_000).cpuS).toBe(20);
    // A counter that went backwards counts nothing.
    expect(pod.sample([], cg(40), t0 + 40_000).cpuS).toBe(0);
  });

  it("reads the tree, not the cgroup, where the container isn't the session's own", () => {
    const shared = new UseSampler(false);
    shared.baseline([{ key: "1@a", cpuS: 2, rssBytes: 1 }], cg(1000, null), t0);
    expect(shared.sample([{ key: "1@a", cpuS: 3, rssBytes: 1 }], cg(1900, null), t0 + 10_000).cpuS).toBe(1);
  });
});

describe("summarise", () => {
  const at = (s: number) => new Date(Date.parse("2026-10-11T10:00:00.000Z") + s * 1000).toISOString();

  it("is null for nothing", () => {
    expect(summarise([])).toBeNull();
  });

  it("takes peak memory, CPU-seconds, live time and one-minute windows' p95 and peak", () => {
    const samples = [];
    // Twenty minutes at half a core, then one minute at four cores.
    for (let s = 10; s <= 1200; s += 10) samples.push({ at: at(s), intervalS: 10, cpuS: 5, rssBytes: 1000 + s });
    for (let s = 1210; s <= 1260; s += 10) samples.push({ at: at(s), intervalS: 10, cpuS: 40, rssBytes: 500 });
    const summary = summarise(samples.reverse())!;
    expect(summary.startedAt).toBe(at(10));
    expect(summary.endedAt).toBe(at(1260));
    expect(summary.samples).toBe(126);
    expect(summary.liveS).toBe(1260);
    expect(summary.cpuS).toBe(120 * 5 + 6 * 40);
    expect(summary.peakRssBytes).toBe(2200);
    expect(summary.peakCpu).toBe(4);
    expect(summary.p95Cpu).toBe(0.5);
  });

  it("measures a window by the seconds its samples cover, so a gap does not dilute it", () => {
    const summary = summarise([
      { at: at(0), intervalS: 10, cpuS: 10, rssBytes: 1 },
      // The server was away: one sample covers two minutes.
      { at: at(130), intervalS: 130, cpuS: 130, rssBytes: 1 },
    ])!;
    expect(summary.peakCpu).toBe(1);
  });
});

describe("a session's CPU waits (AFK-5531)", () => {
  const at = (s: number) => new Date(Date.parse("2026-10-11T10:00:00.000Z") + s * 1000).toISOString();

  it("turns the cgroup's counters into each sample's change in seconds, the first counting all since the container started", () => {
    const waits = new CpuWaitSampler();
    expect(waits.sample({ throttledS: 1_500_000, cpuSomeS: 2_000_000, cpuFullS: 1_000_000 })).toEqual({ throttledS: 1.5, cpuSomeS: 2, cpuFullS: 1 });
    expect(waits.sample({ throttledS: 1_750_000, cpuSomeS: 2_000_000, cpuFullS: 1_100_000 })).toEqual({ throttledS: 0.25, cpuSomeS: 0, cpuFullS: 0.1 });
    // A counter that went backwards counts nothing.
    expect(waits.sample({ throttledS: 10, cpuSomeS: 2_500_000, cpuFullS: 1_100_000 })).toEqual({ throttledS: 0, cpuSomeS: 0.5, cpuFullS: 0 });
  });

  it("leaves out what it can't read: everything outside a pod, the pressure pair where the kernel has none", () => {
    expect(new CpuWaitSampler().sample(null)).toEqual({});
    expect(new CpuWaitSampler().sample({ throttledS: 2_000_000 })).toEqual({ throttledS: 2 });
  });

  it("sums a life's waits over the samples that carried them, and keeps them null, not zero, where none did", () => {
    const base = { intervalS: 10, cpuS: 1, rssBytes: 1 };
    const cell = summarise([
      { ...base, at: at(10), throttledS: 1, cpuSomeS: 2.5, cpuFullS: 0.5 },
      { ...base, at: at(20), throttledS: 0, cpuSomeS: 0.25, cpuFullS: 0 },
      // A sample from the store, which hands an unread wait back as null.
      { ...base, at: at(30), throttledS: 0.5, cpuSomeS: null as unknown as number, cpuFullS: null as unknown as number },
    ])!;
    expect(cell).toMatchObject({ throttledS: 1.5, cpuSomeS: 2.75, cpuFullS: 0.5 });

    const mac = summarise([{ ...base, at: at(10) }, { ...base, at: at(20) }])!;
    expect(mac).toMatchObject({ throttledS: null, cpuSomeS: null, cpuFullS: null });

    // A cell whose kernel has no cpu.pressure: throttling, and no pressure.
    const noPressure = summarise([{ ...base, at: at(10), throttledS: 0 }])!;
    expect(noPressure).toMatchObject({ throttledS: 0, cpuSomeS: null, cpuFullS: null });
  });
});
