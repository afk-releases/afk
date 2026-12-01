import type { ClockSpec } from "./clock";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { SiemEvent, SiemRow, SiemSessionContext } from "./store/siem";
import { SIEM_KEY_PREFIX } from "./store/siem";
import { afkOwnReady, afkOwnSecret, deleteAfkOwn, holdsAfkOwn, writeAfkOwn } from "./openbao";
import { redactValue, type Rules } from "./redaction";
import { SECRETS_DIR } from "./repo-path";
import { log } from "./log";

/**
 * The SIEM export (AFK-1061, ADR 0094): the record, as OpenTelemetry log
 * records over OTLP/HTTP, to a collector each sink names. The OpenTelemetry
 * Collector forwards to any SIEM, so afk ties itself to none.
 *
 * **Sinks.** One per client (`client:<id>`), carrying only that client's
 * records, and one at All clients (`all`), carrying the records that belong
 * to no client — sign-ins, settings at All clients — and every client's only
 * where the installation serves one client. A hub serves several, and each
 * is kept apart. A sink is on while its settings key holds its endpoint;
 * off by default. Its credential, a header sent with each request, is kept
 * in afk's own OpenBao folder `siem/` (a file under `SECRETS_DIR` where this
 * afk holds no OpenBao), never in settings.
 *
 * **Taken at write** (`store/siem.ts`): a row is queued beside each write it
 * records, while a sink is on. A session event's row is a pointer; the
 * event is read by its key as it is sent, and redacted then with the current
 * rules, exactly as a read redacts it (AFK-994). Every other record is
 * redacted the same way as it is sent.
 *
 * **Leaving.** The leader routes each queued row to the sinks that take it,
 * then sends each sink's rows in the order they were queued, oldest first,
 * and deletes them once its collector acknowledges them: at least once, in
 * order within a session. A collector that is down keeps its sink's rows,
 * and the sender tries again, backing off to a minute; nothing else waits.
 * A batch the collector refuses as malformed (400, which OTLP says not to
 * retry) is dropped and counted, rather than wedging the sink. An event
 * retention dropped before it was sent is counted as lost.
 */

/** A sink's scope, as its settings key and its held setting name it. */
export type SiemScope = { kind: "all" } | { kind: "client"; id: string };

/** A sink's configuration, as its settings key holds it. */
export interface SiemSink {
  /** The collector's OTLP/HTTP endpoint: its base URL, or its `/v1/logs`. */
  endpoint: string;
  /** What each record's `afk.installation` says: this installation's name. */
  installation: string;
  /** The header the credential is sent in (`Authorization`, `x-api-key`), or null for none. */
  header: string | null;
}

/** How a sink is doing, as the sender saw it since this server started. */
export interface SiemSinkStatus {
  sent: number;
  rejected: number;
  lost: number;
  lastSentAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  failingSince: string | null;
}

/** A record falls behind from five minutes waiting: Settings says so. */
export const SIEM_BEHIND_MS = 5 * 60_000;
/** How often the sender looks. */
const TICK_MS = 2_000;
/** The longest it waits between tries at a sink that fails. */
const MAX_BACKOFF_MS = 60_000;
/** Rows read per batch. */
const BATCH = 200;
/** A request's body is kept under this, so a collector's default limit never refuses one. */
const MAX_REQUEST_BYTES = 4 * 1024 * 1024;
/** A string longer than this in a record is cut, and says so. */
const MAX_STRING = 256 * 1024;
/** How long a request may take. */
const REQUEST_MS = 10_000;

export function sinkName(scope: SiemScope): string {
  return scope.kind === "all" ? "all" : `client:${scope.id}`;
}

export function scopeOfSink(sink: string): SiemScope {
  return sink === "all" ? { kind: "all" } : { kind: "client", id: sink.slice("client:".length) };
}

export function sinkKey(scope: SiemScope): string {
  return `${SIEM_KEY_PREFIX}${sinkName(scope)}`;
}

