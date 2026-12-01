import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { log } from "./log";
import { enterStage, follow, outsideRequest, partBehind, partStatement, sharedRead, stageMs, timePart, withRequestNote, type PartTime, type RequestNote } from "./request-note";
import { BUCKETS, setSlowTargets, slowLookLine, stagesOf, startRouteTimings, summarise, takeTallies, TARGETS } from "./route-timings";
import { openConnection, storeOver } from "./store";
import { TEST_DB } from "./store/test-store";
import { storedFileHeaders } from "./stored-file-headers";
import { forgetThreadHeld, noteBeat } from "./thread-held";

/**
 * A slow look's time split by stage (AFK-7934): the proxy, the issuer keys'
 * wait inside it, the wait on kept readings, the render to the answer's
 * first byte, the answer to its last, and the thread held over the look.
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const busy = (ms: number) => {
  const until = performance.now() + ms;
  while (performance.now() < until) {
    /* held */
  }
};

const note = (): RequestNote => ({ statements: 0, bytes: null });

describe("a stage on a request's note", () => {
  it("counts the overlap of two of the request's own once, and the time still in it", async () => {
    const n = note();
    await withRequestNote(n, async () => {
      const a = enterStage("kept");
      const b = enterStage("kept");
      await sleep(60);
      a();
      await sleep(60);
      b();
      b();
    });
    const kept = stageMs(n, "kept");
    expect(kept).toBeGreaterThanOrEqual(110);
    expect(kept).toBeLessThan(300);
    expect(stageMs(n, "proxy")).toBe(0);
    await withRequestNote(n, async () => {
      enterStage("proxy");
      await sleep(40);
    });
    expect(stageMs(n, "proxy")).toBeGreaterThanOrEqual(35);
  });

  it("marks nothing outside a request", () => {
    expect(() => enterStage("proxy")()).not.toThrow();
  });
});

describe("a slow look's stages", () => {
  it("sums the proxy, the render and the answer to the look, with the keys inside the proxy", () => {
    const n = note();
    n.stages = { proxy: { in: 0, since: 0, ms: 300 }, keys: { in: 0, since: 0, ms: 280 }, kept: { in: 0, since: 0, ms: 90 } };
    const s = stagesOf(n, { started: 1000, headAt: 1500, ms: 800, heldAtStart: 40, heldNow: 140 });
    expect(s).toEqual({ proxy: 300, keys: 280, kept: 90, render: 200, answer: 300, held: 100 });
    expect(s.proxy + s.render + s.answer).toBe(800);
  });

  it("reads a look whose head never went as all render, and no beat as no hold", () => {
    const s = stagesOf(note(), { started: 0, headAt: null, ms: 1200, heldAtStart: null, heldNow: null });
    expect(s).toEqual({ proxy: 0, keys: 0, kept: 0, render: 1200, answer: 0, held: 0 });
    // A beat begun during the look: its sum began at nothing.
    expect(stagesOf(note(), { started: 0, headAt: null, ms: 1200, heldAtStart: null, heldNow: 300 }).held).toBe(300);
  });

  it("writes the route pattern and the request id, never a path", () => {
    const line = slowLookLine({
      method: "GET",
      route: "/p/[product]/[page]",
      id: "req-12345678",
      ms: 2812.4,
      status: 200,
      statements: 1,
      split: { wait: 32, turn: 0, query: 163, other: 2617.4 },
      stages: { proxy: 2610, keys: 2590, kept: 0, render: 180, answer: 22.4, held: 40 },
    });
    expect(line).toBe(
      "slow look GET /p/[product]/[page] 200 in 2,812 ms, request req-12345678: proxy 2,610 (keys 2,590), render 180 (kept 0), answer 22; thread held 40; store: wait 32, turn 0, query 163 over 1 statements, other 2,617",
    );
  });
});

