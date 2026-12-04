import { execFile } from "node:child_process";
import http from "node:http";
import { promisify } from "node:util";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import type { RouteFlag, RouteReading } from "./domain/delivery-chains";
import type { Product } from "./domain/products";
import { forgetKept, keep } from "./releases-kept";
import { enter, requestNote } from "./request-note";
import {
  BUCKETS,
  bucketOf,
  bucketMs,
  countsAsError,
  heldOpen,
  inWarmUp,
  isPrefetch,
  judge,
  judged,
  judgeSlowerAtLikeHours,
  MIN_OTHERS,
  percentile,
  readingKey,
  requestId,
  startRouteTimings,
  summarise,
  takeTallies,
  tally,
  WARM_UP_MS,
} from "./route-timings";
import type { TargetsReading } from "./quality-target-types";
import { checkRoutes, type RouteCheckWorld } from "./route-check-sweep";
import { headedUserAgent } from "./screens";

/** A person's Chrome, as a test's fetch sends it. */
const PERSON = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36";
import { openConnection, openStore, storeOver } from "./store";
import { openPgDb } from "./store/connection";
import { pgliteDriver } from "./store/driver";
import { runPgMigrations } from "./store/migrations";
import { makeRouteReadings } from "./store/route-readings";
import { scanGuard } from "./store/scan-guard";
import { TEST_DB } from "./store/test-store";

/** A histogram of `n` requests each taking `ms`. */
function hist(...runs: [n: number, ms: number][]): number[] {
  const h = new Array<number>(BUCKETS).fill(0);
  for (const [n, ms] of runs) h[bucketOf(ms)] += n;
  return h;
}

function reading(over: Partial<RouteReading> & { histogram: number[] }): RouteReading {
  const timed = over.histogram.reduce((a, b) => a + b, 0);
  return {
    version: "v2",
    method: "GET",
    route: "/api/overview",
    hour: "2026-10-22T09:00:00.000Z",
    warm: false,
    requests: timed,
    errors: 0,
    timed,
    counted: 0,
    statements: 0,
    statementsMax: 0,
    bytes: 0,
    bytesMax: 0,
    ...over,
  };
}

/**
 * Other routes at their usual times in one install's hour, enough of them
 * for the slower rule to read the board's load in it (`MIN_OTHERS`), each
 * time `load` times its own.
 */
function crowd(version: string, hour: string, load = 1): RouteReading[] {
  return Array.from({ length: MIN_OTHERS }, (_, i) => reading({ version, hour, route: `/api/crowd/${i}`, histogram: hist([30, (40 + 10 * i) * load], [2, (160 + 40 * i) * load]) }));
}

describe("the histogram", () => {
  it("reads a percentile within a bucket's width of the truth", () => {
    expect(bucketOf(0)).toBe(0);
    expect(bucketOf(1)).toBe(0);
    expect(bucketOf(10 ** 9)).toBe(BUCKETS - 1);
    for (const ms of [3, 40, 340, 1200, 9000]) {
      const read = bucketMs(bucketOf(ms));
      expect(read).toBeGreaterThanOrEqual(ms - 1);
      expect(read).toBeLessThanOrEqual(ms * 1.2);
    }
    const h = hist([90, 50], [10, 2000]);
    expect(percentile(h, 0.5)).toBeGreaterThan(40);
    expect(percentile(h, 0.5)).toBeLessThan(55);
    expect(percentile(h, 0.95)).toBeGreaterThan(1700);
    expect(percentile(h, 0.95)).toBeLessThan(2100);
    // Read within its bucket, not at its top: 900 ms under 1 s.
    expect(percentile(hist([50, 900], [50, 880]), 0.5)).toBeLessThan(1000);
    expect(percentile(new Array(BUCKETS).fill(0), 0.95)).toBeNull();
  });
});

describe("which requests are readings", () => {
  it("keys a request by its route as the app names it, never its path", () => {
    expect(readingKey("GET", "/api/products/abc/todos?x=1")).toEqual({ method: "GET", route: "/api/products/[id]/todos" });
    expect(readingKey("HEAD", "/activity")).toEqual({ method: "GET", route: "/activity" });
    expect(readingKey("GET", "/_next/static/chunks/a.js")).toBeNull();
    expect(readingKey("OPTIONS", "/api/overview")).toBeNull();
  });

  it("keeps what a server answers in its first minutes apart, as its warm-up", () => {
    const started = Date.parse("2026-10-22T08:51:11.000Z");
    expect(inWarmUp(started + 1_000, started)).toBe(true);
    expect(inWarmUp(started + WARM_UP_MS - 1, started)).toBe(true);
    expect(inWarmUp(started + WARM_UP_MS, started)).toBe(false);
    takeTallies();
    const r = { method: "GET", route: "/api/inbox", status: 200, timed: true, note: null };
    tally({ ...r, ms: 1500, at: started + 60_000, warm: true }, "v2");
    tally({ ...r, ms: 300, at: started + 20 * 60_000, warm: false }, "v2");
    const tallies = takeTallies();
    expect(tallies.map((t) => [t.hour, t.warm, t.requests])).toEqual([
      ["2026-10-22T08:00:00.000Z", true, 1],
      ["2026-10-22T09:00:00.000Z", false, 1],
    ]);
    expect(judged(tallies).map((t) => t.hour)).toEqual(["2026-10-22T09:00:00.000Z"]);
  });

  it("keeps Next's link prefetches apart from their route's page loads (AFK-2211)", () => {
    // Next 16 marks every prefetch, whatever its kind, and a navigation's own fetch never.
    expect(isPrefetch({ "next-router-prefetch": "1" })).toBe(true);
    expect(isPrefetch({ "next-router-prefetch": "2", rsc: "1" })).toBe(true);
    expect(isPrefetch({ rsc: "1" })).toBe(false);
    expect(isPrefetch({})).toBe(false);
    takeTallies();
    const r = { method: "GET", route: "/p/[product]/todos", status: 200, timed: true, note: null, at: Date.parse("2026-10-23T16:10:00.000Z"), warm: false };
    tally({ ...r, ms: 2200, prefetch: true }, "v2");
    tally({ ...r, ms: 1900, prefetch: true }, "v2");
    tally({ ...r, ms: 30 }, "v2");
    const tallies = takeTallies();
    expect(tallies.map((t) => [t.prefetch, t.requests])).toEqual([[true, 2], [false, 1]]);
    expect(judged(tallies)).toEqual([expect.objectContaining({ prefetch: false, requests: 1 })]);
  });

  it("keeps software's requests apart from people's, its prefetches among them (AFK-2470)", () => {
    takeTallies();
    const r = { method: "GET", route: "/p/[product]/[page]", status: 200, timed: true, note: null, at: Date.parse("2026-10-24T17:45:00.000Z"), warm: false };
    tally({ ...r, ms: 1400, automated: true }, "v2");
    tally({ ...r, ms: 900, automated: true, prefetch: true }, "v2");
    tally({ ...r, ms: 40 }, "v2");
    const tallies = takeTallies();
    expect(tallies.map((t) => [t.automated, t.prefetch, t.requests])).toEqual([[true, false, 1], [true, true, 1], [false, false, 1]]);
    expect(judged(tallies)).toEqual([expect.objectContaining({ automated: false, prefetch: false, requests: 1 })]);
  });

  it("counts no error for a 503 marked to be tried again, and every other 5xx as one (AFK-4982)", () => {
    expect(countsAsError(503, true)).toBe(false);
    expect(countsAsError(503, false)).toBe(true);
    expect(countsAsError(500, true)).toBe(true);
    expect(countsAsError(502, true)).toBe(true);
    expect(countsAsError(200, false)).toBe(false);
    takeTallies();
    const r = { method: "POST", route: "/api/runner/boot", ms: 25_000, timed: false, note: null, at: Date.parse("2026-11-15T15:00:00.000Z"), warm: false };
    tally({ ...r, status: 503, retry: true }, "v2");
    tally({ ...r, status: 503, retry: true }, "v2");
    tally({ ...r, status: 500, retry: true }, "v2");
    tally({ ...r, status: 503 }, "v2");
    tally({ ...r, status: 200 }, "v2");
    expect(takeTallies().map((t) => [t.requests, t.errors])).toEqual([[5, 2]]);
  });

  it("counts an answer marked failed as an error, whatever its status (AFK-8041)", () => {
    expect(countsAsError(200, false, true)).toBe(true);
    expect(countsAsError(200, false, false)).toBe(false);
    takeTallies();
    const r = { method: "GET", route: "/api/metrics", ms: 12, timed: true, note: null, at: Date.parse("2026-11-18T05:00:00.000Z"), warm: false };
    tally({ ...r, status: 200, failed: true }, "v2");
    tally({ ...r, status: 200 }, "v2");
    expect(takeTallies().map((t) => [t.requests, t.errors])).toEqual([[2, 1]]);
  });

  it("leaves held-open answers untimed", () => {
    expect(heldOpen("/api/mcp", "application/json")).toBe(true);
    expect(heldOpen("/api/runner/[id]/events", undefined)).toBe(true);
    expect(heldOpen("/api/overview", "text/event-stream")).toBe(true);
    expect(heldOpen("/api/overview", "application/json")).toBe(false);
  });
});