async function db() {
  return { ...(await import("./store/bound/clients")), ...(await import("./store/bound/settings")), ...(await import("./store/bound/siem")) };
}

/* ---------------------------------------------------------------- config */

export function sinkOf(value: string | null): SiemSink | null {
  if (!value) return null;
  try {
    const v = JSON.parse(value) as Partial<SiemSink>;
    if (typeof v.endpoint !== "string" || !v.endpoint) return null;
    return { endpoint: v.endpoint, installation: typeof v.installation === "string" ? v.installation : "", header: typeof v.header === "string" && v.header ? v.header : null };
  } catch {
    return null;
  }
}

/** A sink's configuration, or null where it is off. */
export async function readSink(scope: SiemScope): Promise<SiemSink | null> {
  return sinkOf(await (await db()).getSetting(sinkKey(scope)));
}

/** Every sink that is on, by name. */
export async function sinksOn(): Promise<Map<string, SiemSink>> {
  const store = await db();
  const scopes: SiemScope[] = [{ kind: "all" }, ...(await store.listClients()).map((c) => ({ kind: "client" as const, id: c.id }))];
  const values = await store.getSettings(scopes.map(sinkKey));
  const out = new Map<string, SiemSink>();
  for (const scope of scopes) {
    const sink = sinkOf(values[sinkKey(scope)] ?? null);
    if (sink) out.set(sinkName(scope), sink);
  }
  return out;
}

const LOOPBACK = /^(localhost|127(?:\.\d+){3}|\[::1\])$/;
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;

/** Why an endpoint can't be a sink's, or null. HTTPS, but for loopback and a cluster's own service names. */
export function endpointRefusal(endpoint: string): string | null {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return "the endpoint is not a URL";
  }
  if (url.username || url.password) return "put the credential in its header, not in the URL";
  if (url.protocol === "https:") return null;
  if (url.protocol === "http:" && (LOOPBACK.test(url.hostname) || /\.svc(\.cluster\.local)?$/.test(url.hostname))) return null;
  return "the endpoint must be https (http only to loopback or a cluster service)";
}

export function headerRefusal(header: string | null): string | null {
  if (header === null) return null;
  return HEADER_NAME.test(header) ? null : "a header name is letters, digits and dashes";
}

/** Where the records are posted: the endpoint as given where it names `/v1/logs`, otherwise that path under it. */
export function logsUrl(endpoint: string): string {
  const url = new URL(endpoint);
  if (!/\/v1\/logs\/?$/.test(url.pathname)) url.pathname = `${url.pathname.replace(/\/+$/, "")}/v1/logs`;
  return url.toString();
}

/* ------------------------------------------------------------ credentials */

/** The name a credential is kept under in afk's `siem/` folder: `all`, `client-<id>`, or a held change's `pending-<id>`. */
export function credentialName(of: SiemScope | { pending: string }): string {
  if ("pending" in of) return `pending-${of.pending}`;
  return of.kind === "all" ? "all" : `client-${of.id}`;
}

/**
 * The folder of afk's own a credential is kept in: `siem/` for a sink's,
 * `metrics/` for the health metrics' collector (AFK-2223).
 */
export type CredentialFolder = "siem" | "metrics";

function credentialFile(name: string, folder: CredentialFolder): string {
  return path.join(/*turbopackIgnore: true*/ SECRETS_DIR, folder, `${name}.json`);
}

/** A kept credential's value, or null. */
export async function readCredential(name: string, folder: CredentialFolder = "siem"): Promise<string | null> {
  if (holdsAfkOwn()) {
    await afkOwnReady();
    return afkOwnSecret(`openbao:afk/${folder}/${name}`)?.value ?? null;
  }
  const file = credentialFile(name, folder);
  if (!existsSync(/*turbopackIgnore: true*/ file)) return null;
  try {
    return (JSON.parse(readFileSync(/*turbopackIgnore: true*/ file, "utf8")) as { value?: string }).value ?? null;
  } catch {
    return null;
  }
}

