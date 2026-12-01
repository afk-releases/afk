import { hostname } from "node:os";
import type { QueueStatus } from "./domain/chrome-status";
import { POINT_ATTRIBUTES, RESOURCE_ATTRIBUTES, attributesRefusal } from "./metric-attributes";
import type { Rules } from "./redaction";
import { deleteCredential, endpointRefusal, headerRefusal, readCredential, writeCredential } from "./siem-export";

/**
 * afk's health metrics (AFK-2223): OpenTelemetry metrics, over OTLP/HTTP
 * with a JSON body, to the one collector an installation names. The SIEM
 * export (AFK-1061) sends the record out for security; this is the
 * operational half, so whoever is on call for the installation watches afk
 * in the monitoring they watch everything else in. The collector forwards to
 * Prometheus, CloudWatch, Azure Monitor or anything else, so afk ties itself
 * to none.
 *
 * - **Off by default,** and set at All clients by an Admin (`metrics_export`
 *   in settings). Its credential, a header sent with each request, is kept in
 *   afk's own OpenBao folder `metrics/`, never in settings. On a hub, turning
 *   it on or off or moving it to another endpoint waits for a Guardrail
 *   approver (`held-settings.ts`).
 * - **No content.** Every attribute is held to `metric-attributes.ts`'s list
 *   as it is sent, and a point that breaks it is dropped and counted. That is
 *   what makes one endpoint for the whole installation safe.
 * - **Once a minute, on a clock of its own,** started before a hub's lease,
 *   so every replica sends. Each sends whether it leads and its own routes;
 *   the figures for the whole installation come from the leader alone, so two
 *   replicas never double them.
 * - **Counts are running totals with a start time** (cumulative temporality),
 *   and state is a gauge. A route's totals start with its process. The
 *   leader's start when it takes the lead, and what lives in the store
 *   (landings, deliveries, the gateway's refusals, the spend ledger) it reads
 *   each minute over a window that ends `LAG_MS` ago, so a row written late
 *   is still counted once. A new leader or a restarted replica starts a new
 *   series, which a backend reads as a counter reset. A send the collector
 *   misses loses resolution, never counts, since the next carries the total.
 * - **Nothing waits on it.** Nothing is queued, a request gives up after
 *   `REQUEST_MS`, and a collector that is down or slow changes nothing but
 *   what Settings says of the last send.
 */

/** What the setting holds. */
export interface MetricsSink {
  /** The collector's OTLP/HTTP endpoint: its base URL, or its `/v1/metrics`. */
  endpoint: string;
  /** What `afk.installation` says on every metric: this installation's name. */
  installation: string;
  /** The header the credential is sent in, or null for none. */
  header: string | null;
}

/** How the sender is doing, since this server started. */
export interface MetricsStatus {
  sends: number;
  lastSentAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  failingSince: string | null;
  /** Points dropped because an attribute broke the list, and the last reason. */
  refused: number;
  lastRefusal: string | null;
}

export const METRICS_SETTING = "metrics_export";
/** The name its credential is kept under in `metrics/`, and a held change's. */
export const CREDENTIAL = "collector";
export const pendingCredential = (heldId: string) => `pending-${heldId}`;

/** How often it sends. */
export const EVERY_MS = 60_000;
/** How long a request may take. */
const REQUEST_MS = 10_000;
/** How far behind now the store's counts are read, so a row written late still falls in a window read after it. */
export const LAG_MS = 90_000;
/** A landing's duration buckets, in seconds. */
export const LANDING_BOUNDS_S = [30, 60, 120, 300, 600, 1200, 1800, 3600] as const;

async function db() {
  return { ...(await import("./store/bound/cells")), ...(await import("./store/bound/health-counts")), ...(await import("./store/bound/settings")), ...(await import("./store/bound/siem")), ...(await import("./store/bound/spend")), ...(await import("./store/bound/spend-ceilings")) };
}

/* ---------------------------------------------------------------- config */

export function metricsSinkOf(value: string | null): MetricsSink | null {
  if (!value) return null;
  try {
    const v = JSON.parse(value) as Partial<MetricsSink>;
    if (typeof v.endpoint !== "string" || !v.endpoint) return null;
    return { endpoint: v.endpoint, installation: typeof v.installation === "string" ? v.installation : "", header: typeof v.header === "string" && v.header ? v.header : null };
  } catch {
    return null;
  }
}

