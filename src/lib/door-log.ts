import { createServer, type Http2Server, type IncomingHttpHeaders, type ServerHttp2Stream } from "node:http2";
import { isAutomated } from "./automated";
import type { ClockSpec } from "./clock";
import type { DoorCause, DoorReading } from "./domain/delivery-chains";
import { onHub } from "./hub";
import { log } from "./log";
import { BUCKETS, bucketOf } from "./route-judge";
import { routePattern } from "./route-manifest";
import { readFields, type Fields } from "./wire-read";

/**
 * The hub's front door's access log (AFK-4641, T5 of AFK-4596's plan): what
 * the door itself answered people, so a 5xx it gave that afk's server never
 * saw, as the 504 on Install now of 3 Nov 2026, counts towards Q5.
 *
 * - **Sent by the door.** The door's EnvoyProxy (`deploy/hub/chart`,
 *   `door.yaml`) sends each request's entry through Envoy Gateway's
 *   OpenTelemetry sink: OTLP logs over gRPC, to this listener, on a port of
 *   its own (`DOOR_LOG_PORT`) that no door HTTPRoute serves, and that the
 *   chart's NetworkPolicy opens to the door's pods alone. afk reads no pod
 *   log and holds no role for it. The format is fixed at the source to the
 *   seven fields `ENTRY` reads, the path without its query string; the sink
 *   also adds the door pod's own name and namespace, which nothing here
 *   reads.
 * - **Read as untrusted** (the Security standard's *Who is let in*, AFK-4629):
 *   the body is capped (`MAX_BODY`) before it is parsed; each record's
 *   attributes are read field by field through `ENTRY`, which takes those
 *   five keys and drops every other; the path is mapped to its route
 *   pattern (`doorKey`, from the route manifest) and the user agent to software-or-person
 *   (`isAutomated`), and both are dropped. A path that is no route of afk's
 *   (Zot's, OpenBao's) is kept as nothing. Nothing of an entry is logged.
 * - **Why the door answered as it did** (AFK-5335): Envoy's response flags
 *   and response code details, read as one cause (`causeOf`) of a few known
 *   words, never a path or an address, and kept for the answers that failed
 *   (a 5xx, or none at all) in `door_causes`, beside `door_readings`. An
 *   entry from a door whose format predates them reads `unknown`, as one
 *   does while helm changes the format under a running server.
 * - **Kept as hourly counts alone,** by route, method, status and software
 *   or person, with the durations' histogram as route timings bucket them,
 *   tallied in memory and added to `door_readings` once a minute
 *   (`doorLogClock`). The listener answers the one OTLP call and nothing
 *   else, and serves no read: the route check reads the rows from the store.
 * - **Judged with the server's own** by `route-judge.ts`: a route's Q5 reads
 *   the larger of the server's and the door's figures on people's requests,
 *   since the door's log holds the server's 5xx too.
 *
 * Only on a hub, where the chart names the port (`AFK_DOOR_LOG_PORT`).
 */

/** The listener's port on a hub, as the chart names it. */
export const DOOR_LOG_PORT = 2356;

/** The one call the listener answers: OTLP's logs export. */
export const EXPORT_PATH = "/opentelemetry.proto.collector.logs.v1.LogsService/Export";

/**
 * The most a call may carry, read before anything of it is parsed. Envoy's
 * OpenTelemetry sink flushes every second or at 16 KiB, so a call well under
 * this is what a door sends.
 */
export const MAX_BODY = 256 * 1024;

/* ---------------------------------------------------------------------------
 * Reading an entry.
 * ------------------------------------------------------------------------- */

/** One request as the door logs it: the fields its format sends, and nothing else. */
export interface DoorEntry {
  method: string;
  path: string;
  status: number;
  duration: number;
  user_agent: string;
  /** Envoy's `%RESPONSE_FLAGS%` (AFK-5335), where the door's format sends it. */
  flags?: string;
  /** Envoy's `%RESPONSE_CODE_DETAILS%` (AFK-5335), where the door's format sends it. */
  details?: string;
}

type Attr = string | number;

const text = (max: number) => (v: unknown) => (typeof v === "string" && v.length <= max ? v : undefined);
const whole = (max: number) => (v: unknown) => {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d{1,10}$/.test(v) ? Number(v) : NaN;
  return Number.isInteger(n) && n >= 0 && n <= max ? n : undefined;
};

/** How each of an entry's fields is read: every other attribute is dropped. */
export const ENTRY = {
  method: text(16),
  path: text(4096),
  // 0 where Envoy sent no response, as when the person went away first.
  status: whole(599),
  // ms; a day at most.
  duration: whole(86_400_000),
  user_agent: (v: unknown) => text(1024)(v) ?? "",
  flags: text(64),
  details: text(256),
} satisfies Fields<DoorEntry>;