export async function writeCredential(name: string, value: string, folder: CredentialFolder = "siem"): Promise<void> {
  if (holdsAfkOwn()) {
    await writeAfkOwn(`${folder}/${name}`, { value });
    return;
  }
  const file = credentialFile(name, folder);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ value }), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

export async function deleteCredential(name: string, folder: CredentialFolder = "siem"): Promise<void> {
  if (holdsAfkOwn()) {
    if (afkOwnSecret(`openbao:afk/${folder}/${name}`)) await deleteAfkOwn(`openbao:afk/${folder}/${name}`);
    return;
  }
  rmSync(credentialFile(name, folder), { force: true });
}

/** Move a held change's credential to its sink once the change is approved; drop it if not. */
export async function settlePendingCredential(heldId: string, scope: SiemScope | null): Promise<void> {
  const pending = credentialName({ pending: heldId });
  const value = await readCredential(pending);
  if (value !== null && scope) await writeCredential(credentialName(scope), value);
  await deleteCredential(pending);
}

/* ---------------------------------------------------------------- status */

const g = globalThis as typeof globalThis & {
  __afkSiemStatus?: Map<string, SiemSinkStatus>;
  __afkSiemBackoff?: Map<string, { until: number; tries: number }>;
};

function statusMap(): Map<string, SiemSinkStatus> {
  return (g.__afkSiemStatus ??= new Map());
}

export function sinkStatus(sink: string): SiemSinkStatus {
  const map = statusMap();
  let s = map.get(sink);
  if (!s) {
    s = { sent: 0, rejected: 0, lost: 0, lastSentAt: null, lastError: null, lastErrorAt: null, failingSince: null };
    map.set(sink, s);
  }
  return s;
}

/* ---------------------------------------------------------------- routing */

/**
 * The sinks a queued row goes to: its client's, where that is on, and All
 * clients' where that is on and the row has no client or the installation
 * serves one client.
 */
export function sinksFor(clientId: string | null, on: Set<string>, oneClient: boolean): string[] {
  const out: string[] = [];
  if (clientId && on.has(`client:${clientId}`)) out.push(`client:${clientId}`);
  if (on.has("all") && (!clientId || oneClient)) out.push("all");
  return out;
}

/** Route what has been queued since the last look. How many rows it took. */
export async function routeQueued(on: Set<string>): Promise<number> {
  const store = await db();
  const rows = await store.unroutedSiem(1000);
  if (rows.length === 0) return 0;
  const oneClient = (await store.siemClientCount()) <= 1;
  const sessions = new Map((await store.siemSessions([...new Set(rows.flatMap((r) => (r.sessionId && !r.clientId ? [r.sessionId] : [])))])).map((s) => [s.id, s]));
  const products = await store.siemProductClients([...new Set(rows.flatMap((r) => (r.productId && !r.clientId ? [r.productId] : [])))]);
  const routes = rows.map((r) => {
    const client = r.clientId ?? (r.productId ? products.get(r.productId) : undefined) ?? (r.sessionId ? sessions.get(r.sessionId)?.clientId : undefined) ?? null;
    return { seq: r.seq, sinks: sinksFor(client, on, oneClient) };
  });
  await store.routeSiem(routes);
  return rows.length;
}

/* ------------------------------------------------------------ the records */

type AnyValue =
  | { stringValue: string }
  | { boolValue: boolean }
  | { intValue: string }
  | { doubleValue: number }
  | { arrayValue: { values: AnyValue[] } };

interface KeyValue {
  key: string;
  value: AnyValue;
}

/** One OTLP log record, as OTLP/JSON spells it. */
export interface OtlpLogRecord {
  timeUnixNano: string;
  observedTimeUnixNano: string;
  severityNumber: number;
  severityText: string;
  eventName: string;
  body: { stringValue: string };
  attributes: KeyValue[];
}