describe("the hook on the board's server", () => {
  let server: http.Server;
  let other: http.Server;
  const port = process.env.PORT;
  beforeEach(() => void takeTallies());
  afterAll(() => {
    server?.close();
    other?.close();
    process.env.PORT = port;
  });

  it("times every request the board answers, with the statements of each and readRoute's bytes, and no other server's", async () => {
    const seen: string[] = [];
    server = http.createServer((req, res) => {
      // As the store and readRoute do, on the request's note.
      const note = requestNote();
      if (note?.id) seen.push(note.id);
      if (note && req.url === "/api/overview?memo") {
        // A memo hit: readRoute's answer, remembered, sends nothing.
        note.bytes = 120;
      } else if (note && req.url?.startsWith("/api/overview")) {
        note.statements += 4;
        note.bytes = 120;
      } else if (note && req.url?.startsWith("/api/products/")) {
        // A plain GET handler: the store counts its statements, and nothing notes its bytes.
        note.statements += 3;
      } else if (note && req.url?.startsWith("/api/mcp")) {
        // Held open by design, and answered: its statements are its own (AFK-10953).
        note.statements += 50;
      }
      res.statusCode = req.url?.startsWith("/api/version") ? 503 : 200;
      res.end("{}");
    });
    other = http.createServer((_req, res) => res.end("x"));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => other.listen(0, "127.0.0.1", r));
    process.env.PORT = String((server.address() as AddressInfo).port);
    startRouteTimings();
    // A person's browser: Node's own fetch says `node`, which is a script's (AFK-2470).
    const get = async (s: http.Server, path: string) =>
      await (await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}${path}`, { headers: { "user-agent": PERSON } })).text();
    await get(server, "/api/overview?product=x");
    await get(server, "/api/overview");
    await get(server, "/api/version");
    await get(other, "/api/overview");
    // `finish` fires as the last byte is handed to the socket.
    await new Promise((r) => setTimeout(r, 20));
    let tallies = takeTallies();
    const overview = tallies.find((t) => t.route === "/api/overview")!;
    expect(overview).toMatchObject({ method: "GET", requests: 2, errors: 0, timed: 2, noted: 2, counted: 2, statements: 8, statementsMax: 4, bytes: 240 });
    expect(tallies.find((t) => t.route === "/api/version")).toMatchObject({ requests: 1, errors: 1, noted: 1, statements: 0, counted: 0 });
    expect(tallies.reduce((n, t) => n + t.requests, 0)).toBe(3);

    // AFK-2133: statements on every timed request, bytes only where readRoute rendered.
    await get(server, "/api/products/p1/plan");
    await get(server, "/api/overview?memo");
    await get(server, "/api/mcp");
    await new Promise((r) => setTimeout(r, 20));
    tallies = takeTallies();
    expect(tallies.find((t) => t.route === "/api/products/[id]/plan")).toMatchObject({ timed: 1, noted: 1, statements: 3, statementsMax: 3, counted: 0, bytes: 0 });
    expect(tallies.find((t) => t.route === "/api/overview")).toMatchObject({ timed: 1, noted: 1, statements: 0, counted: 1, bytes: 120 });
    // AFK-10953: a held answer that ended keeps its statements, untimed.
    expect(tallies.find((t) => t.route === "/api/mcp")).toMatchObject({ requests: 1, timed: 0, noted: 1, statements: 50, statementsMax: 50, counted: 0 });
    const [plan] = summarise(tallies.filter((t) => t.route === "/api/products/[id]/plan"));
    expect(plan).toMatchObject({ statements: { mean: 3, max: 3 }, bytes: null });
    expect(summarise(tallies.filter((t) => t.route === "/api/mcp"))[0]).toMatchObject({ statements: { mean: 50, max: 50 }, bytes: null });

    // AFK-2211: the rail's prefetch of a page, by Next's header, is tallied apart from a navigation's fetch of it.
    const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}/p/afk/todos?_rsc=abc`;
    await (await fetch(at, { headers: { rsc: "1", "next-router-prefetch": "1", "next-router-segment-prefetch": "/_tree", "user-agent": PERSON } })).text();
    await (await fetch(at, { headers: { rsc: "1", "user-agent": PERSON } })).text();
    await new Promise((r) => setTimeout(r, 20));
    tallies = takeTallies().filter((t) => t.route === "/p/[product]/todos");
    expect(tallies.map((t) => [t.prefetch, t.requests])).toEqual([[true, 1], [false, 1]]);

    // AFK-2470: curl, Python's urllib, Node's own fetch, a headless Chromium and a session's
    // marked browser are tallied apart from the person's load, which still counts as it did.
    // A held-open route keeps a script's requests, for Q5.
    const page = `http://127.0.0.1:${(server.address() as AddressInfo).port}/p/afk/roadmap`;
    for (const ua of ["curl/8.7.1", "Python-urllib/3.12", "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/141.0.0.0 Safari/537.36", headedUserAgent(155)])
      await (await fetch(page, { headers: { "user-agent": ua } })).text();
    await (await fetch(page)).text();
    await (await fetch(page, { headers: { "user-agent": PERSON } })).text();
    await (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/mcp`, { headers: { "user-agent": "node" } })).text();
    await new Promise((r) => setTimeout(r, 20));
    tallies = takeTallies();
    expect(tallies.filter((t) => t.route === "/p/[product]/[page]").map((t) => [t.automated, t.requests])).toEqual([[true, 5], [false, 1]]);
    expect(tallies.filter((t) => t.route === "/api/mcp").map((t) => [t.automated, t.requests])).toEqual([[false, 1]]);

    // AFK-2224: each request's note carries its id, which its response returns: the door's, where well formed.
    const ask = (headers: Record<string, string>) => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/version`, { headers: { "user-agent": PERSON, ...headers } });
    const minted = (await ask({})).headers.get("x-request-id");
    expect(minted).toMatch(/^[0-9a-f-]{36}$/);
    expect((await ask({ "x-request-id": "door-0123456789abcdef" })).headers.get("x-request-id")).toBe("door-0123456789abcdef");
    const odd = (await ask({ "x-request-id": "short" })).headers.get("x-request-id");
    expect(odd).not.toBe("short");
    expect(odd).toMatch(/^[0-9a-f-]{36}$/);
    expect(seen).toContain("door-0123456789abcdef");
  });
});

describe("a request's id (AFK-2224)", () => {
  it("adopts a well-formed incoming id and mints one otherwise", () => {
    expect(requestId("abcd-1234.ef_GH")).toBe("abcd-1234.ef_GH");
    for (const bad of [undefined, "short", "x".repeat(129), "has space in it", "line\nbreak-0123", ["a-0123456789", "b-0123456789"]])
      expect(requestId(bad)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-/);
  });
});

