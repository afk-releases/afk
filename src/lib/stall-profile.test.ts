import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { log } from "./log";
import { KEEP_FILES, endServerProfile, holdLine, nameFrame, noteProfiledHold, ownFrame, profileUnexplainedHold, profiling, readHold, startServerProfile, type CpuProfile } from "./stall-profile";

/**
 * Busy-waits `ms` on the thread, under a name the line must find. It reads
 * `performance.now()` once every 10,000 spins, so its own frame takes the
 * hold's samples rather than a clock's: the moved `Date` of `pnpm
 * test:moved-clock` is a proxy whose `now` has a frame of its own (AFK-8742).
 */
function holdTheThreadOnPurpose(ms: number): void {
  const until = performance.now() + ms;
  for (let spins = 0; spins++ % 10_000 !== 0 || performance.now() < until; ) {
    // The hold.
  }
}

/** Another, so the second test's hold isn't inlined into the first's. */
function holdTheThreadAgain(ms: number): void {
  const until = performance.now() + ms;
  for (let spins = 0; spins++ % 10_000 !== 0 || performance.now() < until; ) {
    // The hold.
  }
}

const lines = () => vi.mocked(log.info).mock.calls.filter((c) => c[0] === "stall-profile").map((c) => String(c[1]));

describe("the stall profile of a new leader's first minutes (AFK-6139)", () => {
  afterEach(() => {
    endServerProfile("the test ended", { pending: null });
    vi.restoreAllMocks();
  });

  it("names the function that held the thread, by afk's own file, with its samples against the interval", () => {
    vi.spyOn(log, "info");
    const dir = mkdtempSync(path.join(tmpdir(), "stall-profile-"));
    startServerProfile("me leads", { dir, by: () => "GET /api/test" });
    const from = Date.now();
    holdTheThreadOnPurpose(700);
    const to = Date.now();
    noteProfiledHold(from, to);
    endServerProfile("its window ended", { dir, pending: null });
    const line = lines().at(-1)!;
    expect(line).toMatch(/^me leads, its window ended: profiled \d+ s \(start \d+ms, stop \d+ms, heap \d+MB, every 1ms\); worst hold 7\d\dms/);
    expect(line).toMatch(/top \d+ms holdTheThreadOnPurpose \S*src\/lib\/stall-profile\.test\.ts:\d+/);
    expect(line).toMatch(/samples \d+ of 7\d\d expected, gc \d+%, program \d+%/);
    expect(readdirSync(dir).filter((f) => f.endsWith(".cpuprofile"))).toHaveLength(1);
  });

  it("writes its line as the process exits inside the window, reading a hold the stall log hasn't yet from its last beat", () => {
    vi.spyOn(log, "info");
    const dir = mkdtempSync(path.join(tmpdir(), "stall-profile-"));
    startServerProfile("me leads", { dir });
    (globalThis as { __afkStallLastBeat?: number }).__afkStallLastBeat = Date.now();
    holdTheThreadAgain(600);
    endServerProfile("it exits (1)", { dir });
    expect(lines().at(-1)).toMatch(/^me leads, it exits \(1\): .*worst hold 6\d\dms.*top \d+ms (holdTheThreadAgain|\(anonymous\)) \S*src\/lib\/stall-profile\.test\.ts/);
  });

  it("says so when no hold reached the threshold, and keeps no file", () => {
    vi.spyOn(log, "info");
    const dir = mkdtempSync(path.join(tmpdir(), "stall-profile-"));
    startServerProfile("me leads", { dir });
    noteProfiledHold(Date.now() - 100, Date.now());
    endServerProfile("its window ended", { dir, pending: null });
    expect(lines().at(-1)).toMatch(/no hold reached 500ms$/);
    expect(readdirSync(dir)).toHaveLength(0);
  });

  it("keeps only the newest few profiles", () => {
    vi.spyOn(log, "info");
    const dir = mkdtempSync(path.join(tmpdir(), "stall-profile-"));
    for (let i = 0; i < KEEP_FILES + 2; i++) writeFileSync(path.join(dir, `leader-old-${i}.cpuprofile`), "{}");
    startServerProfile("me leads", { dir });
    noteProfiledHold(Date.now(), Date.now() + 600);
    endServerProfile("its window ended", { dir, pending: null });
    expect(readdirSync(dir).filter((f) => f.endsWith(".cpuprofile"))).toHaveLength(KEEP_FILES);
  });

  it("reads a hold's GC share, its callers up to afk's own frame, and the rows read inside it", () => {
    const frame = (functionName: string, url: string) => ({ functionName, url, lineNumber: 0, columnNumber: 0, scriptId: "1" });
    const profile: CpuProfile = {
      nodes: [
        { id: 1, callFrame: frame("(root)", ""), children: [2, 5] },
        { id: 2, callFrame: frame("gather", "/app/src/lib/versions-read.ts"), children: [3] },
        { id: 3, callFrame: frame("parse", "node:internal/json"), children: [4] },
        { id: 4, callFrame: frame("JSONParse", ""), children: [] },
        { id: 5, callFrame: frame("(garbage collector)", ""), children: [] },
      ],
      startTime: 1_000_000,
      endTime: 1_010_000,
      // Ten samples a millisecond apart: 4, 4, 4, 5, then 4 six times.
      samples: [4, 4, 4, 5, 4, 4, 4, 4, 4, 4],
      timeDeltas: Array.from({ length: 10 }, () => 1_000),
    };
    const wall0 = 50_000;
    const r = readHold(profile, wall0, wall0 + 1, wall0 + 10, {
      answers: [
        { at: wall0 + 5, by: "GET /api/products/[id]/releases", text: "SELECT * FROM deliveries", rows: 400, bytes: 18_000_000 },
        { at: wall0 + 500, by: "clock ready sweep", text: "SELECT 1", rows: 1, bytes: 8 },
      ],
    });
    expect(r.samples).toBe(10);
    expect(r.expected).toBe(9);
    expect(r.gcShare).toBeCloseTo(0.1);
    expect(r.top[0].frame).toBe("JSONParse :1");
    expect(r.top[0].callers).toEqual(["parse node:internal/json:1", "gather /app/src/lib/versions-read.ts:1"]);
    expect(r.answers.map((a) => a.by)).toEqual(["GET /api/products/[id]/releases"]);
    expect(ownFrame("gather /app/src/lib/versions-read.ts:1")).toBe(true);
    expect(ownFrame("parse node_modules/postgres/src/connection.js:1")).toBe(false);
  });

  it("isn't started past MAX_HEAP_MB, where its own heap walk would hold the thread past 500 ms, and says so", () => {
    vi.spyOn(log, "info");
    startServerProfile("me leads", { maxHeapMb: 0 });
    expect(lines().at(-1)).toMatch(/^me leads: not profiled, since at a heap of \d+MB/);
    endServerProfile("its window ended", { pending: null });
    expect(lines()).toHaveLength(1);
  });

  it("keeps one window across module copies (rule 2.15)", async () => {
    vi.spyOn(log, "info");
    const dir = mkdtempSync(path.join(tmpdir(), "stall-profile-"));
    startServerProfile("me leads", { dir });
    vi.resetModules();
    const second = await import("./stall-profile");
    expect(second.profiling()).toBe(true);
    second.endServerProfile("its window ended", { dir, pending: null });
    expect(profiling()).toBe(false);
  });
});

