import { describe, expect, it } from "vitest";
import { cleanPeaks, cleanPressure, mergePeaks, readCgroupCpu, readCgroupCpuWaits, readCgroupCurrent, readCgroupHeld, readMemoryPressure, readNodeCpuSome, readPodPeaks, withOomKill } from "./pod-peaks";

const files = (held: Record<string, string>) => (f: string) => {
  if (f in held) return held[f];
  throw Object.assign(new Error(`ENOENT: ${f}`), { code: "ENOENT" });
};

describe("a container's CPU (AFK-13337)", () => {
  it("reads cpu.stat's usage_usec and cpu.max's quota as cores", () => {
    const stat = "usage_usec 27400000\nuser_usec 20000000\nsystem_usec 7400000\nnr_periods 10\nnr_throttled 2\nthrottled_usec 50000\n";
    expect(readCgroupCpu(files({ "/sys/fs/cgroup/cpu.stat": stat, "/sys/fs/cgroup/cpu.max": "150000 100000\n" }))).toEqual({ usageUsec: 27_400_000, limitCores: 1.5 });
  });

  it("reads no limit for max, each part null where unread, and null outside a cgroup", () => {
    expect(readCgroupCpu(files({ "/sys/fs/cgroup/cpu.stat": "usage_usec 5\n", "/sys/fs/cgroup/cpu.max": "max 100000\n" }))).toEqual({ usageUsec: 5, limitCores: null });
    expect(readCgroupCpu(files({ "/sys/fs/cgroup/cpu.max": "200000 100000\n" }))).toEqual({ usageUsec: null, limitCores: 2 });
    expect(readCgroupCpu(files({}))).toBeNull();
  });
});

describe("a cell pod's peaks (AFK-1291)", () => {
  it("reads its own cgroup's peak and each named sidecar's copy, unknown where none came", () => {
    const read = files({ "/sys/fs/cgroup/memory.peak": "3221225472\n", "/afk-meter/svc-db": "412000000\n" });
    expect(readPodPeaks({ AFK_SIDECARS: "svc-db,svc-mail" }, read)).toEqual({ sessionBytes: 3221225472, sidecars: { "svc-db": 412000000, "svc-mail": null } });
  });

  it("reads what its container holds now, with each sample, and nothing outside a pod (AFK-2625)", () => {
    expect(readCgroupCurrent(files({ "/sys/fs/cgroup/memory.current": "2147483648\n" }))).toBe(2147483648);
    expect(readCgroupCurrent(files({}))).toBeNull();
  });

  it("reads beside it its working set and what the kernel can't reclaim, from one memory.stat (AFK-11422)", () => {
    const MiB = 1024 ** 2;
    const stat = `anon ${2600 * MiB}\nfile ${2700 * MiB}\nkernel ${120 * MiB}\nshmem ${30 * MiB}\nactive_file ${2000 * MiB}\ninactive_file ${700 * MiB}\n`;
    expect(readCgroupHeld(files({ "/sys/fs/cgroup/memory.current": `${5400 * MiB}\n`, "/sys/fs/cgroup/memory.stat": stat }))).toEqual({
      cgroupBytes: 5400 * MiB,
      workingSetBytes: 4700 * MiB,
      unreclaimableBytes: 2730 * MiB,
    });
    // No memory.stat: its cgroup alone, so the reading falls back to it.
    expect(readCgroupHeld(files({ "/sys/fs/cgroup/memory.current": "100\n" }))).toEqual({ cgroupBytes: 100 });
    // A memory.stat lacking a line leaves out the figure it makes.
    expect(readCgroupHeld(files({ "/sys/fs/cgroup/memory.current": "100\n", "/sys/fs/cgroup/memory.stat": "inactive_file 40\n" }))).toEqual({ cgroupBytes: 100, workingSetBytes: 60 });
    expect(readCgroupHeld(files({}))).toBeNull();
  });

  it("is nothing outside a pod: no cgroup peak and no sidecars", () => {
    expect(readPodPeaks({}, files({}))).toBeNull();
    // A peak with no sidecars is still a reading.
    expect(readPodPeaks({}, files({ "/sys/fs/cgroup/memory.peak": "100" }))).toEqual({ sessionBytes: 100, sidecars: {} });
  });

  it("takes the highest sampled memory.current where the kernel keeps no memory.peak (AFK-6628)", () => {
    expect(readPodPeaks({}, files({}), undefined, 2147483648)).toEqual({ sessionBytes: 2147483648, sidecars: {} });
    // The kernel's own peak wins wherever it is there.
    expect(readPodPeaks({}, files({ "/sys/fs/cgroup/memory.peak": "3000" }), undefined, 2000)).toEqual({ sessionBytes: 3000, sidecars: {} });
    // Nothing sampled yet, as on a Mac: still nothing.
    expect(readPodPeaks({}, files({}), undefined, null)).toBeNull();
  });

  it("takes from a report only what is a peak", () => {
    expect(cleanPeaks({ sessionBytes: 5, sidecars: { "svc-db": 7, "Bad Name": 1, "svc-x": "lots" } })).toEqual({ sessionBytes: 5, sidecars: { "svc-db": 7, "svc-x": null } });
    expect(cleanPeaks({ sessionBytes: -1 })).toBeNull();
    expect(cleanPeaks("nonsense")).toBeNull();
  });

  it("keeps the higher of two readings of each, and a known peak over an unknown", () => {
    expect(mergePeaks({ sessionBytes: 10, sidecars: { a: 5, b: null } }, { sessionBytes: 8, sidecars: { a: 3, b: 4, c: null } })).toEqual({ sessionBytes: 10, sidecars: { a: 5, b: 4, c: null } });
    expect(mergePeaks(null, { sessionBytes: 1, sidecars: {} })).toEqual({ sessionBytes: 1, sidecars: {} });
  });

  it("holds each kill once, in order", () => {
    const k = (container: string, at: string) => ({ container, at, limitBytes: null, exitCode: 137 });
    expect(withOomKill([k("svc-db", "2026-10-18T20:05:00.000Z")], k("session", "2026-10-18T20:00:00.000Z"))!.map((x) => x.container)).toEqual(["session", "svc-db"]);
    expect(withOomKill([k("svc-db", "2026-10-18T20:05:00.000Z")], k("svc-db", "2026-10-18T20:05:00.000Z"))).toBeNull();
  });
});