export async function readMetricsSink(): Promise<MetricsSink | null> {
  return metricsSinkOf(await (await db()).getSetting(METRICS_SETTING));
}

/** Why a sink can't be set, or null: the SIEM export's endpoint and header checks. */
export function metricsSinkRefusal(sink: MetricsSink): string | null {
  const refused = endpointRefusal(sink.endpoint) ?? headerRefusal(sink.header);
  if (refused) return refused;
  if (sink.installation.length > 100) return "an installation's name is at most 100 characters";
  return null;
}

/** Where the metrics are posted: the endpoint as given where it names `/v1/metrics`, otherwise that path under it. */
export function metricsUrl(endpoint: string): string {
  const url = new URL(endpoint);
  if (!/\/v1\/metrics\/?$/.test(url.pathname)) url.pathname = `${url.pathname.replace(/\/+$/, "")}/v1/metrics`;
  return url.toString();
}

export const readMetricsCredential = (name = CREDENTIAL) => readCredential(name, "metrics");
export const writeMetricsCredential = (name: string, value: string) => writeCredential(name, value, "metrics");
export const deleteMetricsCredential = (name = CREDENTIAL) => deleteCredential(name, "metrics");

/** Move a held change's credential to the sink once it is approved; drop it if not. */
export async function settlePendingMetricsCredential(heldId: string, approved: boolean): Promise<void> {
  const value = await readMetricsCredential(pendingCredential(heldId));
  if (value !== null && approved) await writeMetricsCredential(CREDENTIAL, value);
  await deleteMetricsCredential(pendingCredential(heldId));
}

/** Write the sink, or take it off and drop its credential. */
export async function writeMetricsSink(next: MetricsSink | null, credential: string | null | undefined): Promise<void> {
  const store = await db();
  if (!next) {
    await store.deleteSetting(METRICS_SETTING);
    await deleteMetricsCredential();
    statusOf().failingSince = null;
    return;
  }
  if (credential) await writeMetricsCredential(CREDENTIAL, credential);
  else if (credential === null || !next.header) await deleteMetricsCredential();
  await store.setSetting(METRICS_SETTING, JSON.stringify(next));
}

/* ---------------------------------------------------------------- state */

interface Totals {
  /** When this series began, in ms: where the store's first window starts, `LAG_MS` before the lead was taken. */
  since: number;
  /** Where the store's counts have been read to. */
  readTo: number;
  landings: Map<string, number>;
  landingDurations: Map<string, { count: number; sum: number; buckets: number[] }>;
  deliveries: Map<string, number>;
  refused: Map<string, number>;
  tokens: Map<string, number>;
  spend: Map<string, number>;
}

interface State {
  status: MetricsStatus;
  /** The leader's running totals; null while this replica doesn't lead. */
  totals: Totals | null;
}

/** On `globalThis`: the clock and the Settings route are bundled apart (Verification standard 2.15). */
const g = globalThis as typeof globalThis & { __afkHealthMetricsV1?: State };
const state = (): State =>
  (g.__afkHealthMetricsV1 ??= {
    status: { sends: 0, lastSentAt: null, lastError: null, lastErrorAt: null, failingSince: null, refused: 0, lastRefusal: null },
    totals: null,
  });

export const statusOf = (): MetricsStatus => state().status;

/** Forget everything kept: a test's fresh start. */
export function resetHealthMetrics(): void {
  delete g.__afkHealthMetricsV1;
}

/** The replica, as `service.instance.id` names it: its pod on a hub, the host on a Mac. */
export function replicaName(): string {
  return process.env.POD_NAME || hostname();
}

/** Whether this server leads: a Mac's one server always does. */
async function leads(): Promise<boolean> {
  const { leadership } = await import("./leader");
  return leadership()?.leading() ?? true;
}

/* ---------------------------------------------------------------- the points */

type Attrs = Record<string, string>;

export type Point =
  | { kind: "gauge"; name: string; unit: string; description: string; attrs: Attrs; value: number }
  | { kind: "sum"; name: string; unit: string; description: string; attrs: Attrs; value: number; since: number }
  | { kind: "histogram"; name: string; unit: string; description: string; attrs: Attrs; since: number; count: number; sum: number; bounds: readonly number[]; buckets: number[] };

const gauge = (name: string, unit: string, description: string, value: number, attrs: Attrs = {}): Point => ({ kind: "gauge", name, unit, description, attrs, value });
const sum = (name: string, unit: string, description: string, value: number, since: number, attrs: Attrs = {}): Point => ({ kind: "sum", name, unit, description, attrs, value, since });

