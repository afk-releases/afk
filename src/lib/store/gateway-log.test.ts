import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { openStore } from "./index";
import { TEST_DB } from "./test-store";
import { readGatewayRequest, type GatewayRequestRow } from "../gateway/log";
import { meterRowOf, type MeterRow } from "../gateway/meter";
import { maxOutputOf } from "../model-prices";

const req = (ref: string, over: Record<string, unknown> = {}) =>
  readGatewayRequest("cell1", "afk-gateway-abc", {
    ref,
    at: "2026-10-15T10:00:00.000Z",
    layer: "proxy",
    session: "s1",
    client: "c1",
    product: "p1",
    job: "do",
    host: "api.github.com:443",
    method: "CONNECT",
    path: null,
    status: 200,
    verdict: "allowed",
    details: "via_upstream",
    bytesIn: 100,
    bytesOut: 2000,
    ms: 12,
    ...over,
  })!;

describe("the gateway's request log (AFK-1000)", () => {
  it("keeps each request once, newest first, and narrows by session", async () => {
    const store = openStore(TEST_DB);
    const a = req("a".repeat(32));
    const b = req("b".repeat(32), { at: "2026-10-15T10:01:00.000Z", session: "s2", verdict: "refused", status: 403 });
    expect(await store.recordGatewayRequests([a, b])).toBe(2);
    expect(await store.recordGatewayRequests([a])).toBe(0);
    const all = await store.listGatewayRequests();
    expect(all.map((r) => r.ref)).toEqual([b.ref, a.ref]);
    expect(all[1]).toMatchObject({ sessionId: "s1", clientId: "c1", productId: "p1", job: "do", host: "api.github.com:443", status: 200, verdict: "allowed", bytesIn: 100, bytesOut: 2000, ms: 12 });
    expect((await store.listGatewayRequests({ sessionId: "s2" })).map((r) => r.ref)).toEqual([b.ref]);
  });

  it("pages back from a request, ties broken by ref, and totals every request per host by direction (AFK-4151)", async () => {
    const store = openStore(TEST_DB);
    const t = "2026-10-15T10:00:00.000Z";
    const rows = [
      req("1".repeat(32), { at: "2026-10-15T09:00:00.000Z", host: "registry.npmjs.org:443", bytesIn: 500, bytesOut: 300_000_000 }),
      req("2".repeat(32), { at: t, host: "paste.example:443", method: "POST", bytesIn: 4_000_000, bytesOut: 100 }),
      req("3".repeat(32), { at: t, host: "paste.example:443", verdict: "refused", status: 403, bytesIn: 0, bytesOut: 0 }),
      req("4".repeat(32), { at: "2026-10-15T11:00:00.000Z", session: "s9" }),
    ];
    await store.recordGatewayRequests(rows);
    const first = await store.listGatewayRequests({ sessionId: "s1", limit: 2 });
    expect(first.map((r) => r.ref)).toEqual(["3".repeat(32), "2".repeat(32)]);
    const next = await store.listGatewayRequests({ sessionId: "s1", before: first[1].at, beforeRef: first[1].ref, limit: 2 });
    expect(next.map((r) => r.ref)).toEqual(["1".repeat(32)]);
    expect((await store.listGatewayRequests({ sessionId: "s1", before: t })).map((r) => r.ref)).toEqual(["1".repeat(32)]);
    expect(await store.gatewayHostTotals({ sessionId: "s1" })).toEqual([
      { host: "paste.example:443", requests: 2, bytesSent: 4_000_000, bytesReceived: 100, refused: 1, firstAt: t, lastAt: t },
      { host: "registry.npmjs.org:443", requests: 1, bytesSent: 500, bytesReceived: 300_000_000, refused: 0, firstAt: "2026-10-15T09:00:00.000Z", lastAt: "2026-10-15T09:00:00.000Z" },
    ]);
  });

  it("prunes rows past their keep, and old days' counts", async () => {
    const store = openStore(TEST_DB);
    await store.recordGatewayRequests([req("c".repeat(32), { at: "2026-06-01T00:00:00.000Z" }), req("d".repeat(32), { at: "2026-10-15T00:00:00.000Z" })]);
    expect(await store.pruneGatewayRequests("2026-07-15T00:00:00.000Z", 100, "2025-10-15T00:00:00.000Z")).toEqual({ rows: 1, meter: 0 });
    expect((await store.listGatewayRequests()).map((r) => r.ref)).toEqual(["d".repeat(32)]);
  });

  it("names each session that sent an eval's request through one cell since a time, newest first (AFK-9442)", async () => {
    const store = openStore(TEST_DB);
    const cell = `cell-${randomUUID()}`;
    const at = (m: number) => `2026-11-23T15:${String(m).padStart(2, "0")}:00.000Z`;
    const rows = [
      { ...req(randomBytes(16).toString("hex"), { at: at(40), session: "e1", job: "eval" }), cellId: cell },
      { ...req(randomBytes(16).toString("hex"), { at: at(50), session: "e1", job: "eval" }), cellId: cell },
      { ...req(randomBytes(16).toString("hex"), { at: at(52), session: "e2", job: "eval" }), cellId: cell },
      { ...req(randomBytes(16).toString("hex"), { at: at(30), session: "e3", job: "eval" }), cellId: cell },
      { ...req(randomBytes(16).toString("hex"), { at: at(55), session: "d1", job: "do" }), cellId: cell },
      req(randomBytes(16).toString("hex"), { at: at(56), session: "e4", job: "eval" }),
    ];
    await store.recordGatewayRequests(rows);
    expect(await store.evalSendersInCell(cell, at(35))).toEqual([
      { sessionId: "e2", lastAt: at(52) },
      { sessionId: "e1", lastAt: at(50) },
    ]);
  });

  it("refuses what isn't a request", () => {
    expect(readGatewayRequest("cell1", "p", { ref: "nothex", at: "2026-10-15T00:00:00Z", verdict: "allowed" })).toBeNull();
    expect(readGatewayRequest("cell1", "p", { ref: "e".repeat(32), at: "nope", verdict: "allowed" })).toBeNull();
    expect(readGatewayRequest("cell1", "p", { ref: "e".repeat(32), at: "2026-10-15T00:00:00Z", verdict: "maybe" })).toBeNull();
    expect(readGatewayRequest("cell1", "p", { ref: "e".repeat(32), at: "2026-10-15T00:00:00Z", verdict: "allowed", session: "-" })?.sessionId).toBeNull();
  });
});

