import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { API_ROUTES } from "../route-manifest";
import { APPIUM_HOLD_MS } from "./appium";
import { SEND_UP_MS } from "./files";
import { HTTP_HOLD_MS } from "./session-jobs";
import { STREAM_IDLE_MS } from "./streams";

// `?wait=1` on a Mac job is held under every hop between a cell pod and the
// hub (AFK-5067): past one, the door answers 504 before afk does.
const ROOT = path.join(__dirname, "../../..");
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");

describe("a Mac job's wait over HTTP (AFK-5067)", () => {
  it("holds under the hub's machines door's cap on a request", () => {
    // The machines route's catch-all rule: the one a session's GET takes.
    const door = read("deploy/hub/chart/templates/door.yaml");
    const caps = [...door.matchAll(/\{\{- if eq \$door "machines" \}\}\s*(?:#[^\n]*\n\s*)*timeouts: \{ request: (\d+)s \}/g)].map((m) => Number(m[1]));
    expect(caps).toHaveLength(1);
    expect(HTTP_HOLD_MS).toBeLessThan(caps[0] * 1000);
  });

  it("holds under integration's nginx machines door", () => {
    expect(HTTP_HOLD_MS).toBeLessThan(nginxRead() * 1000);
  });
});

/** integration's nginx machines door: how long it waits between two reads of an answer, in seconds. */
function nginxRead(): number {
  const conf = read("deploy/integration/chart/templates/_helpers.tpl");
  const machines = conf.slice(conf.indexOf('define "afk-integration.machinesConf"'));
  const main = /proxy_read_timeout (\d+)s;/.exec(machines.slice(machines.indexOf("  location / {")));
  expect(main).not.toBeNull();
  return Number(main![1]);
}

/** The hub's machines door's rule for a lease's streamed answers, raw from the template: its paths and its cut, in seconds. */
function streamedRule(): { paths: RegExp[]; seconds: number } {
  const door = read("deploy/hub/chart/templates/door.yaml");
  const at = door.indexOf("- name: streamed");
  expect(at).toBeGreaterThan(0);
  const rule = door.slice(at, door.indexOf("backendRefs:", at));
  const paths = [...rule.matchAll(/type: RegularExpression, value: "([^"]+)"/g)].map((m) => new RegExp(`^${m[1]}$`));
  const cut = /timeouts: \{ request: (\d+)m \}/.exec(rule);
  expect(cut).not.toBeNull();
  return { paths, seconds: Number(cut![1]) * 60 };
}

/** A lease's streamed answers at every hop between a cell pod and the hub (AFK-8181). */
describe("a lease's streamed answer, a job's file or a stopped recording's clip", () => {
  const STREAMED_PATHS = ["/api/macs/jobs/build-1/files/app", "/api/macs/jobs/lease-1/files/testing-interop", "/api/macs/jobs/lease-1/recordings/r-1/stop"];

  it("takes the door's rule of its own, and no other path does", () => {
    const { paths } = streamedRule();
    for (const p of STREAMED_PATHS) expect(paths.some((re) => re.test(p)), p).toBe(true);
    for (const p of ["/api/macs/jobs/lease-1/recordings", "/api/macs/jobs/lease-1/files", "/api/macs/jobs/lease-1/appium/session", "/api/macs/jobs/lease-1/recordings/r-1/stop/x"]) {
      expect(paths.some((re) => re.test(p)), p).toBe(false);
    }
  });

  it("idles out at afk before every hop does, and the door holds it no shorter than the cell forwarder idles", () => {
    const { seconds } = streamedRule();
    const agent = read("cell-agent/agent.mts");
    const forwarder = /timeout: kind === "runner" \? (\d+)_000 :/.exec(agent);
    expect(forwarder).not.toBeNull();
    const forwarderIdle = Number(forwarder![1]);
    // Longer than the catch-all's minute, and bounded as /git/ is.
    expect(seconds).toBeGreaterThan(60);
    expect(seconds).toBeLessThanOrEqual(600);
    expect(forwarderIdle).toBeLessThanOrEqual(seconds);
    // A Mac gone quiet ends the answer in afk's words, under integration's nginx, the forwarder and the door.
    for (const hop of [nginxRead(), forwarderIdle, seconds]) expect(STREAM_IDLE_MS).toBeLessThan(hop * 1000);
    // Before the first byte: a file's wait for its Mac to dial back, and a stop's whole wait.
    expect(SEND_UP_MS).toBeLessThan(nginxRead() * 1000);
    expect(HTTP_HOLD_MS).toBeLessThan(nginxRead() * 1000);
  });
});

// Every route a session's script calls on a lease, with its Mac stubbed never to answer, answers by
// `HTTP_HOLD_MS` (AFK-8135, Verification standard 2.33): a route this table doesn't name fails here.
const { never } = vi.hoisted(() => ({ never: () => new Promise<never>(() => {}) }));
vi.mock("./http", async (actual) => ({ ...(await actual<typeof import("./http")>()), sessionOfRequest: async () => "s-1" }));
vi.mock("./session-jobs", async (actual) => ({
  ...(await actual<typeof import("./session-jobs")>()),
  installBuild: never,
  reachFromLease: never,
  sessionJob: async (_s: string, id: string) => ({ id, kind: "simulator", state: "leased", macId: "mac-1", sessionId: "s-1" }),
}));
vi.mock("./sim-ops", async (actual) => ({ ...(await actual<typeof import("./sim-ops")>()), onSimulator: never, simScreenshot: never }));
vi.mock("./tills", async (actual) => ({ ...(await actual<typeof import("./tills")>()), onTill: never, tillStill: never }));
vi.mock("./printers", async (actual) => ({ ...(await actual<typeof import("./printers")>()), printOn: never }));
vi.mock("./recordings", async (actual) => ({ ...(await actual<typeof import("./recordings")>()), startRecording: never }));
vi.mock("./coordinator", async (actual) => ({ ...(await actual<typeof import("./coordinator")>()), askMac: never }));
const { appiumAt } = vi.hoisted(() => ({ appiumAt: { socket: "" } }));
vi.mock("../simulators", async (actual) => ({ ...(await actual<typeof import("../simulators")>()), appiumSocketFor: async () => appiumAt.socket }));
vi.mock("../store/bound/macs", async (actual) => ({ ...(await actual<typeof import("../store/bound/macs")>()), macJobsOfSession: async () => [] }));

const ON_A_LEASE = "/api/macs/jobs/[id]/";
type Call = { method: "GET" | "POST"; body?: Record<string, unknown> };
const HELD: Record<string, Call> = {
  "install": { method: "POST", body: { build: "build-1" } },
  "print": { method: "POST", body: { text: "hello" } },
  "reach": { method: "POST", body: { port: 5180 } },
  "recordings": { method: "POST" },
  "screenshot": { method: "GET" },
  "sim": { method: "POST", body: { op: "boot" } },
  "till": { method: "POST", body: { op: "launch", bundleId: "com.example.app" } },
};
/**
 * Answered by a bound of their own, with the Mac stubbed never to send (AFK-8181): a job's file and a
 * stopped recording's clip, which the door holds 10 minutes once they stream, and a WebDriver command.
 */
type Handlers = Record<string, (req: Request, ctx: { params: Promise<Record<string, unknown>> }) => Promise<Response>>;
const BOUNDED: Record<string, Call & { route: () => Promise<unknown>; params: Record<string, string | string[]>; by: number; status: number }> = {
  "appium/[[...path]]": {
    method: "POST",
    body: { capabilities: {} },
    route: () => import("../../app/api/macs/jobs/[id]/appium/[[...path]]/route"),
    params: { path: ["session"] },
    by: APPIUM_HOLD_MS,
    status: 500,
  },
  "files/[what]": { method: "GET", route: () => import("../../app/api/macs/jobs/[id]/files/[what]/route"), params: { what: "testing-interop" }, by: SEND_UP_MS, status: 409 },
  "recordings/[recording]/stop": {
    method: "POST",
    route: () => import("../../app/api/macs/jobs/[id]/recordings/[recording]/stop/route"),
    params: { recording: "r-1" },
    by: HTTP_HOLD_MS,
    status: 503,
  },
};

describe("a route a script calls on a lease (AFK-8135)", () => {
  // A lease's Appium that takes every command and answers none, listening before the clock is faked.
  let appium: ReturnType<typeof createServer>;
  let dir = "";
  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-hold-"));
    appiumAt.socket = path.join(dir, "appium.sock");
    appium = createServer(() => {});
    await new Promise<void>((r) => appium.listen(appiumAt.socket, r));
  });
  afterAll(() => {
    appium.closeAllConnections();
    appium.close();
    rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("is held, or bounded on its own", () => {
    const routes = Object.keys(API_ROUTES).filter((r) => r.startsWith(ON_A_LEASE)).map((r) => r.slice(ON_A_LEASE.length));
    expect(routes.sort()).toEqual([...Object.keys(HELD), ...Object.keys(BOUNDED)].sort());
  });

  it.each(Object.entries(BOUNDED))("%s answers by its bound in afk's words, however long its Mac takes (AFK-8181)", async (route, call) => {
    const mod = (await call.route()) as Handlers;
    const req = new Request(`http://afk/api/macs/jobs/lease-1/${route}`, {
      method: call.method,
      headers: call.body ? { "content-type": "application/json" } : {},
      body: call.body ? JSON.stringify(call.body) : undefined,
    });
    let answered: Response | undefined;
    void mod[call.method](req, { params: Promise.resolve({ id: "lease-1", ...call.params }) }).then((r) => (answered = r));
    await vi.advanceTimersByTimeAsync(call.by - 1);
    expect(answered, `${route} answered before its bound`).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(answered, `${call.method} ${route} answered by ${call.by} ms`).toBeDefined();
    expect(answered!.status).toBe(call.status);
    const said = await answered!.json();
    expect(JSON.stringify(said)).not.toMatch(/upstream request timeout/);
    if (call.status === 503) expect(answered!.headers.get("retry-after")).toBe("3");
  });

  it.each(Object.entries(HELD))("%s answers by HTTP_HOLD_MS, however long its Mac takes", async (route, call) => {
    const mod = (await import(`../../app/api/macs/jobs/[id]/${route}/route.ts`)) as Record<string, (req: Request, ctx: { params: Promise<{ id: string }> }) => Promise<Response>>;
    for (const prefer of [undefined, "respond-async"]) {
      const req = new Request(`http://afk/api/macs/jobs/lease-1/${route}`, {
        method: call.method,
        headers: { ...(call.body ? { "content-type": "application/json" } : {}), ...(prefer ? { prefer } : {}) },
        body: call.body ? JSON.stringify(call.body) : undefined,
      });
      let answered: Response | undefined;
      void mod[call.method](req, { params: Promise.resolve({ id: "lease-1" }) }).then((r) => (answered = r));
      await vi.advanceTimersByTimeAsync(HTTP_HOLD_MS);
      expect(answered, `${call.method} ${route} answered by ${HTTP_HOLD_MS} ms`).toBeDefined();
      expect(answered!.status).toBe(prefer ? 202 : 409);
      const said = await answered!.json();
      expect(said.state).toBe("running");
      expect(said.act).toMatch(/^act-/);
    }
  });
});
