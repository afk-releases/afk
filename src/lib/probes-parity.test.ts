import http from "node:http";
import net, { type AddressInfo } from "node:net";
import * as grpc from "@grpc/grpc-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ProbeTask } from "./cells/types";
import { expectOf, failed, healthRequest, healthStatus, probeArgsFor, probePlaces, probeTask, readsProbeForms, tallyProbes, type ProbeWorld } from "./probes";
import { parseProbeLine } from "./ops-schedule";
import type { ProbeLine } from "./ops-schedule-types";
import { probeTask as agentProbeTask, probeTaskOf } from "../../cell-agent/agent.mts";
import { refusedLoopbackPort } from "../../cell-agent/free-ports.fixture.ts";

// The probe forms beyond a bare GET (AFK-4639), run by the hub's probes.ts
// off a hub and by the cell agent on one, held to the same outcomes.

/** A real gRPC server, by grpc-js, serving grpc.health.v1 with one service SERVING and one NOT_SERVING. */
let grpcServer: grpc.Server;
let grpcPort = 0;
let httpServer: http.Server;
let httpBase = "";
let tcpServer: net.Server;
let tcpPort = 0;
let closedPort = 0;
let unheld: () => Promise<void> = async () => {};
const sockets = new Set<net.Socket>();

const raw = (b: Buffer) => b;
const HEALTH: grpc.ServiceDefinition = {
  Check: {
    path: "/grpc.health.v1.Health/Check",
    requestStream: false,
    responseStream: false,
    requestSerialize: raw,
    requestDeserialize: raw,
    responseSerialize: raw,
    responseDeserialize: raw,
  },
};

/** The service a request names: field 1 of HealthCheckRequest. */
const serviceOf = (b: Buffer) => (b.length >= 2 && b[0] === 0x0a ? b.subarray(2, 2 + b[1]).toString("utf8") : "");

beforeAll(async () => {
  grpcServer = new grpc.Server();
  grpcServer.addService(HEALTH, {
    Check: (call: grpc.ServerUnaryCall<Buffer, Buffer>, cb: grpc.sendUnaryData<Buffer>) => {
      const service = serviceOf(call.request);
      if (service === "" || service === "shop.Orders") return cb(null, Buffer.from([0x08, 0x01]));
      if (service === "shop.Stock") return cb(null, Buffer.from([0x08, 0x02]));
      cb({ code: grpc.status.NOT_FOUND, details: "unknown service" });
    },
  });
  grpcPort = await new Promise<number>((r, j) => grpcServer.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (e, p) => (e ? j(e) : r(p))));

  httpServer = http.createServer((req, res) => {
    if (req.url === "/health") return res.end(req.method === "HEAD" ? undefined : "ok");
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => httpServer.listen(0, "127.0.0.1", r));
  httpBase = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;

  tcpServer = net.createServer((s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
    s.end();
  });
  await new Promise<void>((r) => tcpServer.listen(0, "127.0.0.1", r));
  tcpPort = (tcpServer.address() as AddressInfo).port;
  // Held for the file, where a port a closed server freed is any process's to take (AFK-11448).
  const refused = await refusedLoopbackPort();
  closedPort = refused.port;
  unheld = refused.close;
});

afterAll(async () => {
  grpcServer.forceShutdown();
  httpServer.closeAllConnections();
  await new Promise((r) => httpServer.close(r));
  for (const s of sockets) s.destroy();
  await new Promise((r) => tcpServer.close(r));
  await unheld();
});

const line = (value: string): ProbeLine => {
  const l = parseProbeLine(value);
  if (typeof l === "string") throw new Error(l);
  return l;
};
const taskOf = (l: ProbeLine): ProbeTask => ({ key: l.url, spec: l.probe! });

