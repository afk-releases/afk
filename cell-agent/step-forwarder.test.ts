import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Agent, BUILD_RESULT_MARK, readConfig, runningAddresses, STEP_CREDENTIAL, STEP_SOURCES_STALE_MS, StepForwarder, type Kube, type ToolchainBuildArgs } from "./agent.mts";

/*
 * The step forwarder (AFK-10183), its own script run for real in a worker
 * thread, as the agent runs it, against a stand-in gateway that records what
 * reaches it. On the Security lead's terms (AFK-10383): a RUN step is let
 * through only by a live step credential of its build's, from a pod of that
 * build's client's fenced BuildKit, and is then sent to the gateway's proxy
 * alone, as its own run, with that run's token; anything else is 407, and
 * nothing it answers holds a credential or a token.
 */

const A = { id: "c1", slug: "c1", name: "C1" };
const B = { id: "c2", slug: "c2", name: "C2" };
const RUN_A = { id: "run-a", token: "afkgw1.run-a.c1.p1.build.1700000000.1700003600.aaaaaaaa" };
const RUN_B = { id: "run-b", token: "afkgw1.run-b.c1.p2.build.1700000000.1700003600.bbbbbbbb" };
const basic = (id: string, secret: string) => `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`;

interface Seen {
  method: string;
  url: string;
  auth: string | undefined;
  headers: http.IncomingHttpHeaders;
}

let seen: Seen[];
let gateway: http.Server;
let fwd: StepForwarder;
let port: number;
/** Which addresses each client's fenced BuildKit runs on, as the agent reads its pods; a throw is a read that failed. */
let pods: Record<string, string[] | Error>;

/** An answer that breaks off after its headers and 1,000 bytes of a 100,000-byte body, its socket closed cleanly or reset (AFK-10598). */
function breakOff(url: string | undefined, res: http.ServerResponse): boolean {
  const how = /\/breaks\/(closes|resets)$/.exec(url ?? "")?.[1];
  if (!how) return false;
  res.writeHead(200, { "content-type": "application/octet-stream", "content-length": "100000" });
  res.write(Buffer.alloc(1000), () => setTimeout(() => (how === "closes" ? res.socket?.end() : res.socket?.resetAndDestroy()), 20));
  return true;
}

beforeEach(async () => {
  seen = [];
  pods = { c1: ["127.0.0.1"], c2: ["10.9.9.9"] };
  gateway = http.createServer((req, res) => {
    seen.push({ method: req.method ?? "", url: req.url ?? "", auth: req.headers["proxy-authorization"], headers: req.headers });
    req.resume();
    req.on("end", () => {
      if (breakOff(req.url, res)) return;
      if (req.url?.includes("refused")) {
        res.writeHead(403, { "content-type": "text/plain" });
        res.end("afk: this host is not on the session's allow-list\n");
        return;
      }
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("gateway ok\n");
    });
  });
  gateway.on("connect", (req: http.IncomingMessage, socket: net.Socket) => {
    seen.push({ method: "CONNECT", url: req.url ?? "", auth: req.headers["proxy-authorization"], headers: req.headers });
    if (req.url?.startsWith("refused.")) {
      socket.end("HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n");
      return;
    }
    socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
    socket.on("data", (d: Buffer) => socket.write(d));
  });
  await new Promise<void>((r) => gateway.listen(0, "127.0.0.1", () => r()));
  fwd = new StepForwarder(async (client) => {
    const p = pods[client.id];
    if (p instanceof Error) throw p;
    return p ?? [];
  });
  port = await fwd.start({ host: "127.0.0.1", port: (gateway.address() as net.AddressInfo).port }, 0, "127.0.0.1");
});

afterEach(async () => {
  await fwd.stop();
  gateway.close();
});

function get(url: string, auth?: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method: "GET", path: url, agent: false, headers: auth ? { "proxy-authorization": auth } : {} }, (res) => {
      let text = "";
      res.on("data", (c: Buffer) => (text += c.toString("utf8")));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }));
    });
    req.on("error", reject);
    req.end();
  });
}

/** A step's read through the forwarder of an answer that may break: how it ended, and how much of its body came. Bounded by the test's own timeout alone. */
function readThrough(url: string, auth: string): Promise<{ status: number; bytes: number; ended: "whole" | "broken" }> {
  return new Promise((resolve) => {
    let status = 0;
    let bytes = 0;
    const done = (ended: "whole" | "broken") => resolve({ status, bytes, ended });
    const req = http.request({ host: "127.0.0.1", port, method: "GET", path: url, agent: false, headers: { "proxy-authorization": auth } }, (res) => {
      status = res.statusCode ?? 0;
      res.on("data", (c: Buffer) => (bytes += c.length));
      res.on("end", () => done("whole"));
      res.on("aborted", () => done("broken"));
      res.on("error", () => done("broken"));
    });
    req.on("error", () => done("broken"));
    req.end();
  });
}