function anyValue(v: unknown): AnyValue | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "string") return { stringValue: v };
  if (typeof v === "boolean") return { boolValue: v };
  if (typeof v === "number") return Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.flatMap((x) => anyValue(x) ?? []) } };
  return { stringValue: JSON.stringify(v) };
}

function attrs(pairs: Record<string, unknown>): KeyValue[] {
  return Object.entries(pairs).flatMap(([key, v]) => {
    const value = anyValue(v);
    return value ? [{ key, value }] : [];
  });
}

const nanos = (iso: string): string => `${new Date(iso).getTime()}000000`;

/** A string cut to the limit, saying so. */
function capped(v: unknown): unknown {
  if (typeof v === "string") return v.length > MAX_STRING ? `${v.slice(0, MAX_STRING)}… [cut by afk's SIEM export: ${v.length} characters]` : v;
  if (!v || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(capped);
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, capped(x)]));
}

/** What every record of a session names: its session, todo, product and client. */
function sessionAttrs(s: SiemSessionContext | undefined, sessionId: string | null): Record<string, unknown> {
  return {
    "afk.session.id": sessionId,
    "afk.session.ref": s?.ref ?? null,
    "afk.todo.id": s?.todoId ?? null,
    "afk.todo.ref": s?.todoRef ?? s?.ref ?? null,
    "afk.product.id": s?.productId ?? null,
    "afk.product.name": s?.productName ?? null,
    "afk.client.id": s?.clientId ?? null,
  };
}

function logRecord(name: string, at: string, body: unknown, pairs: Record<string, unknown>, rules: Rules, warn = false): OtlpLogRecord {
  const clean = redactValue(capped(body), rules).value;
  const cleanPairs = redactValue(pairs, rules).value;
  return {
    timeUnixNano: nanos(at),
    observedTimeUnixNano: nanos(new Date().toISOString()),
    severityNumber: warn ? 13 : 9,
    severityText: warn ? "WARN" : "INFO",
    eventName: name,
    body: { stringValue: typeof clean === "string" ? clean : JSON.stringify(clean) },
    attributes: attrs({ "event.name": name, ...cleanPairs }),
  };
}

/** The tool calls an SDK message makes: an assistant message's `tool_use` blocks. */
export function toolUses(payload: unknown): { id: string; name: string; input: unknown }[] {
  const p = payload as { type?: string; message?: { content?: unknown } } | null;
  if (p?.type !== "assistant" || !Array.isArray(p.message?.content)) return [];
  return (p.message.content as { type?: string; id?: string; name?: string; input?: unknown }[]).flatMap((b) =>
    b?.type === "tool_use" && typeof b.name === "string" ? [{ id: String(b.id ?? ""), name: b.name, input: b.input ?? null }] : [],
  );
}

/** A session event's records: the event, and one per tool call it makes. */
export function eventRecords(e: SiemEvent, s: SiemSessionContext | undefined, rules: Rules): OtlpLogRecord[] {
  const base = { ...sessionAttrs(s, e.sessionId), "afk.stream": "session", "afk.event.type": e.type, "afk.event.seq": e.seq };
  const sdkType = e.type === "sdk" ? ((e.payload as { type?: string } | null)?.type ?? null) : null;
  const out = [logRecord("afk.session.event", e.createdAt, e.payload, { ...base, "afk.sdk.type": sdkType }, rules, e.type === "error")];
  for (const t of toolUses(e.payload)) {
    out.push(logRecord("afk.tool.call", e.createdAt, t.input, { ...base, "afk.tool.name": t.name, "afk.tool.use_id": t.id }, rules));
  }
  return out;
}

/**
 * Who made a delivery afk called itself on a person's Accept of a stored
 * Delivery item (AFK-11872): afk, the item and the person, apart from
 * `afk.job`, which still names who asked. Nothing on any other delivery.
 */
