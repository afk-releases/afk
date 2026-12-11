/*
 * An http journey's exchanges as the pages read them back from a recording's
 * kept HAR (AFK-1865): what `http-record.ts` wrote, each entry saying its
 * kind, its step and where it falls. No server code, so a page imports it.
 */

export type ExchangeKind = "request" | "webhook" | "tunnel";

/** One exchange as a page shows it, read back from a kept HAR. */
export interface HttpExchangeView {
  kind: ExchangeKind;
  step: number | null;
  offsetMs: number;
  /** When it started, on the recording's clock; null where the HAR's start doesn't read. */
  startedMs: number | null;
  method: string;
  url: string;
  status: number;
  statusText: string;
  ms: number;
  error: string | null;
  /** `cut`: what afk kept of a body it cut, as the HAR's comment on it says (AFK-8984). */
  request: { headers: { name: string; value: string }[]; body: string | null; size: number; cut?: string };
  response: { headers: { name: string; value: string }[]; body: string | null; size: number; cut?: string };
}

/** What a kept HAR says it left out of the recording, as its log's comment says it (AFK-8984); null where it left nothing out. */
export function harLeftOut(text: string): string | null {
  try {
    const comment = (JSON.parse(text) as { log?: { comment?: unknown } }).log?.comment;
    return typeof comment === "string" && comment ? comment : null;
  } catch {
    return null;
  }
}

/** A body's cut, as its HAR comment names it. */
const cutOf = (part: { comment?: unknown } | undefined): { cut?: string } => (typeof part?.comment === "string" && part.comment ? { cut: part.comment } : {});

const startOf = (x: unknown): number | null => {
  const t = typeof x === "string" ? Date.parse(x) : NaN;
  return Number.isFinite(t) ? t : null;
};

/** A kept HAR's entries, as the pages show them; empty where it doesn't read. */
export function readHar(text: string): HttpExchangeView[] {
  let doc: { log?: { entries?: unknown[] } };
  try {
    doc = JSON.parse(text) as typeof doc;
  } catch {
    return [];
  }
  return (doc.log?.entries ?? []).flatMap((x) => {
    const e = x as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    if (!e?.request || !e?.response) return [];
    const kind: ExchangeKind = e._afkKind === "webhook" || e._afkKind === "tunnel" ? e._afkKind : "request";
    return [
      {
        kind,
        step: typeof e._afkStep === "number" ? e._afkStep : null,
        offsetMs: typeof e._afkOffsetMs === "number" ? e._afkOffsetMs : 0,
        startedMs: startOf(e.startedDateTime),
        method: String(e.request.method ?? ""),
        url: String(e.request.url ?? ""),
        status: Number(e.response.status ?? 0),
        statusText: String(e.response.statusText ?? ""),
        ms: Number(e.time ?? 0),
        error: typeof e._afkError === "string" ? e._afkError : null,
        request: { headers: e.request.headers ?? [], body: e.request.postData?.text ?? null, size: Number(e.request.bodySize ?? 0), ...cutOf(e.request.postData) },
        response: { headers: e.response.headers ?? [], body: e.response.content?.text ?? null, size: Number(e.response.content?.size ?? 0), ...cutOf(e.response.content) },
      },
    ];
  });
}

/** A body as a page shows it: JSON laid out, anything else as it came. */
export function prettyBody(body: string): string {
  const t = body.trim();
  if (!t.startsWith("{") && !t.startsWith("[")) return body;
  try {
    return JSON.stringify(JSON.parse(t), null, 2);
  } catch {
    return body;
  }
}

/** Every HTTPS connection to one host in one group of the list, folded into one row (AFK-13854). */
export interface TunnelFold {
  /** The host as the row names it, `:443` left off and any other port kept. */
  host: string;
  /** Each connection's index in the recording's exchanges. */
  members: number[];
  sent: number;
  received: number;
  /** From the first start to the last end, over the connections whose start reads; null where none does. */
  spanMs: number | null;
  errors: string[];
}

/** A row of one group of the HTTP list: an exchange, or the HTTPS connections to one host folded. */
export type ListRow<T> = { exchange: T; i: number } | { tunnels: TunnelFold; i: number };

/**
 * One group's exchanges as its rows: every HTTPS connection afk passed
 * through unread to one host folds into one row, at the place of the first
 * of them, and anything else keeps a row of its own. Pure, so it reads a
 * recording made before the fold too.
 */