const add = (m: Map<string, number>, k: string, n: number) => m.set(k, (m.get(k) ?? 0) + n);

/** What this replica reports of itself, leader or not: whether it leads, and its own routes since it started. */
export async function replicaPoints(leading: boolean): Promise<Point[]> {
  const { routeRunning, RUNNING_BOUNDS_MS } = await import("./route-timings");
  const started = Math.round(performance.timeOrigin);
  const out: Point[] = [gauge("afk.server.leader", "1", "1 where this replica leads, 0 where it stands by", leading ? 1 : 0)];
  for (const r of routeRunning()) {
    const at = { "http.route": r.route, "http.request.method": r.method };
    if (r.requests - r.errors > 0) out.push(sum("afk.http.server.requests", "{request}", "Requests answered, by route and outcome (error is a 5xx)", r.requests - r.errors, started, { ...at, "afk.outcome": "ok" }));
    if (r.errors > 0) out.push(sum("afk.http.server.requests", "{request}", "Requests answered, by route and outcome (error is a 5xx)", r.errors, started, { ...at, "afk.outcome": "error" }));
    if (r.timed > 0) {
      out.push({ kind: "histogram", name: "afk.http.server.duration", unit: "ms", description: "How long a person's request took, by route", attrs: at, since: started, count: r.timed, sum: r.sumMs, bounds: RUNNING_BOUNDS_MS, buckets: r.buckets });
    }
    const split: [string, number][] = [["wait", r.slowWait], ["turn", r.slowTurn], ["query", r.slowQuery], ["other", r.slowOther]];
    for (const [wait, ms] of split) {
      if (ms > 0) out.push(sum("afk.http.server.slow.time", "ms", "Where slow requests' time went: in flight behind a full pool (wait), a transaction's turn, its statements (query), the rest", ms, started, { ...at, "afk.wait": wait }));
    }
  }
  return out;
}

/** Read the store's counts up to `to` into the leader's running totals. */
async function readCounts(t: Totals, to: number): Promise<void> {
  if (to <= t.readTo) return;
  const store = await db();
  const from = new Date(t.readTo).toISOString();
  const until = new Date(to).toISOString();
  const [landings, deliveries, refused, spend] = await Promise.all([
    store.landingsEndedIn(from, until),
    store.deliveriesFinishedIn(from, until),
    store.gatewayRefusedIn(from, until),
    store.rollupSpend({ from, to: until, by: ["job", "kind"] }),
  ]);
  for (const l of landings) {
    add(t.landings, l.state, 1);
    if (l.seconds === null) continue;
    const d = t.landingDurations.get(l.state) ?? { count: 0, sum: 0, buckets: new Array<number>(LANDING_BOUNDS_S.length + 1).fill(0) };
    d.count++;
    d.sum += l.seconds;
    const i = LANDING_BOUNDS_S.findIndex((b) => l.seconds! <= b);
    d.buckets[i === -1 ? LANDING_BOUNDS_S.length : i]++;
    t.landingDurations.set(l.state, d);
  }
  for (const d of deliveries) add(t.deliveries, d.state, d.count);
  for (const r of refused) add(t.refused, r.cellId, r.count);
  for (const s of spend) {
    // The ledger names a standing role's job and a Verify's; anything else is a todo's session (a Do), an exploration's, or not a session's.
    const job = s.job ?? (s.kind === "todos" ? "do" : s.kind === "explorations" ? "explore" : "other");
    add(t.tokens, `${job}\u0000input`, s.inputTokens);
    add(t.tokens, `${job}\u0000output`, s.outputTokens);
    add(t.tokens, `${job}\u0000cache_read`, s.cacheReadTokens);
    add(t.tokens, `${job}\u0000cache_creation`, s.cacheCreationTokens);
    add(t.spend, job, s.costUsd);
  }
  t.readTo = to;
}