function madeOnItem(rec: Record<string, unknown>): Record<string, unknown> {
  if (typeof rec.madeOnItem !== "string") return {};
  const person = rec.acceptedBy as { id?: string; name?: string } | null | undefined;
  return { "afk.delivery.made_by": "afk", "afk.delivery.item": rec.madeOnItem, "afk.person.id": person?.id ?? null, "afk.person.name": person?.name ?? null };
}

/** A copied record's log record: a decision, a landing, a delivery, a sign-in, a gateway request or a declared tool's call. */
export function rowRecord(r: SiemRow, s: SiemSessionContext | undefined, rules: Rules): OtlpLogRecord {
  const rec = r.record ?? {};
  const str = (k: string) => (typeof rec[k] === "string" ? (rec[k] as string) : null);
  const base: Record<string, unknown> = {
    ...sessionAttrs(s, r.sessionId),
    "afk.stream": r.stream,
    "afk.product.id": r.productId ?? s?.productId ?? null,
    "afk.client.id": r.clientId ?? s?.clientId ?? null,
  };
  switch (r.stream) {
    case "decision": {
      const person = rec.person as { id?: string; name?: string } | null;
      return logRecord("afk.decision", str("at") ?? r.at, rec, {
        ...base,
        "afk.decision.kind": str("kind"),
        "afk.decision.verdict": str("verdict"),
        "afk.person.id": person?.id ?? null,
        "afk.person.name": str("personName") ?? person?.name ?? null,
        "afk.person.role": str("asRole"),
        "afk.decision.on": str("on"),
        "afk.todo.ref": (base["afk.todo.ref"] as string | null) ?? str("on"),
      }, rules);
    }
    case "landing":
      return logRecord("afk.landing", str("endedAt") ?? r.at, rec, {
        ...base,
        "afk.landing.state": str("state"),
        "afk.landing.repo": str("repoName"),
        "afk.landing.branch": str("branch"),
        "afk.landing.sha": str("landedSha"),
      }, rules, str("state") === "failed");
    case "delivery":
      return logRecord("afk.delivery", str("finishedAt") ?? r.at, rec, {
        ...base,
        "afk.delivery.state": str("state"),
        "afk.delivery.target": str("target"),
        "afk.delivery.version": str("version"),
        // Who asked, as list_deliveries names it: a session's job, `afk` for afk's rollback, `afk_promotion` for its promotion (AFK-9440).
        "afk.job": str("job"), ...madeOnItem(rec),
      }, rules, str("state") === "failed" || str("state") === "refused");
    case "sign_in":
      return logRecord("afk.sign_in", str("signedInAt") ?? r.at, rec, {
        ...base,
        "afk.person.id": str("personId"),
        "afk.person.name": str("name"),
        "afk.person.email": str("email"),
        "afk.identity.issuer": str("issuer"),
        "afk.identity.subject": str("subject"),
      }, rules);
    case "gateway":
      return logRecord("afk.gateway.request", str("at") ?? r.at, rec, {
        ...base,
        "afk.gateway.host": str("host"),
        "afk.gateway.method": str("method"),
        "afk.gateway.verdict": str("verdict"),
        "afk.gateway.status": rec.status ?? null,
        "afk.job": str("job"),
      }, rules, str("verdict") !== "allowed");
    case "declared_tool":
      return logRecord("afk.declared_tool.call", str("endedAt") ?? str("startedAt") ?? r.at, rec, {
        ...base,
        "afk.tool.name": str("tool"),
        "afk.tool.step": str("step"),
        "afk.tool.state": str("state"),
        "afk.job": str("job"),
      }, rules, str("state") !== "ok");
    default:
      return logRecord(`afk.${r.stream}`, r.at, rec, base, rules);
  }
}

/** One OTLP/JSON export request. */
export function exportRequest(installation: string, records: OtlpLogRecord[]): string {
  return JSON.stringify({
    resourceLogs: [
      {
        resource: { attributes: attrs({ "service.name": "afk", "afk.installation": installation }) },
        scopeLogs: [{ scope: { name: "afk.audit", version: "1" }, logRecords: records }],
      },
    ],
  });
}