describe("the probe forms beyond a GET (AFK-4639)", () => {
  it("frames a health check's request and reads its response's serving status", () => {
    expect([...healthRequest("")]).toEqual([0, 0, 0, 0, 0]);
    expect([...healthRequest("a.B")]).toEqual([0, 0, 0, 0, 5, 0x0a, 3, 0x61, 0x2e, 0x42]);
    expect(healthStatus(Buffer.from([0, 0, 0, 0, 2, 0x08, 0x01]))).toBe("SERVING");
    expect(healthStatus(Buffer.from([0, 0, 0, 0, 2, 0x08, 0x02]))).toBe("NOT_SERVING");
    expect(healthStatus(Buffer.from([0, 0, 0, 0, 0]))).toBe("UNKNOWN");
  });

  it("runs each form against real servers, the hub's and the agent's steps answering alike", async () => {
    const cases: [string, string][] = [
      [`stg HEAD ${httpBase}/health 200`, "200"],
      [`stg HEAD ${httpBase}/gone 200`, "404"],
      [`stg GET ${httpBase}/health 200`, "200"],
      [`stg grpc://127.0.0.1:${grpcPort}`, "SERVING"],
      [`stg grpc://127.0.0.1:${grpcPort}/shop.Orders`, "SERVING"],
      [`stg grpc://127.0.0.1:${grpcPort}/shop.Stock`, "NOT_SERVING"],
      [`stg grpc://127.0.0.1:${grpcPort}/shop.Nothing`, `grpc-${grpc.status.NOT_FOUND}`],
      [`stg grpc://127.0.0.1:${closedPort}`, "failed"],
      [`stg grpc://127.0.0.1:${tcpPort}`, "failed"],
      [`stg tcp://127.0.0.1:${tcpPort}`, "open"],
      [`stg tcp://127.0.0.1:${closedPort}`, "refused"],
    ];
    for (const [value, status] of cases) {
      const l = line(value);
      const hub = await probeTask(taskOf(l), 5_000);
      const agent = await agentProbeTask(probeTaskOf(taskOf(l))!, 5_000);
      expect([value, hub.url, hub.status]).toEqual([value, l.url, status]);
      expect([value, agent.url, agent.status]).toEqual([value, l.url, status]);
      expect(failed(hub.status, expectOf(l))).toBe(status !== expectOf(l));
    }
  });

  it("counts a timeout at its whole length", async () => {
    // A TEST-NET address answers nothing, so the connect waits out the timeout.
    const l = line("stg tcp://198.51.100.23:5432");
    expect(await probeTask(taskOf(l), 200)).toEqual({ url: "tcp://198.51.100.23:5432", status: "timeout", ms: 200, bytes: 0 });
    expect(await agentProbeTask(taskOf(l), 200)).toEqual({ url: "tcp://198.51.100.23:5432", status: "timeout", ms: 200, bytes: 0 });
  });

  it("counts what a line doesn't expect as an error, and a bare GET as today", () => {
    const lines = [line("stg HEAD https://x.example.com/ 200"), line("stg grpcs://api.example.com:443"), line("stg https://x.example.com/")];
    const t = tallyProbes(
      "p1",
      lines,
      [
        { url: lines[0].url, status: "301", ms: 10, bytes: 0 },
        { url: lines[1].url, status: "NOT_SERVING", ms: 10, bytes: 7 },
        { url: lines[2].url, status: "404", ms: 10, bytes: 0 },
      ],
      new Map(),
      new Date("2026-11-04T05:00:00.000Z"),
    );
    expect(t.map((x) => [x.url, x.status, x.errors])).toEqual([
      ["HEAD https://x.example.com/ 200", "301", 1],
      ["grpcs://api.example.com:443", "NOT_SERVING", 1],
      ["https://x.example.com/", "404", 0],
    ]);
  });

  it("the agent drops a task its hub couldn't have sent: a method that writes, a credential, a path or another scheme", () => {
    expect(probeTaskOf({ key: "k", spec: { kind: "http", method: "POST", url: "https://x.example.com/", expect: "200" } })).toBeNull();
    expect(probeTaskOf({ key: "k", spec: { kind: "http", method: "HEAD", url: "https://u:p@x.example.com/", expect: "200" } })).toBeNull();
    expect(probeTaskOf({ key: "k", spec: { kind: "http", method: "HEAD", url: "file:///etc/passwd", expect: "200" } })).toBeNull();
    expect(probeTaskOf({ key: "k", spec: { kind: "tcp", host: "x.example.com/evil", port: 1 } })).toBeNull();
    expect(probeTaskOf({ key: "k", spec: { kind: "tcp", host: "x.example.com", port: 70_000 } })).toBeNull();
    expect(probeTaskOf({ key: "k", spec: { kind: "grpc", host: "x.example.com", port: 443, tls: true, service: "a/b" } })).toBeNull();
    expect(probeTaskOf({ key: "k", spec: { kind: "shell", cmd: "rm" } })).toBeNull();
    expect(probeTaskOf({ key: "k", spec: { kind: "grpc", host: "x.example.com", port: 443, tls: true, service: "" } })).toEqual({
      key: "k",
      spec: { kind: "grpc", host: "x.example.com", port: 443, tls: true, service: "" },
    });
  });
});