export function foldTunnels<T extends Pick<HttpExchangeView, "kind" | "url" | "startedMs" | "ms" | "error" | "request" | "response">>(items: readonly { e: T; i: number }[]): ListRow<T>[] {
  const rows: ListRow<T>[] = [];
  const byHost = new Map<string, TunnelFold>();
  const ends = new Map<string, { from: number; to: number }>();
  for (const { e, i } of items) {
    if (e.kind !== "tunnel") {
      rows.push({ exchange: e, i });
      continue;
    }
    const host = e.url.replace(/:443$/, "");
    let fold = byHost.get(host);
    if (!fold) {
      fold = { host, members: [], sent: 0, received: 0, spanMs: null, errors: [] };
      byHost.set(host, fold);
      rows.push({ tunnels: fold, i });
    }
    fold.members.push(i);
    fold.sent += e.request.size;
    fold.received += e.response.size;
    if (e.error) fold.errors.push(e.error);
    if (e.startedMs !== null) {
      const was = ends.get(host);
      const from = Math.min(was?.from ?? Infinity, e.startedMs);
      const to = Math.max(was?.to ?? -Infinity, e.startedMs + e.ms);
      ends.set(host, { from, to });
      fold.spanMs = to - from;
    }
  }
  return rows;
}

/** A size in bytes as a folded row says it: B, whole KB, or MB to one decimal, the unit chosen after rounding. */
export function bytesWords(n: number): string {
  const b = Math.round(n);
  if (b < 1000) return `${b} B`;
  const kb = Math.round(b / 1000);
  if (kb < 1000) return `${kb} KB`;
  return `${(b / 1_000_000).toFixed(1)} MB`;
}

/** A span as a folded row says it: seconds, or minutes and seconds past a minute, the unit chosen after rounding. */
export function spanWords(ms: number): string {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}

const connections = (n: number) => `${n} connection${n === 1 ? "" : "s"}`;

/** A folded row's summary: how many connections and what they received. */
export const tunnelSummary = (f: TunnelFold) => `${connections(f.members.length)} · ${bytesWords(f.received)} received`;

/** What a folded row says opened: what afk can tell of HTTPS it didn't read. */
export const tunnelWords = (f: TunnelFold) =>
  `afk passes HTTPS through without reading it, so it shows only where each connection went and how much it carried: ${connections(f.members.length)}${f.spanMs === null ? "" : ` over ${spanWords(f.spanMs)}`}, ${bytesWords(f.sent)} sent and ${bytesWords(f.received)} received.`;

/** A folded row's error line, where any of its connections ended with one; null where none did. */
export const tunnelErrorWords = (f: TunnelFold) => (f.errors.length === 0 ? null : `${f.errors.length} ended with an error: ${f.errors[0]}`);

/*
 * JSON-RPC 2.0, as an MCP server speaks it over HTTP (AFK-13855): what an
 * exchange's row, the player's screen and an opened row read of a call, and
 * how long `walkThrough` holds it. Pure, so the pages and the recorder share
 * one reading, and it reads recordings made before it too.
 */

/** What every reader of an exchange's JSON-RPC needs of it: an `HttpExchangeView`, or the recorder's exchange as `walkThrough` shapes it. */
export interface ReadableExchange {
  url: string;
  status: number;
  error: string | null;
  request: { headers: { name: string; value: string }[]; body: string | null };
  response: { headers: { name: string; value: string }[]; body: string | null };
}

/** A JSON-RPC error, as an answer carries it. */
export interface RpcError {
  code: number | null;
  message: string;
}

/** One call, or a batch of them, and what came back. */
export interface RpcCall {
  method: string;
  /** The tool a `tools/call` names. */
  tool: string | null;
  /** A request with no `id`, which no answer follows. */
  notification: boolean;
  /** Each call's method, where the request was a batch; null for one call. */
  batch: string[] | null;
  params: unknown;
  /** The message whose `id` is the request's; null where none came back that reads. */
  answer: { result?: unknown; error?: RpcError } | null;
  /** Every message the answer held, in the order they came: the answer among them. */
  messages: unknown[];
  /** The answer came as an event stream. */
  stream: boolean;
}

const record = (x: unknown): Record<string, unknown> | null => (typeof x === "object" && x !== null && !Array.isArray(x) ? (x as Record<string, unknown>) : null);

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const isRequest = (x: unknown) => {
  const m = record(x);
  return m !== null && m.jsonrpc === "2.0" && typeof m.method === "string";
};