/** A promise's value, or `fallback` once `ms` have gone: a store that hangs reads as down rather than holding the send. */
async function within<T>(start: () => Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([start(), new Promise<T>((resolve) => (timer = setTimeout(() => resolve(fallback), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * What the leader reports for the whole installation. `readQueue` reads the ready
 * sweep's last survey, handed in by the clock (`health-metrics-clock.ts`),
 * since the ready sweep reaches this module back (AFK-6048).
 */
export async function installationPoints(now: number, readQueue: () => Promise<QueueStatus>): Promise<Point[]> {
  const s = state();
  // The series starts where its first window does, `LAG_MS` back, so nothing it counts is older than its start.
  const t = (s.totals ??= {
    since: now - LAG_MS,
    readTo: now - LAG_MS,
    landings: new Map(),
    landingDurations: new Map(),
    deliveries: new Map(),
    refused: new Map(),
    tokens: new Map(),
    spend: new Map(),
  });
  const store = await db();
  const out: Point[] = [];

  const up = await within(() => store.storeAnswers(), 5_000, false);
  out.push(gauge("afk.postgres.up", "1", "1 where the store answered a statement within 5 s", up ? 1 : 0));
  const { openBaoReading } = await import("./openbao-watch");
  const bao = openBaoReading();
  if (bao) out.push(gauge("afk.openbao.up", "1", "1 where OpenBao answered unsealed at its watch's last reading", bao.state === "ok" ? 1 : 0));
  if (!up) return out;

  await readCounts(t, now - LAG_MS);

  const queue = await readQueue();
  out.push(gauge("afk.dos.waiting", "{todo}", "Todos waiting for a slot", queue.queued));
  for (const c of queue.cells) {
    out.push(gauge("afk.sessions.live", "{session}", "What holds a cell's slots: off a hub every holder, on one its live Dos", c.live, { "afk.cell": c.name }));
    if (c.ceiling !== null) out.push(gauge("afk.sessions.ceiling", "{session}", "How many a cell runs at once", c.ceiling, { "afk.cell": c.name }));
  }

  const { clockStatus } = await import("./clock");
  for (const c of clockStatus()) {
    const last = Date.parse(c.lastRanAt ?? c.startedAt);
    out.push(gauge("afk.clock.since_last_run", "s", "Seconds since a clock's tick last ran, or since it started where it hasn't", Math.max(0, (now - last) / 1000), { "afk.clock": c.name }));
    out.push(gauge("afk.clock.failing", "1", "1 where a clock's last tick failed", c.lastError ? 1 : 0, { "afk.clock": c.name }));
  }

  const { cellState } = await import("./cells/coordinator");
  const cells = await store.listCells();
  const names = new Map(cells.map((c) => [c.id, c.name]));
  for (const c of cells) out.push(gauge("afk.cell.connected", "1", "1 where a cell has been heard from lately", cellState(c, now) === "connected" ? 1 : 0, { "afk.cell": c.name }));
  // The cell-start watch's reading (AFK-4410), on the leader that starts sessions.
  const { cellStartReading } = await import("./cells/start-watch");
  for (const c of cells) {
    const r = cellStartReading(c.id, now);
    out.push(gauge("afk.cell.starts_failing", "1", "1 while a cell's start alert is up in the Inbox", r.failing ? 1 : 0, { "afk.cell": c.name }));
    out.push(gauge("afk.cell.start_failures", "{start}", "Session starts that failed in a cell in the last 30 minutes", r.failures, { "afk.cell": c.name }));
  }
  for (const [cellId, n] of t.refused) out.push(sum("afk.gateway.refused", "{request}", "Requests a cell's gateway refused", n, t.since, { "afk.cell": names.get(cellId) ?? "unknown" }));

  const { sinksOn, SIEM_BEHIND_MS } = await import("./siem-export");
  const on = await sinksOn();
  if (on.size > 0) {
    const backlog = await store.siemBacklog();
    for (const kind of ["all", "client"] as const) {
      const sinks = [...on.keys()].filter((k) => (kind === "all" ? k === "all" : k.startsWith("client:")));
      if (!sinks.length) continue;
      const rows = backlog.filter((b) => b.sink !== null && sinks.includes(b.sink));
      const oldest = rows.flatMap((b) => (b.oldest ? [Date.parse(b.oldest)] : [])).sort((a, b) => a - b)[0];
      const behind = rows.filter((b) => b.oldest && now - Date.parse(b.oldest) > SIEM_BEHIND_MS).length;
      const at = { "afk.siem.sink": kind };
      out.push(gauge("afk.siem.waiting", "{record}", "Records waiting to go to a SIEM sink", rows.reduce((n, b) => n + b.count, 0), at));
      out.push(gauge("afk.siem.oldest_age", "s", "Seconds the oldest waiting record has waited", oldest === undefined ? 0 : Math.max(0, (now - oldest) / 1000), at));
      out.push(gauge("afk.siem.behind", "{sink}", "SIEM sinks whose oldest record has waited past 5 minutes", behind, at));
    }
  }

  const { killSwitchEngaged } = await import("./kill-switch");
  out.push(gauge("afk.kill_switch.engaged", "1", "1 while the kill switch is engaged", (await killSwitchEngaged()) ? 1 : 0));

  const hour = await store.spendTotal({ from: new Date(now - 3_600_000).toISOString(), to: new Date(now).toISOString() });
  out.push(gauge("afk.spend.hour", "USD", "Spend in the last hour, from the spend ledger", hour.costUsd));
  const ceilings = (await store.listSpendCeilings()).filter((c) => c.capUsd !== null && c.capUsd > 0);
  const shares = ceilings.map((c) => (c.readingUsd ?? 0) / c.capUsd!);
  out.push(gauge("afk.spend.ceiling.used_max", "1", "The highest share of its weekly spend ceiling any product has used", shares.length ? Math.max(...shares) : 0));
  out.push(gauge("afk.spend.ceiling.at_cap", "{product}", "Products at or past their weekly spend ceiling", shares.filter((x) => x >= 1).length));

  for (const [outcome, n] of t.landings) out.push(sum("afk.landings", "{landing}", "Landings that ended, by outcome", n, t.since, { "afk.outcome": outcome }));
  for (const [outcome, d] of t.landingDurations) {
    out.push({ kind: "histogram", name: "afk.landing.duration", unit: "s", description: "How long a landing ran, by outcome", attrs: { "afk.outcome": outcome }, since: t.since, count: d.count, sum: d.sum, bounds: LANDING_BOUNDS_S, buckets: d.buckets });
  }
  for (const [outcome, n] of t.deliveries) out.push(sum("afk.deliveries", "{delivery}", "Deliveries that finished, by outcome", n, t.since, { "afk.outcome": outcome }));
  for (const [key, n] of t.tokens) {
    const [job, type] = key.split("\u0000");
    if (n > 0) out.push(sum("afk.tokens", "{token}", "Tokens in the spend ledger, by job and kind", n, t.since, { "afk.job": job, "afk.token.type": type }));
  }
  for (const [job, usd] of t.spend) out.push(sum("afk.spend", "USD", "Spend in the ledger, by job", usd, t.since, { "afk.job": job }));
  return out;
}

/* ---------------------------------------------------------------- the request */

type AnyValue = { stringValue: string } | { intValue: string } | { doubleValue: number } | { boolValue: boolean };
const kv = (attrs: Record<string, string>) => Object.entries(attrs).map(([key, v]) => ({ key, value: { stringValue: v } as AnyValue }));
const nanos = (ms: number) => `${Math.round(ms)}000000`;

/**
 * The points that may go, and how many were refused: every resource and
 * point attribute is held to the list, and a point that breaks it is dropped.
 */
export function allowedPoints(points: Point[], rules: Rules): { points: Point[]; refused: number; lastRefusal: string | null } {
  let refused = 0;
  let lastRefusal: string | null = null;
  const kept = points.filter((p) => {
    const why = attributesRefusal(p.attrs, POINT_ATTRIBUTES, rules);
    if (!why) return true;
    refused++;
    lastRefusal = `${p.name}: ${why}`;
    return false;
  });
  return { points: kept, refused, lastRefusal };
}

/** One OTLP/JSON metrics export request: one resource, one scope, a metric per name. */
export function metricsRequest(resource: Record<string, string>, points: Point[], now: number, rules: Rules): string {
  const why = attributesRefusal(resource, RESOURCE_ATTRIBUTES, rules);
  if (why) throw new Error(`the resource can't be sent: ${why}`);
  const byName = new Map<string, Point[]>();
  for (const p of points) byName.set(p.name, [...(byName.get(p.name) ?? []), p]);
  const metrics = [...byName.values()].map((ps) => {
    const p = ps[0];
    const head = { name: p.name, unit: p.unit, description: p.description };
    if (p.kind === "gauge") {
      return { ...head, gauge: { dataPoints: ps.map((x) => ({ attributes: kv(x.attrs), timeUnixNano: nanos(now), asDouble: (x as { value: number }).value })) } };
    }
    if (p.kind === "sum") {
      return {
        ...head,
        sum: {
          aggregationTemporality: 2,
          isMonotonic: true,
          dataPoints: ps.map((x) => ({ attributes: kv(x.attrs), startTimeUnixNano: nanos((x as { since: number }).since), timeUnixNano: nanos(now), asDouble: (x as { value: number }).value })),
        },
      };
    }
    return {
      ...head,
      histogram: {
        aggregationTemporality: 2,
        dataPoints: ps.map((x) => {
          const h = x as Extract<Point, { kind: "histogram" }>;
          return {
            attributes: kv(h.attrs),
            startTimeUnixNano: nanos(h.since),
            timeUnixNano: nanos(now),
            count: String(h.count),
            sum: h.sum,
            bucketCounts: h.buckets.map(String),
            explicitBounds: [...h.bounds],
          };
        }),
      },
    };
  });
  return JSON.stringify({
    resourceMetrics: [{ resource: { attributes: kv(resource) }, scopeMetrics: [{ scope: { name: "afk.health", version: "1" }, metrics }] }],
  });
}

/* ---------------------------------------------------------------- sending */

type Post = (url: string, init: { method: "POST"; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ status: number; text(): Promise<string> }>;

export interface TickOptions {
  rules: Rules;
  post?: Post;
  now?: () => number;
  /** Whether this replica leads; read from the lease where not given. */
  leading?: boolean;
  /** The ready sweep's last survey, which the leader's figures read. */
  queue: () => Promise<QueueStatus>;
}

/** One send, where the sink is on: never throws, and records how it went. */
export async function metricsTick(opts: TickOptions): Promise<void> {
  const sink = await readMetricsSink();
  const s = state();
  const leading = opts.leading ?? (await leads());
  if (!leading) s.totals = null;
  if (!sink) {
    s.totals = null;
    return;
  }
  const now = (opts.now ?? Date.now)();
  const at = new Date(now).toISOString();
  const status = s.status;
  const fail = (why: string) => {
    status.lastError = why;
    status.lastErrorAt = at;
    status.failingSince ??= at;
  };
  let body: string;
  try {
    const { runningVersion } = await import("./route-timings");
    const all = [...(await replicaPoints(leading)), ...(leading ? await installationPoints(now, opts.queue) : [])];
    const allowed = allowedPoints(all, opts.rules);
    status.refused += allowed.refused;
    if (allowed.lastRefusal) status.lastRefusal = allowed.lastRefusal;
    const resource: Record<string, string> = { "service.name": "afk", "service.version": runningVersion(), "service.instance.id": replicaName() };
    if (sink.installation) resource["afk.installation"] = sink.installation;
    body = metricsRequest(resource, allowed.points, now, opts.rules);
  } catch (e) {
    fail(`afk could not read its figures: ${(e as Error).message}`);
    return;
  }
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (sink.header) {
    const credential = await readMetricsCredential().catch(() => null);
    if (credential) headers[sink.header] = credential;
  }
  const send = opts.post ?? (fetch as unknown as Post);
  let res: { status: number; text(): Promise<string> };
  try {
    res = await send(metricsUrl(sink.endpoint), { method: "POST", headers, body, signal: AbortSignal.timeout(REQUEST_MS) });
  } catch (e) {
    // fetch says only "fetch failed"; what failed is its cause's (ECONNREFUSED, a timeout).
    const cause = (e as { cause?: { code?: string; message?: string } }).cause;
    fail(`the collector did not answer: ${cause?.code ?? cause?.message ?? (e as Error).message}`);
    return;
  }
  const text = await res.text().catch(() => "");
  if (res.status < 200 || res.status >= 300) {
    fail(`the collector answered ${res.status}${text ? `: ${text.slice(0, 300)}` : ""}`);
    return;
  }
  status.sends++;
  status.lastSentAt = at;
  status.failingSince = null;
  status.lastError = null;
}

/** What Settings shows of it. */
export interface MetricsSinkView {
  on: boolean;
  endpoint: string | null;
  installation: string;
  header: string | null;
  hasCredential: boolean;
  status: MetricsStatus;
}

export async function metricsSinkView(): Promise<MetricsSinkView> {
  const sink = await readMetricsSink();
  return {
    on: !!sink,
    endpoint: sink?.endpoint ?? null,
    installation: sink?.installation ?? "",
    header: sink?.header ?? null,
    hasCredential: sink?.header ? (await readMetricsCredential().catch(() => null)) !== null : false,
    status: { ...statusOf() },
  };
}