describe("a cell pod's CPU waits (AFK-5531)", () => {
  const stat = "usage_usec 12652867\nuser_usec 10836143\nsystem_usec 1816724\nnr_periods 797\nnr_throttled 20\nthrottled_usec 1837794\nnr_bursts 0\n";
  const pressure = "some avg10=0.01 avg60=0.14 avg300=0.16 total=933622\nfull avg10=0.00 avg60=0.09 avg300=0.12 total=710452\n";

  it("reads its container's throttling and both pressure totals, in microseconds since it started", () => {
    expect(readCgroupCpuWaits(files({ "/sys/fs/cgroup/cpu.stat": stat, "/sys/fs/cgroup/cpu.pressure": pressure }))).toEqual({
      throttledS: 1837794,
      cpuSomeS: 933622,
      cpuFullS: 710452,
    });
  });

  it("still reads the throttling where the kernel keeps no cpu.pressure, and leaves the pressure out", () => {
    expect(readCgroupCpuWaits(files({ "/sys/fs/cgroup/cpu.stat": stat }))).toEqual({ throttledS: 1837794 });
  });

  it("reads a zero as a zero, and a pressure file with only `some` as that alone", () => {
    expect(readCgroupCpuWaits(files({ "/sys/fs/cgroup/cpu.stat": "throttled_usec 0\n", "/sys/fs/cgroup/cpu.pressure": "some avg10=0.00 avg60=0.00 avg300=0.00 total=0\n" }))).toEqual({
      throttledS: 0,
      cpuSomeS: 0,
    });
  });

  it("is nothing outside a pod, as on a Mac", () => {
    expect(readCgroupCpuWaits(files({}))).toBeNull();
  });
});

describe("the node's CPU waits (AFK-11714)", () => {
  it("reads the host's `some` total, in microseconds since it booted, from /proc/pressure/cpu", () => {
    expect(readNodeCpuSome(files({ "/proc/pressure/cpu": "some avg10=0.37 avg60=0.94 avg300=2.25 total=1065664561\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n" }))).toBe(1065664561);
  });

  it("is nothing where the kernel keeps no pressure file, as off Linux", () => {
    expect(readNodeCpuSome(files({}))).toBeNull();
    expect(readNodeCpuSome(files({ "/proc/pressure/cpu": "full avg10=0.00 total=0\n" }))).toBeNull();
  });
});

describe("a cell pod's memory pressure (AFK-3602)", () => {
  const pressure = "some avg10=91.20 avg60=84.03 avg300=40.11 total=2190044312\nfull avg10=80.51 avg60=78.02 avg300=35.90 total=1730201188\n";

  it("reads the full line's ten- and sixty-second averages of its own container, in percent", () => {
    expect(readMemoryPressure(files({ "/sys/fs/cgroup/memory.pressure": pressure }))).toEqual({ fullAvg10: 80.51, fullAvg60: 78.02 });
  });

  it("is nothing outside a pod, or where the kernel keeps only `some`", () => {
    expect(readMemoryPressure(files({}))).toBeNull();
    expect(readMemoryPressure(files({ "/sys/fs/cgroup/memory.pressure": "some avg10=0.00 avg60=0.00 avg300=0.00 total=0\n" }))).toBeNull();
  });

  it("takes from a report only two percentages", () => {
    expect(cleanPressure({ fullAvg10: 0, fullAvg60: 12.5 })).toEqual({ fullAvg10: 0, fullAvg60: 12.5 });
    expect(cleanPressure({ fullAvg10: 101, fullAvg60: 12.5 })).toBeNull();
    expect(cleanPressure({ fullAvg10: "80", fullAvg60: 12.5 })).toBeNull();
    expect(cleanPressure(null)).toBeNull();
  });
});