const KEYS = new Set(Object.keys(ENTRY));

/** An entry read through `ENTRY`, or null where a field it needs is missing or malformed. */
export function readEntry(attributes: Record<string, Attr>): DoorEntry | null {
  const e = readFields(ENTRY, attributes);
  if (e.method === undefined || e.path === undefined || e.status === undefined || e.duration === undefined) return null;
  return {
    method: e.method,
    path: e.path,
    status: e.status,
    duration: e.duration,
    user_agent: e.user_agent,
    ...(e.flags !== undefined ? { flags: e.flags } : {}),
    ...(e.details !== undefined ? { details: e.details } : {}),
  };
}

/**
 * Why the door answered as it did, from Envoy's response flags and response
 * code details (AFK-5335), as one short line of known shapes: the flags
 * (`UF`, `UH,URX`, or `-` for none), then the details' name and the first
 * word of what it carries in braces, such as
 * `UF upstream_reset_before_response_started{connection_timeout}` for a
 * connect that never reached a server, `- direct_response` for a slice
 * that named nobody (Envoy Gateway answers a rule whose Service has no
 * ready endpoint itself, AFK-8527), `- via_upstream` for a server's own
 * answer. Anything
 * of another shape reads as `?` in its place, so nothing an Envoy might
 * write there (an address in a transport failure's words) is kept, and an
 * entry with neither reads `unknown`.
 */
export function causeOf(flags: string | undefined, details: string | undefined): string {
  if (flags === undefined && details === undefined) return "unknown";
  const f = flags !== undefined && /^(-|[A-Z]{1,6}(,[A-Z]{1,6})*)$/.test(flags) ? flags : "?";
  const m = details === undefined ? null : /^([a-z][a-z0-9_]{0,63})(?:\{([a-z_]{1,40})(?:[|}].*)?)?$/.exec(details);
  const d = details === undefined ? "-" : m ? (m[2] ? `${m[1]}{${m[2]}}` : m[1]) : "?";
  return `${f} ${d}`;
}

/** Whether the door failed the request: a 5xx, or no answer at all. */
export const failed = (status: number) => status === 0 || status >= 500;

/* ---------------------------------------------------------------------------
 * The wire: gRPC frames of OTLP's ExportLogsServiceRequest.
 * ------------------------------------------------------------------------- */

interface Field {
  n: number;
  varint?: number;
  bytes?: Uint8Array;
  fixed64?: Uint8Array;
}