/* ---------------------------------------------------------------- sending */

type Post = (url: string, init: { method: "POST"; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ status: number; text(): Promise<string> }>;

export interface SendOptions {
  post?: Post;
  rules: Rules;
  now?: () => number;
}

/** A batch's outcome: sent, refused for good, or to be tried again. */
type Outcome = { kind: "ok"; rejected: number } | { kind: "dropped"; why: string } | { kind: "retry"; why: string };

async function post(sink: SiemSink, credential: string | null, body: string, send: Post): Promise<Outcome> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (sink.header && credential) headers[sink.header] = credential;
  let res: { status: number; text(): Promise<string> };
  try {
    res = await send(logsUrl(sink.endpoint), { method: "POST", headers, body, signal: AbortSignal.timeout(REQUEST_MS) });
  } catch (e) {
    // fetch says only "fetch failed"; what failed is its cause's (ECONNREFUSED, a timeout).
    const cause = (e as { cause?: { code?: string; message?: string } }).cause;
    return { kind: "retry", why: `the collector did not answer: ${cause?.code ?? cause?.message ?? (e as Error).message}` };
  }
  const text = await res.text().catch(() => "");
  if (res.status >= 200 && res.status < 300) {
    let rejected = 0;
    try {
      rejected = Number((JSON.parse(text) as { partialSuccess?: { rejectedLogRecords?: string | number } }).partialSuccess?.rejectedLogRecords ?? 0) || 0;
    } catch {
      /* an empty or non-JSON acknowledgement is a whole one */
    }
    return { kind: "ok", rejected };
  }
  const said = text.slice(0, 300);
  if (res.status === 400) return { kind: "dropped", why: `the collector refused a batch as malformed (400): ${said}` };
  return { kind: "retry", why: `the collector answered ${res.status}${said ? `: ${said}` : ""}` };
}

/**
 * Send one sink's queue until it is empty, a batch fails, or `batches` have
 * gone. How many rows left; throws nothing.
 */
export async function sendSink(name: string, sink: SiemSink, opts: SendOptions, batches = 10): Promise<number> {
  const store = await db();
  const status = sinkStatus(name);
  const send = opts.post ?? (fetch as unknown as Post);
  const now = opts.now ?? Date.now;
  const credential = sink.header ? await readCredential(credentialName(scopeOfSink(name))).catch(() => null) : null;
  let left = 0;
  for (let i = 0; i < batches; i++) {
    const rows = await store.pendingSiem(name, BATCH);
    if (rows.length === 0) break;
    const pointers = rows.flatMap((r) => (r.stream === "session" && r.eventSeq !== null && r.eventAt ? [{ seq: r.eventSeq, at: r.eventAt }] : []));
    const events = new Map((await store.siemEvents(pointers)).map((e) => [e.seq, e]));
    const sessions = new Map((await store.siemSessions([...new Set(rows.flatMap((r) => (r.sessionId ? [r.sessionId] : [])))])).map((s) => [s.id, s]));
    const records: OtlpLogRecord[] = [];
    const taken: number[] = [];
    let bytes = 0;
    let lost = 0;
    for (const r of rows) {
      let made: OtlpLogRecord[];
      if (r.stream === "session") {
        const e = r.eventSeq !== null ? events.get(r.eventSeq) : undefined;
        made = e ? eventRecords(e, sessions.get(r.sessionId ?? ""), opts.rules) : [];
        if (!e) lost++;
      } else {
        made = [rowRecord(r, sessions.get(r.sessionId ?? ""), opts.rules)];
      }
      const size = made.reduce((n, m) => n + JSON.stringify(m).length, 0);
      if (taken.length > 0 && bytes + size > MAX_REQUEST_BYTES) break;
      bytes += size;
      records.push(...made);
      taken.push(r.seq);
    }
    const outcome = records.length ? await post(sink, credential, exportRequest(sink.installation, records), send) : ({ kind: "ok", rejected: 0 } as Outcome);
    const at = new Date(now()).toISOString();
    if (outcome.kind === "retry") {
      status.lastError = outcome.why;
      status.lastErrorAt = at;
      status.failingSince ??= at;
      throw new RetryLater(outcome.why);
    }
    await store.sentSiem(name, taken);
    status.lost += lost;
    if (outcome.kind === "dropped") {
      status.rejected += records.length;
      status.lastError = outcome.why;
      status.lastErrorAt = at;
      log.error("siem-export", `the SIEM export to ${name} dropped ${records.length} records: ${outcome.why}`);
    } else {
      status.sent += records.length - outcome.rejected;
      status.rejected += outcome.rejected;
      status.lastSentAt = at;
      status.failingSince = null;
      if (outcome.rejected === 0) status.lastError = null;
    }
    left = rows.length - taken.length;
    if (rows.length < BATCH && left === 0) break;
  }
  return left;
}

