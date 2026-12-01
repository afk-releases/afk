import { objectOf, readFields, type Fields } from "@/lib/wire-read";

/**
 * The egress gateway's request log (AFK-1000), as the hub keeps it. Each cell
 * agent ships its gateway's access log here (`/api/cells/agent/gateway-log`):
 * one row per request, with who made it (session, client, product, job),
 * where to (host, method, path), how it ended (status, verdict) and its size.
 * The size is counted on the session's side (AFK-4151): `bytes_in` is what
 * the session sent, out through the gateway, and `bytes_out` is what came
 * back down to it. So data leaving is a large `bytes_in`, and a download a
 * large `bytes_out`; the SIEM export carries the columns under those names.
 * Never a body, a header or a credential: the gateway's log format holds none.
 *
 * Kept as AFK-870 settled: full rows for `GATEWAY_LOG_DAYS` (90 by default,
 * the setting `gateway_log_days`), and per session, host, verdict and day
 * counts for a year. The Security lead (AFK-992) and the allow-list's
 * suggestions (AFK-1006) read them, through `query_history` and the store.
 */

export type GatewayVerdict = GatewayRequest["verdict"];
export const GATEWAY_VERDICTS = ["allowed", "refused", "no-token", "failed"] as const satisfies readonly GatewayVerdict[];

/** One request, as stored. */
export interface GatewayRequestRow {
  /** The line's own ref, which the agent derives from it: a line shipped twice is kept once. */
  ref: string;
  cellId: string;
  pod: string;
  at: string;
  /** Which of the gateway's listeners saw it: `proxy` (the CONNECT or a plain request), `inspect`, `model`, `model-in`, or the Kiro telemetry listener's `telemetry-in` and `telemetry` (AFK-7065). */
  layer: string;
  sessionId: string | null;
  clientId: string | null;
  productId: string | null;
  job: string | null;
  host: string;
  method: string | null;
  path: string | null;
  status: number;
  verdict: GatewayVerdict;
  details: string | null;
  /** What the session sent, out through the gateway (`bytes_in`). */
  bytesIn: number;
  /** What came back down to the session (`bytes_out`). */
  bytesOut: number;
  ms: number | null;
  /** What the request spent, as the gateway's meter read it (AFK-5730): only on a model request it metered. */
  meter?: GatewayMeter | null;
}

/** How long full rows are kept, unless the setting says otherwise. */
export const GATEWAY_LOG_DAYS = 90;
/** How long the daily counts are kept. */
export const GATEWAY_COUNT_DAYS = 366;
export const GATEWAY_LOG_DAYS_SETTING = "gateway_log_days";

const str = (v: unknown, max: number): string | null => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
const int = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0);
/** A session, client or product that isn't an id (the gateway logs `-` for a request that never had one) is null. */
const id = (v: unknown) => {
  const s = str(v, 64);
  return s && /^[A-Za-z0-9_-]+$/.test(s) && s !== "-" ? s : null;
};

/** A line as an agent sent it, read through a table of every key it declares (AFK-2014). */
const LINE = {
  ref: (v) => {
    const s = str(v, 64);
    return s && /^[0-9a-f]{16,64}$/.test(s) ? s : null;
  },
  at: (v) => {
    const s = str(v, 40);
    return s && !Number.isNaN(Date.parse(s)) ? new Date(s).toISOString() : null;
  },
  layer: (v) => str(v, 20) ?? "",
  session: id,
  client: id,
  product: id,
  job: id,
  host: (v) => str(v, 300) ?? "",
  method: (v) => str(v, 20),
  path: (v) => str(v, 1000),
  status: int,
  verdict: (v) => GATEWAY_VERDICTS.find((x) => x === v) ?? null,
  details: (v) => str(v, 200),
  bytesIn: int,
  bytesOut: int,
  ms: (v) => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.floor(v)) : null),
  meter: (v) => readMeter(v),
} satisfies Fields<GatewayLogBatch["requests"][number]>;

/** A count as the meter sent it: a whole number from 0 to 10^10, else 0. */
const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? Math.min(1e10, Math.max(0, Math.floor(v))) : 0);

const METER = {
  account: id,
  model: (v) => str(v, 200),
  askedModels: (v) => (Array.isArray(v) ? v.slice(0, 8).flatMap((m) => str(m, 200) ?? []) : []),
  status: count,
  inputTokens: count,
  outputTokens: count,
  cacheReadTokens: count,
  cacheWriteTokens: count,
  cacheWrite5mTokens: count,
  cacheWrite1hTokens: count,
  webSearches: count,
  maxTokens: (v) => (v === null || v === undefined ? null : count(v)),
  fast: (v) => (typeof v === "boolean" ? v : null),
  complete: (v) => v === true,
  limits: (v) => readLimits(v),
} satisfies Fields<GatewayMeter>;