describe("the store's time on every answer that ends (AFK-10953)", () => {
  let server: http.Server;
  const port = process.env.PORT;
  beforeEach(() => void takeTallies());
  afterAll(() => {
    server?.close();
    process.env.PORT = port;
  });

  it("keeps a runner's post's statements and its wait and query, which no timing reads, and a person's look's beside its time", async () => {
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
    server = http.createServer((req, res) => {
      // An event stream says so before its statements, which are its whole life's.
      if (req.url?.includes("/stream")) res.setHeader("content-type", "text/event-stream");
      void (async () => {
        const note = requestNote()!;
        // As the store marks a statement: queued for a connection, then on one.
        const waiting = enter("wait");
        await pause(40);
        waiting();
        const querying = enter("query");
        note.statements += 2;
        await pause(30);
        querying();
        res.end("{}");
      })();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    process.env.PORT = String((server.address() as AddressInfo).port);
    startRouteTimings();
    const post = async (path: string, userAgent: string) =>
      await (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, { method: path.startsWith("/api/runner") ? "POST" : "GET", headers: { "user-agent": userAgent } })).text();
    await post("/api/runner/r1/events", "node");
    await post("/api/runner/r1/events", "node");
    await post("/api/products/p1/plan", PERSON);
    await post("/api/sessions/s1/stream", PERSON);
    await new Promise((r) => setTimeout(r, 20));
    const tallies = takeTallies();
    const events = tallies.find((t) => t.route === "/api/runner/[id]/events")!;
    expect(events).toMatchObject({ requests: 2, timed: 0, noted: 2, statements: 4, statementsMax: 2 });
    expect(events.storeWait).toBeGreaterThanOrEqual(2 * 35);
    expect(events.storeQuery).toBeGreaterThanOrEqual(2 * 25);
    expect(events.storeTurn).toBe(0);
    const plan = tallies.find((t) => t.route === "/api/products/[id]/plan")!;
    expect(plan).toMatchObject({ timed: 1, noted: 1, statements: 2 });
    expect(plan.storeWait).toBeGreaterThanOrEqual(35);
    expect(plan.storeQuery).toBeGreaterThanOrEqual(25);
    expect(tallies.find((t) => t.route === "/api/sessions/[id]/stream")).toMatchObject({ requests: 1, timed: 0, noted: 0, statements: 0, storeWait: 0, storeQuery: 0 });
    expect(summarise(tallies.filter((t) => t.route === "/api/sessions/[id]/stream"))[0]).toMatchObject({ statements: null });
  });
});

describe("the processes a request forks (AFK-2271)", () => {
  let server: http.Server;
  const port = process.env.PORT;
  const run = promisify(execFile);
  beforeEach(() => {
    takeTallies();
    forgetKept();
  });
  afterAll(() => {
    server?.close();
    process.env.PORT = port;
  });
  const listen = async (handle: (req: http.IncomingMessage) => Promise<void>) => {
    server?.close();
    server = http.createServer((req, res) => void handle(req).then(() => res.end("{}")));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    process.env.PORT = String((server.address() as AddressInfo).port);
    startRouteTimings();
    return async (path: string) => {
      await (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`)).text();
      // `finish` fires as the last byte is handed to the socket.
      await new Promise((r) => setTimeout(r, 20));
    };
  };

  it("reads two a request for a GET whose path forks two, and none for one that forks none", async () => {
    const get = await listen(async (req) => {
      if (req.url?.startsWith("/api/products/")) {
        await run("git", ["--version"], { cwd: tmpdir() });
        // Callback-style as well as promisified: each spawn is one.
        await new Promise<void>((r) => execFile("true", [], { cwd: tmpdir() }, () => r()));
      }
    });
    await get("/api/products/p1/releases");
    await get("/api/products/p1/releases");
    await get("/api/version");
    const tallies = takeTallies();
    expect(tallies.find((t) => t.route === "/api/products/[id]/releases")).toMatchObject({ noted: 2, processes: 4, processesMax: 2, processesBehind: 0 });
    expect(tallies.find((t) => t.route === "/api/version")).toMatchObject({ noted: 1, processes: 0, processesMax: 0, processesBehind: 0 });
    expect(summarise(tallies.filter((t) => t.route === "/api/products/[id]/releases"))[0].processes).toEqual({ mean: 2, max: 2, behind: 0 });
    expect(summarise(tallies.filter((t) => t.route === "/api/version"))[0].processes).toEqual({ mean: 0, max: 0, behind: 0 });
    // Outside any request, a fork is nobody's.
    await run("true", [], { cwd: tmpdir() });
    expect(takeTallies()).toEqual([]);
  });

  it("counts a process a kept read's flight forks apart, against the look that began it as behind, never as its own", async () => {
    let finish: () => void = () => {};
    const flightDone = new Promise<void>((r) => (finish = r));
    const spec = {
      key: "afk-2271:evidence",
      ttlMs: 60_000,
      read: async () => {
        // Outlives the look's wait, as a slow git read does, and forks after the look has answered.
        await new Promise((r) => setTimeout(r, 60));
        await run("git", ["--version"], { cwd: tmpdir() });
        finish();
        return "read";
      },
    };
    const get = await listen(async (req) => {
      if (req.url?.startsWith("/api/products/")) await keep(spec, 10);
    });
    await get("/api/products/p1/releases");
    await flightDone;
    await get("/api/products/p1/releases");
    const rows = takeTallies().filter((t) => t.route === "/api/products/[id]/releases");
    expect(rows).toHaveLength(1);
    // Both looks read none of their own; the one fork is behind the look that began the flight.
    expect(rows[0]).toMatchObject({ requests: 2, noted: 2, processes: 0, processesMax: 0, processesBehind: 1 });
    expect(summarise(rows)[0].processes).toEqual({ mean: 0, max: 0, behind: 1 });
  });
});

describe("judging the readings against the register", () => {
  it("raises a GET over 1 s at p95, any other method over 2 s, and a day's 5xx share over 0.1%", () => {
    const day = [
      reading({ histogram: hist([30, 1500]) }),
      reading({ method: "POST", route: "/api/todos", histogram: hist([30, 1500]) }),
      reading({ method: "POST", route: "/api/answers", histogram: hist([30, 2500]) }),
      reading({ route: "/inbox", histogram: hist([999, 20]), requests: 1000, errors: 2 }),
      reading({ route: "/backlog", histogram: hist([5, 5000]) }),
    ];
    const out = judge({ version: "v2", day, life: day, before: null });
    expect(out.map((c) => `${c.method} ${c.route} ${c.kind} ${c.quality}`).sort()).toEqual([
      "GET /api/overview target Q1",
      "GET /inbox target Q5",
      "POST /api/answers target Q2",
    ]);
  });

  it("raises a route slower than under the last install by half and 200 ms, over enough requests each", () => {
    const before = [
      reading({ version: "v1", histogram: hist([100, 300]) }),
      reading({ version: "v1", route: "/a", histogram: hist([100, 20]) }),
      reading({ version: "v1", route: "/b", histogram: hist([10, 100]) }),
      ...crowd("v1", "2026-10-22T09:00:00.000Z"),
    ];
    const life = [
      reading({ histogram: hist([100, 900]) }),
      reading({ route: "/a", histogram: hist([100, 120]) }),
      reading({ route: "/b", histogram: hist([100, 900]) }),
      ...crowd("v2", "2026-10-22T09:00:00.000Z"),
    ];
    const out = judge({ version: "v2", day: [], life, before: { version: "v1", readings: before } });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ route: "/api/overview", kind: "slower", quality: "Q1", reading: { beforeVersion: "v1" } });
    expect(Math.abs(out[0].reading.beforeP95! - 300)).toBeLessThan(30);
    expect(Math.abs(out[0].reading.p95! - 900)).toBeLessThan(130);
  });

  describe("against the board's own slowdown (AFK-2122)", () => {
    // Six routes over three hours under each install, each hour a route's
    // usual requests and a slow tail: p50 about `ms`, p95 about 4 × `ms`.
    const ROUTES: [string, number][] = [
      ["/api/status", 300],
      ["/api/activity", 250],
      ["/api/inbox", 320],
      ["/api/todos/[id]", 120],
      ["/api/explorations", 90],
      ["/todos/[ref]", 20],
      ["/api/releases", 200],
      ["/api/backlog", 400],
      ["/api/sessions/[id]", 150],
      ["/api/docs", 60],
      ["/api/plan", 180],
      ["/api/gates", 50],
    ];
    const HOURS = { v1: ["2026-10-22T06:00:00.000Z", "2026-10-22T07:00:00.000Z", "2026-10-22T08:00:00.000Z"], v2: ["2026-10-22T09:00:00.000Z", "2026-10-22T10:00:00.000Z", "2026-10-22T11:00:00.000Z"] };
    const board = (load: { v1: number; v2: number }, own: (route: string, version: "v1" | "v2") => { all?: number; tail?: number } = () => ({})) =>
      (["v1", "v2"] as const).flatMap((version) =>
        HOURS[version].flatMap((hour) =>
          ROUTES.map(([route, ms]) => {
            const { all = 1, tail = 1 } = own(route, version);
            const at = ms * load[version] * all;
            return reading({ version, hour, route, histogram: hist([30, at], [3, at * 4 * tail]) });
          }),
        ),
      );
    const slower = (readings: RouteReading[]) =>
      judge({ version: "v2", day: [], life: readings.filter((r) => r.version === "v2"), before: { version: "v1", readings: readings.filter((r) => r.version === "v1") } })
        .filter((c) => c.kind === "slower")
        .map((c) => c.route);

    it("raises no slower row where every route slowed alike, as the host's load slows them", () => {
      expect(slower(board({ v1: 1, v2: 1 }))).toEqual([]);
      // Today's rule alone would raise all but the shell: each is 3× slower.
      expect(slower(board({ v1: 1, v2: 3 }))).toEqual([]);
    });

    it("still raises a route that slowed well past the rest", () => {
      // The board slowed by half; the journey's own work slowed 3× on top.
      const out = slower(board({ v1: 1, v2: 1.5 }, (route, version) => ({ all: route === "/api/todos/[id]" && version === "v2" ? 3 : 1 })));
      expect(out).toEqual(["/api/todos/[id]"]);
      // Hours whose loads read more than `LIKE_LOAD` apart are never compared (AFK-3536).
      expect(slower(board({ v1: 1, v2: 3 }, (route, version) => ({ all: route === "/api/todos/[id]" && version === "v2" ? 3 : 1 })))).toEqual([]);
      // On a quiet board too: nothing else moved.
      expect(slower(board({ v1: 1, v2: 1 }, (route, version) => ({ all: route === "/api/todos/[id]" && version === "v2" ? 4 : 1 })))).toEqual(["/api/todos/[id]"]);
    });

    it("raises nothing for a light route whose tail alone rose, which is waiting rather than work", () => {
      // The page shell's median stays at 20 ms while its tail goes from
      // 80 ms to 1.3 s: it queued behind its page's heavy reads.
      expect(slower(board({ v1: 1, v2: 1.5 }, (route, version) => ({ tail: route === "/todos/[ref]" && version === "v2" ? 11 : 1 })))).toEqual([]);
    });

    it("reads the load each of a route's hours met, so a route served only in a busy hour is not judged by the quiet ones", () => {
      // Under v2 the first hour was 4× as busy and the rest quiet; the
      // explorations route was only read in that busy hour.
      const readings = board({ v1: 1, v2: 1 }).flatMap((r) => {
        if (r.version !== "v2") return [r];
        const busy = r.hour === HOURS.v2[0];
        if (r.route === "/api/explorations" && !busy) return [];
        if (!busy) return [r];
        const ms = ROUTES.find(([route]) => route === r.route)![1] * 4;
        return [{ ...r, histogram: hist([30, ms], [3, ms * 4]), ...(r.route === "/api/explorations" ? { histogram: hist([60, ms], [6, ms * 4]), timed: 66, requests: 66 } : {}) }];
      });
      expect(slower(readings)).toEqual([]);
    });

  });

  describe("at like hours, past the mix of hours and subjects (AFK-3536)", () => {
    // The board's other routes at their usual times, `load` times as slow,
    // and the Inbox's looks in the same hour: `memo` of them answered from
    // its memo at 3 statements and 8 ms, the rest worked out afresh at 90
    // statements and `ms`.
    const OTHERS: [string, number][] = [
      ["/api/status", 300],
      ["/api/activity", 250],
      ["/api/todos/[id]", 120],
      ["/api/explorations", 90],
      ["/todos/[ref]", 20],
      ["/api/releases", 200],
      ["/api/backlog", 400],
      ["/api/sessions/[id]", 150],
      ["/api/docs", 60],
      ["/api/plan", 180],
      ["/api/gates", 50],
    ];
    const hour = (version: string, at: string, load: number, inbox: { memo: number; fresh: number; ms: number; others?: number }): RouteReading[] => [
      ...OTHERS.slice(0, inbox.others ?? OTHERS.length).map(([route, ms]) => reading({ version, hour: at, route, histogram: hist([30, ms * load], [3, ms * load * 4]) })),
      reading({
        version,
        hour: at,
        route: "/api/inbox",
        histogram: hist([inbox.memo, 8], [inbox.fresh, inbox.ms * load]),
        noted: inbox.memo + inbox.fresh,
        statements: inbox.memo * 3 + inbox.fresh * 90,
        statementsMax: 90,
      }),
    ];
    const at = (day: number, h: number) => new Date(Date.UTC(2026, 9, day, h)).toISOString();
    const inboxSlower = (readings: RouteReading[]) =>
      judge({ version: "v2", day: [], life: readings.filter((r) => r.version === "v2"), before: { version: "v1", readings: readings.filter((r) => r.version === "v1") } })
        .filter((c) => c.kind === "slower")
        .map((c) => c.route);
    // 28 Oct 2026 on the M5: a quiet night of memo hits, polled once a minute.
    const night = [22, 23, 0, 1, 2, 3, 4, 5].flatMap((h) => hour("v1", at(h >= 22 ? 28 : 29, h), 1, { memo: 57, fresh: 3, ms: 900 }));

    it("raises no slower row for one busy hour against a quiet night of memo hits, at the same cost a recompute", () => {
      // 29 Oct's morning: a quarter of the looks work the read out afresh.
      const busy = hour("v2", at(29, 8), 1.4, { memo: 150, fresh: 50, ms: 900 });
      expect(inboxSlower([...night, ...busy])).toEqual([]);
      // The whole lives, as the check read them until now, would raise it.
      const life = summarise(busy.filter((r) => r.route === "/api/inbox"))[0];
      const was = summarise(night.filter((r) => r.route === "/api/inbox"))[0];
      expect(life.p95! / was.p95!).toBeGreaterThan(1.5 * 1.4);
    });

    it("still raises it where a like hour under the last install read half as long a look", () => {
      // Busy hours under both, three looks in four worked out afresh.
      const evening = hour("v1", at(28, 21), 1.2, { memo: 50, fresh: 150, ms: 900 });
      expect(inboxSlower([...night, ...evening, ...hour("v2", at(29, 8), 1.4, { memo: 50, fresh: 150, ms: 900 })])).toEqual([]);
      const doubled = hour("v2", at(29, 8), 1.4, { memo: 50, fresh: 150, ms: 1_800 });
      expect(inboxSlower([...night, ...evening, ...doubled])).toEqual(["/api/inbox"]);
    });

    it("raises no slower row for a night of looks each worked out afresh after busy hours of memo hits", () => {
      // 3 Nov 2026 on the hub: status' polls found its shared read dropped.
      const evening = [18, 19, 20, 21].flatMap((h) => hour("v1", at(2, h), 1, { memo: 180, fresh: 20, ms: 900 }));
      const nights = [0, 1, 2, 3].flatMap((h) => hour("v2", at(3, h), 1, { memo: 0, fresh: 60, ms: 900 }));
      expect(inboxSlower([...evening, ...nights])).toEqual([]);
    });

    it("judges no hour whose load too few other routes read, as a tab left polling", () => {
      const evening = [21, 22].flatMap((h) => hour("v1", at(28, h), 1, { memo: 50, fresh: 150, ms: 900 }));
      const slow = (others?: number) => hour("v2", at(29, 8), 1, { memo: 50, fresh: 150, ms: 2_400, others });
      expect(inboxSlower([...evening, ...slow()])).toEqual(["/api/inbox"]);
      expect(inboxSlower([...evening, ...slow(MIN_OTHERS - 1)])).toEqual([]);
    });

    it("reads the same from fits kept across checks as from fits worked out afresh, and keeps only those in use", () => {
      // A day of checks, each reading the hours over by then: the Inbox read
      // slower from 09:00, the explorations list last opened at 09:00.
      const before = [21, 22, 23].flatMap((h) => hour("v1", at(28, h), 1, { memo: 50, fresh: 150, ms: 900 }));
      const after = [8, 9, 10, 11, 12].flatMap((h) =>
        hour("v2", at(29, h), 1.2, { memo: 50, fresh: 150, ms: h >= 9 ? 2_400 : 900 }).filter((r) => h <= 9 || r.route !== "/api/explorations"),
      );
      const readings = [...before, ...after];
      const kept = new Map() as Parameters<typeof judgeSlowerAtLikeHours>[0]["kept"] & {};
      const seen: string[][] = [];
      for (const h of [9, 10, 11, 12, 13]) {
        const q = { version: "v2", beforeVersion: "v1", readings, hourNow: at(29, h) };
        const fresh = judgeSlowerAtLikeHours(q);
        expect(judgeSlowerAtLikeHours({ ...q, kept })).toEqual(fresh);
        expect(kept.size).toBeLessThanOrEqual(2);
        seen.push(fresh.map((c) => c.route));
      }
      expect(seen.flat()).toContain("/api/inbox");
    });

    it("compares a route whose cost follows its subject on looks at like subjects", () => {
      // 16 Nov 2026's spend line: a todo with nothing spent answers 14 bytes at
      // 1 statement, one with spend about 115 bytes at 6.
      const spend = (version: string, h: string, statements: number, bytes: number, ms: number) => [
        ...OTHERS.map(([route, o]) => reading({ version, hour: h, route, histogram: hist([30, o], [3, o * 4]) })),
        reading({ version, hour: h, route: "/api/todos/[id]/spend", histogram: hist([360, ms], [40, ms * 4]), noted: 400, statements: 400 * statements, counted: 400, bytes: 400 * bytes }),
      ];
      const judged = (readings: RouteReading[]) =>
        judge({ version: "v2", day: [], life: readings.filter((r) => r.version === "v2"), before: { version: "v1", readings: readings.filter((r) => r.version === "v1") } }).map((c) => c.route);
      expect(judged([...spend("v1", at(16, 11), 1.8, 25, 60), ...spend("v2", at(16, 12), 4.4, 74, 200)])).toEqual([]);
      expect(judged([...spend("v1", at(16, 11), 4.4, 74, 60), ...spend("v2", at(16, 12), 4.4, 74, 200)])).toEqual(["/api/todos/[id]/spend"]);
    });
  });

});

describe("the check", () => {
  /**
   * The world, with its owner as `SessionManager.tell` meets it: `paused`
   * refuses the wake, `away` wakes a session with the words, `live` tells
   * the one live now, and `finishing` holds the words, under their key, for
   * the turn end (`endTurn`), which runs them once nobody is live.
   */
  function world(readings: RouteReading[], signed: TargetsReading = { ok: false, why: "the product has no Quality register" }) {
    const flags = new Map<string, RouteFlag>();
    const woke: { job: string; message: string }[] = [];
    const told: { job: string; message: string }[] = [];
    const held = new Map<string, () => Promise<unknown>>();
    const owner = { now: "paused" as "paused" | "away" | "live" | "finishing" };
    const key = (f: Pick<RouteFlag, "version" | "method" | "route" | "kind" | "quality">) => `${f.version} ${f.method} ${f.route} ${f.kind} ${f.quality}`;
    const w: RouteCheckWorld = {
      version: () => "v2",
      started: () => "2026-10-22T00:00:00.000Z",
      routeInstalls: async () => [
        { version: "v1", first: "2026-10-20T00:00:00.000Z", last: "2026-10-21T00:00:00.000Z" },
        { version: "v2", first: "2026-10-22T00:00:00.000Z", last: "2026-10-22T09:00:00.000Z" },
      ],
      routeReadingsOf: async (versions) => readings.filter((r) => versions.includes(r.version)),
      routeReadingsBetween: async (from, to) => readings.filter((r) => r.hour >= from && r.hour < to),
      doorReadingsSince: async () => [],
      openRouteFlags: async () => [...flags.values()].filter((f) => !f.clearedAt),
      routeHolds: async () => [],
      liftRouteHold: async () => false,
      carries: async () => false,
      noteRouteFlag: async (f, at) => {
        // As the store's upsert: back an hour or more after it cleared, a new spell, untold (AFK-2138).
        const was = flags.get(key(f));
        const kept = was && (!was.clearedAt || Date.parse(at) - Date.parse(was.clearedAt) < 3_600_000) ? was : null;
        flags.set(key(f), { ...f, since: kept?.since ?? at, seenAt: at, clearedAt: null, wokenRole: kept?.wokenRole ?? null, wokenAt: kept?.wokenAt ?? null });
      },
      // Only v2's conditions are ever noted here, so none has a told row under v1 to carry (AFK-2415).
      carryRouteFlag: async () => false,
      clearRouteFlags: async (fs, at) => { for (const f of fs) flags.set(key(f), { ...flags.get(key(f))!, clearedAt: at }); },
      claimRouteFlags: async (fs, role, at) => {
        const claimed: RouteFlag[] = [];
        for (const f of fs) {
          const row = flags.get(key(f));
          if (!row || row.clearedAt || row.wokenAt) continue;
          flags.set(key(f), { ...row, wokenRole: role, wokenAt: at });
          claimed.push(flags.get(key(f))!);
        }
        return claimed;
      },
      unclaimRouteFlags: async (fs, role, at) => {
        for (const f of fs) {
          const row = flags.get(key(f));
          if (row?.wokenRole === role && row.wokenAt === at) flags.set(key(f), { ...row, wokenRole: null, wokenAt: null });
        }
      },
      pruneRouteReadings: async () => {},
      afkProduct: async () => ({ id: "afk", rolesOn: ["ops_manager"] }) as unknown as Product,
      qualityTargets: async () => signed,
      tell: async function tell(productId, job, say, untell) {
        if (owner.now === "finishing") {
          const k = `route-check:${job}`;
          if (!held.has(k)) held.set(k, async () => await tell(productId, job, say, untell));
          return "held";
        }
        const said = await say();
        if (!said) return "dropped";
        if (owner.now === "paused") {
          await untell();
          return "refused";
        }
        (owner.now === "live" ? told : woke).push({ job, message: said.message });
        return owner.now === "live" ? "told" : "woke";
      },
    };
    /** The finishing session's turn ends and it goes: what was held for it runs, with nobody live. */
    const endTurn = async () => {
      owner.now = "away";
      const runs = [...held.values()];
      held.clear();
      for (const run of runs) await run();
    };
    return { w, flags, woke, told, held, owner, endTurn, readings };
  }

  it("keeps what stands, wakes its owner once, and clears what no longer stands", async () => {
    const now = new Date("2026-10-22T10:05:00.000Z");
    const t = world([
      reading({ version: "v1", hour: "2026-10-20T10:00:00.000Z", histogram: hist([100, 300]) }),
      reading({ version: "v2", hour: "2026-10-22T09:00:00.000Z", histogram: hist([100, 700]) }),
      ...crowd("v1", "2026-10-20T10:00:00.000Z"),
      ...crowd("v2", "2026-10-22T09:00:00.000Z"),
    ]);
    // Refused while the role is paused: the next check tries again.
    expect(await checkRoutes(t.w, now)).toEqual({ standing: 1, reached: 0 });
    t.owner.now = "away";
    expect(await checkRoutes(t.w, now)).toEqual({ standing: 1, reached: 1 });
    expect(await checkRoutes(t.w, now)).toEqual({ standing: 1, reached: 0 });
    expect(t.woke.map((x) => x.job)).toEqual(["ops_manager"]);
    expect(t.woke[0].message).toContain("GET /api/overview (Q1): slower than under v1");
    const [flag] = await t.w.openRouteFlags();
    expect(flag).toMatchObject({ kind: "slower", route: "/api/overview", wokenRole: "ops_manager" });

    t.readings.splice(1, 1, reading({ version: "v2", hour: "2026-10-22T09:00:00.000Z", histogram: hist([100, 310]) }));
    expect(await checkRoutes(t.w, now)).toEqual({ standing: 0, reached: 0 });
    expect(await t.w.openRouteFlags()).toEqual([]);
  });

  describe("the warm-up, judged like any other look (AFK-4642)", () => {
    const standingOf = async (t: ReturnType<typeof world>) =>
      (await t.w.openRouteFlags()).map((f) => [f.method, f.route, f.kind, f.quality]).sort();

    it("raises Q1 on a GET slow only in the warm-up", async () => {
      // 22 Oct's restart: the journey served only in the first minutes, slow.
      const t = world([
        reading({ version: "v2", hour: "2026-10-22T08:00:00.000Z", warm: true, route: "/api/todos/[id]/journey", histogram: hist([21, 2400]) }),
      ]);
      t.owner.now = "away";
      expect(await checkRoutes(t.w, new Date("2026-10-22T09:01:00.000Z"))).toEqual({ standing: 1, reached: 1 });
      expect(await standingOf(t)).toEqual([["GET", "/api/todos/[id]/journey", "target", "Q1"]]);
    });

    it("raises Q2 on another method slow only in the warm-up", async () => {
      const t = world([
        reading({ version: "v2", hour: "2026-10-22T08:00:00.000Z", warm: true, method: "POST", route: "/api/todos/[id]/sessions", histogram: hist([20, 2600]) }),
      ]);
      t.owner.now = "away";
      expect(await checkRoutes(t.w, new Date("2026-10-22T09:01:00.000Z"))).toEqual({ standing: 1, reached: 1 });
      expect(await standingOf(t)).toEqual([["POST", "/api/todos/[id]/sessions", "target", "Q2"]]);
    });

    it("raises Q5 on 5xx given in the warm-up", async () => {
      const t = world([
        reading({ version: "v2", hour: "2026-10-22T08:00:00.000Z", warm: true, route: "/api/status", histogram: hist([400, 50]), errors: 2 }),
        reading({ version: "v2", hour: "2026-10-22T09:00:00.000Z", route: "/api/status", histogram: hist([600, 50]) }),
      ]);
      t.owner.now = "away";
      expect(await checkRoutes(t.w, new Date("2026-10-22T09:30:00.000Z"))).toEqual({ standing: 1, reached: 1 });
      expect(await standingOf(t)).toEqual([["GET", "/api/status", "target", "Q5"]]);
    });

    it("leaves the warm-up, a load of its own, out of the slower rule (AFK-3536)", async () => {
      // 16 Nov 2026's Plan: every look in the new leader's cold first minutes.
      const t = world([
        reading({ version: "v1", hour: "2026-10-20T10:00:00.000Z", warm: true, route: "/api/releases", histogram: hist([30, 100]) }),
        reading({ version: "v1", hour: "2026-10-20T11:00:00.000Z", route: "/api/releases", histogram: hist([60, 100]) }),
        reading({ version: "v2", hour: "2026-10-22T08:00:00.000Z", warm: true, route: "/api/releases", histogram: hist([60, 700]) }),
        ...crowd("v1", "2026-10-20T11:00:00.000Z"),
        ...crowd("v2", "2026-10-22T08:00:00.000Z"),
      ]);
      t.owner.now = "away";
      await checkRoutes(t.w, new Date("2026-10-22T09:05:00.000Z"));
      expect(await standingOf(t)).toEqual([]);
      // The same looks past the warm-up are judged.
      t.readings.splice(2, 1, reading({ version: "v2", hour: "2026-10-22T08:00:00.000Z", route: "/api/releases", histogram: hist([60, 700]) }));
      await checkRoutes(t.w, new Date("2026-10-22T09:05:00.000Z"));
      expect(await standingOf(t)).toEqual([["GET", "/api/releases", "slower", "Q1"]]);
    });

    it("leaves the warm-up's prefetches and software's requests out, however slow", async () => {
      const t = world([
        reading({ version: "v2", hour: "2026-10-22T08:00:00.000Z", warm: true, prefetch: true, route: "/p/[product]/todos", histogram: hist([40, 2400]), errors: 5 }),
        reading({ version: "v2", hour: "2026-10-22T08:00:00.000Z", warm: true, automated: true, route: "/p/[product]/[page]", histogram: hist([40, 2400]), errors: 5 }),
      ]);
      t.owner.now = "away";
      expect(await checkRoutes(t.w, new Date("2026-10-22T09:01:00.000Z"))).toEqual({ standing: 0, reached: 0 });
    });

    it("leaves a warm-up within target alone", async () => {
      const t = world([
        reading({ version: "v2", hour: "2026-10-22T08:00:00.000Z", warm: true, route: "/api/status", histogram: hist([162, 400]) }),
        reading({ version: "v2", hour: "2026-10-22T09:00:00.000Z", route: "/api/status", histogram: hist([625, 300]) }),
      ]);
      t.owner.now = "away";
      expect(await checkRoutes(t.w, new Date("2026-10-22T09:30:00.000Z"))).toEqual({ standing: 0, reached: 0 });
    });
  });

  it("raises nothing on prefetches alone, however slow, and still judges the route's page loads (AFK-2211)", async () => {
    const now = new Date("2026-10-23T16:44:00.000Z");
    const t = world([
      // 23 Oct: Overview and Todos only ever prefetched behind the rail, slow under the M5's load.
      reading({ version: "v1", hour: "2026-10-21T10:00:00.000Z", prefetch: true, route: "/p/[product]/todos", histogram: hist([60, 20]) }),
      reading({ version: "v2", hour: "2026-10-23T16:00:00.000Z", prefetch: true, route: "/p/[product]/todos", histogram: hist([40, 2400]) }),
      reading({ version: "v2", hour: "2026-10-23T16:00:00.000Z", prefetch: true, route: "/p/[product]", histogram: hist([40, 1300]), errors: 5 }),
    ]);
    t.owner.now = "away";
    expect(await checkRoutes(t.w, now)).toEqual({ standing: 0, reached: 0 });
    expect(t.woke).toEqual([]);

    // Page loads of the same route are judged as ever.
    t.readings.push(reading({ version: "v2", hour: "2026-10-23T16:00:00.000Z", route: "/p/[product]/todos", histogram: hist([30, 1500]) }));
    expect(await checkRoutes(t.w, now)).toEqual({ standing: 1, reached: 1 });
    expect(await t.w.openRouteFlags()).toEqual([
      expect.objectContaining({ route: "/p/[product]/todos", quality: "Q1", reading: expect.objectContaining({ requests: 30 }) }),
    ]);
  });

  it("raises nothing on software's requests alone, however slow (AFK-2470)", async () => {
    const now = new Date("2026-10-24T17:52:00.000Z");
    const t = world([
      // 24 Oct: a session's walk of the board, slow beside the lander's suite.
      reading({ version: "v1", hour: "2026-10-23T10:00:00.000Z", automated: true, route: "/p/[product]/[page]", histogram: hist([60, 20]) }),
      reading({ version: "v2", hour: "2026-10-24T17:00:00.000Z", automated: true, route: "/p/[product]/[page]", histogram: hist([30, 1448]), errors: 5 }),
    ]);
    t.owner.now = "away";
    expect(await checkRoutes(t.w, now)).toEqual({ standing: 0, reached: 0 });
    expect(t.woke).toEqual([]);
  });

  it("judges by the targets afk's accepted Quality register signs, and AFK-1745's where it signs none", async () => {
    const now = new Date("2026-10-22T10:01:00.000Z");
    const readings = [reading({ version: "v2", hour: "2026-10-22T10:00:00.000Z", route: "/api/releases", histogram: hist([40, 700]) })];
    expect(await checkRoutes(world(readings).w, now)).toEqual({ standing: 0, reached: 0 });
    const signed = world(readings, { ok: true, targets: { Q1: 500, Q2: 2000, Q5: 0.001 }, line: "targets: Q1 500 ms p95; Q2 2 s p95; Q5 0.1%" });
    expect((await checkRoutes(signed.w, now)).standing).toBe(1);
    expect(await signed.w.openRouteFlags()).toEqual([expect.objectContaining({ route: "/api/releases", quality: "Q1", reading: expect.objectContaining({ target: 500 }) })]);
  });
  it("tells a live owner of a condition that rises while it is live, and wakes nobody for it once that session ends", async () => {
    const now = new Date("2026-10-22T10:01:00.000Z");
    const t = world([reading({ version: "v2", hour: "2026-10-22T10:00:00.000Z", route: "/api/releases", histogram: hist([40, 1800]) })]);
    t.owner.now = "live";
    expect(await checkRoutes(t.w, now)).toEqual({ standing: 1, reached: 1 });
    expect(t.told).toEqual([{ job: "ops_manager", message: expect.stringContaining("GET /api/releases (Q1): over its target") }]);
    expect(await t.w.openRouteFlags()).toEqual([expect.objectContaining({ route: "/api/releases", wokenRole: "ops_manager" })]);

    // The session ends; the condition still stands, and nobody is woken for it.
    t.owner.now = "away";
    expect(await checkRoutes(t.w, now)).toEqual({ standing: 1, reached: 0 });
    expect(t.woke).toEqual([]);
  });

  it("holds the words for a finishing owner until its turn ends, keeps one run however many checks come, and names what stands then", async () => {
    const now = new Date("2026-10-22T10:01:00.000Z");
    const t = world([reading({ version: "v2", hour: "2026-10-22T10:00:00.000Z", route: "/api/releases", histogram: hist([40, 1800]) })]);
    t.owner.now = "finishing";
    expect(await checkRoutes(t.w, now)).toEqual({ standing: 1, reached: 0 });
    // Nothing is claimed while held, and a later check keeps the one run.
    t.readings.push(reading({ version: "v2", hour: "2026-10-22T10:00:00.000Z", route: "/api/status", histogram: hist([40, 1800]) }));
    expect(await checkRoutes(t.w, now)).toEqual({ standing: 2, reached: 0 });
    expect((await t.w.openRouteFlags()).every((f) => f.wokenAt === null)).toBe(true);
    expect(t.held.size).toBe(1);

    await t.endTurn();
    expect(t.woke).toHaveLength(1);
    expect(t.woke[0].message).toContain("GET /api/releases (Q1)");
    expect(t.woke[0].message).toContain("GET /api/status (Q1)");
    expect((await t.w.openRouteFlags()).map((f) => f.wokenRole)).toEqual(["ops_manager", "ops_manager"]);
    expect(await checkRoutes(t.w, now)).toEqual({ standing: 2, reached: 0 });
    expect(t.woke).toHaveLength(1);
  });

  it("makes one wake for three new conditions of one owner, and stamps all three", async () => {
    const now = new Date("2026-10-22T10:01:00.000Z");
    const t = world(
      ["/api/overview", "/api/status", "/api/releases"].map((route) =>
        reading({ version: "v2", hour: "2026-10-22T10:00:00.000Z", route, histogram: hist([40, 1800]) }),
      ),
    );
    t.owner.now = "away";
    expect(await checkRoutes(t.w, now)).toEqual({ standing: 3, reached: 3 });
    expect(t.woke).toHaveLength(1);
    for (const route of ["/api/overview", "/api/status", "/api/releases"]) expect(t.woke[0].message).toContain(`GET ${route} (Q1)`);
    expect((await t.w.openRouteFlags()).map((f) => f.wokenRole)).toEqual(["ops_manager", "ops_manager", "ops_manager"]);
    expect(await checkRoutes(t.w, now)).toEqual({ standing: 3, reached: 0 });
    expect(t.woke).toHaveLength(1);
  });

  it("puts a refused claim back, so the next check tells every condition still untold", async () => {
    const now = new Date("2026-10-22T10:01:00.000Z");
    const t = world(["/api/overview", "/api/status"].map((route) => reading({ version: "v2", hour: "2026-10-22T10:00:00.000Z", route, histogram: hist([40, 1800]) })));
    expect(await checkRoutes(t.w, now)).toEqual({ standing: 2, reached: 0 });
    expect((await t.w.openRouteFlags()).every((f) => f.wokenAt === null)).toBe(true);
    t.owner.now = "live";
    expect(await checkRoutes(t.w, now)).toEqual({ standing: 2, reached: 2 });
    expect(t.told).toHaveLength(1);
  });
});

describe("the store's readings", () => {
  /** The check over the store's flags for one install of its own, with an owner away or paused. */
  function storeWorld() {
    const store = openStore(TEST_DB);
    const version = `r-${Math.random().toString(36).slice(2)}`;
    const slow = reading({ version, hour: "2026-10-22T10:00:00.000Z", route: "/api/releases", histogram: hist([40, 1800]) });
    const readings = [slow];
    const woke: string[] = [];
    const owner = { now: "away" as "away" | "paused" };
    const w: RouteCheckWorld = {
      version: () => version,
      started: () => slow.hour,
      routeInstalls: async () => [{ version, first: slow.hour, last: slow.hour }],
      routeReadingsOf: async () => readings,
      routeReadingsBetween: async (from, to) => readings.filter((r) => r.hour >= from && r.hour < to),
      doorReadingsSince: async () => [],
      openRouteFlags: async () => (await store.openRouteFlags()).filter((f) => f.version === version),
      noteRouteFlag: store.noteRouteFlag,
      routeHolds: async () => [],
      liftRouteHold: async () => false,
      carries: async () => false,
      carryRouteFlag: store.carryRouteFlag,
      clearRouteFlags: store.clearRouteFlags,
      claimRouteFlags: store.claimRouteFlags,
      unclaimRouteFlags: store.unclaimRouteFlags,
      pruneRouteReadings: async () => {},
      afkProduct: async () => ({ id: "afk", rolesOn: ["ops_manager"] }) as unknown as Product,
      qualityTargets: async () => ({ ok: false, why: "none" }),
      tell: async (_p, _job, say, untell) => {
        const said = await say();
        if (!said) return "dropped";
        if (owner.now === "paused") {
          await untell();
          return "refused";
        }
        woke.push(said.message);
        return "woke";
      },
    };
    const fast = () => readings.splice(0, 1, { ...slow, histogram: hist([40, 100]) });
    const slowAgain = () => readings.splice(0, 1, slow);
    return { w, woke, owner, fast, slowAgain };
  }

  it("starts a new spell for a condition back over an hour after it cleared, and tells its owner of it once (AFK-2138)", async () => {
    const t = storeWorld();
    expect(await checkRoutes(t.w, new Date("2026-10-22T10:01:00.000Z"))).toEqual({ standing: 1, reached: 1 });
    t.fast();
    expect(await checkRoutes(t.w, new Date("2026-10-22T10:06:00.000Z"))).toEqual({ standing: 0, reached: 0 });

    // Back 64 minutes after it cleared: a new `since`, and no stamp.
    t.slowAgain();
    t.owner.now = "paused";
    await checkRoutes(t.w, new Date("2026-10-22T11:10:00.000Z"));
    expect(await t.w.openRouteFlags()).toEqual([
      expect.objectContaining({ route: "/api/releases", since: "2026-10-22T11:10:00.000Z", seenAt: "2026-10-22T11:10:00.000Z", wokenRole: null, wokenAt: null }),
    ]);

    // The next check tells its owner, once.
    t.owner.now = "away";
    expect(await checkRoutes(t.w, new Date("2026-10-22T11:15:00.000Z"))).toEqual({ standing: 1, reached: 1 });
    expect(await checkRoutes(t.w, new Date("2026-10-22T11:20:00.000Z"))).toEqual({ standing: 1, reached: 0 });
    expect(t.woke).toHaveLength(2);
    expect(t.woke[1]).toContain("GET /api/releases (Q1): over its target");
    expect(await t.w.openRouteFlags()).toEqual([expect.objectContaining({ since: "2026-10-22T11:10:00.000Z", wokenRole: "ops_manager" })]);
  });

  it("carries a condition back within the hour of clearing on its old spell, and tells nobody again (AFK-2138)", async () => {
    const t = storeWorld();
    await checkRoutes(t.w, new Date("2026-10-22T10:01:00.000Z"));
    const [told] = await t.w.openRouteFlags();
    expect(told).toMatchObject({ since: "2026-10-22T10:01:00.000Z", wokenRole: "ops_manager" });
    t.fast();
    await checkRoutes(t.w, new Date("2026-10-22T10:06:00.000Z"));

    // Back 59 minutes after it cleared: the old spell, stamp and all.
    t.slowAgain();
    expect(await checkRoutes(t.w, new Date("2026-10-22T11:05:00.000Z"))).toEqual({ standing: 1, reached: 0 });
    expect(await t.w.openRouteFlags()).toEqual([
      expect.objectContaining({ since: "2026-10-22T10:01:00.000Z", seenAt: "2026-10-22T11:05:00.000Z", wokenRole: "ops_manager", wokenAt: told.wokenAt }),
    ]);
    expect(t.woke).toHaveLength(1);
  });

  it("orders two installs begun in the same hour by when their servers started, so the next is judged against the later", async () => {
    const store = openStore(TEST_DB);
    const id = Math.random().toString(36).slice(2);
    // As on 22 Oct 2026: the earlier server's version sorts after the later's.
    const [early, late, next] = [`z-${id}`, `a-${id}`, `n-${id}`];
    const hour = "2026-10-22T23:00:00.000Z";
    await store.addRouteTallies([
      reading({ version: late, hour, started: "2026-10-22T23:25:00.000Z", histogram: hist([100, 900]) }),
      reading({ version: early, hour, started: "2026-10-22T23:04:00.000Z", histogram: hist([100, 300]) }),
      // A hub's second replica started later: the install keeps the earlier start.
      reading({ version: early, hour, route: "/inbox", started: "2026-10-22T23:06:00.000Z", histogram: hist([1, 10]) }),
      reading({ version: next, hour: "2026-10-23T00:00:00.000Z", started: "2026-10-23T00:27:00.000Z", histogram: hist([100, 900]) }),
      ...[...crowd(early, hour), ...crowd(late, hour), ...crowd(next, "2026-10-23T00:00:00.000Z")].map((r) => ({ ...r, started: r.version === next ? "2026-10-23T00:27:00.000Z" : r.version === late ? "2026-10-22T23:25:00.000Z" : "2026-10-22T23:04:00.000Z" })),
    ]);
    const installs = (await store.routeInstalls()).filter((i) => i.version.endsWith(id));
    expect(installs.map((i) => [i.version, i.started])).toEqual([
      [early, "2026-10-22T23:04:00.000Z"],
      [late, "2026-10-22T23:25:00.000Z"],
      [next, "2026-10-23T00:27:00.000Z"],
    ]);

    // Against the earlier install, 900 ms would be a slower row; against the
    // later, the one it replaced, it is no slower.
    const flags: RouteFlag[] = [];
    const w: RouteCheckWorld = {
      version: () => next,
      started: () => installs.find((i) => i.version === next)!.first,
      routeInstalls: async () => installs,
      routeReadingsOf: async (versions) => await store.routeReadingsOf(versions),
      routeReadingsBetween: async (from, to) => await store.routeReadingsBetween(from, to),
      doorReadingsSince: async (fromIso) => await store.doorReadingsSince(fromIso),
      openRouteFlags: async () => [],
      noteRouteFlag: async (f) => void flags.push(f as RouteFlag),
      routeHolds: async () => [],
      liftRouteHold: async () => false,
      carries: async () => false,
      carryRouteFlag: async () => false,
      clearRouteFlags: async () => {},
      claimRouteFlags: async () => [],
      unclaimRouteFlags: async () => {},
      pruneRouteReadings: async () => {},
      afkProduct: async () => null,
      qualityTargets: async () => ({ ok: false, why: "none" }),
      tell: async () => "dropped",
    };
    await checkRoutes(w, new Date("2026-10-23T01:05:00.000Z"));
    expect(flags.filter((f) => f.kind === "slower")).toEqual([]);
    const judgedAgainstEarly = judge({
      version: next,
      day: [],
      life: await store.routeReadingsOf([next]),
      before: { version: early, readings: await store.routeReadingsOf([early]) },
    });
    expect(judgedAgainstEarly.map((c) => c.kind)).toEqual(["slower"]);
  });

  it("reads a row the release before migration 112 wrote as it read then: statements over counted", async () => {
    const db = openPgDb(() => pgliteDriver(undefined, { pooled: true }), { migrate: runPgMigrations, guard: scanGuard });
    const readings = makeRouteReadings(db);
    // As the release before writes it, naming no `noted`: 10 requests, 4 of them readRoute's with 18 statements.
    await db
      .prepare(
        `INSERT INTO route_readings (version, method, route, hour, warm, requests, errors, timed, histogram, counted, statements, statements_max, bytes, bytes_max)
         VALUES ('old', 'GET', '/api/inbox', '2026-10-22T09:00:00.000Z', false, 10, 0, 10, ?::integer[], 4, 18, 6, 800, 300)`,
      )
      .run(`{${hist([10, 40]).join(",")}}`);
    const rows = await readings.routeReadingsOf(["old"]);
    expect(rows[0]).toMatchObject({ noted: null, counted: 4, statements: 18, processes: null });
    // No forks were counted then, so none are read (AFK-2271).
    expect(summarise(rows)[0].processes).toBeNull();
    expect(summarise(rows)[0]).toMatchObject({ statements: { mean: 4.5, max: 6 }, bytes: { mean: 200, max: 300 } });
    // A new release's tally keeps its own count, and reads statements over it.
    await readings.addRouteTallies([reading({ version: "new", route: "/api/inbox", histogram: hist([10, 40]), noted: 10, statements: 30, statementsMax: 5, counted: 4, bytes: 800, bytesMax: 300 })]);
    expect(summarise(await readings.routeReadingsOf(["new"]))[0]).toMatchObject({ statements: { mean: 3, max: 5 }, bytes: { mean: 200, max: 300 } });
    // Together, each row by its own count: 48 statements over 4 + 10.
    expect(summarise(await readings.routeReadingsOf(["old", "new"]))[0].statements).toEqual({ mean: 3.4, max: 6 });
  });

  it("adds a replica's tally into the same hour, bucket by bucket, and reads installs and windows", async () => {
    const store = openStore(TEST_DB);
    const version = `t-${Math.random().toString(36).slice(2)}`;
    const t = reading({ version, histogram: hist([2, 40], [1, 900]), noted: 3, counted: 3, statements: 9, statementsMax: 4, bytes: 300, bytesMax: 120, processes: 6, processesMax: 3, processesBehind: 1, storeWait: 40, storeTurn: 5, storeQuery: 70 });
    await store.addRouteTallies([t]);
    await store.addRouteTallies([{ ...t, errors: 1, statementsMax: 6, bytesMax: 90, processesMax: 2 }]);
    const [row] = await store.routeReadingsOf([version]);
    expect(row).toMatchObject({ requests: 6, errors: 1, timed: 6, noted: 6, counted: 6, statements: 18, statementsMax: 6, bytes: 600, bytesMax: 120 });
    // AFK-2271: forks add, their most takes the larger.
    expect(row).toMatchObject({ processes: 12, processesMax: 3, processesBehind: 2 });
    expect(summarise([row])[0].processes).toEqual({ mean: 2, max: 3, behind: 2 });
    // AFK-10953: the store's split over every noted request adds.
    expect(row).toMatchObject({ storeWait: 80, storeTurn: 10, storeQuery: 140 });
    expect(row.histogram[bucketOf(40)]).toBe(4);
    expect(row.histogram[bucketOf(900)]).toBe(2);
    expect((await store.routeInstalls()).find((i) => i.version === version)).toEqual({ version, started: null, first: t.hour, last: t.hour });
    expect((await store.routeReadingsBetween(t.hour, "2026-10-22T10:00:00.000Z")).filter((r) => r.version === version)).toHaveLength(1);
    // The same hour's warm-up is a row of its own.
    await store.addRouteTallies([{ ...t, warm: true }]);
    const rows = await store.routeReadingsOf([version]);
    expect(rows.map((r) => [r.warm, r.requests])).toEqual([[false, 6], [true, 3]]);
    // Prefetches go to route_prefetches, and come back beside the page loads, marked (AFK-2211).
    await store.addRouteTallies([{ ...t, prefetch: true }, { ...t, prefetch: true, warm: true }]);
    const all = await store.routeReadingsOf([version]);
    expect(all.map((r) => [r.warm, r.prefetch, r.requests])).toEqual([[false, false, 6], [false, true, 3], [true, false, 3], [true, true, 3]]);
    expect((await store.routeReadingsBetween(t.hour, "2026-10-22T10:00:00.000Z")).filter((r) => r.version === version && r.prefetch)).toHaveLength(2);
    // Software's requests go to route_automated, its prefetches among them, and come back marked (AFK-2470).
    await store.addRouteTallies([{ ...t, automated: true }, { ...t, automated: true, prefetch: true }]);
    const kept = await store.routeReadingsOf([version]);
    expect(kept.filter((r) => r.automated).map((r) => [r.warm, r.prefetch, r.requests])).toEqual([[false, false, 6]]);
    expect(kept.filter((r) => !r.automated).map((r) => r.requests)).toEqual([6, 3, 3, 3]);
    expect((await store.routeReadingsBetween(t.hour, "2026-10-22T10:00:00.000Z")).filter((r) => r.version === version && r.automated)).toHaveLength(1);

    const flag = { version, method: "GET", route: "/api/overview", kind: "slower" as const, quality: "Q1", reading: { p95: 1, beforeP95: 0, beforeVersion: null, requests: 1, errors: 0, target: null } };
    await store.noteRouteFlag(flag, "2026-10-22T09:00:00.000Z");
    await store.noteRouteFlag(flag, "2026-10-22T09:05:00.000Z");
    // A claim stamps a condition once; a put-back takes off only its own stamp.
    expect(await store.claimRouteFlags([flag], "ops_manager", "2026-10-22T09:05:00.000Z")).toHaveLength(1);
    expect(await store.claimRouteFlags([flag], "ops_manager", "2026-10-22T09:06:00.000Z")).toEqual([]);
    await store.unclaimRouteFlags([flag], "ops_manager", "2026-10-22T09:06:00.000Z");
    const open = (await store.openRouteFlags()).filter((f) => f.version === version);
    expect(open).toEqual([expect.objectContaining({ since: "2026-10-22T09:00:00.000Z", seenAt: "2026-10-22T09:05:00.000Z", wokenRole: "ops_manager", wokenAt: "2026-10-22T09:05:00.000Z" })]);
    await store.unclaimRouteFlags([flag], "ops_manager", "2026-10-22T09:05:00.000Z");
    expect((await store.openRouteFlags()).filter((f) => f.version === version)).toEqual([expect.objectContaining({ wokenRole: null, wokenAt: null })]);
    await store.clearRouteFlags([flag], "2026-10-22T09:10:00.000Z");
    expect((await store.openRouteFlags()).filter((f) => f.version === version)).toEqual([]);
  });
});

/* AFK-7934's stages, kept by the hour: here rather than in slow-stages.test.ts, which opens no store (AFK-12664). */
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
