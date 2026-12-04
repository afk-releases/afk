import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { Agent as HttpsAgent, createServer as createHttpsServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * A finished task's report that fails on the way (AFK-6104): the agent
 * sends it again through its one hold on reports until the hub takes it,
 * and never reports that failure as the task's own error. The hub here is
 * a real HTTPS server answering each report as a test scripts it.
 */

// Read at import, so set first: quick gaps, and a short bound.
vi.stubEnv("CELL_REPORT_BACKOFF_MS", "10");
vi.stubEnv("CELL_REPORT_GIVE_UP_MS", "60000");
const { Agent, ReportHold, ReportGaveUp, HubAnswered, hubRefused, readConfig } = await import("./agent.mts");
type Kube = import("./agent.mts").Kube;

/** What the hub does with one report: answer it with a status, or cut the connection before answering. */
type Answer = number | "reset";

const dir = mkdtempSync(path.join(tmpdir(), "afk-report-retry-"));
let hub: Server;
let script: Answer[] = [];
const bodies: Record<string, unknown>[] = [];

beforeAll(async () => {
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-keyout", path.join(dir, "k"), "-out", path.join(dir, "c")], { cwd: dir, stdio: "ignore" });
  hub = createHttpsServer({ key: readFileSync(path.join(dir, "k")), cert: readFileSync(path.join(dir, "c")) }, (req, res) => {
    let text = "";
    req.on("data", (c) => (text += c));
    req.on("end", () => {
      bodies.push({ route: req.url, ...JSON.parse(text) });
      const answer = script.shift() ?? 200;
      if (answer === "reset") return req.socket.destroy();
      res.writeHead(answer, { "content-type": "application/json" });
      res.end(JSON.stringify(answer === 200 ? { ok: true } : { error: answer === 503 ? "upstream connect error or disconnect/reset before headers. reset reason: connection termination" : "that task was not asked of this cell" }));
    });
  });
  await new Promise<void>((r) => hub.listen(0, "127.0.0.1", r));
});
afterAll(() => {
  hub.close();
  rmSync(dir, { recursive: true, force: true });
});

function agent() {
  const a = new Agent(readConfig({ CELL_NAME: "fixture", CELL_NAMESPACE: "afk-cell-fixture", HUB_MACHINES: `https://127.0.0.1:${(hub.address() as AddressInfo).port}`, HUB_JOIN: "https://join.example.test", CELL_ZOT_HOST: "zot.fixture.example.test", CELL_CLIENT_ROLE: "r" }), {} as Kube);
  a.https = new HttpsAgent({ rejectUnauthorized: false });
  a.identity = { cellId: "c1", token: "afkcell.c1.sig" } as unknown as typeof a.identity;
  // The task itself: a probe that finishes with a result of its own.
  vi.spyOn(a, "probe").mockResolvedValue({ reached: true, status: 200 } as never);
  return a;
}

const reports = () => bodies.filter((b) => b.route === "/api/cells/agent/report");

describe("a finished task's report that fails on the way (AFK-6104)", () => {
  it("goes again after one 503 from the door, and the hub gets the task's own result, never the 503", async () => {
    bodies.length = 0;
    script = [503];
    const a = agent();
    let heldWhileRetrying = false;
    const call = a.call.bind(a);
    a.call = async (...args: Parameters<typeof a.call>) => {
      if (reports().length === 1) heldWhileRetrying = a.held.has("t-503");
      return call(...args);
    };
    await a.task({ taskId: "t-503", action: "probe", args: {} } as never);
    expect(reports()).toEqual([
      { route: "/api/cells/agent/report", taskId: "t-503", ok: true, result: { reached: true, status: 200 } },
      { route: "/api/cells/agent/report", taskId: "t-503", ok: true, result: { reached: true, status: 200 } },
    ]);
    // Held while it was sent again, so the hub never judged it lost; let go once the hub took it.
    expect(heldWhileRetrying).toBe(true);
    expect(a.held.has("t-503")).toBe(false);
    expect(a.reportHold.failures).toBe(0);
  });

  it("goes again after a connection cut before any answer, whose report may have landed: the hub takes the repeat", async () => {
    bodies.length = 0;
    script = ["reset", "reset"];
    await agent().task({ taskId: "t-reset", action: "probe", args: {} } as never);
    expect(reports().map((b) => b.ok)).toEqual([true, true, true]);
  });

  it("sends a task's own failure the same way, with the task's error", async () => {
    bodies.length = 0;
    script = [503];
    const a = agent();
    vi.spyOn(a, "probe").mockRejectedValue(new Error("the probe met a closed port"));
    await a.task({ taskId: "t-fail", action: "probe", args: {} } as never);
    expect(reports().map((b) => [b.ok, b.error])).toEqual([
      [false, "the probe met a closed port"],
      [false, "the probe met a closed port"],
    ]);
  });

  it("sends one short failure naming the hub's refusal of a result, and nothing more once that is refused too", async () => {
    bodies.length = 0;
    script = [403, 403];
    await agent().task({ taskId: "t-refused", action: "probe", args: {} } as never);
    expect(reports().map((b) => [b.ok, b.error])).toEqual([
      [true, undefined],
      [false, "the hub refused this probe's result: /api/cells/agent/report: 403 that task was not asked of this cell"],
    ]);
  });
});

describe("what a failed call is (AFK-6104)", () => {
  it("is a refusal only for a 4xx but a 408 or 429", () => {
    for (const status of [400, 403, 404, 409, 413]) expect(hubRefused(new HubAnswered("x", status)), String(status)).toBe(true);
    for (const status of [408, 429, 500, 502, 503, 504]) expect(hubRefused(new HubAnswered("x", status)), String(status)).toBe(false);
    expect(hubRefused(new Error("socket hang up"))).toBe(false);
  });
});

describe("the one hold on an agent's reports (AFK-6104, Verification standard 2.35)", () => {
  const lines: string[] = [];
  const hold = (giveUpMs = 60_000) => new ReportHold(hubRefused, 10, giveUpMs, (l) => lines.push(l));
  const down = () => new HubAnswered("/api/cells/agent/report: 503", 503);

  it("lets one report at a time try while the hub fails, and the first through lets the rest go at once", async () => {
    const h = hold();
    let up = false;
    let inFlight = 0;
    let most = 0;
    const tries: string[] = [];
    const post = (name: string) => async () => {
      tries.push(name);
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      if (!up) throw down();
    };
    // The first fails and holds; while held, five more wait their turn.
    const first = h.send("a", post("a"));
    while (h.failures === 0) await new Promise((r) => setTimeout(r, 1));
    const rest = ["b", "c", "d", "e", "f"].map((n) => h.send(n, post(n)));
    await new Promise((r) => setTimeout(r, 60));
    expect(most).toBe(1);
    const triedWhileDown = tries.length;
    up = true;
    await Promise.all([first, ...rest]);
    expect(h.failures).toBe(0);
    // Each waiting report tried once more at most after the hub came back: none was sent on a timer of its own.
    expect(tries.length - triedWhileDown).toBeLessThanOrEqual(6);
    expect(new Set(tries)).toEqual(new Set(["a", "b", "c", "d", "e", "f"]));
  });

  it("grows its gap with each failure, to 30 s at most", () => {
    const h = new ReportHold(hubRefused, 2_000, 60_000, () => {});
    h.failures = 3;
    expect(h.gap()).toBe(6_000);
    h.failures = 40;
    expect(h.gap()).toBe(30_000);
  });

  it("hands a refusal straight back, holding nothing", async () => {
    const h = hold();
    await expect(h.send("r", async () => Promise.reject(new HubAnswered("403", 403)))).rejects.toThrow("403");
    expect(h.failures).toBe(0);
  });

  it("gives a report up once the hub has failed it past the bound, and says so", async () => {
    lines.length = 0;
    const h = hold(30);
    await expect(h.send("probe t1's report", async () => Promise.reject(down()))).rejects.toBeInstanceOf(ReportGaveUp);
    expect(lines.some((l) => l.startsWith("probe t1's report did not reach the hub"))).toBe(true);
  });
});