describe("a read's parts (AFK-11001)", () => {
  const part = (ms: number, statements: number, queryMs: number, behind: number): PartTime => ({ ms, statements, queryMs, behind });

  it("writes each part's time and its statements' after the store's, in the order they started, and one with no answer as running", () => {
    const line = slowLookLine({
      method: "GET",
      route: "/api/status",
      id: "req-1",
      ms: 1055,
      status: 200,
      statements: 28,
      split: { wait: 0, turn: 0, query: 1041, other: 14 },
      stages: { proxy: 2, keys: 0, kept: 0, render: 1050, answer: 3, held: 153 },
      parts: new Map([
        ["listProductsWithContext", part(212.4, 1, 180, 0)],
        ["limitStatuses/gauges/spend", part(1003, 2, 1990.6, 1)],
        ["behind", part(Number.NaN, 0, 0, 0)],
      ]),
    });
    expect(line).toBe(
      "slow look GET /api/status 200 in 1,055 ms, request req-1: proxy 2 (keys 0), render 1,050 (kept 0), answer 3; thread held 153; store: wait 0, turn 0, query 1,041 over 28 statements, other 14; " +
        "parts: listProductsWithContext 212 ms (1 statement, 180 ms in flight, 0 behind), limitStatuses/gauges/spend 1,003 ms (2 statements, 1,991 ms in flight, 1 behind), behind running (0 statements, 0 ms in flight, 0 behind)",
    );
  });

  it("times each part from its start to its answer, a failed one too, and overlapping parts each whole", async () => {
    const n = note();
    await withRequestNote(n, async () => {
      await Promise.all([timePart("long", () => sleep(120)), timePart("short", () => sleep(30))]);
      await expect(timePart("failed", async () => (await sleep(20), Promise.reject(new Error("no"))))).rejects.toThrow("no");
    });
    expect([...n.parts!.keys()]).toEqual(["long", "short", "failed"]);
    expect(n.parts!.get("long")!.ms).toBeGreaterThanOrEqual(110);
    expect(n.parts!.get("short")!.ms).toBeLessThan(110);
    expect(n.parts!.get("failed")!.ms).toBeGreaterThanOrEqual(15);
  });

  it("counts each part's own statements, a part inside another named under it, and nothing sent outside the request", async () => {
    const n = note();
    await withRequestNote(n, async () => {
      await timePart("outer", async () => {
        const end = partStatement();
        await sleep(30);
        end();
        await timePart("inner", async () => {
          partStatement()();
          partBehind();
        });
        outsideRequest(() => partStatement()());
      });
    });
    expect([...n.parts!.keys()]).toEqual(["outer", "outer/inner"]);
    expect(n.parts!.get("outer")).toMatchObject({ statements: 1, behind: 0 });
    expect(n.parts!.get("outer")!.queryMs).toBeGreaterThanOrEqual(25);
    expect(n.parts!.get("outer/inner")).toMatchObject({ statements: 1, behind: 1 });
  });

  it("marks a shared read's parts on its own note, which the request following it copies and adds its own to", async () => {
    const n = note();
    let leader: RequestNote | undefined;
    await withRequestNote(n, async () => {
      const read = sharedRead(async () => await timePart("inside", () => sleep(30)), "read");
      leader = read.note;
      await follow(read.note, read.done);
      await timePart("after", async () => {});
    });
    expect([...n.parts!.keys()]).toEqual(["inside", "after"]);
    expect(n.parts!.get("inside")!.ms).toBeGreaterThanOrEqual(25);
    expect([...leader!.parts!.keys()]).toEqual(["inside"]);
  });

  it("marks nothing outside a request and a shared read", async () => {
    expect(await timePart("alone", async () => 7)).toBe(7);
    expect(() => partStatement()()).not.toThrow();
  });
});

describe("the board's slow looks, by stage", () => {
  let server: http.Server;
  const port = process.env.PORT;
  let beats: ReturnType<typeof setInterval>;
  // A person's browser: software's looks are logged by no line.
  const BROWSER = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
  const get = async (path: string) =>
    await (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, { headers: { "user-agent": BROWSER } })).text();

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      void (async () => {
        if (req.url === "/api/version") {
          // A proxy that waits on the keys, a kept read waited on, the thread held, then an answer written in two parts.
          const proxy = enterStage("proxy");
          const keys = enterStage("keys");
          await sleep(150);
          keys();
          proxy();
          const kept = enterStage("kept");
          // A part the read names (AFK-11001), which the slow look's line carries.
          await timePart("kept read", () => sleep(100));
          kept();
          busy(150);
          res.writeHead(200, { "content-type": "application/json" });
          res.write("{");
          await sleep(120);
          res.end("}");
        } else res.end("{}");
      })();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    process.env.PORT = String((server.address() as AddressInfo).port);
    startRouteTimings();
    setSlowTargets({ ...TARGETS, Q1: 150 });
    // The stall log's beat, as on a server.
    beats = setInterval(() => noteBeat(Date.now(), 20), 20);
  });
  beforeEach(() => void takeTallies());
  afterAll(() => {
    clearInterval(beats);
    forgetThreadHeld();
    server?.close();
    process.env.PORT = port;
    setSlowTargets(TARGETS);
  });

  it("splits a slow look into its stages, sums them into its row, and logs it once", async () => {
    const info = vi.spyOn(log, "info");
    // Restored however the case ends, so a failure here leaves no spy on its neighbours.
    try {
      await get("/api/version");
      await sleep(20);
      const tallies = takeTallies().filter((t) => t.route === "/api/version");
      const [s] = summarise(tallies);
      expect(s.slow?.requests).toBe(1);
      const st = s.slow!;
      expect(st.proxy).toBeGreaterThanOrEqual(140);
      expect(st.keys).toBeGreaterThanOrEqual(140);
      expect(st.keys).toBeLessThanOrEqual(st.proxy);
      expect(st.kept).toBeGreaterThanOrEqual(90);
      expect(st.render).toBeGreaterThanOrEqual(240);
      expect(st.answer).toBeGreaterThanOrEqual(110);
      expect(st.held).toBeGreaterThanOrEqual(100);
      const lines = info.mock.calls.filter(([module, message]) => module === "route-timings" && String(message).startsWith("slow look GET /api/version 200"));
      expect(lines).toHaveLength(1);
      expect(String(lines[0][1])).toMatch(/request [0-9a-f-]{36}: proxy \d+ \(keys \d+\)/);
      // The part's own time, bounded as the stage's is: a timer's 100 ms can read 99.
      const part = /; parts: kept read (\d+) ms \(0 statements, 0 ms in flight, 0 behind\)$/.exec(String(lines[0][1]));
      expect(part, String(lines[0][1])).not.toBeNull();
      expect(Number(part![1])).toBeGreaterThanOrEqual(90);
    } finally {
      info.mockRestore();
    }
  });

  it("splits and logs nothing for a look inside its target", async () => {
    const info = vi.spyOn(log, "info");
    await get("/api/sessions");
    await sleep(20);
    const [s] = summarise(takeTallies().filter((t) => t.route === "/api/sessions"));
    expect(s.slow?.requests).toBe(0);
    expect(info.mock.calls.some(([module]) => module === "route-timings")).toBe(false);
    info.mockRestore();
  });
});