const headerOf = (headers: { name: string; value: string }[], name: string) => headers.find((h) => h.name.toLowerCase() === name)?.value ?? null;

/** An event stream's messages: each event's `data:` lines joined, then parsed; an event that doesn't parse is skipped. */
export function streamMessages(body: string): unknown[] {
  return body
    .split(/\r?\n\r?\n/)
    .flatMap((event) => {
      const data = event
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).replace(/^ /, ""));
      if (data.length === 0) return [];
      const m = parse(data.join("\n"));
      return m === undefined ? [] : Array.isArray(m) ? m : [m];
    });
}

const isStream = (r: ReadableExchange["response"]) => {
  const type = headerOf(r.headers, "content-type");
  return type ? type.toLowerCase().startsWith("text/event-stream") : /^(data|event|id|retry):/m.test(r.body?.trimStart().slice(0, 200) ?? "");
};

const errorOf = (x: unknown): RpcError => {
  const e = record(x);
  return { code: typeof e?.code === "number" ? e.code : null, message: typeof e?.message === "string" ? e.message : "" };
};

const everyRequest = (xs: unknown[]) => xs.length > 0 && xs.every(isRequest);
const isBatch = (x: unknown): x is Record<string, unknown>[] => Array.isArray(x) && everyRequest(x);

/** A request body's JSON-RPC message, or the first of a batch with each call's method; null where it is neither. */
function requestOf(body: string | null): { first: Record<string, unknown>; batch: string[] | null } | null {
  const req = body ? parse(body.trim()) : undefined;
  if (isRequest(req)) return { first: req as Record<string, unknown>, batch: null };
  if (!isBatch(req)) return null;
  return { first: req[0], batch: req.map((m) => m.method as string) };
}

/** Every message an answer held, read as JSON or as an event stream. */
function messagesOf(r: ReadableExchange["response"]): { messages: unknown[]; stream: boolean } {
  if (!r.body) return { messages: [], stream: false };
  const stream = isStream(r);
  const answered = stream ? streamMessages(r.body) : parse(r.body.trim());
  return { messages: answered === undefined ? [] : Array.isArray(answered) ? answered : [answered], stream };
}

const isAnswer = (x: Record<string, unknown>) => "result" in x || "error" in x;

/** The message that answers `id`: its result, or its error. */
function answerTo(messages: unknown[], id: unknown): RpcCall["answer"] {
  const m = messages
    .map(record)
    .filter((x) => x !== null)
    .find((x) => x.id === id && isAnswer(x));
  if (!m) return null;
  return "error" in m && m.error !== undefined ? { error: errorOf(m.error) } : { result: m.result };
}

const toolOf = (method: unknown, params: unknown) => {
  const name = method === "tools/call" ? record(params)?.name : null;
  return typeof name === "string" ? name : null;
};

/**
 * An exchange as a JSON-RPC call, where its request body is a JSON-RPC 2.0
 * message or a batch of them; null where it isn't. An answer reads as JSON
 * or as an event stream, the message whose `id` is the request's the answer.
 */
export function readJsonRpc(e: ReadableExchange): RpcCall | null {
  const req = requestOf(e.request.body);
  if (!req) return null;
  const { first, batch } = req;
  const { messages, stream } = messagesOf(e.response);
  const notification = !batch && (first.id === undefined || first.id === null);
  return {
    method: first.method as string,
    tool: toolOf(first.method, first.params),
    notification,
    batch,
    params: first.params,
    answer: notification ? null : answerTo(messages, first.id),
    messages,
    stream,
  };
}