/** A raw CONNECT through the step forwarder: the reply's head, and what the tunnel echoes of `send`. */
function connect(target: string, auth?: string, send = "ping"): Promise<{ head: string; echoed: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth ? `Proxy-Authorization: ${auth}\r\n` : ""}\r\n`));
    let buf = "";
    let sent = false;
    socket.on("data", (d: Buffer) => {
      buf += d.toString("utf8");
      const end = buf.indexOf("\r\n\r\n");
      if (end < 0) return;
      const head = buf.slice(0, end);
      if (!head.startsWith("HTTP/1.1 200")) {
        socket.destroy();
        return resolve({ head: buf, echoed: "" });
      }
      if (!sent) {
        sent = true;
        socket.write(send);
      }
      const echoed = buf.slice(end + 4);
      if (echoed.length >= send.length) {
        socket.destroy();
        resolve({ head, echoed });
      }
    });
    socket.on("close", () => resolve({ head: buf, echoed: "" }));
    socket.on("error", reject);
  });
}

// Expiries every clock reads alike: the worker reads its own Date, which a test's moved clock doesn't reach.
const hour = () => Date.UTC(3000, 0, 1);

/** A worker that takes what it is posted into `posted`, and answers each sync at once. */
function stubWorker(f: StepForwarder, posted: any[]): void {
  f.worker = {
    postMessage: (m: any) => {
      posted.push(m);
      if (m.op === "sync") queueMicrotask(() => f.syncs.get(m.n)?.());
    },
  } as never;
}

describe("the step forwarder (AFK-10183)", () => {
  it("sends a live credential's step on to the gateway's proxy as its own run, with that run's token in place of the credential", async () => {
    const a = await fwd.mint(A, RUN_A, hour());
    expect(a.credential).toMatch(STEP_CREDENTIAL);
    const tunnel = await connect("registry.npmjs.org:443", basic("run-a", a.credential));
    expect(tunnel.head).toMatch(/^HTTP\/1\.1 200/);
    expect(tunnel.echoed).toBe("ping");
    const plain = await get("http://deb.debian.org/debian/", basic("run-a", a.credential));
    expect(plain).toMatchObject({ status: 200, text: "gateway ok\n" });
    expect(seen.map((s) => [s.method, s.url, s.auth])).toEqual([
      ["CONNECT", "registry.npmjs.org:443", basic("run-a", RUN_A.token)],
      ["GET", "http://deb.debian.org/debian/", basic("run-a", RUN_A.token)],
    ]);
    // The gateway never sees the credential, and the step never sees the token.
    expect(JSON.stringify(seen)).not.toContain(a.credential);
    expect(tunnel.head + plain.text + JSON.stringify(plain.headers)).not.toContain("afkgw1");
  });

  it("keeps two builds' runs apart: each credential sends only as its own run", async () => {
    const a = await fwd.mint(A, RUN_A, hour());
    const b = await fwd.mint(A, RUN_B, hour());
    await connect("github.com:443", basic("run-a", a.credential));
    await connect("github.com:443", basic("run-b", b.credential));
    expect(seen.map((s) => s.auth)).toEqual([basic("run-a", RUN_A.token), basic("run-b", RUN_B.token)]);
    // One build's credential under another's run is no credential.
    expect((await connect("github.com:443", basic("run-b", a.credential))).head).toMatch(/^HTTP\/1\.1 407/);
    expect(seen).toHaveLength(2);
  });

  it("answers 407 to no credential, a wrong one, a spent one, an expired one and a gateway token, and sends none of them on", async () => {
    const a = await fwd.mint(A, RUN_A, hour());
    const gone = await fwd.mint(A, RUN_B, hour());
    gone.retire();
    const late = await fwd.mint(A, { id: "run-c", token: RUN_B.token }, 1);
    await fwd.synced();
    const refusals: [string, string | undefined][] = [
      ["none", undefined],
      ["wrong", basic("run-a", `afkst1.${"A".repeat(43)}`)],
      ["spent", basic("run-b", gone.credential)],
      ["expired", basic("run-c", late.credential)],
      ["a gateway token", basic("run-a", RUN_A.token)],
      ["not Basic", `Bearer ${a.credential}`],
    ];
    for (const [why, auth] of refusals) {
      const t = await connect("github.com:443", auth);
      expect(t.head, why).toMatch(/^HTTP\/1\.1 407 Proxy Authentication Required/);
      expect(t.head, why).toContain('proxy-authenticate: Basic realm="afk build steps"');
      const g = await get("http://deb.debian.org/debian/", auth);
      expect(g.status, why).toBe(407);
      expect(g.headers["proxy-authenticate"], why).toBe('Basic realm="afk build steps"');
      // Alike whichever it failed, and naming neither.
      expect(g.text).toBe("afk step forwarder: this build's step credential is needed here, from its own BuildKit\n");
    }
    expect(seen).toEqual([]);
  });

  it("answers 407 to a live credential from anywhere but its own client's fenced BuildKit", async () => {
    // This test's requests come from 127.0.0.1, which only c1's BuildKit runs on.
    const b = await fwd.mint(B, RUN_B, hour());
    expect((await connect("github.com:443", basic("run-b", b.credential))).head).toMatch(/^HTTP\/1\.1 407/);
    expect((await get("http://deb.debian.org/debian/", basic("run-b", b.credential))).status).toBe(407);
    // Once its BuildKit runs there, it is let through.
    pods.c2 = ["127.0.0.1"];
    await fwd.readAll();
    await fwd.synced();
    expect((await connect("github.com:443", basic("run-b", b.credential))).head).toMatch(/^HTTP\/1\.1 200/);
    expect(seen.map((s) => s.auth)).toEqual([basic("run-b", RUN_B.token)]);
  });

  it("admits none while its client's BuildKit's pods are unread, and holds the last read only for a while", async () => {
    pods.c1 = new Error("the API server didn't answer");
    const a = await fwd.mint(A, RUN_A, hour());
    expect((await connect("github.com:443", basic("run-a", a.credential))).head).toMatch(/^HTTP\/1\.1 407/);
    // Read once, a failed read keeps it, until the read is older than STEP_SOURCES_STALE_MS.
    let now = Date.now();
    const timed = new StepForwarder(async () => {
      const p = pods.c1;
      if (p instanceof Error) throw p;
      return p;
    }, () => now);
    const posted: any[] = [];
    stubWorker(timed, posted);
    pods.c1 = ["127.0.0.1"];
    await timed.mint(A, RUN_A, now + 3_600_000);
    pods.c1 = new Error("the API server didn't answer");
    now += STEP_SOURCES_STALE_MS;
    await timed.readAll();
    expect(posted.filter((m) => m.op === "sources")).toEqual([{ op: "sources", client: "c1", ips: ["127.0.0.1"] }]);
    now += 1;
    await timed.readAll();
    expect(posted.filter((m) => m.op === "sources").at(-1)).toEqual({ op: "sources", client: "c1", ips: null });
    if (timed.timer) clearInterval(timed.timer);
  });

  it("gives the worker each credential's digest, never the credential, and forgets its client's addresses once its last is retired", async () => {
    const posted: any[] = [];
    const probe = new StepForwarder(async () => ["10.1.1.1"]);
    stubWorker(probe, posted);
    const a = await probe.mint(A, RUN_A, hour());
    expect(JSON.stringify(posted)).not.toContain(a.credential);
    expect(posted[0]).toMatchObject({ op: "add", id: "run-a", client: "c1", basic: basic("run-a", RUN_A.token) });
    expect(posted[0].digest).toMatch(/^[0-9a-f]{64}$/);
    a.retire();
    expect(posted.slice(-2)).toEqual([{ op: "remove", digest: posted[0].digest }, { op: "sources", client: "c1", ips: null }]);
    expect(probe.timer).toBeNull();
  });

  it("refuses a CONNECT that names no host:port, an origin-form request, and says so when the gateway can't be reached", async () => {
    const a = await fwd.mint(A, RUN_A, hour());
    const auth = basic("run-a", a.credential);
    expect((await connect("github.com", auth)).head).toMatch(/^HTTP\/1\.1 400/);
    const origin = await get("/debian/", auth);
    expect(origin.status).toBe(400);
    expect(seen).toEqual([]);
    gateway.close();
    gateway.closeAllConnections();
    const down = await get("http://deb.debian.org/debian/", auth);
    expect(down).toMatchObject({ status: 502, text: "afk step forwarder: the gateway could not be reached\n" });
  });

  it("breaks a step's answer at once where the gateway's closes mid-body (AFK-10598)", async () => {
    const a = await fwd.mint(A, RUN_A, hour());
    expect(await readThrough("http://deb.debian.org/breaks/closes", basic("run-a", a.credential))).toEqual({ status: 200, bytes: 1000, ended: "broken" });
  });

  it("breaks a step's answer at once where the gateway's resets after its headers (AFK-10598)", async () => {
    const a = await fwd.mint(A, RUN_A, hour());
    expect(await readThrough("http://deb.debian.org/breaks/resets", basic("run-a", a.credential))).toEqual({ status: 200, bytes: 1000, ended: "broken" });
  });

  it("passes the gateway's own refusal back unchanged", async () => {
    const a = await fwd.mint(A, RUN_A, hour());
    const t = await connect("refused.example.com:443", basic("run-a", a.credential));
    expect(t.head).toMatch(/^HTTP\/1\.1 403/);
    const g = await get("http://refused.example.com/", basic("run-a", a.credential));
    expect(g).toMatchObject({ status: 403, text: "afk: this host is not on the session's allow-list\n" });
  });
});

describe("where a fenced BuildKit's steps come from", () => {
  it("is its running pods' addresses, and none of a pod that is ending or not yet up", () => {
    expect(
      runningAddresses([
        { metadata: { name: "a" }, status: { phase: "Running", podIP: "10.0.0.1", podIPs: [{ ip: "10.0.0.1" }, { ip: "fd00::1" }] } },
        { metadata: { name: "b" }, status: { phase: "Running", podIP: "10.0.0.2" } },
        { metadata: { name: "c", deletionTimestamp: "2026-11-25T00:00:00Z" }, status: { phase: "Running", podIP: "10.0.0.3" } },
        { metadata: { name: "d" }, status: { phase: "Pending" } },
      ]),
    ).toEqual(["10.0.0.1", "fd00::1", "10.0.0.2"]);
  });
});

describe("a fenced toolchain build's step credential, as the agent keeps it (AFK-10183)", () => {
  const env = {
    CELL_NAME: "fixture",
    CELL_NAMESPACE: "afk-cell-fixture",
    HUB_MACHINES: "https://machines.example.test",
    HUB_JOIN: "https://join.example.test",
    CELL_ZOT_HOST: "zot.fixture.example.test",
    CELL_CLIENT_ROLE: "afk-cell-fixture-client",
    CELL_SESSIONS: JSON.stringify({ memory: "4Gi", reserve: "1536Mi", storageClass: "managed-csi", disk: "16Gi" }),
    CELL_GATEWAY: "1",
    CELL_BUILDKIT_FENCED: "tcp://buildkit-fenced.afk-cell-fixture.svc:1234",
  };
  const build: ToolchainBuildArgs = {
    clientId: "c1",
    product: "fixture",
    sha: "a".repeat(40),
    tree: "t".repeat(32),
    config: ".devcontainer/devcontainer.json",
    builderImage: "afk/builder:abc",
    gateway: RUN_A,
  };

  it("mints one for the build, puts it in the build's Secret, takes it out of the log the hub keeps, and retires it with the build", async () => {
    const made: Record<string, any>[] = [];
    const listed: string[] = [];
    let credential = "";
    const kube = {
      list: async (p: string) => {
        listed.push(p);
        if (p === "/api/v1/nodes") return [{ metadata: { labels: {} }, status: { nodeInfo: { architecture: "amd64" } } }];
        return [{ metadata: { name: "buildkit-fenced-c1-0" }, status: { phase: "Running", podIP: "10.4.0.9" } }];
      },
      get: async (p: string) => (made.find((b) => b.kind === "Pod" && p.endsWith(`/${b.metadata.name}`)) ? { status: { phase: "Succeeded" } } : null),
      create: async (_p: string, body: Record<string, any>) => {
        made.push(body);
        if (body.kind === "Secret") credential = /:(afkst1\.[A-Za-z0-9_-]{43})@/.exec(body.stringData.steps)![1];
        return body;
      },
      remove: async () => {},
      // A RUN step that printed its env, then the builder's result.
      text: async () => `#7 HTTPS_PROXY=http://run-a:${credential}@afk-cell-agent.afk-cell-fixture.svc:8085\n#7 bare ${credential}\n${BUILD_RESULT_MARK}${Buffer.from(JSON.stringify({ digest: `sha256:${"a".repeat(64)}` })).toString("base64")}\n`,
    } as unknown as Kube;
    const agent = new Agent(readConfig(env), kube);
    agent.served.set(A.id, A);
    const posted: any[] = [];
    stubWorker(agent.steps, posted);
    (agent as any).withBuildKit = async (_w: unknown, f: () => Promise<unknown>) => f();
    (agent as any).pinAfk = async (i: string) => i;
    (agent as any).fencedNet = async () => ({ resolver: "10.0.0.53", zot: "10.0.0.5" });
    const r = await agent.buildToolchain(build);
    expect(credential).toMatch(STEP_CREDENTIAL);
    // The steps' proxy, at the step forwarder with the credential; the token only where the forwarder reads it.
    const secret = made.find((b) => b.kind === "Secret")!;
    expect(secret.stringData.steps).toBe(`http://run-a:${credential}@afk-cell-agent.afk-cell-fixture.svc:8085`);
    expect(secret.stringData.steps).not.toContain("afkgw");
    // Admitted from its client's fenced BuildKit's running pods alone, as its own run.
    expect(listed).toContain(`/api/v1/namespaces/afk-cell-fixture/pods?labelSelector=${encodeURIComponent("app=buildkit-fenced,afk.dev-squad.com/client=c1")}`);
    expect(posted.find((m) => m.op === "add")).toMatchObject({ id: "run-a", client: "c1", basic: basic("run-a", RUN_A.token) });
    expect(posted.find((m) => m.op === "sources")).toEqual({ op: "sources", client: "c1", ips: ["10.4.0.9"] });
    // The record the hub keeps holds no live credential.
    expect(String(r.output)).not.toContain(credential);
    expect(String(r.output)).toContain("afkst1.***");
    // Retired once the build ended.
    expect(posted.slice(-2)).toEqual([{ op: "remove", digest: posted.find((m) => m.op === "add").digest }, { op: "sources", client: "c1", ips: null }]);
    expect(agent.steps.live.size).toBe(0);
  });

  it("retires a check image's credential even where its build fails", async () => {
    const agent = new Agent(readConfig(env), { list: async () => [{ status: { phase: "Running", podIP: "10.4.0.9" }, metadata: {} }] } as unknown as Kube);
    const posted: any[] = [];
    stubWorker(agent.steps, posted);
    const way = { fenced: true, buildkit: { addr: "tcp://buildkit-fenced-c1.afk-cell-fixture.svc:1234", client: A }, gateway: RUN_A, proxy: {} };
    const image = { name: "web", dockerfile: "Dockerfile", context: ".", target: null, args: {} };
    // No buildctl here, so the build fails after the credential is minted.
    await expect(agent.buildctl("/tmp", image, "zot.fixture.example.test/c1/web:1", way)).rejects.toThrow();
    expect(posted.filter((m) => m.op === "add")).toHaveLength(1);
    expect(posted.filter((m) => m.op === "remove")).toHaveLength(1);
    expect(agent.steps.live.size).toBe(0);
  });

  it("takes the credential out of a failed build's error, from what a RUN step printed and from buildctl's argv alike (AFK-10584)", async () => {
    const bin = mkdtempSync(path.join(os.tmpdir(), "afk-buildctl-"));
    try {
      const way = { fenced: true, buildkit: { addr: "tcp://buildkit-fenced-c1.afk-cell-fixture.svc:1234", client: A }, gateway: RUN_A, proxy: {} };
      const image = { name: "web", dockerfile: "Dockerfile", context: ".", target: null, args: {} };
      // A stand-in that prints its argv, the step proxy's credential in it, as a RUN step printing its env would; and one that prints nothing, so the error is execFile's own, naming the argv.
      for (const [name, script] of [["prints", 'echo "#7 env: $*" >&2\nexit 1\n'], ["silent", "exit 1\n"]] as const) {
        const agent = new Agent(readConfig(env), { list: async () => [{ status: { phase: "Running", podIP: "10.4.0.9" }, metadata: {} }] } as unknown as Kube);
        const posted: any[] = [];
        stubWorker(agent.steps, posted);
        mkdirSync(path.join(bin, name));
        agent.buildctlBin = path.join(bin, name, "buildctl");
        writeFileSync(agent.buildctlBin, `#!/bin/sh\n${script}`, { mode: 0o755 });
        const err = await agent.buildctl(bin, image, "zot.fixture.example.test/c1/web:1", way).then(() => null, (e: Error) => e);
        const live = [...agent.steps.live.keys()];
        expect(err, name).toBeInstanceOf(Error);
        expect(err!.message, name).toContain(`run-a:afkst1.***@`);
        expect(err!.message, name).not.toMatch(/afkst1\.[A-Za-z0-9_-]{43}/);
        expect(String(err!.stack), name).not.toMatch(/afkst1\.[A-Za-z0-9_-]{43}/);
        expect(live, name).toEqual([]);
        expect(posted.filter((m) => m.op === "remove"), name).toHaveLength(1);
      }
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });
});
