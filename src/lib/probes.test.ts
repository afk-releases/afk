import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PlaceTally } from "./domain/delivery-chains";
import type { ProbeOutcome } from "./cells/types";
import { failed, KEEP_MS, PROBE_TIMEOUT_MS, probeNotes, probePlaces, probeUrl, tallyProbes, type ProbeWorld } from "./probes";
import type { PlaceProbeNote } from "./store/place-readings";
import { bucketOf } from "./route-timings";
import { judgeReadings } from "./delivery/targets-gate";
import { openStore } from "./store";
import { TEST_DB } from "./store/test-store";

let server: http.Server;
let base = "";

beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (req.url === "/fast") return res.end("ok");
    if (req.url === "/slow") return setTimeout(() => res.end("late"), 300);
    if (req.url === "/never") return; // never answers
    if (req.url === "/moved") {
      res.writeHead(302, { location: "/elsewhere" });
      return res.end();
    }
    if (req.url === "/elsewhere") throw new Error("a probe never follows a redirect");
    res.writeHead(503);
    res.end("down");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

describe("probeUrl (AFK-1753)", () => {
  it("times a GET to the end of its body, keeps a redirect as its own status, and says a 5xx, a timeout and a refusal apart", async () => {
    const fast = await probeUrl(`${base}/fast`);
    expect(fast).toMatchObject({ status: "200", bytes: 2 });
    const slow = await probeUrl(`${base}/slow`);
    expect(slow.status).toBe("200");
    expect(slow.ms).toBeGreaterThanOrEqual(290);
    expect(await probeUrl(`${base}/moved`)).toMatchObject({ status: "302" });
    expect(await probeUrl(`${base}/down`)).toMatchObject({ status: "503", bytes: 4 });
    expect(await probeUrl(`${base}/never`, 200)).toEqual({ url: `${base}/never`, status: "timeout", ms: 200, bytes: 0 });
    expect(await probeUrl("http://127.0.0.1:9/")).toMatchObject({ status: "failed" });
  });

  it("counts a 5xx and no answer as failures, and a redirect or a 4xx as answers", () => {
    expect(["500", "503", "timeout", "failed"].every((s) => failed(s))).toBe(true);
    expect(["200", "302", "403", "404"].some((s) => failed(s))).toBe(false);
  });
});

describe("tallyProbes", () => {
  it("puts each outcome under every target that names its URL, by status, under the version that target last received", () => {
    const now = new Date("2026-10-23T10:17:00.000Z");
    const outcomes: ProbeOutcome[] = [
      { url: "https://stg.example.com/", status: "200", ms: 3_000, bytes: 10 },
      { url: "https://stg.example.com/health", status: "timeout", ms: PROBE_TIMEOUT_MS, bytes: 0 },
    ];
    const lines = [
      { target: "stg", url: "https://stg.example.com/" },
      { target: "stg", url: "https://stg.example.com/health" },
      { target: "edge", url: "https://stg.example.com/" },
    ];
    const t = tallyProbes("p1", lines, outcomes, new Map([["stg", "abc1234"]]), now);
    expect(t.map((x) => [x.target, x.url, x.status, x.version, x.requests, x.errors])).toEqual([
      ["stg", "https://stg.example.com/", "200", "abc1234", 1, 0],
      ["edge", "https://stg.example.com/", "200", "", 1, 0],
      ["stg", "https://stg.example.com/health", "timeout", "abc1234", 1, 1],
    ]);
    expect(t[0].hour).toBe("2026-10-23T10:00:00.000Z");
    expect(t[0].histogram[bucketOf(3_000)]).toBe(1);
    expect(t[2].histogram[bucketOf(PROBE_TIMEOUT_MS)]).toBe(1);
  });
});

