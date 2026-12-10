import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { pressureAcross, pressureWords, readPressure, someTotalOf } from "./stall-pressure";

// AFK-13609: what the container waited on across a hold the profiler barely sampled.
describe("the cgroup's counters across a stall", () => {
  it("reads throttling and each pressure's some total, and their change in ms", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "stall-pressure-"));
    const node = mkdtempSync(path.join(tmpdir(), "stall-pressure-node-"));
    const write = (throttled: number, cpu: number, io: number) => {
      writeFileSync(path.join(node, "cpu"), `some avg10=0.00 avg60=0.00 avg300=0.00 total=${cpu * 3}\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n`);
      writeFileSync(path.join(dir, "cpu.stat"), `usage_usec 13879870\nnr_throttled 32\nthrottled_usec ${throttled}\nnr_bursts 0\n`);
      writeFileSync(path.join(dir, "cpu.pressure"), `some avg10=0.00 avg60=0.00 avg300=0.13 total=${cpu}\nfull avg10=0.00 avg60=0.00 avg300=0.13 total=1\n`);
      writeFileSync(path.join(dir, "io.pressure"), `some avg10=0.00 avg60=0.00 avg300=0.06 total=${io}\nfull avg10=0.00 avg60=0.00 avg300=0.06 total=2\n`);
    };
    write(1_000, 2_000, 3_000);
    const before = readPressure(dir, node);
    expect(before).toEqual({ throttledUs: 1_000, cpuUs: 2_000, ioUs: 3_000, memoryUs: null, nodeCpuUs: 6_000 });
    write(1_000, 122_000, 6_107_000);
    const p = pressureAcross(before, readPressure(dir, node));
    expect(p).toEqual({ throttledMs: 0, cpuMs: 120, ioMs: 6_104, memoryMs: null, nodeCpuMs: 360 });
    expect(pressureWords(p)).toBe("waited=throttled 0ms, cpu 120ms, io 6104ms, node cpu 360ms");
  });

  it("says nothing where nothing was read, as on a Mac", () => {
    const nowhere = path.join(tmpdir(), "no-such-cgroup-afk-13609");
    const none = readPressure(nowhere, nowhere);
    expect(none).toEqual({ throttledUs: null, cpuUs: null, ioUs: null, memoryUs: null, nodeCpuUs: null });
    expect(pressureWords(pressureAcross(none, none))).toBe("");
    expect(pressureWords(null)).toBe("");
    expect(someTotalOf("full avg10=0.00 avg60=0.00 avg300=0.00 total=9\n")).toBeNull();
  });
});
