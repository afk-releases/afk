import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer as createHttpsServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { kubeAt, type Kube } from "./agent.mts";
import { refusedPort } from "./free-ports.fixture.ts";

/*
 * AFK-8158: the agent's own Kubernetes client tries a call again after a 429,
 * waiting the Retry-After it carries within its bound, and a read again after
 * a request error or its timeout, against a stand-in API server over TLS. The
 * waits and the per-try timeout are set short here, as production's would
 * cost seconds a case.
 */

let dir = "";
let cert = "";
let key = "";
const servers: Server[] = [];

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "afk-kube-retry-"));
  execFileSync(
    "openssl",
    ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", "api.key", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1,IP:::1", "-days", "1", "-out", "api.crt"],
    { cwd: dir, stdio: "ignore" },
  );
  cert = readFileSync(path.join(dir, "api.crt"), "utf8");
  key = readFileSync(path.join(dir, "api.key"), "utf8");
});
afterEach(() => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    s.close();
  }
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Answer = (req: IncomingMessage, res: ServerResponse) => void;

/** A stand-in API server that answers its nth request with answers[n], and the last of them from then on. */
async function api(answers: Answer[]): Promise<{ kube: Kube; seen: string[] }> {
  const seen: string[] = [];
  const s = createHttpsServer({ key, cert }, (req, res) => {
    seen.push(`${req.method} ${req.url}`);
    req.resume();
    answers[Math.min(seen.length, answers.length) - 1](req, res);
  });
  servers.push(s);
  await new Promise<void>((done) => s.listen(0, "127.0.0.1", done));
  const { port } = s.address() as AddressInfo;
  return { kube: kubeAt({ host: "127.0.0.1", port: String(port), ca: cert, token: () => "t" }, { most: 3, fewestMs: 5, longestMs: 200, timeoutMs: 300 }), seen };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Answer => (_req, res) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};
const tooMany = (retryAfter?: string) => json(429, { message: "storage is (re)initializing" }, retryAfter === undefined ? {} : { "retry-after": retryAfter });
const reset: Answer = (req) => req.socket.destroy();
const cutOff: Answer = (_req, res) => {
  res.writeHead(200, { "content-type": "application/json", "content-length": "100" });
  res.write('{"items":');
  setTimeout(() => res.socket?.end(), 10);
};
const silent: Answer = () => {};

describe("kubeAt tries again (AFK-8158)", () => {
  it("tries a read again after a 429 and returns the answer that follows", async () => {
    const { kube, seen } = await api([tooMany("0"), tooMany(), json(200, { items: [{ a: 1 }] })]);
    expect(await kube.list("/apis/x/v1/things")).toEqual([{ a: 1 }]);
    expect(seen).toHaveLength(3);
  });

  it("waits the Retry-After a 429 carries, held to its longest", async () => {
    const waited = await api([tooMany("0.1"), json(200, {})]);
    let from = Date.now();
    await waited.kube.get("/api/v1/pods/p");
    expect(Date.now() - from).toBeGreaterThanOrEqual(90);

    const held = await api([tooMany("100"), json(200, {})]);
    from = Date.now();
    await held.kube.get("/api/v1/pods/p");
    expect(Date.now() - from).toBeLessThan(2_000);
  });

  it("throws the last answer past its bound, naming how many times it tried", async () => {
    const { kube, seen } = await api([tooMany("0")]);
    await expect(kube.get("/api/v1/pods/p")).rejects.toThrow("GET /api/v1/pods/p: 429 storage is (re)initializing (tried 3 times)");
    expect(seen).toHaveLength(3);
  });

  it("tries a write again after a 429, which applies nothing", async () => {
    const { kube, seen } = await api([tooMany("0"), json(201, { metadata: { name: "made" } })]);
    expect(await kube.create("/api/v1/namespaces/n/pods", {})).toEqual({ metadata: { name: "made" } });
    expect(seen).toEqual(["POST /api/v1/namespaces/n/pods", "POST /api/v1/namespaces/n/pods"]);
  });

  it("never tries a write again after a request error or any other answer", async () => {
    const lost = await api([reset, json(201, {})]);
    await expect(lost.kube.apply("/api/v1/namespaces/n/pods/p", {})).rejects.toThrow();
    expect(lost.seen).toHaveLength(1);

    const refused = await api([json(500, { message: "etcdserver: request timed out" }, { "retry-after": "0" }), json(201, {})]);
    await expect(refused.kube.create("/api/v1/namespaces/n/pods", {})).rejects.toThrow("POST /api/v1/namespaces/n/pods: 500 etcdserver: request timed out");
    expect(refused.seen).toHaveLength(1);
  });

  it("throws any answer but a 429 at once, as before", async () => {
    const { kube, seen } = await api([json(403, { message: "forbidden" }), json(200, {})]);
    await expect(kube.get("/api/v1/pods/p")).rejects.toThrow(/^GET \/api\/v1\/pods\/p: 403 forbidden$/);
    expect(seen).toHaveLength(1);
  });

  it("tries a read again after a reset, an answer cut off after its headers, or its timeout", async () => {
    const { kube, seen } = await api([reset, cutOff, silent, json(200, { kind: "Pod" })]);
    // most is 3, so the third try times out and the fourth answer is never asked for.
    await expect(kube.get("/api/v1/pods/p")).rejects.toThrow("the cluster's API did not answer GET /api/v1/pods/p (tried 3 times)");
    expect(seen).toHaveLength(3);

    const again = await api([cutOff, json(200, { kind: "Pod" })]);
    expect(await again.kube.get("/api/v1/pods/p")).toEqual({ kind: "Pod" });
    expect(again.seen).toHaveLength(2);
  });

  it("settles a write whose answer is cut off after its headers, rather than hanging", async () => {
    const { kube, seen } = await api([cutOff, json(201, {})]);
    await expect(kube.create("/api/v1/namespaces/n/pods", {})).rejects.toThrow();
    expect(seen).toHaveLength(1);
  });
  it("tries a write again after its connection was refused, which sent nothing (AFK-8597)", async () => {
    // A port nothing listens on, until the API server starts there between the tries, held from other processes
    // throughout (AFK-11435).
    const { host, port, close } = await refusedPort();
    onTestFinished(close);
    const kube = kubeAt({ host, port: String(port), ca: cert, token: () => "t" }, { most: 3, fewestMs: 5, longestMs: 200, timeoutMs: 300 });
    await expect(kube.create("/api/v1/namespaces/n/pods", {})).rejects.toThrow(/ECONNREFUSED .*\(tried 3 times\)$/);

    const seen: string[] = [];
    const s = createHttpsServer({ key, cert }, (req, res) => {
      seen.push(`${req.method} ${req.url}`);
      req.resume();
      json(201, { metadata: { name: "made" } })(req, res);
    });
    servers.push(s);
    const later = kubeAt({ host, port: String(port), ca: cert, token: () => "t" }, { most: 5, fewestMs: 100, longestMs: 200, timeoutMs: 300 });
    setTimeout(() => s.listen(port, host), 50);
    expect(await later.create("/api/v1/namespaces/n/pods", {})).toEqual({ metadata: { name: "made" } });
    expect(seen).toEqual(["POST /api/v1/namespaces/n/pods"]);
  });
});
