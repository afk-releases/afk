import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttpServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttpsServer, type Agent as HttpsAgent, type Server as HttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Agent, readConfig, type Kube } from "./agent.mts";

/**
 * An answer the runner forwarder passes on that breaks off after its headers
 * (AFK-8181): a Mac job's file or a recording's clip whose Mac went quiet,
 * ended by afk or the hub's door. The pod's answer breaks too, so a short
 * file never reads as whole, and the pod hears it at once rather than at its
 * own client's idle bound.
 */

const SESSION = "0b9183c8-a8e0-4fcf-9f8e-f561d5eebb99";

interface Hub {
  server: HttpsServer;
  machines: string;
  seen: { url: string; at: number }[];
  held: { req: IncomingMessage; res: ServerResponse; closed: boolean }[];
}

let dir = "";
const ends: (() => void)[] = [];
afterEach(() => {
  for (const end of ends.splice(0)) end();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function selfSigned(name: string): { cert: string; key: string } {
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1", "-subj", `/CN=${name}`, "-keyout", path.join(dir, `${name}.k`), "-out", path.join(dir, `${name}.c`)], { cwd: dir, stdio: "ignore" });
  return { cert: readFileSync(path.join(dir, `${name}.c`), "utf8"), key: readFileSync(path.join(dir, `${name}.k`), "utf8") };
}

/** A hub that answers a runner's file with its headers and part of its body, then breaks off or finishes. */
async function hub(): Promise<Hub> {
  const tls = selfSigned("127.0.0.1");
  const h: Hub = { server: createHttpsServer(tls), machines: "", seen: [], held: [] };
  h.server.on("request", (req: IncomingMessage, res: ServerResponse) => {
    h.seen.push({ url: req.url ?? "", at: Date.now() });
    req.resume();
    res.writeHead(200, { "content-type": "application/octet-stream", "content-length": "8" });
    res.write("half");
    if ((req.url ?? "").endsWith("/whole")) res.end("full");
    else setTimeout(() => res.socket?.destroy(), 50);
  });
  await new Promise<void>((r) => h.server.listen(0, "127.0.0.1", r));
  h.machines = `https://127.0.0.1:${(h.server.address() as AddressInfo).port}`;
  ends.push(() => {
    h.server.closeAllConnections();
    h.server.close();
  });
  return h;
}

/** An agent whose pools are made from the identity it keeps, as at a start, trusting the fake hub's certificate. */
async function agentFor(h: Hub): Promise<{ agent: Agent; at: string }> {
  const id = selfSigned("afk-cell-c1");
  const b64 = (v: string) => Buffer.from(v).toString("base64");
  const kube = { get: async () => ({ data: { cellId: b64("c1"), token: b64("afkcell.c1.sig"), "tls.key": b64(id.key), "tls.crt": b64(id.cert) } }) } as unknown as Kube;
  const agent = new Agent(readConfig({ CELL_NAME: "fixture", CELL_NAMESPACE: "afk-cell-fixture", HUB_MACHINES: h.machines, HUB_JOIN: "https://join.example.test", CELL_ZOT_HOST: "zot.fixture.example.test", CELL_CLIENT_ROLE: "r" }), kube);
  await agent.ensureIdentity();
  const pools = agent as unknown as Record<string, HttpsAgent | null | undefined>;
  for (const k of ["https", "forwards"]) if (pools[k]) pools[k]!.options.rejectUnauthorized = false;
  const forwarder = agent.forwarder("runner", 0);
  await new Promise<void>((r) => (forwarder.listening ? r() : forwarder.once("listening", () => r())));
  ends.push(() => {
    forwarder.closeAllConnections();
    forwarder.close();
    for (const k of ["https", "forwards"]) pools[k]?.destroy();
  });
  return { agent, at: `http://127.0.0.1:${(forwarder.address() as AddressInfo).port}` };
}

/** A runner's GET through the forwarder: what the pod read, and how its answer ended. */
function fetchThrough(at: string, route: string): Promise<{ status: number; body: string; ended: "whole" | "broken"; ms: number }> {
  const from = Date.now();
  return new Promise((resolve, reject) => {
    const req = httpRequest(`${at}/api/macs/jobs/build-1/files/${route}`, { headers: { authorization: "Bearer session-token" } }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body, ended: "whole", ms: Date.now() - from }));
      res.on("aborted", () => resolve({ status: res.statusCode ?? 0, body, ended: "broken", ms: Date.now() - from }));
      res.on("error", () => resolve({ status: res.statusCode ?? 0, body, ended: "broken", ms: Date.now() - from }));
    });
    req.on("error", reject);
    req.end();
    ends.push(() => req.destroy());
  });
}