/** A value as a row's outcome previews it: keys bare, strings quoted, arrays as `[<length>]` and nested objects as `{…}`. */
export function previewOf(x: unknown): string {
  const leaf = (v: unknown): string => (Array.isArray(v) ? `[${v.length}]` : record(v) ? "{…}" : v === undefined ? "" : JSON.stringify(v));
  if (Array.isArray(x)) return leaf(x);
  const o = record(x);
  if (!o) return typeof x === "string" ? x : leaf(x);
  const keys = Object.keys(o);
  return keys.length === 0 ? "{}" : `{ ${keys.map((k) => `${k}: ${leaf(o[k])}`).join(", ")} }`;
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/** A `tools/call` result's text contents, in order. */
const textsOf = (result: unknown): string[] => {
  const content = record(result)?.content;
  return Array.isArray(content) ? content.flatMap((c) => (record(c)?.type === "text" && typeof record(c)?.text === "string" ? [record(c)!.text as string] : [])) : [];
};

/** A text as a row previews it: JSON as a short preview, anything else on one line. */
const textPreview = (text: string) => {
  const t = text.trim();
  const json = t.startsWith("{") || t.startsWith("[") ? parse(t) : undefined;
  return json === undefined ? oneLine(text) : previewOf(json);
};

const toolNames = (tools: unknown[]) => tools.flatMap((t) => (typeof record(t)?.name === "string" ? [record(t)!.name as string] : []));

/** What a result says, by the method that asked for it; null where the method has no words of its own. */
const RESULT_WORDS: Record<string, (result: Record<string, unknown> | null) => string | null> = {
  initialize: (r) => {
    const info = record(r?.serverInfo);
    return [info?.name, info?.version].filter((x) => typeof x === "string").join(" ");
  },
  "tools/list": (r) => (Array.isArray(r?.tools) ? `${r.tools.length} tool${r.tools.length === 1 ? "" : "s"}: ${toolNames(r.tools).join(", ")}` : null),
  "tools/call": (r) => {
    const texts = textsOf(r);
    return texts.length > 0 ? textPreview(texts[0]) : null;
  },
};

/** What came back for a call that was answered: a tool's error, its method's own words, or the result previewed. */
function resultOutcome(method: string, result: unknown): { text: string; error: boolean } {
  const r = record(result);
  if (method === "tools/call" && r?.isError === true) return { text: `Tool error: ${oneLine(textsOf(r).join(" "))}`, error: true };
  return { text: RESULT_WORDS[method]?.(r) ?? previewOf(result), error: false };
}

/** What a call nothing readable answered says: the proxy's error, or that afk couldn't read the answer. */
const unansweredOutcome = (e: Pick<ReadableExchange, "status" | "error">) =>
  e.status === 0 ? { text: e.error ?? "no response", error: true } : { text: "no answer afk could read", error: e.status >= 400 };

const errorWords = (error: RpcError) => `Error${error.code === null ? "" : ` ${error.code}`}: ${error.message}`;

/** What a call's row says came of it, and whether that was an error. */
export function rpcOutcome(call: RpcCall, e: Pick<ReadableExchange, "status" | "error">): { text: string; error: boolean } {
  if (call.batch) return { text: `${call.batch.length} calls: ${call.batch.join(", ")}`, error: false };
  if (call.notification) return { text: "notification, no answer", error: false };
  if (!call.answer) return unansweredOutcome(e);
  if (call.answer.error) return { text: errorWords(call.answer.error), error: true };
  return resultOutcome(call.method, call.answer.result);
}

/** An endpoint, the server a JSON-RPC exchange speaks to: its origin and path. */
export function endpointOf(url: string): { key: string; address: string; host: string } {
  try {
    const u = new URL(url);
    return { key: `${u.origin}${u.pathname}`, address: `${u.host}${u.pathname}`, host: u.host };
  } catch {
    return { key: url, address: url.replace(/^[a-z]+:\/\//i, ""), host: url };
  }
}

/** The name a server gives itself in its `initialize` answer; null where the call isn't one, or the answer names nothing. */
const initializeName = (call: RpcCall) => {
  const name = call.method === "initialize" ? record(record(call.answer?.result)?.serverInfo)?.name : null;
  return typeof name === "string" && name ? name : null;
};

/** Each JSON-RPC endpoint in a recording, in the order first spoken to, named by its `initialize` answer's `serverInfo` name, or by its host and port. */
export function rpcServers(exchanges: readonly ReadableExchange[]): { key: string; name: string; address: string }[] {
  const servers = new Map<string, { key: string; name: string; address: string }>();
  const named = new Map<string, string>();
  for (const e of exchanges) {
    const call = readJsonRpc(e);
    if (!call) continue;
    const at = endpointOf(e.url);
    if (!servers.has(at.key)) servers.set(at.key, { key: at.key, name: at.host, address: at.address });
    const name = initializeName(call);
    if (name !== null && !named.has(at.key)) named.set(at.key, name);
  }
  return [...servers.values()].map((s) => ({ ...s, name: named.get(s.key) ?? s.name }));
}

/** One part of an exchange as the player's screen and an opened row show it: its caption, its text laid out, and whether the text is an error. */
export interface ExchangePart {
  caption: string | null;
  text: string | null;
  error: boolean;
  /** Where the text is the outcome's words rather than a body. */
  words?: boolean;
}

/** Laid out as `prettyBody` lays out a body; undefined stays empty. */
const laidOut = (x: unknown) => (x === undefined ? null : JSON.stringify(x, null, 2));

/** An exchange that isn't JSON-RPC, or a batch: its bodies laid out. */
const bodyParts = (e: ReadableExchange): { request: ExchangePart; response: ExchangePart } => ({
  request: { caption: null, text: e.request.body ? prettyBody(e.request.body) : null, error: false },
  response: { caption: null, text: e.response.body ? prettyBody(e.response.body) : null, error: false },
});

/** An answered call's Response: a tool's error, or its result, a tool's text laid out. */
function resultPart(call: RpcCall, result: unknown): ExchangePart {
  const texts = call.method === "tools/call" ? textsOf(result) : [];
  if (call.method === "tools/call" && record(result)?.isError === true) return { caption: "tool error", text: texts.join("\n\n"), error: true };
  const caption = `result${call.stream ? ", from an event stream" : ""}`;
  return { caption, text: texts.length > 0 ? texts.map(prettyBody).join("\n\n") : laidOut(result), error: false };
}

/** A call's Response: what came of it where nothing readable answered, its error, or its result. */
function responsePart(call: RpcCall, e: ReadableExchange): ExchangePart {
  const a = call.answer;
  if (!a) return { caption: null, ...rpcOutcome(call, e), words: true };
  if (a.error) return { caption: "error", text: `${a.error.code ?? ""} ${a.error.message}`.trim(), error: true };
  return resultPart(call, a.result);
}

/** An exchange's Request and Response, as the screen and an opened row show them. */
export function exchangeParts(e: ReadableExchange, call: RpcCall | null = readJsonRpc(e)): { request: ExchangePart; response: ExchangePart } {
  if (!call || call.batch) return bodyParts(e);
  const tool = call.method === "tools/call";
  const request: ExchangePart = { caption: tool ? "arguments" : "params", text: laidOut(tool ? record(call.params)?.arguments : call.params), error: false };
  return { request, response: responsePart(call, e) };
}

/** How many characters a line of a part holds at desk before it wraps. */
export const DESK_PART_COLUMNS = 40;
/** A part's lines past which `linesOf` stops counting: what the longest hold reads. */
export const LINES_COUNTED = 32;

/** How many lines a part's text takes at desk, a long line as the lines it wraps to, counted no further than `LINES_COUNTED`. */
export function linesOf(text: string | null): number {
  if (!text) return 0;
  let n = 0;
  let from = 0;
  while (from <= text.length && n < LINES_COUNTED) {
    const end = text.indexOf("\n", from);
    const length = (end === -1 ? text.length : end) - from;
    n += Math.max(1, Math.ceil(length / DESK_PART_COLUMNS));
    if (end === -1) break;
    from = end + 1;
  }
  return Math.min(n, LINES_COUNTED);
}

/** How long an http-only recording holds a readable exchange: 3 s for what the desk screen shows unscrolled. */
export const HOLD_MS = 3000;
/** How long it holds a notification, which nothing answers. */
export const NOTIFICATION_HOLD_MS = 1000;
/** The lines the desk screen shows of a part without scrolling, and what each line past them adds to the hold. */
export const LINES_SHOWN = 12;
export const MS_PER_LINE = 250;

const bodiless202 = (e: ReadableExchange) => e.status === 202 && !e.response.body;

/**
 * How long an http-only recording holds a readable exchange (AFK-13855): a
 * JSON-RPC notification, or a 202 with no body, for 1 s; anything else for
 * 3 s, and 250 ms more for each line its longer part takes past the 12 the
 * desk screen shows, to 8 s at 32 lines, where `linesOf` stops counting.
 */
export function holdMs(e: ReadableExchange): number {
  const call = readJsonRpc(e);
  if (call?.notification || bodiless202(e)) return NOTIFICATION_HOLD_MS;
  const { request, response } = exchangeParts(e, call);
  const lines = Math.max(linesOf(request.text), linesOf(response.text));
  return HOLD_MS + Math.max(0, lines - LINES_SHOWN) * MS_PER_LINE;
}