// AFK-13609: a hub takeover's 6.6 s hold took 194 samples of 6,635, so its thread was off the CPU, and the line said neither where nor why.
describe("a hold the profiler barely sampled", () => {
  afterEach(() => {
    endServerProfile("the test ended", { pending: null });
    vi.restoreAllMocks();
  });

  const frame = (functionName: string, url: string) => ({ functionName, url, lineNumber: 0, columnNumber: 0, scriptId: "1" });
  const profile: CpuProfile = {
    nodes: [
      { id: 1, callFrame: frame("(root)", ""), children: [2, 5] },
      { id: 2, callFrame: frame("sweepAwaits", "/app/src/lib/await-sweep.ts"), children: [3] },
      { id: 3, callFrame: frame("readFileUtf8", "node:fs"), children: [] },
      { id: 4, callFrame: frame("toTodo", "/app/src/lib/store/products.ts"), children: [] },
      { id: 5, callFrame: frame("(program)", ""), children: [4] },
    ],
    startTime: 1_000_000,
    endTime: 1_010_000,
    // Samples at 1, 2 and 3 ms, then none until 9 ms: the thread came back in readFileUtf8.
    samples: [4, 4, 4, 3, 4],
    timeDeltas: [1_000, 1_000, 1_000, 6_000, 1_000],
  };

  it("names its longest gap between samples, and the stacks either side", () => {
    const wall0 = 50_000;
    const r = readHold(profile, wall0, wall0 + 1, wall0 + 10);
    expect(r.gap).toEqual({ ms: 6, from: wall0 + 3, to: wall0 + 9, before: "toTodo /app/src/lib/store/products.ts:1", after: "readFileUtf8 node:fs:1 < sweepAwaits /app/src/lib/await-sweep.ts:1" });
    const line = holdLine({ ...r, pressure: { throttledMs: 0, cpuMs: 1, ioMs: 6, memoryMs: 0, nodeCpuMs: null } }, "");
    expect(line).toContain("expected, gc 0%, program 0%, waited=throttled 0ms, cpu 1ms, io 6ms, memory 0ms; top ");
    expect(line).toMatch(/; longest gap 6ms from \S+ to \S+, after toTodo \/app\/src\/lib\/store\/products\.ts:1 \| then readFileUtf8 node:fs:1 < sweepAwaits \/app\/src\/lib\/await-sweep\.ts:1$/);
    // A gap that only begins inside the hold counts from where the hold does.
    expect(readHold(profile, wall0, wall0 + 5, wall0 + 8).gap).toMatchObject({ ms: 3, from: wall0 + 3, to: wall0 + 9 });
    expect(holdLine({ ...readHold(profile, wall0, wall0 + 20, wall0 + 30), gap: null }, "")).toMatch(/; no sample inside it$/);
  });

  it("writes what the container waited on across the worst hold, as the stall log noted it", () => {
    vi.spyOn(log, "info");
    const dir = mkdtempSync(path.join(tmpdir(), "stall-profile-"));
    startServerProfile("me leads", { dir });
    const from = Date.now();
    holdTheThreadOnPurpose(600);
    noteProfiledHold(from, Date.now(), { throttledMs: 0, cpuMs: 12, ioMs: 580, memoryMs: null, nodeCpuMs: null });
    noteProfiledHold(from, from + 550, { throttledMs: 999, cpuMs: 999, ioMs: 999, memoryMs: null, nodeCpuMs: null });
    endServerProfile("its window ended", { dir, pending: null });
    const line = lines().at(-1)!;
    expect(line).toMatch(/worst hold 6\d\dms .*, waited=throttled 0ms, cpu 12ms, io 580ms; top /);
    expect(line).toMatch(/; longest gap \d+ms from /);
  });
});