describe("an answer the runner forwarder passes on (AFK-8181)", () => {
  it("breaks the pod's answer at once when the hub's breaks off after its headers", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-breaks-"));
    const { at } = await agentFor(await hub());
    const got = await fetchThrough(at, "app");
    expect(got.status).toBe(200);
    expect(got.body).toBe("half");
    expect(got.ended).toBe("broken");
    expect(got.ms).toBeLessThan(2_000);
  });

  it("passes a whole answer on whole", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-breaks-"));
    const { at } = await agentFor(await hub());
    expect(await fetchThrough(at, "whole")).toMatchObject({ status: 200, body: "halffull", ended: "whole" });
  });
});

/**
 * An answer from the cell's Zot that the push forwarder passes on to BuildKit
 * and that breaks off after its headers (AFK-10629): its socket closed cleanly
 * after 4 bytes of 8, or reset mid-way through a chunked body. BuildKit's
 * answer breaks too, never left open, ended cleanly or given the error's words
 * as though they were the body.
 */
describe("an answer the push forwarder passes on (AFK-10629)", () => {
  const repo = "products/fixture/toolchain";

  async function pushThrough(how: "closes" | "resets" | "whole"): Promise<{ status: number; body: string; ended: "whole" | "broken" | "open" }> {
    const zot = createHttpServer((req, res) => {
      req.resume();
      res.writeHead(200, how === "resets" ? { "content-type": "application/octet-stream" } : { "content-type": "application/octet-stream", "content-length": "8" });
      res.write("half", () => setTimeout(() => (how === "closes" ? res.socket?.end() : how === "resets" ? res.socket?.resetAndDestroy() : res.end("full")), 20));
    });
    await new Promise<void>((r) => zot.listen(0, "127.0.0.1", r));
    const agent = new Agent(readConfig({ CELL_NAME: "fixture", CELL_NAMESPACE: "afk-cell-fixture", HUB_MACHINES: "https://machines.example.test", HUB_JOIN: "https://join.example.test", CELL_ZOT_HOST: "zot.fixture.example.test", CELL_CLIENT_ROLE: "r" }), {} as Kube);
    agent.pushScope = () => repo;
    const forwarder = agent.pushForwarder(0, `http://127.0.0.1:${(zot.address() as AddressInfo).port}`, () => "YnVpbGRlcjpzZWNyZXQ=");
    await new Promise<void>((r) => (forwarder.listening ? r() : forwarder.once("listening", () => r())));
    ends.push(() => {
      forwarder.closeAllConnections();
      forwarder.close();
      zot.closeAllConnections();
      zot.close();
    });
    return new Promise((done) => {
      let body = "";
      let status = 0;
      const port = (forwarder.address() as AddressInfo).port;
      const req = httpRequest({ host: "127.0.0.1", port, path: `/v2/${repo}/blobs/sha256:${"b".repeat(64)}`, headers: { authorization: "Basic YnVpbGQ6dG9rZW4=" }, agent: false }, (res) => {
        status = res.statusCode ?? 0;
        res.setEncoding("utf8");
        res.on("data", (c: string) => (body += c));
        res.on("end", () => done({ status, body, ended: "whole" }));
        res.on("error", () => done({ status, body, ended: "broken" }));
      });
      req.on("error", () => done({ status, body, ended: "broken" }));
      req.end();
      // Left open, BuildKit would wait on its own idle bound.
      const open = setTimeout(() => done({ status, body, ended: "open" }), 3_000);
      ends.push(() => {
        clearTimeout(open);
        req.destroy();
      });
    });
  }

  it("breaks BuildKit's answer when Zot closes cleanly mid-body", async () => {
    expect(await pushThrough("closes")).toEqual({ status: 200, body: "half", ended: "broken" });
  });

  it("breaks BuildKit's answer when Zot resets after its headers, never writing the error's words into the body", async () => {
    expect(await pushThrough("resets")).toEqual({ status: 200, body: "half", ended: "broken" });
  });

  it("passes a whole answer on whole", async () => {
    expect(await pushThrough("whole")).toEqual({ status: 200, body: "halffull", ended: "whole" });
  });
});