describe("probePlaces", () => {
  const world = (over: Partial<ProbeWorld> = {}) => {
    const added: PlaceTally[] = [];
    const pruned: string[] = [];
    const asked: { productId: string; urls: string[] }[] = [];
    const noted: { productId: string; notes: PlaceProbeNote[]; at: string }[] = [];
    const w: ProbeWorld = {
      listProducts: async () => [
        { id: "a", slug: "alpha" },
        { id: "b", slug: "beta" },
        { id: "c", slug: "gamma" },
      ],
      probesOf: async (id) =>
        id === "a"
          ? [
              { target: "stg", url: "https://a.example.com/" },
              { target: "prd", url: "https://a.example.com/" },
            ]
          : id === "b"
            ? [{ target: "stg", url: "https://b.example.com/" }]
            : [],
      versionOf: async (_p, target) => (target === "stg" ? "v2" : "v1"),
      probe: async (productId, lines) => {
        const urls = [...new Set(lines.map((l) => l.url))];
        asked.push({ productId, urls });
        return productId === "b" ? null : { outcomes: urls.map((url) => ({ url, status: "200", ms: 120, bytes: 5 })), skipped: [] };
      },
      addPlaceTallies: async (t) => void added.push(...t),
      notePlaceProbes: async (productId, notes, at) => void noted.push({ productId, notes, at }),
      prunePlaceReadings: async (b) => void pruned.push(b),
      ...over,
    };
    return { w, added, pruned, asked, noted };
  };

  it("probes each declared URL once from the product's cell, keeps it under each target that names it, names a cell that didn't answer, and prunes past 31 days", async () => {
    const now = new Date("2026-10-23T10:00:30.000Z");
    const { w, added, pruned, asked, noted } = world();
    const r = await probePlaces(w, now);
    expect(asked).toEqual([
      { productId: "a", urls: ["https://a.example.com/"] },
      { productId: "b", urls: ["https://b.example.com/"] },
    ]);
    expect(r).toEqual({ products: 1, probes: 1, unread: ["beta"], older: [] });
    expect(added.map((t) => [t.productId, t.target, t.version])).toEqual([
      ["a", "stg", "v2"],
      ["a", "prd", "v1"],
    ]);
    // Each line's outcome is kept as its last, under the minute it was asked (AFK-2877).
    expect(noted).toEqual([
      {
        productId: "a",
        at: now.toISOString(),
        notes: [
          { target: "stg", url: "https://a.example.com/", status: "200", ms: 120, failed: false },
          { target: "prd", url: "https://a.example.com/", status: "200", ms: 120, failed: false },
        ],
      },
    ]);
    expect(pruned).toEqual([new Date(now.getTime() - KEEP_MS).toISOString()]);
  });

  it("notes only the lines whose URL the cell answered for, a 5xx or no answer as failed", () => {
    const lines = [
      { target: "prd", url: "https://x.example.com/" },
      { target: "prd", url: "https://x.example.com/health" },
      { target: "stg", url: "https://stg.x.example.com/" },
    ];
    expect(
      probeNotes(lines, [
        { url: "https://x.example.com/", status: "503", ms: 40, bytes: 0 },
        { url: "https://x.example.com/health", status: "timeout", ms: PROBE_TIMEOUT_MS, bytes: 0 },
      ]).map((n) => [n.target, n.url, n.failed]),
    ).toEqual([
      ["prd", "https://x.example.com/", true],
      ["prd", "https://x.example.com/health", true],
    ]);
  });

  it("keeps nothing a cell answers for a URL it wasn't asked", async () => {
    const { w, added } = world({ probe: async () => ({ outcomes: [{ url: "https://elsewhere.example.com/", status: "200", ms: 1, bytes: 0 }], skipped: [] }) });
    await probePlaces(w, new Date("2026-10-23T10:00:30.000Z"));
    expect(added).toEqual([]);
  });
  it("keeps the other products' readings every minute while one cell never answers, asks that cell once, and keeps a late answer under the minute it was asked (AFK-2077)", async () => {
    const inFlight = new Map<string, Promise<unknown>>();
    let answerA!: (o: ProbeOutcome[]) => void;
    const { w, added, asked } = world({
      probe: async (productId, lines) => {
        const urls = [...new Set(lines.map((l) => l.url))];
        asked.push({ productId, urls });
        if (productId === "a") return { outcomes: await new Promise<ProbeOutcome[]>((r) => (answerA = r)), skipped: [] };
        return { outcomes: urls.map((url) => ({ url, status: "200", ms: 120, bytes: 5 })), skipped: [] };
      },
    });
    for (let m = 0; m < 3; m++) {
      const r = await probePlaces(w, new Date(Date.UTC(2026, 9, 23, 10, 59 + m, 30)), { waitMs: 20, inFlight });
      expect(r).toEqual({ products: 1, probes: 1, unread: ["alpha"], older: [] });
    }
    expect(added.map((t) => [t.productId, t.hour])).toEqual([
      ["b", "2026-10-23T10:00:00.000Z"],
      ["b", "2026-10-23T11:00:00.000Z"],
      ["b", "2026-10-23T11:00:00.000Z"],
    ]);
    expect(asked.filter((a) => a.productId === "a")).toHaveLength(1);

    answerA([{ url: "https://a.example.com/", status: "200", ms: 59_000, bytes: 5 }]);
    await vi.waitFor(() => expect(inFlight.size).toBe(0));
    expect(added.slice(3).map((t) => [t.productId, t.target, t.hour])).toEqual([
      ["a", "stg", "2026-10-23T10:00:00.000Z"],
      ["a", "prd", "2026-10-23T10:00:00.000Z"],
    ]);
    await probePlaces(w, new Date(Date.UTC(2026, 9, 23, 11, 2, 30)), { waitMs: 20, inFlight });
    expect(asked.filter((a) => a.productId === "a")).toHaveLength(2);
  });
});