describe("the gateway's model meter against the ledger (AFK-5730)", () => {
  const meter = (o: Record<string, unknown> = {}) => ({
    spend: 1,
    account: "acct-a",
    model: "claude-opus-5-5",
    status: 200,
    inputTokens: 0,
    outputTokens: 1_000_000,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheWrite5mTokens: 0,
    cacheWrite1hTokens: 0,
    webSearches: 0,
    maxTokens: 32000,
    complete: true,
    ...o,
  });
  // As the gateway log's route writes them: each request with its meter's priced row.
  const record = (store: ReturnType<typeof openStore>, rows: GatewayRequestRow[]) =>
    store.recordGatewayRequests(rows, rows.map(meterRowOf).filter((m): m is MeterRow => m !== null));
  let n = 0;
  const call = (session: string, at: string, m: Record<string, unknown> = {}, over: Record<string, unknown> = {}) =>
    req(`${randomBytes(12).toString("hex")}${(++n).toString(16).padStart(8, "0")}`, { at, layer: "model-in", session, method: "POST", path: "/v1/messages", host: "gw:8080", job: "do", meter: meter(m), ...over });

  it("meters each request once, priced, an error not at all, and a cut-off stream at its ceiling", async () => {
    const store = openStore(TEST_DB);
    const t = "2026-11-09T10:00:00.000Z";
    // Its own product, so another run on the same Postgres schema counts nothing here.
    const p = `p-${randomBytes(6).toString("hex")}`;
    const rows = [
      call("s1", t, {}, { product: p }),
      call("s1", t, { status: 529, outputTokens: 0 }, { product: p }),
      call("s1", t, { complete: false, inputTokens: 100, outputTokens: 5, maxTokens: 500_000 }, { product: p }),
      call("s1", t, { complete: false, status: 0, outputTokens: 0, maxTokens: null }, { product: p, bytesIn: 4_000_000 }),
      call("s1", t, { outputTokens: 0, cacheWriteTokens: 1_000_000, cacheWrite5mTokens: 500_000, cacheWrite1hTokens: 0 }, { product: p }),
    ];
    await record(store, rows);
    await record(store, [rows[0]]);
    const day = { from: "2026-11-09T00:00:00.000Z", to: "2026-11-10T00:00:00.000Z" };
    // $20 for a million output; nothing for the 529; the cut-off one at its 500k ceiling, $10 and 100 input;
    // the one with no answer at 1M input from its 4 MB and the model's documented 128k output (AFK-8997); 500k five-minute and 500k unsplit (the hour's) writes.
    const expected = 20 + (100 * 4 + 500_000 * 20) / 1e6 + (1_000_000 * 4 + maxOutputOf("claude-opus-5-5") * 20) / 1e6 + (500_000 * 5 + 500_000 * 8) / 1e6;
    expect((await store.meteredExcess([{ ...day, productId: p }]))[0]).toBeCloseTo(expected, 9);
    expect(await store.meteredExcess([{ ...day, productId: `${p}-other` }, { ...day, accountId: "acct-b" }])).toEqual([0, 0]);
  });

  it("counts only what a session's ledger lacks, in its own span, and a research pod's as its parent's", async () => {
    const store = openStore(TEST_DB);
    const client = await store.createClient(`Acme ${Math.random().toString(36).slice(2)}`);
    const product = await store.createProduct(`Widget ${Math.random().toString(36).slice(2)}`, { clientId: client.id });
    const todo = await store.createTodo(product.id, "Do it", { creator: "human" });
    const s = await store.createSession("todo", todo.id, "Do", "do");
    const pod = randomUUID();
    await store.recordResearchRun({
      id: randomUUID(), sessionId: s.id, question: "q", verdict: "answered", stage: null, reason: null, answer: null, sources: [], fetches: [], transcript: [],
      model: null, place: "cell", podId: pod, memoryBytes: null, costUsd: 1, ms: null,
    } as never);
    const t = "2026-11-09T10:00:00.000Z";
    await record(store, [
      call(s.id, t, {}, { product: product.id }),
      call(pod, t, { outputTokens: 50_000 }, { product: product.id, job: "research" }),
      call(s.id, "2026-11-01T10:00:00.000Z", {}, { product: product.id }),
    ]);
    // The pod reported $15 of the $21 metered today: $6 short.
    await store.recordSpend({ source: "session", at: "2026-11-09T10:05:00.000Z", sessionId: s.id, productId: product.id, costUsd: 15 });
    const day = { from: "2026-11-09T00:00:00.000Z", to: "2026-11-10T00:00:00.000Z" };
    expect((await store.meteredExcess([{ ...day, productId: product.id }]))[0]).toBeCloseTo(6, 9);
    // Over the whole week, the 1 Nov request too, and nothing the ledger already held counted twice.
    expect((await store.meteredExcess([{ from: "2026-11-01T00:00:00.000Z", to: day.to, productId: product.id }]))[0]).toBeCloseTo(26, 9);

    // A shortfall is written only once nothing has been metered for a while.
    expect(await store.meteredShortfalls({ since: "2026-11-01T00:00:00.000Z", quietSince: "2026-11-09T09:00:00.000Z", floor: 0.01 })).toEqual([]);
    const short = await store.meteredShortfalls({ since: "2026-11-01T00:00:00.000Z", quietSince: "2026-11-09T11:00:00.000Z", floor: 0.01 });
    expect(short).toHaveLength(1);
    expect(short[0]).toMatchObject({ sessionId: s.id, productId: product.id, accountId: "acct-a" });
    expect(short[0].shortUsd).toBeCloseTo(26, 9);
    // A ledger row from before the meter first counted the session doesn't stand for what it has since metered.
    await store.recordSpend({ source: "session", at: "2026-10-01T10:00:00.000Z", sessionId: s.id, productId: product.id, costUsd: 500 });
    expect((await store.meteredShortfalls({ since: "2026-11-01T00:00:00.000Z", quietSince: "2026-11-09T11:00:00.000Z", floor: 0.01 }))[0].shortUsd).toBeCloseTo(26, 9);
    // A row dated ahead of now (an eval's startedAt is the pod's word) stands for nothing yet.
    await store.recordSpend({ source: "eval", at: "2026-12-01T00:00:00.000Z", sessionId: s.id, productId: product.id, costUsd: 1000 });
    expect((await store.meteredShortfalls({ since: "2026-11-01T00:00:00.000Z", quietSince: "2026-11-09T11:00:00.000Z", floor: 0.01, now: "2026-11-09T12:00:00.000Z" }))[0].shortUsd).toBeCloseTo(26, 9);
    // On an account's span, only the ledger rows that account paid stand against what it metered.
    expect((await store.meteredExcess([{ ...day, accountId: "acct-a" }]))[0]).toBeGreaterThanOrEqual(21);
    // Once the ledger holds it all, there is none.
    await store.recordSpend({ source: "session", at: "2026-11-09T11:30:00.000Z", sessionId: s.id, productId: product.id, costUsd: 26 });
    expect(await store.meteredShortfalls({ since: "2026-11-01T00:00:00.000Z", quietSince: "2026-11-09T11:00:00.000Z", floor: 0.01, now: "2026-11-09T12:00:00.000Z" })).toEqual([]);
  });
});
