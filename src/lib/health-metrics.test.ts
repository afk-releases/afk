// afk's health metrics (AFK-2223): what each replica sends, and the leader for
// the whole installation, as OTLP metrics whose every attribute is on the
// list; counts as running totals across sends; a collector that is down
// changing nothing but what Settings says; and the hold on a hub.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The replica's name and the local cell's are the host's, and a session pod's
// host name carries an id the attribute list refuses (AFK-4555): a neutral one.
vi.mock("node:os", async (actual) => ({ ...(await actual<typeof import("node:os")>()), hostname: () => "afk-test" }));
import { listDecisions } from "./store/bound/audit";
import { addCell, forgetCell, touchCell } from "./store/bound/cells";
import { createClient } from "./store/bound/clients";
import { recordGatewayRequests } from "./store/bound/gateway-log";
import { createLanding, updateLanding } from "./store/bound/landings";
import { createProduct } from "./store/bound/products";
import { addGroupMapping } from "./store/bound/roles";
import { createSession } from "./store/bound/sessions";
import { deleteSetting } from "./store/bound/settings";
import { recordSpend } from "./store/bound/spend";
import { createTodo } from "./store/bound/todo-writes";
import { BY_HUMAN } from "./domain/todos";
import { answerHeld, setMetricsSink, withdrawHeld } from "./held-settings";
import {
  LAG_MS,
  METRICS_SETTING,
  allowedPoints,
  metricsTick,
  metricsUrl,
  readMetricsCredential,
  readMetricsSink,
  replicaPoints,
  resetHealthMetrics,
  statusOf,
  type MetricsSink,
  type Point,
} from "./health-metrics";
import { POINT_ATTRIBUTES, RESOURCE_ATTRIBUTES } from "./metric-attributes";
import { makeRules } from "./redaction";
import { signInOnHub } from "./hub-sign-in";
import { currentQueueStatus } from "./ready-sweep";
import { tally } from "./route-timings";

// Built, not written, so the landing's secret scan sees no literal: a fake, never a key.
const SECRET = ["sk", "test", "metrics", "0123456789abcdef"].join("-");
const rules = makeRules([[SECRET, "a test secret"]]);
const SINK: MetricsSink = { endpoint: "http://127.0.0.1:4318", installation: "test-install", header: null };

interface Sent {
  url: string;
  headers: Record<string, string>;
  body: {
    resourceMetrics: {
      resource: { attributes: { key: string; value: { stringValue: string } }[] };
      scopeMetrics: { scope: { name: string }; metrics: Record<string, unknown>[] }[];
    }[];
  };
}

/** A collector that keeps what it is sent, answering each request with `status`; 0 refuses the connection. */
function collector(status: () => number = () => 200) {
  const got: Sent[] = [];
  const post = async (url: string, init: { headers: Record<string, string>; body: string }) => {
    const s = status();
    if (s === 0) throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:4318"), { code: "ECONNREFUSED" }) });
    got.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return { status: s, text: async () => (s === 200 ? "{}" : "unavailable") };
  };
  const metrics = (i = got.length - 1) => got[i].body.resourceMetrics[0].scopeMetrics[0].metrics;
  const named = (name: string, i?: number) => metrics(i).find((m) => m.name === name) as Record<string, { dataPoints: Record<string, unknown>[] }> | undefined;
  const points = (name: string, i?: number) => {
    const m = named(name, i);
    return m ? (m.gauge ?? m.sum ?? m.histogram).dataPoints : [];
  };
  const attrOf = (p: Record<string, unknown>, key: string) => (p.attributes as { key: string; value: { stringValue: string } }[]).find((a) => a.key === key)?.value.stringValue;
  return { got, post, metrics, named, points, attrOf };
}

beforeEach(() => {
  resetHealthMetrics();
  vi.stubEnv("POD_NAME", "");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await deleteSetting(METRICS_SETTING);
});

async function turnOn(sink: MetricsSink = SINK) {
  expect(await setMetricsSink(sink, undefined, null)).toEqual({ kind: "written", on: true });
}

