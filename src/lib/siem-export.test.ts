// The SIEM export (AFK-1061, ADR 0094): what is queued at write and only
// while a sink is on, how each row is routed to the sinks that take it, and
// how a sink's queue leaves — redacted, in order, kept through an outage,
// dropped only where the collector refuses it as malformed.

import { afterEach, describe, expect, it, vi } from "vitest";
import { listDecisions, recordDecision } from "./store/bound/audit";
import { createClient } from "./store/bound/clients";
import { recordGatewayRequests } from "./store/bound/gateway-log";
import { createProduct } from "./store/bound/products";
import { addGroupMapping } from "./store/bound/roles";
import { appendRunnerDelivery, appendSessionEvent, createSession, setSessionRunner } from "./store/bound/sessions";
import { deleteSetting, setSetting } from "./store/bound/settings";
import { pendingSiem, siemBacklog, unroutedSiem } from "./store/bound/siem";
import { createTodo } from "./store/bound/todo-writes";
import { BY_HUMAN } from "./domain/todos";
import type { NewDecision } from "./store/audit";
import { makeRules } from "./redaction";
import { answerHeld, setSiemSink } from "./held-settings";
import { signInOnHub } from "./hub-sign-in";
import { clearSiemQueue, endpointRefusal, logsUrl, readCredential, readSink, routeQueued, sendSink, siemTick, sinkKey, sinkStatus, sinksFor, type SiemSink } from "./siem-export";

// Built, not written, so the landing's secret scan sees no literal: a fake, never a key.
const SECRET = ["sk", "test", "siem", "0123456789abcdef"].join("-");
const rules = makeRules([[SECRET, "a test secret"]]);
const SINK: SiemSink = { endpoint: "http://127.0.0.1:4318", installation: "test-install", header: null };

/** A card answer, as Audit records it. */
const decision = (d: Partial<NewDecision>): NewDecision => ({
  person: null,
  personName: "Ada",
  asRole: "Admin",
  asSource: "this Mac",
  kind: "answer",
  verdict: null,
  what: "said yes",
  on: null,
  clientId: null,
  productId: null,
  gate: null,
  group: null,
  policyDocId: null,
  policyAcceptedAt: null,
  ...d,
});

const on: string[] = [];
async function turnOn(key: string, sink: SiemSink = SINK) {
  on.push(key);
  await setSetting(key, JSON.stringify(sink));
}

afterEach(async () => {
  for (const key of on.splice(0)) {
    await deleteSetting(key);
    await clearSiemQueue(key.slice("siem_export:".length));
  }
  await clearSiemQueue("");
});

async function aTodoSession(clientName = `SIEM ${Math.random()}`) {
  const client = await createClient(clientName);
  const product = await createProduct(`siem-${Math.random().toString(36).slice(2)}`, { clientId: client.id });
  const todo = await createTodo(product.id, "Export it", BY_HUMAN);
  const session = await createSession("todo", todo.id, "Do");
  return { client, product, todo, session };
}

/** A collector that keeps what it is sent, answering each request with `status`. */
function collector(status: () => number) {
  const got: { url: string; headers: Record<string, string>; body: { resourceLogs: { resource: unknown; scopeLogs: { logRecords: Record<string, unknown>[] }[] }[] } }[] = [];
  const post = async (url: string, init: { headers: Record<string, string>; body: string }) => {
    const s = status();
    if (s === 0) throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:4318"), { code: "ECONNREFUSED" }) });
    got.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return { status: s, text: async () => (s === 200 ? "{}" : "bad") };
  };
  const records = () => got.flatMap((g) => g.body.resourceLogs.flatMap((r) => r.scopeLogs.flatMap((s) => s.logRecords)));
  return { got, post, records };
}

const attr = (r: Record<string, unknown>, key: string) =>
  (r.attributes as { key: string; value: Record<string, unknown> }[]).find((a) => a.key === key)?.value;

