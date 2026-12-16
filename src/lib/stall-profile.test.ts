import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { log } from "./log";
import { MAX_BYTES } from "./hub-log";
import { KEEP_FILES, MAPS_JSON_BYTES, NAMED, NAME_AHEAD_MS, endServerProfile, byChunk, keptMaps, namedNow, windowWords, endServerProfileAhead, holdLine, namedAhead, nameFrame, noteProfiledHold, ownFrame, profileUnexplainedHold, profiling, readHold, readWindow, startServerProfile, type CpuProfile } from "./stall-profile";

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

/** Busy short spells, none past the threshold, as a sweep spreads its time across a window. */
function holdTheThreadSpread(ms: number): void {
  const until = performance.now() + ms;
  for (let spins = 0; spins++ % 10_000 !== 0 || performance.now() < until; ) {
    // The spell.
  }
}

/** One more, held only by the timer's window, so no earlier test's calls have it inlined. */
function holdTheThreadTill(ms: number): void {
  const until = performance.now() + ms;
  for (let spins = 0; spins++ % 10_000 !== 0 || performance.now() < until; ) {
    // The spell.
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
    // Beside the worst hold, the whole window (AFK-13775): its top frames, and its samples by afk's own frame.
    expect(line).toMatch(/; whole window, read in \d+ms: samples \d+, gc \d+%, program \d+%; top \d+ms holdTheThreadOnPurpose \S*src\/lib\/stall-profile\.test\.ts:\d+/);
    expect(line).toMatch(/; by afk's own frame \d{3}ms holdTheThreadOnPurpose \S*src\/lib\/stall-profile\.test\.ts:\d+/);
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
    // The whole window follows (AFK-13775), so the words no longer end the line.
    expect(lines().at(-1)).toMatch(/; no hold reached 500ms; whole window, read in \d+ms: /);
    expect(readdirSync(dir)).toHaveLength(0);
  });

  // AFK-13771: a sweep took 46% of a leader's thread in no single long hold, and no line named its frames.
  it("names the whole window's top frames and frames by afk's own where no hold reached the threshold", () => {
    vi.spyOn(log, "info");
    const dir = mkdtempSync(path.join(tmpdir(), "stall-profile-"));
    startServerProfile("me leads", { dir });
    for (let i = 0; i < 3; i++) holdTheThreadSpread(100);
    endServerProfile("its window ended", { dir, pending: null });
    const line = lines().at(-1)!;
    expect(line).toMatch(/; no hold reached 500ms; whole window, read in \d+ms: samples \d+, gc \d+%, program \d+%; top \d+ms holdTheThreadSpread \S*src\/lib\/stall-profile\.test\.ts:\d+/);
    expect(line).toMatch(/; by afk's own frame \d{3}ms holdTheThreadSpread \S*src\/lib\/stall-profile\.test\.ts:\d+/);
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
    // The whole window follows (AFK-13775), so the words no longer end the line.
    expect(lines().at(-1)).toMatch(/; no hold reached 500ms; whole window, /);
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

/** A frame as a namer reads it. */
type CallFrameLike = { functionName: string; url: string; lineNumber: number };

describe("the source maps kept parsed (AFK-14333)", () => {
  /** A chunk under a fresh `.next/server/chunks` whose map names `src/lib/<name>.ts` at line 2, padded to about `bytes` of JSON. */
  const chunkWithMap = (name: string, bytes: number) => {
    const server = path.join(mkdtempSync(path.join(tmpdir(), "afk-stall-maps-")), ".next", "server", "chunks");
    mkdirSync(server, { recursive: true });
    const chunk = path.join(server, `${name}._.js`);
    writeFileSync(chunk, `"[project]/src/lib/${name}.ts [app-route] (ecmascript)";\ncode();\n`);
    const map = { version: 3, sources: [`turbopack:///[project]/src/lib/${name}.ts`], mappings: "AACA", x_pad: "p".repeat(bytes) };
    writeFileSync(`${chunk}.map`, JSON.stringify(map));
    return { functionName: "f", url: `file://${chunk}`, lineNumber: 0, columnNumber: 0 };
  };

  it("drops the map used longest ago, a map named again counting as used now", () => {
    const share = MAPS_JSON_BYTES * 0.3;
    const [a, b, c, d] = ["a", "b", "c", "d"].map((n) => chunkWithMap(`maps-lru-${n}-${Math.random().toString(36).slice(2)}`, share));
    const file = (f: { url: string }) => new URL(f.url).pathname;
    for (const f of [a, b, c]) nameFrame(f);
    nameFrame({ ...a, columnNumber: 1 });
    nameFrame(d);
    const kept = keptMaps().files;
    expect(kept.slice(-3)).toEqual([c, a, d].map(file));
    expect(kept).not.toContain(file(b));
  });

  it("orders a profile's nodes chunk by chunk", () => {
    const at = (id: number, url: string) => ({ id, callFrame: { functionName: "f", url, lineNumber: id, columnNumber: 0 } });
    const nodes = [at(1, "/b.js"), at(2, "/a.js"), at(3, "/b.js"), at(4, "/a.js"), at(5, "")];
    expect(byChunk({ nodes }).map((n) => n.callFrame.url)).toEqual(["", "/a.js", "/a.js", "/b.js", "/b.js"]);
  });

  it("names each frame of a whole window's line once, however often its readings ask", () => {
    const frames = [1, 2, 3].map((i) => ({ functionName: `f${i}`, url: `/app/src/lib/f${i}.ts`, lineNumber: i, columnNumber: 0 }));
    const profile: CpuProfile = {
      nodes: [
        { id: 1, callFrame: { functionName: "(root)", url: "", lineNumber: 0, columnNumber: 0 }, children: [2] },
        { id: 2, callFrame: frames[0], children: [3] },
        { id: 3, callFrame: frames[1], children: [4] },
        { id: 4, callFrame: frames[2] },
      ],
      startTime: 0,
      endTime: 30_000,
      samples: Array.from({ length: 30 }, (_, i) => 2 + (i % 3)),
      timeDeltas: Array.from({ length: 30 }, () => 1_000),
    };
    let named = 0;
    const count = (f: CallFrameLike) => (named++, `${f.functionName} ${f.url}:${f.lineNumber + 1}`);
    expect(windowWords(profile, 0, count)).toMatch(/by afk's own frame/);
    expect(named).toBe(3);
    named = 0;
    expect(readWindow(profile, 0, { from: 0, to: 30 }, { threshold: 1, answers: [], name: count }).held).toBe(true);
    expect(named).toBe(3);
  });

  it("holds them to MAPS_JSON_BYTES of JSON, dropping the oldest used first and keeping the newest however large", () => {
    const quarter = MAPS_JSON_BYTES / 4;
    const frames = ["a", "b", "c", "d", "e"].map((n) => chunkWithMap(`maps-${n}-${Math.random().toString(36).slice(2)}`, quarter));
    const before = keptMaps();
    for (const f of frames) expect(nameFrame(f)).toMatch(/^f src\/lib\/maps-.*\.ts:2$/);
    expect(keptMaps().jsonBytes).toBeLessThanOrEqual(MAPS_JSON_BYTES);
    expect(keptMaps().count).toBeLessThan(before.count + frames.length);
    // The first used again, then a sixth: the second goes before the first.
    nameFrame(frames[1]);
    nameFrame(chunkWithMap(`maps-f-${Math.random().toString(36).slice(2)}`, quarter));
    expect(keptMaps().jsonBytes).toBeLessThanOrEqual(MAPS_JSON_BYTES);
    const huge = chunkWithMap(`maps-huge-${Math.random().toString(36).slice(2)}`, MAPS_JSON_BYTES * 2);
    expect(nameFrame(huge)).toMatch(/^f src\/lib\/maps-huge-.*\.ts:2$/);
    expect(keptMaps().count).toBe(1);
    expect(keptMaps().jsonBytes).toBeGreaterThan(MAPS_JSON_BYTES);
    // A map dropped is parsed again, and names the same.
    expect(nameFrame(frames[0])).toBe(`f src/lib/${path.basename(new URL(frames[0].url).pathname, "._.js")}.ts:2`);
    expect(keptMaps().count).toBe(1);
  });

  it("names a window's frames chunk by chunk, each named as the map says, however its chunks interleave", async () => {
    const big = MAPS_JSON_BYTES * 0.6;
    const a = chunkWithMap(`maps-ia-${Math.random().toString(36).slice(2)}`, big);
    const b = chunkWithMap(`maps-ib-${Math.random().toString(36).slice(2)}`, big);
    const nodes = [a, b, a, b].map((f, i) => ({ id: i + 1, callFrame: { ...f, columnNumber: i } }));
    const { name } = await namedAhead({ nodes, startTime: 0, endTime: 0, samples: [], timeDeltas: [] });
    for (const n of nodes) expect(name(n.callFrame)).toMatch(/^f src\/lib\/maps-i[ab]-.*\.ts:2$/);
    expect(keptMaps().count).toBe(1);
  });

  it("names a whole profile at once chunk by chunk, answering every frame after from what it named", () => {
    const big = MAPS_JSON_BYTES * 0.6;
    const a = chunkWithMap(`maps-na-${Math.random().toString(36).slice(2)}`, big);
    const b = chunkWithMap(`maps-nb-${Math.random().toString(36).slice(2)}`, big);
    const nodes = [a, b, a, b].map((f, i) => ({ id: i + 1, callFrame: { ...f, columnNumber: i } }));
    let named = 0;
    const name = namedNow({ nodes, startTime: 0, endTime: 0, samples: [], timeDeltas: [] }, (f) => (named++, nameFrame(f)));
    expect(named).toBe(4);
    for (const n of nodes) expect(name(n.callFrame)).toMatch(/^f src\/lib\/maps-n[ab]-.*\.ts:2$/);
    expect(named).toBe(4);
    expect(keptMaps().count).toBe(1);
  });
});

describe("a window's line at its longest (AFK-13775)", () => {
  it("stays under what read_hub_log returns at once, with the hold's and the whole window's frames at their bounds", () => {
    const pkg = (i: number, j: number) => `/app/node_modules/.pnpm/postgres@3.4.7_some-long-peer-dependency-name@1.2.3/node_modules/postgres/src/connection-part-${i}-${j}.js`;
    const nodes: CpuProfile["nodes"] = [{ id: 1, callFrame: { functionName: "(root)", url: "", lineNumber: 0, columnNumber: 0 }, children: [] }];
    const samples: number[] = [];
    let id = 2;
    // Twelve afk frames, each over seven package frames deep, so the top frames carry six callers and the own frames pass NAMED.
    for (let i = 0; i < 12; i++) {
      const own = id++;
      nodes[0].children!.push(own);
      nodes.push({ id: own, callFrame: { functionName: `afkFunctionWithALongName${i}`, url: `/app/src/lib/some/long/path/to-a-module-${i}.ts`, lineNumber: 100, columnNumber: 0 }, children: [] });
      let parent = nodes.at(-1)!;
      for (let j = 0; j < 7; j++) {
        const child = id++;
        parent.children!.push(child);
        const node = { id: child, callFrame: { functionName: `packageFunctionWithALongName${i}_${j}`, url: pkg(i, j), lineNumber: 1000, columnNumber: 0 }, children: [] as number[] };
        nodes.push(node);
        parent = node;
      }
      for (let k = 0; k < 20 + i; k++) samples.push(parent.id);
      samples.push(own);
    }
    const profile: CpuProfile = { nodes, startTime: 0, endTime: samples.length * 1_000, samples, timeDeltas: samples.map(() => 1_000), };
    const long = "SELECT " + "a_long_column_name, ".repeat(20) + "FROM a_table";
    const answers = [0, 1, 2].map((i) => ({ at: 10 + i, by: "GET /api/products/[id]/a/long/route/name", text: long, rows: 1_000, bytes: 1_000_000 }));
    const { words, held } = readWindow(profile, 0, { from: 0, to: samples.length, pressure: { throttledMs: 1, cpuMs: 1, ioMs: 1, memoryMs: 1, nodeCpuMs: 1 } }, { threshold: 1, answers, name: (f) => `${f.functionName} ${f.url}:${f.lineNumber + 1}` });
    expect(held).toBe(true);
    const head = "after a 2500ms hold ending 2026-12-10T00:00:00.000Z (gc 10ms), its window ended: profiled 60 s (start 900ms, stop 40ms, heap 1100MB, every 1ms)";
    const line = `${head}; ${words}; kept as /data/afk/profiles/leader-2026-12-10T00-00-00-000Z.cpuprofile in 120ms`;
    const [hold, whole] = line.split("; whole window, ");
    // At its bounds: the hold's five top frames with six callers each, and the window's as many, and NAMED own frames.
    const [top, own] = whole.split("; by afk's own frame ");
    expect({ holdCallers: hold.match(/ < /g)?.length, windowCallers: top.match(/ < /g)?.length, ownFrames: own.split(" | ").length }).toEqual({ holdCallers: 5 * 6 + 2 * 6, windowCallers: 5 * 6, ownFrames: NAMED });
    expect(Buffer.byteLength(line)).toBeLessThan(MAX_BYTES);
  });
});

// AFK-13775: on a pinned copy the whole window's first reading named 22,760 nodes through 817 source maps in 686 ms at once.
describe("a window ended by its timer, its frames named ahead across turns", () => {
  afterEach(() => {
    endServerProfile("the test ended", { pending: null });
    vi.restoreAllMocks();
  });

  /** A profile of `n` frames under the root, each sampled once. */
  const flat = (n: number): CpuProfile => ({
    nodes: [
      { id: 1, callFrame: { functionName: "(root)", url: "", lineNumber: 0, columnNumber: 0 }, children: Array.from({ length: n }, (_, i) => i + 2) },
      ...Array.from({ length: n }, (_, i) => ({ id: i + 2, callFrame: { functionName: `f${i}`, url: `/app/src/lib/f${i}.ts`, lineNumber: 0, columnNumber: 0 } })),
    ],
    startTime: 0,
    endTime: n * 1_000,
    samples: Array.from({ length: n }, (_, i) => i + 2),
    timeDeltas: Array.from({ length: n }, () => 1_000),
  });

  it("names each frame once, yielding to the loop between stretches, and answers from what it named", async () => {
    let named = 0;
    const slow = (f: { functionName: string; url: string }) => {
      named++;
      const until = performance.now() + NAME_AHEAD_MS / 4;
      while (performance.now() < until) {
        // A map parsed.
      }
      return `${f.functionName} ${f.url}`;
    };
    let ranBetween = false;
    setImmediate(() => (ranBetween = true));
    const { name, turns } = await namedAhead(flat(12), slow);
    expect({ ranBetween, named, yielded: turns >= 3 }).toEqual({ ranBetween: true, named: 12, yielded: true });
    expect(readWindow(flat(12), 0, undefined, { threshold: 500, answers: [], name }).words).toMatch(/by afk's own frame 1ms f\d+ \/app\/src\/lib\/f\d+\.ts/);
    expect(named).toBe(12);
  });

  it("writes the line once its frames are named, saying how long that took", async () => {
    vi.spyOn(log, "info");
    const dir = mkdtempSync(path.join(tmpdir(), "stall-profile-"));
    startServerProfile("me leads", { dir, ms: 200 });
    holdTheThreadTill(100);
    await vi.waitFor(() => expect(lines().at(-1)).toMatch(/^me leads, its window ended: .*; no hold reached 500ms; whole window, named ahead in \d+ms over \d+ turns?, read in \d+ms: .*; by afk's own frame .*\d+ms holdTheThreadTill /), { timeout: 5_000 });
  });

  it("logs what failed where naming its frames throws, and leaves no window being named", async () => {
    const warned: string[] = [];
    vi.spyOn(log, "warn").mockImplementation((area, message) => void (area === "stall-profile" && warned.push(String(message))));
    const dir = mkdtempSync(path.join(tmpdir(), "stall-profile-"));
    startServerProfile("me leads", { dir });
    holdTheThreadSpread(20);
    await endServerProfileAhead("its window ended", { dir, pending: null, name: () => { throw new Error("a map that won't parse"); } });
    expect(warned).toEqual(["the window's line wasn't written: a map that won't parse"]);
    vi.spyOn(log, "info");
    endServerProfile("it exits (1)", { dir, pending: null });
    expect(lines()).toEqual([]);
  });

  it("is written at once by a process exiting while its frames are named, and only once", async () => {
    vi.spyOn(log, "info");
    const dir = mkdtempSync(path.join(tmpdir(), "stall-profile-"));
    startServerProfile("me leads", { dir });
    holdTheThreadSpread(50);
    const ahead = endServerProfileAhead("its window ended", { dir, pending: null });
    endServerProfile("it exits (1)", { dir, pending: null });
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toMatch(/^me leads, its window ended: .*; whole window, read in \d+ms: /);
    await ahead;
    expect(lines()).toHaveLength(1);
  });

  it("keeps the profile a timer's window held, through fs/promises, the newest few only (AFK-14248)", async () => {
    vi.spyOn(log, "info");
    const dir = mkdtempSync(path.join(tmpdir(), "stall-profile-"));
    for (let i = 0; i < KEEP_FILES + 2; i++) writeFileSync(path.join(dir, `leader-old-${i}.cpuprofile`), "{}");
    startServerProfile("me leads", { dir });
    noteProfiledHold(Date.now(), Date.now() + 600);
    await endServerProfileAhead("its window ended", { dir, pending: null });
    const files = readdirSync(dir).filter((f) => f.endsWith(".cpuprofile"));
    expect(files).toHaveLength(KEEP_FILES);
    expect(files.filter((f) => !f.startsWith("leader-old-"))).toHaveLength(1);
    expect(lines().at(-1)).toMatch(/; kept as \S+\.cpuprofile in \d+ms$/);
  });
});