describe("a profile after a hold no clock and no collection explains (AFK-6912)", () => {
  const g = globalThis as { __afkStallProfileAfterHold?: number };
  afterEach(() => {
    endServerProfile("the test ended", { pending: null });
    delete g.__afkStallProfileAfterHold;
    vi.restoreAllMocks();
  });

  /** A third, as the burst's next hold. */
  function holdTheThreadNext(ms: number): void {
    const until = performance.now() + ms;
    for (let spins = 0; spins++ % 10_000 !== 0 || performance.now() < until; ) {
      // The hold.
    }
  }

  it("opens no window for a short hold, one collections took half of, or a standby's", () => {
    const at = Date.now();
    expect(profileUnexplainedHold({ ms: 1_999, endedAt: at, gcMs: 0, role: "leader" })).toBe(false);
    expect(profileUnexplainedHold({ ms: 2_400, endedAt: at, gcMs: 1_200, role: "leader" })).toBe(false);
    expect(profileUnexplainedHold({ ms: 2_400, endedAt: at, gcMs: 0, role: "standby" })).toBe(false);
    expect(profiling()).toBe(false);
  });

  it("names the next hold's frames, and opens no second window within ten minutes", () => {
    vi.spyOn(log, "info");
    const dir = mkdtempSync(path.join(tmpdir(), "stall-profile-"));
    const at = Date.now();
    expect(profileUnexplainedHold({ ms: 2_534, endedAt: at, gcMs: 12, role: "leader" }, { now: at, dir })).toBe(true);
    const from = Date.now();
    holdTheThreadNext(700);
    noteProfiledHold(from, Date.now());
    endServerProfile("its window ended", { dir, pending: null });
    const line = lines().at(-1)!;
    expect(line).toMatch(/^after a 2534ms hold ending \S+ \(gc 12ms\), its window ended: profiled .* worst hold 7\d\dms/);
    expect(line).toMatch(/top \d+ms holdTheThreadNext \S*src\/lib\/stall-profile\.test\.ts:\d+/);

    expect(profileUnexplainedHold({ ms: 2_600, endedAt: at, gcMs: null, role: "hub" }, { now: at + 9 * 60_000, dir })).toBe(false);
    expect(profileUnexplainedHold({ ms: 2_600, endedAt: at, gcMs: null, role: "hub" }, { now: at + 10 * 60_000, dir })).toBe(true);
  });

  it("never names a hold that began before the profiler, its own start's among them", () => {
    vi.spyOn(log, "info");
    const dir = mkdtempSync(path.join(tmpdir(), "stall-profile-"));
    const before = Date.now() - 5_000;
    startServerProfile("after a hold", { dir });
    noteProfiledHold(before, Date.now() + 1);
    endServerProfile("its window ended", { dir, pending: null });
    expect(lines().at(-1)).toMatch(/no hold reached 500ms$/);
  });
});

