import { holdMs, type ExchangeKind, type ReadableExchange } from "./http-exchanges.ts";
import { redactText, type Rules } from "./redaction.ts";

export type { ExchangeKind } from "./http-exchanges.ts";

/* ---------------------------------------------------------------------------
 * An http journey's recording (AFK-1865, P19 of AFK-1826's plan).
 *
 * afk's recording proxy (`plugin/afk/driving/http-rec.cjs`) ran inside the
 * slow run and left one JSON line per exchange. That file is the product's
 * container's, so it is read as untrusted, within a size, and only what
 * reads as an exchange is taken. Before anything is kept, credential headers
 * are dropped (Authorization, Cookie, Set-Cookie, Proxy-Authorization) and
 * every URL, header and body is run through afk's redaction rules, since
 * Viewers see these exchanges and test fixtures often carry tokens.
 *
 * It is kept as HAR 1.2, each entry carrying where it falls in the
 * recording: `_afkKind` (request, webhook or tunnel), `_afkStep` (the index
 * of the step it ran in, or null before the first) and `_afkOffsetMs`.
 * What it didn't keep it says (AFK-8984): a body cut at `BODY_MAX` carries a
 * `comment` naming how long it was, and a recording past `EXCHANGES_MAX`
 * exchanges a `comment` on the log naming how many more there were.
 * ------------------------------------------------------------------------- */

interface Message {
  headers: { name: string; value: string }[];
  body: string | null;
  bodySize: number;
  /** How many characters the body had, where afk kept only the first `BODY_MAX`. */
  cut?: number;
}

/** One exchange, as the proxy logged it, on the container's clock. */
export interface Exchange {
  kind: ExchangeKind;
  /** Its number, as the proxy counted them, which a terminal's stream marks where it started. */
  seq: number | null;
  started: number;
  ms: number;
  request: Message & { method: string; url: string; httpVersion: string };
  response: (Message & { status: number; statusText: string }) | null;
  error: string | null;
}

/** Headers never kept, whatever their value. */
const DROPPED = new Set(["authorization", "cookie", "set-cookie", "proxy-authorization"]);

/** The most exchanges one recording keeps: the HAR a Viewer's page loads whole, at up to `BODY_MAX` twice each. */
export const EXCHANGES_MAX = 500;
/** The most of one body a recording keeps, in characters. */
export const BODY_MAX = 64 * 1024;

const str = (x: unknown, max = 8192): string | null => (typeof x === "string" ? x.slice(0, max) : null);
const num = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) ? x : null);

function message(x: unknown): Message | null {
  if (typeof x !== "object" || x === null) return null;
  const m = x as Record<string, unknown>;
  const headers = Array.isArray(m.headers)
    ? m.headers.flatMap((h) => {
        const name = str((h as Record<string, unknown>)?.name, 256);
        const value = str((h as Record<string, unknown>)?.value);
        return name !== null && value !== null ? [{ name, value }] : [];
      })
    : [];
  const long = typeof m.body === "string" && m.body.length > BODY_MAX ? m.body.length : null;
  // A line that was cut already, as a cell hands it back, keeps its first length.
  const cut = long ?? num(m.cut);
  return { headers: headers.slice(0, 100), body: str(m.body, BODY_MAX), bodySize: num(m.bodySize) ?? 0, ...(cut !== null && cut > BODY_MAX ? { cut } : {}) };
}

/** The exchanges in the proxy's log, in the order they started; anything that doesn't read as one is skipped. */
export function readExchanges(text: string): Exchange[] {
  return exchangesOf(text).exchanges;
}