class RetryLater extends Error {}

/** Drop everything still owed to a sink: what turning it off does. */
export async function clearSiemQueue(sink: string): Promise<void> {
  await (await db()).clearSiemSink(sink);
  statusMap().delete(sink);
}

/** One look: route what was queued, then send each sink that isn't backing off. */
export async function siemTick(opts: SendOptions): Promise<void> {
  const on = await sinksOn();
  const store = await db();
  if (on.size === 0) {
    await store.clearSiemSink("");
    return;
  }
  while ((await routeQueued(new Set(on.keys()))) >= 1000) {
    /* a backlog after an outage: route it all before sending */
  }
  const backoff = (g.__afkSiemBackoff ??= new Map());
  const now = (opts.now ?? Date.now)();
  await Promise.all(
    [...on].map(async ([name, sink]) => {
      const b = backoff.get(name);
      if (b && now < b.until) return;
      try {
        await sendSink(name, sink, opts);
        backoff.delete(name);
      } catch (e) {
        if (!(e instanceof RetryLater)) log.error("siem-export", `the SIEM export to ${name} failed`, (e as Error).message);
        const tries = (b?.tries ?? 0) + 1;
        backoff.set(name, { tries, until: now + Math.min(MAX_BACKOFF_MS, 1000 * 2 ** tries) });
      }
    }),
  );
}

/** The sender's clock: the leader's, from boot. A no-op tick while every sink is off. */
export const siemExportClock: ClockSpec = {
  name: "SIEM export",
  everyMs: TICK_MS,
  first: TICK_MS,
  tick: async () => {
    const { currentRules } = await import("./redaction-rules");
    await siemTick({ rules: await currentRules() });
  },
};

/** What Settings shows of a sink. */
export interface SiemSinkView {
  scope: string;
  on: boolean;
  endpoint: string | null;
  installation: string;
  header: string | null;
  hasCredential: boolean;
  waiting: number;
  oldestWaitingAt: string | null;
  behind: boolean;
  status: SiemSinkStatus;
}

export async function sinkView(scope: SiemScope, now = Date.now()): Promise<SiemSinkView> {
  const store = await db();
  const sink = await readSink(scope);
  const name = sinkName(scope);
  const backlog = await store.siemBacklog();
  const mine = backlog.find((b) => b.sink === name);
  const unrouted = sink ? backlog.find((b) => b.sink === null) : undefined;
  const oldest = [mine?.oldest, unrouted?.oldest].filter((x): x is string => !!x).sort()[0] ?? null;
  return {
    scope: name,
    on: !!sink,
    endpoint: sink?.endpoint ?? null,
    installation: sink?.installation ?? "",
    header: sink?.header ?? null,
    hasCredential: sink?.header ? (await readCredential(credentialName(scope)).catch(() => null)) !== null : false,
    waiting: mine?.count ?? 0,
    oldestWaitingAt: oldest,
    behind: !!oldest && now - new Date(oldest).getTime() > SIEM_BEHIND_MS,
    status: { ...sinkStatus(name) },
  };
}