/** Latest a window's reset may be past now: a week, and a day's slack. */
const RESET_AHEAD_S = 8 * 86_400;

/**
 * The limit windows a line carries (AFK-6151), each checked: the five hours
 * or the week, once each, a utilisation from 0 to 10 (it runs past 1 when
 * usage passes a cap), a reset in Unix seconds no further ahead than a week.
 * Anything else is left out, and an agent from before them sends none.
 */
function readLimits(v: unknown): GatewayLimitWindow[] {
  if (!Array.isArray(v)) return [];
  const latest = Date.now() / 1000 + RESET_AHEAD_S;
  const seen = new Set<string>();
  return v.slice(0, 2).flatMap((w): GatewayLimitWindow[] => {
    const o = objectOf(w);
    if (!o || (o.window !== "five_hour" && o.window !== "seven_day") || seen.has(o.window)) return [];
    seen.add(o.window);
    const { utilization, resetsAt } = o;
    if (typeof utilization !== "number" || !Number.isFinite(utilization) || utilization < 0 || utilization > 10) return [];
    if (typeof resetsAt !== "number" || !Number.isInteger(resetsAt) || resetsAt <= 0 || resetsAt > latest) return [];
    return [{ window: o.window, utilization, resetsAt }];
  });
}

/** The meter's counts on a request, checked: null where there are none. */
function readMeter(v: unknown): GatewayMeter | null {
  if (!objectOf(v)) return null;
  return readFields(METER, v);
}

/** One request as an agent sent it, checked: null where it isn't one. */
export function readGatewayRequest(cellId: string, pod: string, raw: unknown): GatewayRequestRow | null {
  if (!objectOf(raw)) return null;
  const { ref, at, verdict, session, client, product, ...r } = readFields(LINE, raw);
  if (!ref || !at || !verdict) return null;
  return {
    ref,
    cellId,
    pod: (str(pod, 120) ?? "").replace(/[^A-Za-z0-9.-]/g, ""),
    at,
    layer: r.layer,
    sessionId: session,
    clientId: client,
    productId: product,
    job: r.job,
    host: r.host,
    method: r.method,
    path: r.path,
    status: r.status,
    verdict,
    details: r.details,
    bytesIn: r.bytesIn,
    bytesOut: r.bytesOut,
    ms: r.ms,
    meter: r.meter ?? null,
  };
}

/**
 * The limit readings a batch's metered requests carry (AFK-6151): each window
 * the gateway read off a 200's headers, on the account the request's token
 * named, at the line's own time. A request with no account gives none.
 */
export function limitReadingsOf(rows: GatewayRequestRow[]) {
  return rows.flatMap((r) => {
    const m = r.meter;
    if (!m?.account || m.status !== 200) return [];
    return (m.limits ?? []).map((w) => ({
      accountId: m.account as string,
      at: r.at,
      window: w.window,
      resetsAt: new Date(w.resetsAt * 1000).toISOString(),
      utilization: w.utilization,
    }));
  });
}

/** A row's day, as the counts are keyed. */
export function dayOf(at: string): string {
  return at.slice(0, 10);
}

/** The rows a batch adds to each day's counts, keyed by day, session, host and verdict. */
export function dayCountsOf(rows: GatewayRequestRow[]) {
  const out = new Map<string, { day: string; session_id: string; host: string; verdict: string; client_id: string | null; product_id: string | null; requests: number; bytes_in: number; bytes_out: number }>();
  for (const r of rows) {
    const key = [dayOf(r.at), r.sessionId ?? "", r.host, r.verdict].join("\u0000");
    const c = out.get(key) ?? { day: dayOf(r.at), session_id: r.sessionId ?? "", host: r.host, verdict: r.verdict, client_id: r.clientId, product_id: r.productId, requests: 0, bytes_in: 0, bytes_out: 0 };
    c.requests += 1;
    c.bytes_in += r.bytesIn;
    c.bytes_out += r.bytesOut;
    out.set(key, c);
  }
  return [...out.values()];
}

/** A stored row, as the store's statements write it. */
export function rowOf(r: GatewayRequestRow) {
  return {
    ref: r.ref,
    cell_id: r.cellId,
    pod: r.pod,
    at: r.at,
    layer: r.layer,
    session_id: r.sessionId,
    client_id: r.clientId,
    product_id: r.productId,
    job: r.job,
    host: r.host,
    method: r.method,
    path: r.path,
    status: r.status,
    verdict: r.verdict,
    details: r.details,
    bytes_in: r.bytesIn,
    bytes_out: r.bytesOut,
    ms: r.ms,
  };
}