/** The first `EXCHANGES_MAX` exchanges in the proxy's log, and how many more it held (AFK-8984). */
export function exchangesOf(text: string): { exchanges: Exchange[]; cut: number } {
  const out: Exchange[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let x: Record<string, unknown>;
    try {
      x = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const started = num(x.started);
    const ms = num(x.ms) ?? 0;
    if (started === null) continue;
    if (x.kind === "tunnel") {
      const host = str(x.host, 512);
      if (!host) continue;
      out.push({
        kind: "tunnel",
        seq: num(x.seq),
        started,
        ms,
        request: { method: "CONNECT", url: host, httpVersion: "HTTP/1.1", headers: [], body: null, bodySize: num(x.sent) ?? 0 },
        response: { status: 200, statusText: "Tunnelled, not decrypted", headers: [], body: null, bodySize: num(x.received) ?? 0 },
        error: str(x.error, 1000),
      });
      continue;
    }
    if (x.kind !== "request" && x.kind !== "webhook") continue;
    const req = message(x.request);
    const r = x.request as Record<string, unknown> | null;
    const method = str(r?.method, 32);
    const url = str(r?.url, 4096);
    if (!req || !method || !url) continue;
    const res = x.response === null ? null : message(x.response);
    const rr = x.response as Record<string, unknown> | null;
    out.push({
      kind: x.kind,
      seq: num(x.seq),
      started,
      ms,
      request: { ...req, method, url, httpVersion: str(r?.httpVersion, 16) ?? "1.1" },
      response: res ? { ...res, status: num(rr?.status) ?? 0, statusText: str(rr?.statusText, 256) ?? "" } : null,
      error: str(x.error, 1000),
    });
  }
  const sorted = out.sort((a, b) => a.started - b.started);
  return { exchanges: sorted.slice(0, EXCHANGES_MAX), cut: Math.max(0, sorted.length - EXCHANGES_MAX) };
}

/**
 * An exchange as one line of the proxy's own log, which {@link readExchanges}
 * reads back: how a cell's pod hands back what it scrubbed (AFK-3699), so
 * the hub reads it by the same rules as the proxy's file.
 */
export function exchangeLine(e: Exchange): string {
  const msg = (m: Message) => ({ headers: m.headers, body: m.body, bodySize: m.bodySize, ...(m.cut ? { cut: m.cut } : {}) });
  if (e.kind === "tunnel") {
    return JSON.stringify({ kind: "tunnel", seq: e.seq, started: e.started, ms: e.ms, host: e.request.url, sent: e.request.bodySize, received: e.response?.bodySize ?? 0, ...(e.error !== null ? { error: e.error } : {}) });
  }
  return JSON.stringify({
    kind: e.kind,
    seq: e.seq,
    started: e.started,
    ms: e.ms,
    request: { method: e.request.method, url: e.request.url, httpVersion: e.request.httpVersion, ...msg(e.request) },
    response: e.response ? { status: e.response.status, statusText: e.response.statusText, ...msg(e.response) } : null,
    ...(e.error !== null ? { error: e.error } : {}),
  });
}

/** A cut body's note: what afk kept of it. */
export const bodyCutWords = (length: number) => `afk kept the first ${BODY_MAX.toLocaleString("en-GB")} of this body's ${length.toLocaleString("en-GB")} characters`;

/** A recording's note where it held more exchanges than afk kept. */
export const exchangesCutWords = (kept: number, cut: number) => `afk kept the first ${kept.toLocaleString("en-GB")} exchanges of this recording, and not the ${cut.toLocaleString("en-GB")} after them`;

/** An exchange with its credential headers dropped and everything left redacted. */
export function scrubbed(e: Exchange, rules: Rules): Exchange {
  const red = (s: string) => redactText(s, rules).text;
  const msg = <M extends Message>(m: M): M => ({
    ...m,
    headers: m.headers.filter((h) => !DROPPED.has(h.name.toLowerCase())).map((h) => ({ name: h.name, value: red(h.value) })),
    body: m.body === null ? null : red(m.body),
  });
  return {
    ...e,
    request: { ...msg(e.request), url: red(e.request.url) },
    response: e.response ? msg(e.response) : null,
    error: e.error === null ? null : red(e.error),
  };
}

/** An exchange placed in a recording: the step it ran in (null before the first) and where it falls. */
export interface Placed {
  exchange: Exchange;
  step: number | null;
  offsetMs: number;
}

/** The step a moment falls in, by each step's start on the same clock. */
export function stepAt(at: number, starts: readonly number[]): number | null {
  let step: number | null = null;
  starts.forEach((s, i) => {
    if (s <= at) step = i;
  });
  return step;
}

/** How long an http-only recording holds a step with no exchange afk could read. */
export const EMPTY_STEP_MS = 1500;

/** An exchange as `http-exchanges.ts` reads it, for its hold. */
const readable = (e: Exchange): ReadableExchange => ({ url: e.request.url, status: e.response?.status ?? 0, error: e.error, request: { headers: e.request.headers, body: e.request.body }, response: { headers: e.response?.headers ?? [], body: e.response?.body ?? null } });

/**
 * An http-only journey's recording, with no clip or terminal to place it on:
 * a walk through its exchanges, each held to be read, step by step. `starts`
 * are the steps' starts on the container's clock, as the exchanges' are.
 * HTTPS afk passed through unread holds for no time, at the offset the next
 * readable exchange takes, so a step with only that plays as an empty step
 * (AFK-13854). A readable exchange holds as `holdMs` says, from 1 s for a
 * notification to 8 s for one whose parts run long (AFK-13855).
 */
export function walkThrough(exchanges: readonly Exchange[], titles: readonly string[], starts: readonly number[]): { steps: { title: string; offsetMs: number }[]; placed: Placed[]; durationMs: number } {
  const byStep = new Map<number | null, Exchange[]>();
  for (const e of exchanges) {
    const s = stepAt(e.started, starts);
    byStep.set(s, [...(byStep.get(s) ?? []), e]);
  }
  const placed: Placed[] = [];
  let t = 0;
  const hold = (e: Exchange) => (e.kind === "tunnel" ? 0 : holdMs(readable(e)));
  for (const e of byStep.get(null) ?? []) {
    placed.push({ exchange: e, step: null, offsetMs: t });
    t += hold(e);
  }
  const steps = titles.map((title, i) => {
    const offsetMs = t;
    const mine = byStep.get(i) ?? [];
    if (!mine.some((e) => e.kind !== "tunnel")) t += EMPTY_STEP_MS;
    for (const e of mine) {
      placed.push({ exchange: e, step: i, offsetMs: t });
      t += hold(e);
    }
    return { title, offsetMs };
  });
  return { steps, placed, durationMs: Math.max(t, EMPTY_STEP_MS) };
}

const iso = (ms: number) => new Date(ms).toISOString();

/** A recording's exchanges as HAR 1.2, each entry saying where it falls. */
export function toHar(placed: readonly Placed[], clockOffsetMs = 0, cut = 0): string {
  const cutNote = (m: Message) => (m.cut ? { comment: bodyCutWords(m.cut) } : {});
  const content = (m: Message) => ({
    size: m.bodySize,
    mimeType: m.headers.find((h) => h.name.toLowerCase() === "content-type")?.value ?? "",
    ...(m.body !== null ? { text: m.body } : {}),
    ...cutNote(m),
  });
  const entries = placed.map(({ exchange: e, step, offsetMs }) => ({
    startedDateTime: iso(e.started + clockOffsetMs),
    time: e.ms,
    request: {
      method: e.request.method,
      url: e.request.url,
      httpVersion: e.request.httpVersion.startsWith("HTTP/") ? e.request.httpVersion : `HTTP/${e.request.httpVersion}`,
      headers: e.request.headers,
      queryString: [],
      cookies: [],
      headersSize: -1,
      bodySize: e.request.bodySize,
      ...(e.request.body ? { postData: { mimeType: content(e.request).mimeType, text: e.request.body, ...cutNote(e.request) } } : {}),
    },
    response: {
      status: e.response?.status ?? 0,
      statusText: e.response?.statusText ?? "",
      httpVersion: "HTTP/1.1",
      headers: e.response?.headers ?? [],
      cookies: [],
      content: e.response ? content(e.response) : { size: 0, mimeType: "" },
      redirectURL: "",
      headersSize: -1,
      bodySize: e.response?.bodySize ?? 0,
    },
    cache: {},
    timings: { send: 0, wait: e.ms, receive: 0 },
    ...(e.error ? { _afkError: e.error } : {}),
    _afkKind: e.kind,
    _afkStep: step,
    _afkOffsetMs: Math.round(offsetMs),
  }));
  const comment = cut > 0 ? { comment: exchangesCutWords(entries.length, cut) } : {};
  return JSON.stringify({ log: { version: "1.2", creator: { name: "afk", version: "1" }, ...comment, entries } }, null, 1);
}