describe("placeProbesSince (AFK-4639)", () => {
  it("sums each target's probe by version and status from the hour the window starts in, and leaves out what is older", async () => {
    const store = openStore(TEST_DB);
    const product = await store.createProduct(`Probes since ${Math.random().toString(36).slice(2)}`);
    const row = (target: string, url: string, version: string, status: string, hour: string, errors: number): PlaceTally => ({
      productId: product.id, target, url, hour, version, status, requests: 3, errors, histogram: new Array(30).fill(0), bytes: 0, bytesMax: 0,
    });
    await store.addPlaceTallies([
      row("stg", "tcp://db.example.com:5432", "v1", "open", "2026-11-04T10:00:00.000Z", 0),
      row("stg", "tcp://db.example.com:5432", "v1", "open", "2026-11-04T09:00:00.000Z", 0),
      row("stg", "tcp://db.example.com:5432", "v1", "refused", "2026-11-04T09:00:00.000Z", 3),
      row("stg", "tcp://db.example.com:5432", "v2", "open", "2026-11-04T10:00:00.000Z", 0),
      row("prd", "grpcs://api.example.com:443", "v1", "SERVING", "2026-11-04T10:00:00.000Z", 0),
      // Two hours back from the window's hour: left out.
      row("stg", "tcp://db.example.com:5432", "v1", "open", "2026-11-04T07:00:00.000Z", 0),
    ]);
    expect((await store.placeProbesSince(product.id, "2026-11-04T09:30:00.000Z")).map((p) => [p.target, p.probe, p.version, p.status, p.requests, p.errors, p.lastHour])).toEqual([
      ["prd", "grpcs://api.example.com:443", "v1", "SERVING", 3, 0, "2026-11-04T10:00:00.000Z"],
      ["stg", "tcp://db.example.com:5432", "v1", "open", 6, 0, "2026-11-04T10:00:00.000Z"],
      ["stg", "tcp://db.example.com:5432", "v1", "refused", 3, 3, "2026-11-04T09:00:00.000Z"],
      ["stg", "tcp://db.example.com:5432", "v2", "open", 3, 0, "2026-11-04T10:00:00.000Z"],
    ]);
  });
});

describe("the store's place readings", () => {
  it("adds a minute's probes into the hour, reads a window from the hour it starts in, judges them as routes, and says a place never probed apart", async () => {
    const store = openStore(TEST_DB);
    const product = await store.createProduct(`Probed ${Math.random().toString(36).slice(2)}`);
    const lines = [{ target: "stg", url: "https://stg.example.com/dashboard" }];
    const versions = new Map([["stg", "abc1234"]]);
    for (let m = 0; m < 30; m++) {
      const at = new Date(Date.UTC(2026, 9, 23, 10, m, 0));
      await store.addPlaceTallies(tallyProbes(product.id, lines, [{ url: lines[0].url, status: "200", ms: 3_000, bytes: 100 + m }], versions, at));
    }
    await store.addPlaceTallies(tallyProbes(product.id, lines, [{ url: lines[0].url, status: "timeout", ms: PROBE_TIMEOUT_MS, bytes: 0 }], versions, new Date("2026-10-23T10:31:00.000Z")));

    const read = (await store.placeReadingsBetween(product.id, "stg", "2026-10-23T10:20:00.000Z", "2026-10-23T11:00:00.000Z"))!;
    expect(read.map((r) => [r.method, r.route, r.version, r.requests, r.errors, r.warm])).toEqual([
      ["GET", "https://stg.example.com/dashboard", "abc1234", 30, 0, false],
      ["GET", "https://stg.example.com/dashboard", "abc1234", 1, 1, false],
    ]);
    expect(read[0].histogram[bucketOf(3_000)]).toBe(30);
    expect(read[0].bytesMax).toBe(129);

    const { breaches, routes } = judgeReadings(read, { Q1: 1_000, Q2: 2_000, Q5: 0.001 });
    expect(routes).toBe(1);
    expect(breaches.map((b) => b.quality).sort()).toEqual(["Q1", "Q5"]);

    expect(await store.placeReadingsBetween(product.id, "stg", "2026-10-23T12:00:00.000Z", "2026-10-23T13:00:00.000Z")).toEqual([]);
    expect(await store.placeReadingsBetween(product.id, "prd", "2026-10-23T10:00:00.000Z", "2026-10-23T11:00:00.000Z")).toBeNull();

    // What list_deliveries shows (AFK-4639): each probe's status counted from the hour the window starts in.
    expect(await store.placeProbesSince(product.id, "2026-10-23T10:59:00.000Z")).toEqual([
      { target: "stg", probe: "https://stg.example.com/dashboard", version: "abc1234", status: "200", requests: 30, errors: 0, lastHour: "2026-10-23T10:00:00.000Z" },
      { target: "stg", probe: "https://stg.example.com/dashboard", version: "abc1234", status: "timeout", requests: 1, errors: 1, lastHour: "2026-10-23T10:00:00.000Z" },
    ]);
    expect(await store.placeProbesSince(product.id, "2026-10-23T11:00:00.000Z")).toEqual([]);

    await store.prunePlaceReadings("2026-10-23T11:00:00.000Z");
    expect(await store.placeReadingsBetween(product.id, "stg", "2026-10-23T10:00:00.000Z", "2026-10-23T11:00:00.000Z")).toBeNull();
  });
});