describe("a stored file's look, timed to its head (AFK-7575)", () => {
  let server: http.Server;
  const port = process.env.PORT;
  let beats: ReturnType<typeof setInterval>;
  const BROWSER = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36";
  // A 24 MB file: more than the loopback socket's buffers hold, so its last byte goes only as the reader drains it.
  const FILE = Buffer.alloc(24 * 1024 * 1024, 7);
  // The least that still tells a marked answer from an unmarked one (AFK-10149): every wait below is a few
  // times the target, and the target a few times a busy worker's beat.
  const TARGET = 150;
  // How long the reader holds the answer unread, well past the target.
  const HOLD = 400;

  /** GET `path` as a person's browser on a slow link: the answer waits unread for HOLD ms, then drains. */
  const download = (path: string) =>
    new Promise<number>((resolve, reject) => {
      const req = http.get({ host: "127.0.0.1", port: (server.address() as AddressInfo).port, path, headers: { "user-agent": BROWSER }, agent: false }, (res) => {
        res.pause();
        let bytes = 0;
        res.on("data", (c: Buffer) => (bytes += c.length));
        res.on("end", () => resolve(bytes));
        setTimeout(() => res.resume(), HOLD);
      });
      req.on("error", reject);
    });

  const lookOf = async (route: string) => {
    await sleep(20);
    const [s] = summarise(takeTallies().filter((t) => t.route === route));
    return s;
  };

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      void (async () => {
        const url = new URL(req.url ?? "/", "http://board");
        // A handler that takes this long before its headers.
        await sleep(Number(url.searchParams.get("before") ?? 0));
        const headers = { ...storedFileHeaders({ mediaType: "application/octet-stream", name: "big.bin" }), "content-length": String(FILE.length) };
        // The control: the same answer without the stored file's mark, as any other route's.
        if (url.searchParams.has("unmarked")) delete (headers as Record<string, string>)["x-afk-stored-file"];
        res.writeHead(200, headers);
        res.write(FILE.subarray(0, 1024));
        // The thread held during the transfer, after the head.
        if (url.searchParams.has("hold")) busy(250);
        res.end(FILE.subarray(1024));
      })();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    process.env.PORT = String((server.address() as AddressInfo).port);
    startRouteTimings();
    setSlowTargets({ ...TARGETS, Q1: TARGET });
    beats = setInterval(() => noteBeat(Date.now(), 20), 20);
  });
  beforeEach(() => void takeTallies());
  afterAll(() => {
    clearInterval(beats);
    forgetThreadHeld();
    server?.close();
    process.env.PORT = port;
    setSlowTargets(TARGETS);
  });

  it("tallies a 24 MB download drained slowly at its handler's time, and the same answer unmarked at the drain's", async () => {
    expect(await download("/api/assets/a1")).toBe(FILE.length);
    const marked = await lookOf("/api/assets/[id]");
    expect(marked.requests).toBe(1);
    expect(marked.p95).toBeLessThan(TARGET);
    expect(marked.slow?.requests).toBe(0);

    expect(await download("/api/assets/a1?unmarked")).toBe(FILE.length);
    const bare = await lookOf("/api/assets/[id]");
    expect(bare.slow?.requests).toBe(1);
    // Timed to its last byte, it waits out the reader's hold, nearly all of it after the head.
    expect(bare.slow!.answer).toBeGreaterThanOrEqual(HOLD * 0.8);
  });

  it("still reads a stored file slow before its headers as a slow look, with its split", async () => {
    const info = vi.spyOn(log, "info");
    await download("/api/assets/a2?before=250");
    const look = await lookOf("/api/assets/[id]");
    expect(look.slow?.requests).toBe(1);
    const st = look.slow!;
    expect(st.render).toBeGreaterThanOrEqual(200);
    // Its time ends at the head: nothing of the reader's hold is in it.
    expect(st.answer).toBe(0);
    expect(st.proxy + st.render).toBeLessThan(HOLD);
    expect(info.mock.calls.filter(([module, message]) => module === "route-timings" && String(message).startsWith("slow look GET /api/assets/[id] 200"))).toHaveLength(1);
    info.mockRestore();
  });

  it("reads the thread held over the same span as the look, not the transfer after its head", async () => {
    await download("/api/assets/a3?before=200&hold");
    const look = await lookOf("/api/assets/[id]");
    expect(look.slow?.requests).toBe(1);
    // The 250 ms held after the head is the transfer's, and out of the look.
    expect(look.slow!.held).toBeLessThan(150);

    await download("/api/assets/a3?before=200&hold&unmarked");
    const bare = await lookOf("/api/assets/[id]");
    expect(bare.slow!.held).toBeGreaterThanOrEqual(200);
  });
});