/** A query's rows back: the store's column names to the row's. */
export function fromRow(r: Record<string, unknown>): GatewayRequestRow {
  return {
    ref: String(r.ref),
    cellId: String(r.cell_id),
    pod: String(r.pod),
    at: r.at instanceof Date ? r.at.toISOString() : String(r.at),
    layer: String(r.layer),
    sessionId: (r.session_id as string | null) ?? null,
    clientId: (r.client_id as string | null) ?? null,
    productId: (r.product_id as string | null) ?? null,
    job: (r.job as string | null) ?? null,
    host: String(r.host),
    method: (r.method as string | null) ?? null,
    path: (r.path as string | null) ?? null,
    status: Number(r.status),
    verdict: r.verdict as GatewayVerdict,
    details: (r.details as string | null) ?? null,
    bytesIn: Number(r.bytes_in),
    bytesOut: Number(r.bytes_out),
    ms: r.ms === null || r.ms === undefined ? null : Number(r.ms),
  };
}

export interface GatewayRequestQuery {
  sessionId?: string;
  productId?: string;
  clientId?: string;
  since?: string;
  /** Only requests before this time, or before this time and ref where both are given: the next page back (AFK-4151). */
  before?: string;
  beforeRef?: string;
  limit?: number;
}

/** One host's requests over a whole session, by direction (AFK-4151). */
export interface GatewayHostTotal {
  host: string;
  requests: number;
  /** Bytes the session sent to it (`bytes_in`). */
  bytesSent: number;
  /** Bytes it sent back down to the session (`bytes_out`). */
  bytesReceived: number;
  /** Requests whose verdict wasn't `allowed`. */
  refused: number;
  firstAt: string;
  lastAt: string;
}

/**
 * One request from a gateway's access log (AFK-1000), as the agent ships it
 * to the hub: who made it (session, client, product, job), where to, how it
 * ended and its size, with the line's own ref, which the agent derives from
 * it so a line shipped twice is kept once. Never a body, a header or a
 * credential: the gateway's log format holds none.
 */
export interface GatewayRequest {
  at: string;
  /** Which of the gateway's listeners saw it: `proxy`, `inspect`, `model`, `model-in`, `telemetry-in` or `telemetry` (AFK-7065). */
  layer: string;
  session: string | null;
  client: string | null;
  product: string | null;
  job: string | null;
  host: string;
  method: string | null;
  path: string | null;
  status: number;
  verdict: "allowed" | "refused" | "no-token" | "failed";
  details: string | null;
  /** What the session sent: Envoy's `%BYTES_RECEIVED%`, counted on the downstream side, the session's pod. A request's body, an upload, a prompt (AFK-4151). */
  bytesIn: number;
  /** What came back down to the session: Envoy's `%BYTES_SENT%`. A download, an answer. */
  bytesOut: number;
  ms: number | null;
  /** What a model response spent, as the gateway's meter read it (AFK-5730): only on a request the meter counts. */
  meter?: GatewayMeter;
}

/**
 * One model request's counts, read by the gateway from the response as it
 * streamed (AFK-5730), each the largest the response reported. `complete`
 * only once a stop reason came: a stream cut off before it reads false, and
 * is charged at the request's `maxTokens`.
 */
export interface GatewayMeter {
  /** The Claude account the request went out on, by the token's own word (AFK-2758). */
  account: string | null;
  /** The model the response named, or a Bedrock path's. */
  model: string | null;
  /**
   * Every model the request body named, the first 8 (AFK-7169): a request
   * cut before any answer is priced at the dearest of them, since where the
   * body puts its own model is the pod's choice. An agent from before it sends none.
   */
  askedModels?: string[];
  /** The response's HTTP status, 0 where none came. */
  status: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  /** Every cache write, however long it lives. */
  cacheWriteTokens: number;
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
  webSearches: number;
  maxTokens: number | null;
  /**
   * Whether the request could run in fast mode (AFK-7292): its
   * `anthropic-beta` header names a fast beta, or its body names `"speed"`.
   * Null where the gateway didn't read it, as an agent from before sends.
   */
  fast?: boolean | null;
  complete: boolean;
  /**
   * The account's windows as the response's own headers gave them
   * (AFK-6151): only on a 200 the limiter ran on. An agent from before them
   * sends none.
   */
  limits?: GatewayLimitWindow[];
}

/** A window off a model response's `anthropic-ratelimit-unified-5h-*` or `-7d-*` headers. */
export interface GatewayLimitWindow {
  window: "five_hour" | "seven_day";
  /** The fraction of the window used, as `rate_limit_event.unifiedWindows` has it. */
  utilization: number;
  /** When the window resets, in Unix seconds. */
  resetsAt: number;
}

/** A batch of one gateway pod's requests, each with its line's ref. */
export interface GatewayLogBatch {
  pod: string;
  requests: (GatewayRequest & { ref: string })[];
}