describe("on a hub, a new form goes only to a cell whose agent says it reads it (AFK-4639)", () => {
  const lines = [line("stg https://x.example.com/"), line("stg HEAD https://x.example.com/ 200"), line("prd tcp://db.example.com:5432")];

  it("asks a cell whose hello said probeForms every form, and an older one only the bare GETs, naming the rest skipped", () => {
    expect(readsProbeForms({ probeForms: true })).toBe(true);
    expect(readsProbeForms({})).toBe(false);
    expect(probeArgsFor(lines, 30_000, true)).toEqual({
      args: {
        urls: ["https://x.example.com/"],
        timeoutMs: 30_000,
        probes: [
          { key: "HEAD https://x.example.com/ 200", spec: { kind: "http", method: "HEAD", url: "https://x.example.com/", expect: "200" } },
          { key: "tcp://db.example.com:5432", spec: { kind: "tcp", host: "db.example.com", port: 5432 } },
        ],
      },
      skipped: [],
    });
    expect(probeArgsFor(lines, 30_000, false)).toEqual({
      args: { urls: ["https://x.example.com/"], timeoutMs: 30_000 },
      skipped: ["HEAD https://x.example.com/ 200", "tcp://db.example.com:5432"],
    });
  });

  it("keeps no reading of a skipped form that minute, and names its product as running an older agent", async () => {
    const added: string[] = [];
    const noted: string[] = [];
    const world: ProbeWorld = {
      listProducts: async () => [{ id: "a", slug: "alpha" }],
      probesOf: async () => lines,
      versionOf: async () => "v1",
      probe: async (_p, ls, timeoutMs) => {
        const { args, skipped } = probeArgsFor(ls, timeoutMs, false);
        // An older agent answers its GETs, and would have answered a key it was never sent with nothing.
        return { outcomes: [...args.urls.map((url) => ({ url, status: "200", ms: 5, bytes: 1 })), { url: skipped[0], status: "failed", ms: 1, bytes: 0 }], skipped };
      },
      addPlaceTallies: async (t) => void added.push(...t.map((x) => `${x.target} ${x.url} ${x.status}`)),
      // A skipped form's last outcome and run stay as they were (AFK-2877).
      notePlaceProbes: async (_p, notes) => void noted.push(...notes.map((n) => `${n.target} ${n.url} ${n.status}`)),
      prunePlaceReadings: async () => {},
    };
    const r = await probePlaces(world, new Date("2026-11-04T05:00:30.000Z"), { inFlight: new Map() });
    expect(r).toEqual({ products: 1, probes: 1, unread: [], older: ["alpha"] });
    expect(added).toEqual(["stg https://x.example.com/ 200"]);
    expect(noted).toEqual(["stg https://x.example.com/ 200"]);
  });
});