describe("sending", () => {
  it("sends nothing while it is off", async () => {
    const c = collector();
    await metricsTick({ rules, queue: currentQueueStatus, post: c.post, leading: true });
    expect(c.got).toEqual([]);
  });

  it("posts OTLP metrics to /v1/metrics, naming the installation and replica, with only listed attributes", async () => {
    await turnOn();
    const c = collector();
    await metricsTick({ rules, queue: currentQueueStatus, post: c.post, leading: true });
    expect(c.got).toHaveLength(1);
    expect(c.got[0].url).toBe("http://127.0.0.1:4318/v1/metrics");
    const resource = Object.fromEntries(c.got[0].body.resourceMetrics[0].resource.attributes.map((a) => [a.key, a.value.stringValue]));
    expect(resource).toMatchObject({ "service.name": "afk", "afk.installation": "test-install" });
    expect(resource["service.instance.id"]).toBeTruthy();
    expect(c.got[0].body.resourceMetrics[0].scopeMetrics[0].scope.name).toBe("afk.health");
    const names = c.metrics().map((m) => m.name);
    for (const name of ["afk.server.leader", "afk.postgres.up", "afk.dos.waiting", "afk.sessions.live", "afk.kill_switch.engaged", "afk.spend.hour", "afk.spend.ceiling.used_max", "afk.spend.ceiling.at_cap"]) {
      expect(names).toContain(name);
    }
    expect(c.points("afk.server.leader")[0].asDouble).toBe(1);
    expect(c.points("afk.postgres.up")[0].asDouble).toBe(1);
    expect(c.points("afk.kill_switch.engaged")[0].asDouble).toBe(0);
    for (const k of Object.keys(resource)) expect(RESOURCE_ATTRIBUTES as readonly string[]).toContain(k);
    for (const m of c.metrics()) {
      for (const p of c.points(m.name as string)) {
        for (const a of p.attributes as { key: string }[]) expect(POINT_ATTRIBUTES as readonly string[]).toContain(a.key);
      }
    }
    expect(statusOf()).toMatchObject({ sends: 1, lastError: null, failingSince: null });
  });

  it("counts a landing and spend as running totals, by outcome and job, with one start time across sends", async () => {
    await turnOn();
    const c = collector();
    const t0 = Date.now();
    await metricsTick({ rules, queue: currentQueueStatus, post: c.post, leading: true, now: () => t0 });
    const product = await createProduct(`metrics-${Math.random().toString(36).slice(2)}`);
    const todo = await createTodo(product.id, "Land it", BY_HUMAN);
    const session = await createSession("todo", todo.id, "Do", "do");
    const landing = await createLanding({ productId: product.id, repoName: "app", sessionId: session.id, ref: todo.ref ?? "X", branch: "b", headSha: "abc" });
    await updateLanding(landing.id, { state: "running" });
    await updateLanding(landing.id, { state: "failed" });
    await recordSpend({ source: "session", sessionId: session.id, productId: product.id, todoId: todo.id, costUsd: 1.5, inputTokens: 1000, outputTokens: 200 });
    // The store is read up to `LAG_MS` ago, so the next send past that counts them.
    const t1 = Date.now() + LAG_MS + 1_000;
    await metricsTick({ rules, queue: currentQueueStatus, post: c.post, leading: true, now: () => t1 });
    const failed = c.points("afk.landings").find((p) => c.attrOf(p, "afk.outcome") === "failed");
    expect(failed?.asDouble).toBe(1);
    expect(failed?.startTimeUnixNano).toBe(`${t0 - LAG_MS}000000`);
    expect(c.named("afk.landings")!.sum).toMatchObject({ aggregationTemporality: 2, isMonotonic: true });
    expect(c.points("afk.landing.duration").find((p) => c.attrOf(p, "afk.outcome") === "failed")?.count).toBe("1");
    const spent = c.points("afk.spend").find((p) => c.attrOf(p, "afk.job") === "do");
    expect(spent?.asDouble).toBeCloseTo(1.5);
    expect(c.points("afk.tokens").find((p) => c.attrOf(p, "afk.job") === "do" && c.attrOf(p, "afk.token.type") === "input")?.asDouble).toBe(1000);
    // A send read again reads nothing twice: the totals stand.
    const t2 = t1 + 60_000;
    await metricsTick({ rules, queue: currentQueueStatus, post: c.post, leading: true, now: () => t2 });
    expect(c.points("afk.landings").find((p) => c.attrOf(p, "afk.outcome") === "failed")?.asDouble).toBe(1);
    expect(c.points("afk.spend").find((p) => c.attrOf(p, "afk.job") === "do")?.asDouble).toBeCloseTo(1.5);
  });

  it("says which cells are connected, by name, and counts the requests each cell's gateway refused", async () => {
    await turnOn();
    const c = collector();
    const up = await addCell(`cell-${Math.random().toString(36).slice(2)}`, `metrics-up-${Math.random().toString(36).slice(2, 8)}`);
    const down = await addCell(`cell-${Math.random().toString(36).slice(2)}`, `metrics-down-${Math.random().toString(36).slice(2, 8)}`);
    try {
      await touchCell(up.id, new Date(0).toISOString());
      const t0 = Date.now();
      await metricsTick({ rules, queue: currentQueueStatus, post: c.post, leading: true, now: () => t0 });
      const connected = Object.fromEntries(c.points("afk.cell.connected").map((p) => [c.attrOf(p, "afk.cell"), p.asDouble]));
      expect(connected[up.name]).toBe(1);
      expect(connected[down.name]).toBe(0);
      const at = new Date(t0 + 1_000).toISOString();
      const row = (verdict: "refused" | "no-token" | "allowed" | "failed") => ({ ref: `r-${Math.random()}`, cellId: up.id, pod: "p", at, layer: "proxy", sessionId: null, clientId: null, productId: null, job: "do", host: "example.com", method: "CONNECT", path: null, status: 403, verdict, details: null, bytesIn: 0, bytesOut: 0, ms: 1 });
      await recordGatewayRequests([row("refused"), row("no-token"), row("allowed"), row("failed")]);
      // The gateway's rows are counted once the window past them has been read.
      await metricsTick({ rules, queue: currentQueueStatus, post: c.post, leading: true, now: () => t0 + LAG_MS + 5_000 });
      const refused = c.points("afk.gateway.refused").find((p) => c.attrOf(p, "afk.cell") === up.name);
      expect(refused?.asDouble).toBe(2);
    } finally {
      await forgetCell(up.id);
      await forgetCell(down.id);
    }
  });

  it("says which cells aren't starting sessions, and how many starts failed in each (AFK-4410)", async () => {
    await turnOn();
    const c = collector();
    const cell = await addCell(`cell-${Math.random().toString(36).slice(2)}`, `metrics-starts-${Math.random().toString(36).slice(2, 8)}`);
    const watch = await import("./cells/start-watch");
    try {
      const t0 = Date.now();
      watch.resetStartWatchForTests(t0 - 60_000);
      watch.startFailed(cell.id, cell.name, "s1", "hello", null, t0 - 2_000);
      watch.startFailed(cell.id, cell.name, "s2", "hello", null, t0 - 1_000);
      // A session ending after its hello and before its first turn counts too (AFK-4627).
      watch.startFailed(cell.id, cell.name, "s3", "ended", null, t0 - 500);
      watch.watchCellStarts([{ id: cell.id, name: cell.name, pause: null }], t0);
      await metricsTick({ rules, queue: currentQueueStatus, post: c.post, leading: true, now: () => t0 });
      const of = (name: string) => c.points(name).find((p) => c.attrOf(p, "afk.cell") === cell.name)?.asDouble;
      expect(of("afk.cell.starts_failing")).toBe(1);
      expect(of("afk.cell.start_failures")).toBe(3);
    } finally {
      watch.resetStartWatchForTests();
      await forgetCell(cell.id);
    }
  });

  it("says whether OpenBao answers, where afk is on one, from its watch's last reading", async () => {
    await turnOn();
    const c = collector();
    const g = globalThis as { __afkOpenBaoWatch?: unknown };
    const was = g.__afkOpenBaoWatch;
    try {
      g.__afkOpenBaoWatch = null;
      await metricsTick({ rules, queue: currentQueueStatus, post: c.post, leading: true });
      expect(c.named("afk.openbao.up")).toBeUndefined();
      const at = new Date().toISOString();
      g.__afkOpenBaoWatch = { state: "sealed", at, since: at, alerting: false };
      await metricsTick({ rules, queue: currentQueueStatus, post: c.post, leading: true });
      expect(c.points("afk.openbao.up")[0].asDouble).toBe(0);
      g.__afkOpenBaoWatch = { state: "ok", at, since: at, alerting: false };
      await metricsTick({ rules, queue: currentQueueStatus, post: c.post, leading: true });
      expect(c.points("afk.openbao.up")[0].asDouble).toBe(1);
    } finally {
      g.__afkOpenBaoWatch = was;
    }
  });

  it("from a standby, says only that it stands by, and its own routes", async () => {
    await turnOn();
    const c = collector();
    await metricsTick({ rules, queue: currentQueueStatus, post: c.post, leading: false });
    const names = new Set(c.metrics().map((m) => m.name));
    expect(c.points("afk.server.leader")[0].asDouble).toBe(0);
    expect([...names].every((n) => n === "afk.server.leader" || String(n).startsWith("afk.http."))).toBe(true);
  });

  it("changes nothing but its status while the collector is down, and clears it once a send goes", async () => {
    await turnOn();
    let up = 0;
    const c = collector(() => up);
    await expect(metricsTick({ rules, queue: currentQueueStatus, post: c.post, leading: true })).resolves.toBeUndefined();
    expect(statusOf().failingSince).not.toBeNull();
    expect(statusOf().lastError).toBe("the collector did not answer: ECONNREFUSED");
    up = 503;
    await metricsTick({ rules, queue: currentQueueStatus, post: c.post, leading: true });
    expect(statusOf().lastError).toMatch(/answered 503/);
    up = 200;
    await metricsTick({ rules, queue: currentQueueStatus, post: c.post, leading: true });
    expect(statusOf()).toMatchObject({ lastError: null, failingSince: null, sends: 1 });
  });

  it("sends the credential in its header", async () => {
    const sink = { ...SINK, header: "Authorization" };
    expect(await setMetricsSink(sink, "Bearer metrics-token", null)).toEqual({ kind: "written", on: true });
    expect(await readMetricsCredential()).toBe("Bearer metrics-token");
    const c = collector();
    await metricsTick({ rules, queue: currentQueueStatus, post: c.post, leading: true });
    expect(c.got[0].headers.Authorization).toBe("Bearer metrics-token");
  });

  it("drops and counts a point whose attribute is off the list or carries a secret", () => {
    const ok: Point = { kind: "gauge", name: "afk.clock.failing", unit: "1", description: "", attrs: { "afk.clock": "ready sweep" }, value: 0 };
    const off: Point = { ...ok, attrs: { "afk.product.id": "x" } };
    const secret: Point = { ...ok, attrs: { "afk.clock": `ready ${SECRET}` } };
    const kept = allowedPoints([ok, off, secret], rules);
    expect(kept.points).toEqual([ok]);
    expect(kept.refused).toBe(2);
    expect(kept.lastRefusal).toBe("afk.clock.failing: afk.clock carries a secret");
  });

  it("sends each route's requests, latency and slow split since the process started", async () => {
    const at = Date.now();
    const route = `/api/metrics-test-${Math.random().toString(36).slice(2)}`;
    const r = { method: "GET", route, timed: true, note: null, at, warm: false };
    tally({ ...r, status: 200, ms: 40 });
    tally({ ...r, status: 500, ms: 900, split: { wait: 600, turn: 100, query: 150, other: 50 } });
    const points = (await replicaPoints(true)).filter((p) => p.attrs["http.route"] === route);
    const req = points.filter((p) => p.name === "afk.http.server.requests");
    expect(req.map((p) => [p.attrs["afk.outcome"], p.kind === "sum" ? p.value : null])).toEqual([["ok", 1], ["error", 1]]);
    const hist = points.find((p) => p.name === "afk.http.server.duration");
    expect(hist).toMatchObject({ kind: "histogram", count: 2, sum: 940 });
    expect(points.filter((p) => p.name === "afk.http.server.slow.time").map((p) => p.attrs["afk.wait"])).toEqual(["wait", "turn", "query", "other"]);
  });

  it("keeps its status on globalThis, so the clock's bundle and the route's read one", async () => {
    const a = await import("./health-metrics");
    a.statusOf().sends = 41;
    vi.resetModules();
    const b = await import("./health-metrics");
    expect(b.statusOf().sends).toBe(41);
    b.resetHealthMetrics();
    expect(a.statusOf().sends).toBe(0);
  });
});