describe("taken at write", () => {
  it("queues nothing while every sink is off", async () => {
    const { session } = await aTodoSession();
    await appendSessionEvent(session.id, "user_input", { text: "hello" });
    await recordDecision(decision({}));
    expect(await unroutedSiem(100)).toEqual([]);
  });

  it("queues a pointer per event while a sink is on, but never a stream delta", async () => {
    await turnOn(sinkKey({ kind: "all" }));
    const { session } = await aTodoSession();
    const said = await appendSessionEvent(session.id, "user_input", { text: "hello" });
    await appendSessionEvent(session.id, "sdk", { type: "stream_event", event: { type: "content_block_delta" } });
    await setSessionRunner(session.id, "a runner");
    await appendRunnerDelivery(session.id, "a runner", [
      { seq: 1, message: { type: "stream_event", event: { type: "content_block_delta" } } },
      { seq: 2, message: { type: "assistant", message: { content: [{ type: "text", text: "hi" }] } } },
    ]);
    const rows = (await unroutedSiem(100)).filter((r) => r.sessionId === session.id);
    expect(rows.map((r) => r.stream)).toEqual(["session", "session"]);
    expect(rows[0].eventSeq).toBe(said.seq);
    expect(rows[0].record).toBeNull();
  });

  it("is queued by every statement that writes session_events", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(new URL("./store/sessions.ts", import.meta.url), "utf8");
    const inserts = source.match(/INSERT INTO session_events/g)?.length ?? 0;
    const queued = source.match(/\$\{SIEM_POINTERS\}/g)?.length ?? 0;
    expect(inserts).toBeGreaterThan(0);
    expect(queued).toBe(inserts);
  });

  it("queues a session's status events", async () => {
    await turnOn(sinkKey({ kind: "all" }));
    const { session } = await aTodoSession();
    const { recordSessionStatus } = await import("./store/bound/sessions");
    const status = await recordSessionStatus(session.id, "running");
    expect((await unroutedSiem(100)).find((r) => r.sessionId === session.id)?.eventSeq).toBe(status.seq);
  });

  it("copies decisions and gateway requests with their client", async () => {
    await turnOn(sinkKey({ kind: "all" }));
    const { client, product } = await aTodoSession();
    await recordDecision(decision({ productId: product.id }));
    await recordGatewayRequests([
      { ref: `r-${Math.random()}`, cellId: "c", pod: "p", at: new Date().toISOString(), layer: "proxy", sessionId: null, clientId: client.id, productId: product.id, job: "do", host: "registry.npmjs.org", method: "CONNECT", path: null, status: 200, verdict: "allowed", details: null, bytesIn: 1, bytesOut: 2, ms: 3 },
    ]);
    const rows = await unroutedSiem(100);
    expect(rows.find((r) => r.stream === "decision")?.record).toMatchObject({ what: "said yes", productId: product.id });
    expect(rows.find((r) => r.stream === "gateway")).toMatchObject({ clientId: client.id, record: { host: "registry.npmjs.org" } });
  });
});

describe("routing", () => {
  it("sends a client's records to its own sink, and to All clients only where the installation serves one", () => {
    const sinks = new Set(["all", "client:a"]);
    expect(sinksFor("a", sinks, false)).toEqual(["client:a"]);
    expect(sinksFor("a", sinks, true)).toEqual(["client:a", "all"]);
    expect(sinksFor("b", sinks, false)).toEqual([]);
    expect(sinksFor(null, sinks, false)).toEqual(["all"]);
  });

  it("works out a session's client and drops what no sink takes", async () => {
    const one = await aTodoSession();
    const other = await aTodoSession();
    await turnOn(sinkKey({ kind: "client", id: one.client.id }));
    await appendSessionEvent(one.session.id, "user_input", { text: "mine" });
    await appendSessionEvent(other.session.id, "user_input", { text: "not mine" });
    await routeQueued(new Set([`client:${one.client.id}`]));
    const mine = await pendingSiem(`client:${one.client.id}`, 100);
    expect(mine.map((r) => r.sessionId)).toEqual([one.session.id]);
    expect((await siemBacklog()).find((b) => b.sink === null)).toBeUndefined();
  });
});