describe("a regular expression's frame, whose name carries its source (AFK-7430)", () => {
  /** A fake secret, base64-shaped with `+`, `/` and `.`, as the redaction matcher's source would open with it. */
  const fake = "FAKEfixture+not/a.real+secret/0123456789+abcdefghij/klmnop.qrstuv+wxyz";
  const asSource = fake.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  /** Whether any 12 characters of the fake, as it is or as a source writes it, are in `text`. */
  const carries = (text: string) =>
    [fake, asSource].some((v) => Array.from({ length: v.length - 11 }, (_, i) => v.slice(i, i + 12)).some((part) => text.includes(part)));

  afterEach(() => {
    endServerProfile("the test ended", { pending: null });
    vi.restoreAllMocks();
  });

  it("is named RegExp alone in the line, and its callers still name afk's code that ran it", () => {
    const frame = (functionName: string, url: string) => ({ functionName, url, lineNumber: 0, columnNumber: 0 });
    const profile: CpuProfile = {
      nodes: [
        { id: 1, callFrame: frame("(root)", ""), children: [2] },
        { id: 2, callFrame: frame("redactText", "/app/src/lib/redaction.ts"), children: [3] },
        { id: 3, callFrame: frame(`RegExp: ${asSource}|another`, ""), children: [] },
      ],
      startTime: 0,
      endTime: 10_000,
      samples: Array.from({ length: 10 }, () => 3),
      timeDeltas: Array.from({ length: 10 }, () => 1_000),
    };
    const r = readHold(profile, 0, 0, 10);
    expect(r.top[0].frame).toBe("RegExp :1");
    expect(r.top[0].callers).toEqual(["redactText /app/src/lib/redaction.ts:1"]);
    const line = holdLine(r, "");
    expect(carries(line)).toBe(false);
    expect(carries(JSON.stringify(r))).toBe(false);
  });

  it("is named RegExp alone in the profile kept on disk, as in the line", () => {
    vi.spyOn(log, "info");
    const dir = mkdtempSync(path.join(tmpdir(), "stall-profile-"));
    const matcher = new RegExp(`${asSource}|${"x".repeat(40)}y`, "g");
    const text = `${"x".repeat(39)}z`.repeat(20_000);
    startServerProfile("me leads", { dir });
    const from = Date.now();
    while (Date.now() - from < 700) text.replace(matcher, "");
    noteProfiledHold(from, Date.now());
    endServerProfile("its window ended", { dir, pending: null });
    const files = readdirSync(dir).filter((f) => f.endsWith(".cpuprofile"));
    expect(files).toHaveLength(1);
    const kept = readFileSync(path.join(dir, files[0]), "utf8");
    expect(kept).toContain('"functionName":"RegExp"');
    expect(carries(kept)).toBe(false);
    expect(carries(lines().at(-1)!)).toBe(false);
  });
});

describe("a built frame named through a map stripped of its names (AFK-13722)", () => {
  it("names afk's source and line from an index map's section at its offset, with V8's function name", () => {
    const server = path.join(mkdtempSync(path.join(tmpdir(), "afk-stall-map-")), ".next", "server", "chunks");
    mkdirSync(server, { recursive: true });
    const chunk = path.join(server, "src_lib_0abc._.js");
    writeFileSync(chunk, "");
    // As images/hub/strip-maps.mjs leaves it: a section's offset and map, the map's sources and mappings, no names.
    const map = { version: 3, sections: [{ offset: { line: 2, column: 0 }, map: { version: 3, sources: ["turbopack:///[project]/src/lib/versions-read.ts"], mappings: "AAyCA" } }] };
    writeFileSync(`${chunk}.map`, JSON.stringify(map));
    expect(nameFrame({ functionName: "gather", url: `file://${chunk}`, lineNumber: 2, columnNumber: 0 })).toBe("gather src/lib/versions-read.ts:42");
    expect(nameFrame({ functionName: "gather", url: `file://${chunk}`, lineNumber: 0, columnNumber: 0 })).toBe(`gather file://${chunk}:1:1`);
  });
});
