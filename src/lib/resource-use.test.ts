import { describe, expect, it } from "vitest";
import { CpuWaitSampler, parseCpuTime, summarise, TreeSampler } from "./resource-use";

describe("parseCpuTime", () => {
  it("reads macOS's MMM:SS.ss and procps's [DD-]HH:MM:SS", () => {
    expect(parseCpuTime("0:00.01")).toBe(0.01);
    expect(parseCpuTime("620:25.50")).toBe(37225.5);
    expect(parseCpuTime("01:02:03")).toBe(3723);
    expect(parseCpuTime("2-00:00:01")).toBe(172801);
    expect(parseCpuTime("-")).toBeNaN();
  });
});

describe("TreeSampler", () => {
  it("counts what each process used since the last sample, and a new one's all", () => {
    const sampler = new TreeSampler();
    const t0 = Date.parse("2026-10-11T10:00:00.000Z");
    expect(sampler.sample([{ key: "1@a", cpuS: 5, rssBytes: 100 }], t0)).toEqual({
      at: "2026-10-11T10:00:00.000Z",
      intervalS: 10,
      cpuS: 5,
      rssBytes: 100,
    });
    expect(
      sampler.sample(
        [
          { key: "1@a", cpuS: 7, rssBytes: 150 },
          { key: "2@b", cpuS: 1, rssBytes: 50 },
        ],
        t0 + 20_000,
      ),
    ).toEqual({ at: "2026-10-11T10:00:20.000Z", intervalS: 20, cpuS: 3, rssBytes: 200 });
    // 1's pid reused by another process: a new key, counted from its start.
    expect(sampler.sample([{ key: "1@c", cpuS: 0.5, rssBytes: 10 }], t0 + 30_000).cpuS).toBe(0.5);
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