describe("sending", () => {
  it("sends OTLP log records naming installation, product, session and todo, with a secret redacted and each tool call its own", async () => {
    const { client, product, todo, session } = await aTodoSession();
    await turnOn(sinkKey({ kind: "client", id: client.id }));
    await appendSessionEvent(session.id, "user_input", { text: `the key is ${SECRET}` });
    await setSessionRunner(session.id, "a runner");
    await appendRunnerDelivery(session.id, "a runner", [
      { seq: 1, message: { type: "assistant", message: { content: [{ type: "tool_use", id: "tu1", name: "Bash", input: { command: `echo ${SECRET}` } }] } } },
    ]);
    const c = collector(() => 200);
    await siemTick({ rules, post: c.post as never });
    expect(c.got[0].url).toBe("http://127.0.0.1:4318/v1/logs");
    const text = JSON.stringify(c.got);
    expect(text).not.toContain(SECRET);
    const mine = c.records().filter((r) => attr(r, "afk.session.id")?.stringValue === session.id);
    expect(mine.map((r) => r.eventName)).toEqual(["afk.session.event", "afk.session.event", "afk.tool.call"]);
    expect(attr(mine[0], "afk.todo.ref")?.stringValue).toBe(todo.ref);
    expect(attr(mine[0], "afk.product.id")?.stringValue).toBe(product.id);
    expect(attr(mine[2], "afk.tool.name")?.stringValue).toBe("Bash");
    expect(JSON.stringify(c.got[0].body.resourceLogs[0].resource)).toContain("test-install");
    expect(await pendingSiem(`client:${client.id}`, 100)).toEqual([]);
  });

  it("keeps a sink's queue while its collector is down, and sends it all, in order, once it is back", async () => {
    const { client, session } = await aTodoSession();
    const name = `client:${client.id}`;
    await turnOn(sinkKey({ kind: "client", id: client.id }));
    for (let i = 0; i < 5; i++) await appendSessionEvent(session.id, "user_input", { text: `n${i}` });
    let up = false;
    const c = collector(() => (up ? 200 : 0));
    await routeQueued(new Set([name]));
    await expect(sendSink(name, SINK, { rules, post: c.post as never })).rejects.toThrow(/did not answer/);
    expect(sinkStatus(name).failingSince).not.toBeNull();
    expect(sinkStatus(name).lastError).toBe("the collector did not answer: ECONNREFUSED");
    expect((await pendingSiem(name, 100)).length).toBe(5);
    up = true;
    await sendSink(name, SINK, { rules, post: c.post as never });
    const texts = c.records().map((r) => JSON.parse((r.body as { stringValue: string }).stringValue).text);
    expect(texts).toEqual(["n0", "n1", "n2", "n3", "n4"]);
    expect(sinkStatus(name).failingSince).toBeNull();
    expect(await pendingSiem(name, 100)).toEqual([]);
  });

  it("keeps the queue on a 5xx, and drops and counts a batch the collector refuses as malformed", async () => {
    const { client, session } = await aTodoSession();
    const name = `client:${client.id}`;
    await turnOn(sinkKey({ kind: "client", id: client.id }));
    await appendSessionEvent(session.id, "user_input", { text: "x" });
    await routeQueued(new Set([name]));
    await expect(sendSink(name, SINK, { rules, post: collector(() => 503).post as never })).rejects.toThrow(/503/);
    expect((await pendingSiem(name, 100)).length).toBe(1);
    const before = sinkStatus(name).rejected;
    await sendSink(name, SINK, { rules, post: collector(() => 400).post as never });
    expect(sinkStatus(name).rejected).toBe(before + 1);
    expect(await pendingSiem(name, 100)).toEqual([]);
  });

  it("sends the credential in its header", async () => {
    const sink = { ...SINK, header: "Authorization" };
    const { client, session } = await aTodoSession();
    const name = `client:${client.id}`;
    await turnOn(sinkKey({ kind: "client", id: client.id }), sink);
    const { writeCredential } = await import("./siem-export");
    await writeCredential(`client-${client.id}`, "Bearer test-token");
    await appendSessionEvent(session.id, "user_input", { text: "x" });
    await routeQueued(new Set([name]));
    const c = collector(() => 200);
    await sendSink(name, sink, { rules, post: c.post as never });
    expect(c.got[0].headers.Authorization).toBe("Bearer test-token");
  });
});