describe("the stages in route_readings", () => {
  it("adds each minute's stages into its hour's row, and takes a row written without them, as the release before writes it", async () => {
    const conn = openConnection(TEST_DB);
    const st = storeOver(conn);
    await conn.db.ready;
    const version = `st-${Math.random().toString(36).slice(2)}`;
    const base = {
      version,
      method: "GET",
      route: "/p/[product]/[page]",
      hour: "2026-11-17T18:00:00.000Z",
      warm: false,
      started: "2026-11-17T17:23:00.000Z",
      requests: 1,
      errors: 0,
      timed: 1,
      histogram: new Array<number>(BUCKETS).fill(0),
      noted: 1,
      counted: 0,
      statements: 1,
      statementsMax: 1,
      bytes: 0,
      bytesMax: 0,
      slow: 1,
      slowWait: 32,
      slowTurn: 0,
      slowQuery: 163,
      slowOther: 2621,
    };
    await st.addRouteTallies([{ ...base, slowProxy: 2600.4, slowKeys: 2580, slowKept: 0, slowRender: 190, slowAnswer: 26, slowHeld: 40 }]);
    await st.addRouteTallies([{ ...base, slowProxy: 100, slowKeys: 0, slowKept: 300, slowRender: 900, slowAnswer: 200, slowHeld: 1000 }]);
    const rows = (await st.routeReadingsBetween(base.hour, "2026-11-17T19:00:00.000Z")).filter((r) => r.version === version);
    expect(rows).toEqual([expect.objectContaining({ slow: 2, slowProxy: 2700, slowKeys: 2580, slowKept: 300, slowRender: 1090, slowAnswer: 226, slowHeld: 1040 })]);
    expect(summarise(rows)[0].slow).toMatchObject({ requests: 2, proxy: 1350, keys: 1290, kept: 150, render: 545, answer: 113, held: 520 });

    // The release before names none of the new columns in its insert: its row still goes in, as zeroes, and a later flush adds to them.
    const old = `${version}-before`;
    await conn.db
      .prepare(
        `INSERT INTO route_readings (version, method, route, hour, warm, started, requests, errors, timed, histogram, noted, counted, statements, statements_max, bytes, bytes_max, slow, slow_wait, slow_turn, slow_query, slow_other, processes, processes_max, processes_behind)
         VALUES (?, 'GET', '/p/[product]/[page]', ?, false, ?, 1, 0, 1, ?::integer[], 1, 0, 1, 1, 0, 0, 1, 0, 0, 0, 1500, 0, 0, 0)`,
      )
      .run(old, base.hour, base.started, `{${base.histogram.join(",")}}`);
    await st.addRouteTallies([{ ...base, version: old, slowProxy: 10, slowKeys: 0, slowKept: 0, slowRender: 1400, slowAnswer: 90, slowHeld: 5 }]);
    const [before] = (await st.routeReadingsBetween(base.hour, "2026-11-17T19:00:00.000Z")).filter((r) => r.version === old);
    expect(before).toMatchObject({ slow: 2, slowProxy: 10, slowRender: 1400, slowAnswer: 90, slowHeld: 5 });
  });
});
