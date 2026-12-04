import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest, type ClientRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttpsServer, type Agent as HttpsAgent, type Server as HttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Agent, readConfig, runnerWaitLine, RUNNER_WAIT_SAID_MS, RUNNER_WAIT_SAY_EVERY_MS, type Kube } from "./agent.mts";

/**
 * The runner forwarder's sockets to the hub (AFK-7287): on 15 Nov 2026 the
 * cell's runners' long polls and long harness calls filled the 32 sockets
 * the agent shared with its own calls, and every hello, event and MCP
 * `initialize` behind them waited tens of seconds. Each test builds the
 * agent's pools as a start does, from the identity it keeps, against a hub
 * that holds what a real one holds.
 */

const SESSION = "0b9183c8-a8e0-4fcf-9f8e-f561d5eebb99";
const HELD = 50;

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

/** A hub that holds inbox polls, harness calls and the agent's own calls to `held` unanswered, and answers everything else at once. */
async function hub(): Promise<Hub> {
  const tls = selfSigned("127.0.0.1");
  const h: Hub = { server: createHttpsServer(tls), machines: "", seen: [], held: [] };
  h.server.on("request", (req: IncomingMessage, res: ServerResponse) => {
    h.seen.push({ url: req.url ?? "", at: Date.now() });
    if ((/\/(inbox|mcp\/[^/]+)$/.test(req.url ?? "") && !(req.url ?? "").endsWith("/mcp/initialize")) || (req.url ?? "").startsWith("/api/cells/agent/held")) {
      const held = { req, res, closed: false };
      res.on("close", () => (held.closed = true));
      h.held.push(held);
      req.resume();
      return;
    }
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(req.url?.startsWith("/api/cells/agent/tree/") ? "tar" : "{}");
  });
  await new Promise<void>((r) => h.server.listen(0, "127.0.0.1", r));
  h.machines = `https://127.0.0.1:${(h.server.address() as AddressInfo).port}`;
  ends.push(() => {
    for (const x of h.held) x.res.destroy();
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

/** A runner's request through the forwarder, left open: its answer, when one comes. */
function send(at: string, route: string, method = "POST"): { req: ClientRequest; answered: Promise<number> } {
  let req!: ClientRequest;
  const answered = new Promise<number>((resolve, reject) => {
    req = httpRequest(`${at}/api/runner/${SESSION}/${route}`, { method, headers: { authorization: "Bearer session-token", "content-type": "application/json" } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
  });
  answered.catch(() => {});
  req.end(method === "POST" ? "{}" : undefined);
  ends.push(() => req.destroy());
  return { req, answered };
}

async function until(test: () => boolean, ms: number): Promise<boolean> {
  const by = Date.now() + ms;
  while (!test()) {
    if (Date.now() > by) return false;
    await new Promise((r) => setTimeout(r, 10));
  }
  return true;
}

/** More runner requests than the old cap of 32, held by the hub: inbox polls and long harness calls. */
async function holdMany(h: Hub, at: string): Promise<void> {
  for (let i = 0; i < HELD; i++) send(at, i % 5 === 0 ? "mcp/pinned_copy" : "inbox");
  expect(await until(() => h.held.length === HELD, 5_000), `the hub holds ${h.held.length} of ${HELD}`).toBe(true);
}

describe("the runner forwarder's sockets to the hub (AFK-7287)", () => {
  it("carries a hello and an MCP initialize at once while more than 32 runner requests are held", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-pool-"));
    const h = await hub();
    const { at } = await agentFor(h);
    await holdMany(h, at);
    const from = Date.now();
    const hello = send(at, "hello");
    const init = send(at, "mcp/initialize");
    expect(await Promise.race([Promise.all([hello.answered, init.answered]), new Promise((r) => setTimeout(() => r("waited"), 1_000))])).toEqual([200, 200]);
    const reached = h.seen.filter((s) => s.url.endsWith("/hello") || s.url.endsWith("/mcp/initialize"));
    expect(reached).toHaveLength(2);
    for (const r of reached) expect(r.at - from).toBeLessThan(1_000);
  });

  it("leaves the agent's own calls and tree fetches room while they are held", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-pool-"));
    const h = await hub();
    const { agent, at } = await agentFor(h);
    await holdMany(h, at);
    const from = Date.now();
    const own = Promise.all([
      agent.call(h.machines, "/api/cells/agent/poll", {}),
      agent.call(h.machines, "/api/cells/agent/progress", {}),
      agent.call(h.machines, "/api/cells/agent/pod-ends", {}),
      agent.fetchTree("AbCdEfGhIjKlMnOp0123").then((r) => (r.resume(), r.statusCode)),
    ]);
    expect(await Promise.race([own, new Promise((r) => setTimeout(() => r("waited"), 1_000))])).toEqual([{}, {}, {}, 200]);
    expect(Date.now() - from).toBeLessThan(1_000);
  });

  it("sends the agent's own call while 40 of its own are held, past the 32 its pool once capped (AFK-8991)", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-pool-"));
    const h = await hub();
    const { agent } = await agentFor(h);
    for (let i = 0; i < 40; i++) agent.call(h.machines, `/api/cells/agent/held/${i}`, {}).catch(() => {});
    expect(await until(() => h.held.length === 40, 5_000), `the hub holds ${h.held.length} of 40`).toBe(true);
    const next = agent.call(h.machines, "/api/cells/agent/poll", {});
    expect(await Promise.race([next, new Promise((r) => setTimeout(() => r("waited"), 1_000))])).toEqual({});
  });

    it("lets the hub's request go once the runner's has gone, so no socket stays held for it", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-pool-"));
    const h = await hub();
    const { at } = await agentFor(h);
    const call = send(at, "mcp/ask_questions");
    expect(await until(() => h.held.length === 1, 2_000)).toBe(true);
    call.req.destroy();
    expect(await until(() => h.held[0].closed, 1_000), "the hub's request is still open").toBe(true);
  });
});

describe("a runner request's wait in the agent (AFK-7287)", () => {
  const now = 10 * RUNNER_WAIT_SAY_EVERY_MS;

  it("is said past 5 s, with how many runner requests are held", () => {
    expect(runnerWaitLine(RUNNER_WAIT_SAID_MS, 40, 0, now)).toBeNull();
    expect(runnerWaitLine(29_400, 41, 0, now)).toBe("runner forwarder: a request waited 29.4 s here before going on to the hub, with 41 runner requests held");
    expect(runnerWaitLine(6_000, 1, 0, now)).toContain("with 1 runner request held");
  });

  it("is said once a minute at most", () => {
    expect(runnerWaitLine(9_000, 40, now - RUNNER_WAIT_SAY_EVERY_MS + 1, now)).toBeNull();
    expect(runnerWaitLine(9_000, 40, now - RUNNER_WAIT_SAY_EVERY_MS, now)).not.toBeNull();
    const agent = new Agent(readConfig({ CELL_NAME: "fixture", CELL_NAMESPACE: "n", HUB_MACHINES: "https://m.example.test", HUB_JOIN: "https://j.example.test", CELL_ZOT_HOST: "z.example.test", CELL_CLIENT_ROLE: "r" }), {} as Kube);
    const said: string[] = [];
    const write = process.stderr.write;
    process.stderr.write = ((line: string) => (said.push(line), true)) as typeof process.stderr.write;
    try {
      agent.runnerWaited(8_000, now);
      agent.runnerWaited(8_000, now + 30_000);
      agent.runnerWaited(8_000, now + RUNNER_WAIT_SAY_EVERY_MS);
    } finally {
      process.stderr.write = write;
    }
    expect(said).toHaveLength(2);
  });
});