describe("the endpoint", () => {
  it("is https, but for loopback and a cluster's own services", () => {
    expect(endpointRefusal("https://collector.example.com:4318")).toBeNull();
    expect(endpointRefusal("http://127.0.0.1:4318")).toBeNull();
    expect(endpointRefusal("http://otel.observability.svc.cluster.local:4318")).toBeNull();
    expect(endpointRefusal("http://collector.example.com")).toMatch(/https/);
    expect(endpointRefusal("https://user:pw@collector.example.com")).toMatch(/header/);
    expect(logsUrl("https://c.example.com/v1/logs")).toBe("https://c.example.com/v1/logs");
    expect(logsUrl("https://c.example.com/otlp/")).toBe("https://c.example.com/otlp/v1/logs");
  });
});

describe("changing a sink", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("on a Mac, turns it on and off at once, recording each, and dropping what it owed when off", async () => {
    const { client, session } = await aTodoSession();
    const scope = { kind: "client" as const, id: client.id };
    on.push(sinkKey(scope));
    expect(await setSiemSink(scope, SINK, undefined, null)).toEqual({ kind: "written", on: true });
    expect(await readSink(scope)).toEqual(SINK);
    await appendSessionEvent(session.id, "user_input", { text: "x" });
    await routeQueued(new Set([`client:${client.id}`]));
    // The event, and the decision that turned it on, which is a record too.
    expect((await pendingSiem(`client:${client.id}`, 10)).map((r) => r.stream)).toEqual(["decision", "session"]);
    expect(await setSiemSink(scope, null, undefined, null)).toEqual({ kind: "written", on: false });
    expect(await readSink(scope)).toBeNull();
    expect(await pendingSiem(`client:${client.id}`, 10)).toEqual([]);
    const what = (await listDecisions({ clientId: client.id })).map((d) => d.what);
    const whose = client.name.endsWith("s") ? `${client.name}'` : `${client.name}'s`;
    expect(what).toEqual([`Stopped ${whose} SIEM export`, `Sent ${whose} record to the SIEM at ${SINK.endpoint}`]);
  });

  it("on a hub, holds where the records go for another Guardrail approver, its new credential kept aside until then", async () => {
    const iss = `https://idp-${Math.random()}.example`;
    vi.stubEnv("AFK_HUB", "1");
    vi.stubEnv("AFK_OIDC_ISSUER", iss);
    vi.stubEnv("AFK_HUB_ADMINS", JSON.stringify([{ subject: "avery" }]));
    const guard = `afk-guard-${Math.random().toString(36).slice(2)}`;
    await addGroupMapping({ value: guard, scope: { kind: "all" }, role: "guardrail", by: null });
    const sign = (subject: string, name: string) => signInOnHub({ issuer: iss, subject, name, email: null, groups: [guard], signedInAt: new Date().toISOString() });
    const avery = await sign("avery", "Avery Quinn");
    const jo = await sign("jo", "Jo Bell");
    const scope = { kind: "all" as const };
    on.push(sinkKey(scope));
    const sink = { ...SINK, header: "Authorization" };
    const asked = await setSiemSink(scope, sink, "Bearer held-token", avery);
    expect(asked.kind).toBe("held");
    expect(await readSink(scope)).toBeNull();
    const held = asked.kind === "held" ? asked.held : null!;
    expect(held.value).not.toContain("held-token");
    expect(await readCredential(`pending-${held.id}`)).toBe("Bearer held-token");
    expect(await answerHeld(held.id, jo, true, null)).toMatchObject({ kind: "settled", held: { outcome: "approved" } });
    expect(await readSink(scope)).toEqual(sink);
    expect(await readCredential("all")).toBe("Bearer held-token");
    expect(await readCredential(`pending-${held.id}`)).toBeNull();
    // Its installation's name alone is written at once.
    expect(await setSiemSink(scope, { ...sink, installation: "renamed" }, undefined, avery)).toEqual({ kind: "written", on: true });
    // Turning it off is held too.
    expect((await setSiemSink(scope, null, undefined, avery)).kind).toBe("held");
    expect(await readSink(scope)).not.toBeNull();
  });
});