/** A protobuf message's fields, in order; throws on a malformed one. */
function* fieldsOf(buf: Uint8Array): Generator<Field> {
  let i = 0;
  const varint = (): number => {
    let out = 0;
    let scale = 1;
    for (let k = 0; k < 10; k++) {
      if (i >= buf.length) throw new Error("a varint runs past its message");
      const b = buf[i++];
      out += (b & 0x7f) * scale;
      scale *= 128;
      if ((b & 0x80) === 0) return out;
    }
    throw new Error("a varint runs past ten bytes");
  };
  const take = (len: number): Uint8Array => {
    if (len < 0 || i + len > buf.length) throw new Error("a field runs past its message");
    const out = buf.subarray(i, i + len);
    i += len;
    return out;
  };
  while (i < buf.length) {
    const tag = varint();
    const n = Math.floor(tag / 8);
    const wire = tag % 8;
    if (wire === 0) yield { n, varint: varint() };
    else if (wire === 1) yield { n, fixed64: take(8) };
    else if (wire === 2) yield { n, bytes: take(varint()) };
    else if (wire === 5) take(4);
    else throw new Error(`wire type ${wire} isn't one OTLP sends`);
  }
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

/** An AnyValue's string, integer or double, or undefined for any other kind. */
function anyValue(buf: Uint8Array): Attr | undefined {
  let out: Attr | undefined;
  for (const f of fieldsOf(buf)) {
    if (f.n === 1 && f.bytes) out = utf8.decode(f.bytes);
    else if (f.n === 3 && f.varint !== undefined) out = f.varint;
    else if (f.n === 4 && f.fixed64) out = new DataView(f.fixed64.buffer, f.fixed64.byteOffset, 8).getFloat64(0, true);
  }
  return out;
}

/** A log record's attributes of the keys `ENTRY` reads; every other is left unread. */
function attributesOf(record: Uint8Array): Record<string, Attr> {
  const out: Record<string, Attr> = {};
  for (const f of fieldsOf(record)) {
    if (f.n !== 6 || !f.bytes) continue;
    let key: string | null = null;
    let value: Uint8Array | null = null;
    for (const kv of fieldsOf(f.bytes)) {
      if (kv.n === 1 && kv.bytes) key = utf8.decode(kv.bytes);
      else if (kv.n === 2 && kv.bytes) value = kv.bytes;
    }
    if (key === null || value === null || !KEYS.has(key)) continue;
    const v = anyValue(value);
    if (v !== undefined) out[key] = v;
  }
  return out;
}

/** Each log record's attributes in one ExportLogsServiceRequest: resource logs → scope logs → log records. */
export function exportRecords(message: Uint8Array): Record<string, Attr>[] {
  const out: Record<string, Attr>[] = [];
  for (const resource of fieldsOf(message)) {
    if (resource.n !== 1 || !resource.bytes) continue;
    for (const scope of fieldsOf(resource.bytes)) {
      if (scope.n !== 2 || !scope.bytes) continue;
      for (const record of fieldsOf(scope.bytes)) {
        if (record.n === 2 && record.bytes) out.push(attributesOf(record.bytes));
      }
    }
  }
  return out;
}

/** The messages in a gRPC body; throws on a compressed or cut one. */
export function grpcMessages(body: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  let i = 0;
  while (i < body.length) {
    if (i + 5 > body.length) throw new Error("a gRPC frame is cut short");
    if (body[i] !== 0) throw new Error("a gRPC frame is compressed");
    const len = new DataView(body.buffer, body.byteOffset + i + 1, 4).getUint32(0);
    if (i + 5 + len > body.length) throw new Error("a gRPC frame is cut short");
    out.push(body.subarray(i + 5, i + 5 + len));
    i += 5 + len;
  }
  return out;
}

/** Every entry a call's body carries, read through `ENTRY`; a record that doesn't read is skipped. */
export function readDoorLog(body: Uint8Array): DoorEntry[] {
  const out: DoorEntry[] = [];
  for (const message of grpcMessages(body)) {
    for (const attributes of exportRecords(message)) {
      const e = readEntry(attributes);
      if (e) out.push(e);
    }
  }
  return out;
}

/* ---------------------------------------------------------------------------
 * The tally.
 * ------------------------------------------------------------------------- */

/**
 * What an entry is kept as: its method and route as the app names it, or
 * null where it is kept as nothing (an OPTIONS, a static asset, a path that
 * is no route of afk's). A HEAD is its GET's, as route timings read it.
 */
export function doorKey(method: string, path: string): { method: string; route: string } | null {
  const m = method.toUpperCase();
  if (m === "OPTIONS") return null;
  const bare = path.split("?")[0];
  if (bare.startsWith("/_next/")) return null;
  const route = routePattern(bare);
  return route ? { method: m === "HEAD" ? "GET" : m, route } : null;
}

/** The hour a moment falls in, as an instant, as route timings' rows are keyed. */
const hourOf = (at: number) => new Date(Math.floor(at / 3_600_000) * 3_600_000).toISOString();

/** On `globalThis`, as route timings' tally is: the listener and the flush share one. */
type DoorLogState = { tallies: Map<string, DoorReading>; causes?: Map<string, DoorCause>; server: Http2Server | null };
const g = globalThis as unknown as { __afkDoorLogV1?: DoorLogState };
const state = (): DoorLogState => (g.__afkDoorLogV1 ??= { tallies: new Map(), server: null });
const causesNow = () => (state().causes ??= new Map());

const keyOf = (r: Pick<DoorReading, "hour" | "method" | "route" | "status" | "automated">) =>
  `${r.hour}\u0000${r.method}\u0000${r.route}\u0000${r.status}\u0000${r.automated ? "automated" : ""}`;

function rowOf(key: Pick<DoorReading, "hour" | "method" | "route" | "status" | "automated">): DoorReading {
  const tallies = state().tallies;
  const k = keyOf(key);
  let t = tallies.get(k);
  if (!t) {
    t = { ...key, requests: 0, histogram: new Array<number>(BUCKETS).fill(0) };
    tallies.set(k, t);
  }
  return t;
}

function causeRow(key: Omit<DoorCause, "requests">): DoorCause {
  const causes = causesNow();
  const k = `${keyOf(key)}\u0000${key.cause}`;
  let c = causes.get(k);
  if (!c) {
    c = { ...key, requests: 0 };
    causes.set(k, c);
  }
  return c;
}

/**
 * Entries into their hour's tallies: each path to its route pattern and its
 * user agent to software-or-person, then both dropped. One whose path is no
 * route of afk's is kept as nothing.
 */
export function tallyDoor(entries: DoorEntry[], at: number): number {
  let kept = 0;
  for (const e of entries) {
    const key = doorKey(e.method, e.path);
    if (!key) continue;
    const t = rowOf({ hour: hourOf(at), method: key.method, route: key.route, status: e.status, automated: isAutomated(e.user_agent) });
    t.requests++;
    t.histogram[bucketOf(e.duration)]++;
    if (failed(e.status)) causeRow({ hour: t.hour, method: t.method, route: t.route, status: t.status, automated: t.automated, cause: causeOf(e.flags, e.details) }).requests++;
    kept++;
  }
  return kept;
}

/** Everything tallied since the last call, handed over and forgotten. */
export function takeDoorTallies(): DoorReading[] {
  const tallies = state().tallies;
  const out = [...tallies.values()];
  tallies.clear();
  return out;
}

/** Every failed answer's cause tallied since the last call, handed over and forgotten (AFK-5335). */
export function takeDoorCauses(): DoorCause[] {
  const causes = causesNow();
  const out = [...causes.values()];
  causes.clear();
  return out;
}

/** A tally the store refused, back beside whatever came since. */
function putBack(t: DoorReading): void {
  const now = rowOf(t);
  now.requests += t.requests;
  t.histogram.forEach((n, i) => (now.histogram[i] += n));
}

function putCauseBack(c: DoorCause): void {
  causeRow(c).requests += c.requests;
}

/** How often a minute's tallies go to the store. */
export const DOOR_FLUSH_MS = 60_000;

/** The flush clock, as route timings' is: a flush that fails puts its tallies back. */
export const doorLogClock: ClockSpec = {
  name: "door log flush",
  everyMs: DOOR_FLUSH_MS,
  first: DOOR_FLUSH_MS,
  tick: async () => {
    const tallies = takeDoorTallies();
    const causes = takeDoorCauses();
    if (tallies.length === 0 && causes.length === 0) return;
    const { addDoorTallies, addDoorCauses } = await import("./store/bound/route-readings");
    try {
      await addDoorTallies(tallies);
    } catch (e) {
      for (const t of tallies) putBack(t);
      for (const c of causes) putCauseBack(c);
      throw e;
    }
    try {
      await addDoorCauses(causes);
    } catch (e) {
      for (const c of causes) putCauseBack(c);
      throw e;
    }
  },
};

/* ---------------------------------------------------------------------------
 * The listener.
 * ------------------------------------------------------------------------- */

/** gRPC's status codes this listener answers with. */
const OK = 0;
const INVALID_ARGUMENT = 3;
const RESOURCE_EXHAUSTED = 8;
const UNIMPLEMENTED = 12;

/** A gRPC answer with no message: its status alone, in the headers. */
function refuse(stream: ServerHttp2Stream, status: number): void {
  if (stream.headersSent || stream.destroyed) return;
  stream.respond({ ":status": 200, "content-type": "application/grpc", "grpc-status": String(status) }, { endStream: true });
}

/** The one call answered: the body read up to `MAX_BODY`, its entries tallied, and an empty ExportLogsServiceResponse. */
export function handleDoorStream(stream: ServerHttp2Stream, headers: IncomingHttpHeaders, at: () => number = Date.now): void {
  stream.on("error", () => {});
  if (headers[":method"] !== "POST" || headers[":path"] !== EXPORT_PATH || !String(headers["content-type"] ?? "").startsWith("application/grpc")) {
    refuse(stream, UNIMPLEMENTED);
    stream.resume();
    return;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  let over = false;
  stream.on("data", (chunk: Buffer) => {
    if (over) return;
    size += chunk.length;
    if (size > MAX_BODY) {
      over = true;
      chunks.length = 0;
      refuse(stream, RESOURCE_EXHAUSTED);
      stream.close();
      return;
    }
    chunks.push(chunk);
  });
  stream.on("end", () => {
    if (over) return;
    let entries: DoorEntry[];
    try {
      entries = readDoorLog(Buffer.concat(chunks));
    } catch {
      refuse(stream, INVALID_ARGUMENT);
      return;
    }
    tallyDoor(entries, at());
    if (stream.destroyed) return;
    stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
    stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": String(OK) }));
    // An empty ExportLogsServiceResponse, framed: uncompressed, length 0.
    stream.end(Buffer.alloc(5));
  });
}

/** Listen for the door's log, on a hub whose chart names the port; nowhere else. */
export function startDoorLog(): void {
  const port = Number(process.env.AFK_DOOR_LOG_PORT);
  if (!onHub() || !Number.isInteger(port) || port <= 0) return;
  const s = state();
  if (s.server) return;
  const server = createServer();
  s.server = server;
  server.on("stream", (stream, headers) => handleDoorStream(stream, headers));
  server.on("error", (e) => log.error("door-log", "the door's log listener failed", e));
  server.on("sessionError", () => {});
  // On the pod network, where the door reaches it; the NetworkPolicy admits the door's pods alone.
  server.listen(port, "0.0.0.0", () => log.info("door-log", `the door's log on :${port}`));
  server.unref();
}