describe("the keep of place readings (AFK-4479)", () => {
  it("keeps an hour that began 30 days and 59 minutes before a tick through that tick's prune, so any 30 days of whole hours stay readable", async () => {
    const store = openStore(TEST_DB);
    const product = await store.createProduct(`Probed ${Math.random().toString(36).slice(2)}`);
    const lines = [{ target: "hub", url: "https://afk.example.com/api/version" }];
    const tick = new Date("2026-12-11T10:59:30.000Z");
    const hour = new Date(tick.getTime() - (30 * 24 * 60 + 59) * 60_000);
    hour.setUTCSeconds(0, 0);
    expect(hour.toISOString()).toBe("2026-11-11T10:00:00.000Z");
    await store.addPlaceTallies(tallyProbes(product.id, lines, [{ url: lines[0].url, status: "200", ms: 40, bytes: 2 }], new Map(), hour));
    await store.prunePlaceReadings(new Date(tick.getTime() - KEEP_MS).toISOString());
    expect((await store.placeReadingsBetween(product.id, "hub", hour.toISOString(), tick.toISOString()))!.map((r) => r.requests)).toEqual([1]);
  });
});

describe("the store's probed URLs (AFK-2877)", () => {
  it("keeps each URL's last outcome and its run of failed minutes in the store, ends the run on an answer, and ignores a late answer for an earlier minute", async () => {
    const store = openStore(TEST_DB);
    const product = await store.createProduct(`Probed ${Math.random().toString(36).slice(2)}`);
    const url = "https://prd.example.com/";
    const note = (status: string) => [{ target: "prd", url, status, ms: 10, failed: failed(status) }];
    await store.notePlaceProbes(product.id, note("503"), "2026-11-03T10:00:00.000Z");
    await store.notePlaceProbes(product.id, note("timeout"), "2026-11-03T10:01:00.000Z");
    await store.notePlaceProbes(product.id, note("failed"), "2026-11-03T10:02:00.000Z");
    expect(await store.listPlaceProbes(product.id)).toEqual([
      { target: "prd", url, status: "failed", ms: 10, at: "2026-11-03T10:02:00.000Z", failures: 3, failingSince: "2026-11-03T10:00:00.000Z" },
    ]);

    // A late answer, kept under a minute already passed, counts for nothing.
    await store.notePlaceProbes(product.id, note("200"), "2026-11-03T10:01:30.000Z");
    expect((await store.listPlaceProbes(product.id))[0].failures).toBe(3);

    await store.notePlaceProbes(product.id, note("200"), "2026-11-03T10:03:00.000Z");
    expect(await store.listPlaceProbes(product.id)).toEqual([
      { target: "prd", url, status: "200", ms: 10, at: "2026-11-03T10:03:00.000Z", failures: 0, failingSince: null },
    ]);

    await store.prunePlaceReadings("2026-11-03T11:00:00.000Z");
    expect(await store.listPlaceProbes(product.id)).toEqual([]);
  });
});