describe("the endpoint", () => {
  it("posts under /v1/metrics, and refuses what the SIEM export refuses", async () => {
    expect(metricsUrl("https://otel.example.com:4318")).toBe("https://otel.example.com:4318/v1/metrics");
    expect(metricsUrl("https://otel.example.com/v1/metrics")).toBe("https://otel.example.com/v1/metrics");
    expect(await setMetricsSink({ ...SINK, endpoint: "http://otel.example.com:4318" }, undefined, null)).toMatchObject({ kind: "error", status: 400 });
    expect(await setMetricsSink({ ...SINK, endpoint: "https://u:p@otel.example.com" }, undefined, null)).toMatchObject({ kind: "error", status: 400 });
  });
});

describe("changing it", () => {
  it("on a Mac, turns it on and off at once, each an Audit decision", async () => {
    await turnOn();
    expect(await readMetricsSink()).toEqual(SINK);
    expect(await setMetricsSink(null, undefined, null)).toEqual({ kind: "written", on: false });
    expect(await readMetricsSink()).toBeNull();
    const what = (await listDecisions({})).map((d) => d.what);
    expect(what.slice(0, 2)).toEqual(["Stopped afk's health metrics", `Sent afk's health metrics to the collector at ${SINK.endpoint}`]);
  });

  it("on a hub, holds turning it on for another Guardrail approver, its credential kept aside until then", async () => {
    const iss = `https://idp-${Math.random()}.example`;
    vi.stubEnv("AFK_HUB", "1");
    vi.stubEnv("AFK_OIDC_ISSUER", iss);
    vi.stubEnv("AFK_HUB_ADMINS", JSON.stringify([{ subject: "avery" }]));
    const guard = `afk-guard-${Math.random().toString(36).slice(2)}`;
    await addGroupMapping({ value: guard, scope: { kind: "all" }, role: "guardrail", by: null });
    const sign = (subject: string, name: string) => signInOnHub({ issuer: iss, subject, name, email: null, groups: [guard], signedInAt: new Date().toISOString() });
    const avery = await sign("avery", "Avery Quinn");
    const jo = await sign("jo", "Jo Bell");
    const sink = { ...SINK, header: "Authorization" };
    const asked = await setMetricsSink(sink, "Bearer held-token", avery);
    expect(asked.kind).toBe("held");
    expect(await readMetricsSink()).toBeNull();
    const held = asked.kind === "held" ? asked.held : null!;
    expect(held.value).not.toContain("held-token");
    expect(await readMetricsCredential(`pending-${held.id}`)).toBe("Bearer held-token");
    // A second ask waits behind the first.
    expect(await setMetricsSink(sink, undefined, avery)).toMatchObject({ kind: "error", status: 409 });
    // The asker can't approve their own.
    expect((await answerHeld(held.id, avery, true, null)).kind).toBe("refused");
    expect(await answerHeld(held.id, jo, true, null)).toMatchObject({ kind: "settled", held: { outcome: "approved" } });
    expect(await readMetricsSink()).toEqual(sink);
    expect(await readMetricsCredential()).toBe("Bearer held-token");
    expect(await readMetricsCredential(`pending-${held.id}`)).toBeNull();
    // Its installation's name alone is written at once.
    expect(await setMetricsSink({ ...sink, installation: "renamed" }, undefined, avery)).toEqual({ kind: "written", on: true });
    // Turning it off is held too, and a withdrawn ask changes nothing.
    const off = await setMetricsSink(null, undefined, avery);
    expect(off.kind).toBe("held");
    expect(await withdrawHeld(off.kind === "held" ? off.held.id : "", avery)).toMatchObject({ kind: "settled" });
    expect(await readMetricsSink()).not.toBeNull();
  });
});
