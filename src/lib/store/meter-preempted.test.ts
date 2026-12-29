import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { openConnection, storeOver } from "./index";
import { TEST_DB } from "./test-store";
import { readGatewayRequest, type GatewayRequestRow } from "../gateway/log";
import { METERED_LABEL, meterRowOf, POD_CUT } from "../gateway/meter";
import { overDriver, REPRICE_FROM } from "./meter-reprice";
import { repricePreemptedCuts } from "./meter-preempted";

let n = 0;
/**
 * A model listener's line, from `at`: by default an Opus 5.5 call its
 * pod hung up on after 30 s, having passed down 8 kB, with 100k cache reads
 * reported and the gateway reading it as not fast.
 */
const cut = (session: string, product: string, at: string, meter: Record<string, unknown> = {}, over: Record<string, unknown> = {}) =>
  readGatewayRequest("cell1", "afk-gateway-x", {
    ref: `${randomBytes(12).toString("hex")}${(++n).toString(16).padStart(8, "0")}`,
    at,
    layer: "model-in",
    session,
    client: "c1",
    product,
    job: "do",
    host: "gw:8080",
    method: "POST",
    path: "/v1/messages?beta=true",
    status: 200,
    verdict: "allowed",
    details: POD_CUT,
    bytesIn: 400_000,
    bytesOut: 8_000,
    ms: 30_000,
    meter: {
      spend: 1,
      account: "acct-a",
      model: "claude-opus-5-5",
      status: 200,
      inputTokens: 0,
      outputTokens: 1,
      cacheReadTokens: 100_000,
      cacheWriteTokens: 0,
      cacheWrite5mTokens: 0,
      cacheWrite1hTokens: 0,
      webSearches: 0,
      maxTokens: 128_000,
      fast: false,
      complete: false,
      ...meter,
    },
    ...over,
  })!;

/** The second a call's cut came: its start and how long it ran. */
const endOf = (r: GatewayRequestRow, plus = 0) => new Date(Date.parse(r.at) + (r.ms ?? 0) + plus).toISOString();

/** Opus 5.5's price for 100k cache reads and `output` tokens: $0.20 and $20 a million. */
const opus = (output: number) => (100_000 * 0.2 + output * 20) / 1e6;

async function world() {
  const conn = openConnection(TEST_DB);
  const store = storeOver(conn);
  const product = await store.createProduct(`Preempted ${Math.random()}`);
  const session = async (title: string) => (await store.createSession("product", product.id, title)).id;
  const meter = async (rows: GatewayRequestRow[]) =>
    new Map(
      (
        (await conn.db
          .prepare(`SELECT ref, model, output_tokens, cost_usd FROM model_meter WHERE ref IN (SELECT json_array_elements_text(@refs::json))`)
          .all({ refs: JSON.stringify(rows.map((r) => r.ref)) })) as { ref: string; model: string | null; output_tokens: number | string; cost_usd: number }[]
      ).map((r) => [r.ref, { model: r.model, output: Number(r.output_tokens), usd: r.cost_usd }]),
    );
  const metered = async (s: string) => (await store.listSpend({ sessionId: s })).filter((r) => r.label === METERED_LABEL).map((r) => r.costUsd);
  return { conn, store, p: product.id, session, meter, metered };
}

describe("a call cut on the pod's side within 10 s after its pod's preemption (AFK-7292)", () => {
  it("is charged its gateway-counted floor, and nothing else is", async () => {
    const { store, p, session, meter, metered } = await world();
    const now = new Date(Date.now() - 5 * 60_000).toISOString();
    const [a, b, c, d, e, f, g, h] = await Promise.all(["a", "b", "c", "d", "e", "f", "g", "h"].map(session));
    const rows = [
      // a: preempted 1 s before its cut: 30 s at 200 tokens a second is 6,000, more than its 2,000 tokens of bytes.
      cut(a, p, now),
      // b: no preemption, so its pod's own hang-up keeps the ceiling.
      cut(b, p, now),
      // c: its pod killed for its own memory.
      cut(c, p, now),
      // d: preempted, but the cut came 12 s later.
      cut(d, p, now),
      // e: preempted, but the request could run in fast mode.
      cut(e, p, now, { fast: true }),
      // f: preempted before any answer: no model came back, and the body named Opus 5.5 and Haiku.
      cut(f, p, now, { model: null, status: 0, outputTokens: 0, cacheReadTokens: 100_000, askedModels: ["claude-haiku-5-5", "claude-opus-5-5"] }, { bytesOut: 0 }),
      // g: preempted, on Haiku 4.5, whose top rate was never read.
      cut(g, p, now, { model: "claude-haiku-4-5-20251001" }),
      // h: preempted, on Bedrock, whose beta the gateway can't read.
      cut(h, p, now, { model: "claude-opus-5-5" }, { path: "/model/claude-opus-5-5/invoke-with-response-stream" }),
    ];
    await store.recordGatewayRequests(rows, rows.map((r) => meterRowOf(r)!));
    const old = await meter(rows);
    expect(old.get(rows[0].ref)!.output).toBe(128_000);
    for (const [s, i] of [[a, 0], [d, 3], [e, 4], [f, 5], [g, 6], [h, 7]] as const)
      await store.appendSessionEvent(s, "pod_ended", { reason: "preempted", at: endOf(rows[i], i === 3 ? -12_000 : -1_000) });
    await store.appendSessionEvent(c, "pod_ended", { reason: "oom_killed", at: endOf(rows[2], -1_000) });
    // a's ledger held nothing the pod reported, so the sweep wrote the whole ceiling as metered.
    await store.recordSpend({ source: "session", at: endOf(rows[0], 60_000), sessionId: a, productId: p, label: METERED_LABEL, costUsd: old.get(rows[0].ref)!.usd });

    expect(await store.repricePreempted([a, b, c, d, e, f, g, h])).toBe(2);
    const got = await meter(rows);
    expect(got.get(rows[0].ref)).toMatchObject({ model: "claude-opus-5-5", output: 6_000, usd: expect.closeTo(opus(6_000), 9) });
    expect(got.get(rows[5].ref)).toMatchObject({ model: "claude-opus-5-5", output: 6_000 });
    for (const i of [1, 2, 3, 4, 6, 7]) expect(got.get(rows[i].ref)).toEqual(old.get(rows[i].ref));
    expect(await metered(a)).toEqual([expect.closeTo(opus(6_000), 9)]);
  });

  it("is priced when its preemption is passed in before its event is written", async () => {
    const { store, p, session, meter } = await world();
    const a = await session("a");
    const row = cut(a, p, new Date(Date.now() - 60_000).toISOString());
    await store.recordGatewayRequests([row], [meterRowOf(row)!]);
    expect(await store.repricePreempted([a])).toBe(0);
    expect(await store.repricePreempted([a], [{ session: a, at: endOf(row, -2_000) }])).toBe(1);
    expect((await meter([row])).get(row.ref)).toMatchObject({ output: 6_000 });
    // Again, nothing changes.
    expect(await store.repricePreempted([a], [{ session: a, at: endOf(row, -2_000) }])).toBe(0);
  });

  it("is priced once when its line and its preemption reprice it at the same moment", async () => {
    const { conn, store, p, session, meter, metered } = await world();
    const a = await session("a");
    const row = cut(a, p, new Date(Date.now() - 5 * 60_000).toISOString());
    await store.recordGatewayRequests([row], [meterRowOf(row)!]);
    const ceiling = (await meter([row])).get(row.ref)!.usd;
    await store.recordSpend({ source: "session", at: endOf(row, 60_000), sessionId: a, productId: p, label: METERED_LABEL, costUsd: ceiling });
    const pre = [{ session: a, at: endOf(row, -2_000) }];

    const runs = await Promise.all([store.repricePreempted([a], pre), store.repricePreempted([a], pre), store.repricePreempted([a], pre)]);
    expect(runs.reduce((x, y) => x + y, 0)).toBe(1);
    expect((await meter([row])).get(row.ref)).toMatchObject({ output: 6_000, usd: expect.closeTo(opus(6_000), 9) });
    const hours = (await conn.db.prepare(`SELECT sum(cost_usd) AS usd FROM model_meter_hours WHERE session_id = @a`).get({ a })) as { usd: number };
    expect(Number(hours.usd)).toBeCloseTo(opus(6_000), 9);
    expect(await metered(a)).toEqual([expect.closeTo(opus(6_000), 9)]);
  });
});

/** A hub server's reading, started as leader at `started`. */
const leaderStarted = async (conn: { db: { prepare: (sql: string) => { run: (...a: unknown[]) => Promise<unknown> } } }, started: string) =>
  conn.db
    .prepare(
      `INSERT INTO server_readings (hour, holder, role, pod, version, started, read_at, rss_bytes, rss_peak, heap_bytes, heap_peak, heap_limit,
                                    git_children, git_children_peak, lease_failures)
       VALUES (date_trunc('hour', ?::timestamptz), ?, 'leader', 'afk-hub-x', 'v1', ?::timestamptz, ?::timestamptz, 0, 0, 0, 0, 0, 0, 0, 0)`,
    )
    .run(started, `afk-hub-x/1/${randomBytes(4).toString("hex")}`, started, started);

describe("a call cut on the pod's side just after the hub took its process or restarted (AFK-8849)", () => {
  it("is charged its gateway-counted floor and keeps the act, and nothing else is", async () => {
    const { conn, store, p, session, meter } = await world();
    const [a, b, c, d, e, f] = await Promise.all(["a", "b", "c", "d", "e", "f"].map(session));
    const t0 = Date.now() - 30 * 60_000;
    const iso = (ms: number) => new Date(t0 + ms).toISOString();
    /** A hub event `at` ms past t0, as the hub would have written it then. */
    const event = async (s: string, type: string, payload: unknown, at: number) => {
      const ev = await store.appendSessionEvent(s, type, payload);
      await conn.db.prepare(`UPDATE session_events SET created_at = ?::timestamptz WHERE seq = ?`).run(iso(at), ev.seq);
      return at;
    };
    /** A cut ending `after` ms past `at`, its call having run 30 s. */
    const cutAt = (s: string, at: number, after: number) => cut(s, p, iso(at + after - 30_000));
    const lost = { kind: "mid_turn", cause: "runner_died" };
    // A hub server started as leader at t0.
    await leaderStarted(conn, iso(0));
    const rows = [
      // a: the hub took its process 3 s before the cut; b: 12 s before.
      cutAt(a, await event(a, "process_taken", { why: "lingered" }, 10 * 60_000), 3_000),
      cutAt(b, await event(b, "process_taken", { why: "lingered" }, 10 * 60_000), 12_000),
      // c: its runner read as dead 2 min after the start, and the cut 80 s after that.
      cutAt(c, await event(c, "runner_lost", lost, 2 * 60_000), 80_000),
      // d: read as dead 20 min after it, with no start near: its pod went silent by itself, as far as afk knows.
      cutAt(d, await event(d, "runner_lost", lost, 20 * 60_000), 80_000),
      // e: read as dead after the start, but the cut came 150 s after the read.
      cutAt(e, await event(e, "runner_lost", lost, 2 * 60_000), 150_000),
      // f: taken 2 s before the cut and preempted 1 s before it: the preemption is the act it keeps.
      cutAt(f, await event(f, "process_taken", { why: "spoken" }, 15 * 60_000), 2_000),
    ];
    await store.recordGatewayRequests(rows, rows.map((r) => meterRowOf(r)!));
    const preempted = endOf(rows[5], -1_000);
    await store.appendSessionEvent(f, "pod_ended", { reason: "preempted", at: preempted });
    const old = await meter(rows);

    expect(await store.repricePreempted([a, b, c, d, e, f])).toBe(3);
    const got = await meter(rows);
    for (const i of [0, 2, 5]) expect(got.get(rows[i].ref)).toMatchObject({ output: 6_000, usd: expect.closeTo(opus(6_000), 9) });
    for (const i of [1, 3, 4]) expect(got.get(rows[i].ref)).toEqual(old.get(rows[i].ref));
    const acts = new Map(
      (
        (await conn.db
          .prepare(`SELECT ref, floored_by, floored_at FROM model_meter WHERE ref IN (SELECT json_array_elements_text(@refs::json))`)
          .all({ refs: JSON.stringify(rows.map((r) => r.ref)) })) as { ref: string; floored_by: string | null; floored_at: string | Date | null }[]
      ).map((r) => [r.ref, { by: r.floored_by, at: r.floored_at === null ? null : new Date(r.floored_at).toISOString() }]),
    );
    expect(acts.get(rows[0].ref)).toEqual({ by: "process_taken", at: iso(10 * 60_000) });
    expect(acts.get(rows[2].ref)).toEqual({ by: "runner_lost", at: iso(2 * 60_000) });
    expect(acts.get(rows[5].ref)).toEqual({ by: "pod_ended", at: preempted });
    for (const i of [1, 3, 4]) expect(acts.get(rows[i].ref)).toEqual({ by: null, at: null });
  });
});

describe("the migration's re-price of the rows since 9 Nov 2026 (AFK-7292)", () => {
  it("lowers only preempted Opus 5.5 cuts the gateway never read fast mode on, and their metered rows, never raising one", async () => {
    const { conn, store, p, session, meter, metered } = await world();
    const [a, b, c] = await Promise.all(["a", "b", "c"].map(session));
    // Lines from before the gateway read fast mode or kept the body's models.
    const before = { fast: undefined };
    const rows = [
      // a: a preempted cut, then one before any answer, then the CLI's retry on Opus 5.5.
      cut(a, p, "2026-11-13T10:00:00.000Z", before),
      cut(a, p, "2026-11-13T10:05:00.000Z", { ...before, model: null, status: 0, outputTokens: 0 }, { bytesOut: 0, ms: 2_000 }),
      cut(a, p, "2026-11-13T10:06:00.000Z", { ...before, complete: true, outputTokens: 500 }, { details: "via_upstream", ms: 4_000 }),
      // b: a cut whose ceiling is already below its floor, preempted: it stays.
      cut(b, p, "2026-11-13T10:00:00.000Z", { ...before, maxTokens: 1_000 }),
      // c: a pod's own hang-up, and a cut the gateway made, neither preempted.
      cut(c, p, "2026-11-13T10:00:00.000Z", before),
      cut(c, p, "2026-11-13T11:00:00.000Z", before, { details: "downstream_local_disconnect(filter_chain_is_being_removed)" }),
    ];
    await store.recordGatewayRequests(rows, rows.map((r) => meterRowOf(r)!));
    for (const [s, i] of [[a, 0], [a, 1], [b, 3]] as const) await store.appendSessionEvent(s, "pod_ended", { reason: "preempted", at: endOf(rows[i], -1_000) });
    const old = await meter(rows);
    const ceilings = old.get(rows[0].ref)!.usd + old.get(rows[1].ref)!.usd;
    await store.recordSpend({ source: "session", at: "2026-11-13T10:10:00.000Z", sessionId: a, productId: p, costUsd: old.get(rows[2].ref)!.usd });
    await store.recordSpend({ source: "session", at: "2026-11-13T10:20:00.000Z", sessionId: a, productId: p, label: METERED_LABEL, costUsd: ceilings });

    // Live, a row the gateway never read fast mode on keeps its ceiling.
    expect(await repricePreemptedCuts(overDriver(await conn.db.driver), { since: REPRICE_FROM, sessions: [a, b, c], unread: "ceiling" })).toBe(0);
    expect(await repricePreemptedCuts(overDriver(await conn.db.driver), { since: REPRICE_FROM, sessions: [a, b, c], unread: "not_fast" })).toBe(2);

    const got = await meter(rows);
    expect(got.get(rows[0].ref)).toMatchObject({ output: 6_000, usd: expect.closeTo(opus(6_000), 9) });
    // Cut before any answer: priced on the retry's model, 2 s at 200 tokens a second.
    expect(got.get(rows[1].ref)).toMatchObject({ model: "claude-opus-5-5", output: 400, usd: expect.closeTo(opus(400), 9) });
    for (const i of [2, 3, 4, 5]) expect(got.get(rows[i].ref)).toEqual(old.get(rows[i].ref));
    expect(await metered(a)).toEqual([expect.closeTo(opus(6_000) + opus(400), 9)]);
    expect(await metered(b)).toEqual([]);

    // A second run changes nothing.
    expect(await repricePreemptedCuts(overDriver(await conn.db.driver), { since: REPRICE_FROM, sessions: [a, b, c], unread: "not_fast" })).toBe(0);
  });
});

describe("the migration's re-price of the hub's acts since 9 Nov 2026 (AFK-8849)", () => {
  it("lowers the cuts AFK-7292's step left after a take of the process, marks them, and changes nothing a second time", async () => {
    const { conn, store, p, session, meter, metered } = await world();
    const a = await session("a");
    const before = { fast: undefined };
    const row = cut(a, p, "2026-11-15T14:54:40.000Z", before);
    await store.recordGatewayRequests([row], [meterRowOf(row)!]);
    const taken = await store.appendSessionEvent(a, "process_taken", { why: "lingered" });
    await conn.db.prepare(`UPDATE session_events SET created_at = ?::timestamptz WHERE seq = ?`).run(endOf(row, -2_200), taken.seq);
    const ceiling = (await meter([row])).get(row.ref)!.usd;
    await store.recordSpend({ source: "session", at: "2026-11-15T15:00:00.000Z", sessionId: a, productId: p, label: METERED_LABEL, costUsd: ceiling });
    const driver = overDriver(await conn.db.driver);

    // AFK-7292's step, as it ran: the preemption alone.
    expect(await repricePreemptedCuts(driver, { since: REPRICE_FROM, unread: "not_fast", records: "preemptions" })).toBe(0);
    expect(await repricePreemptedCuts(driver, { since: REPRICE_FROM, unread: "not_fast" })).toBe(1);
    expect((await meter([row])).get(row.ref)).toMatchObject({ output: 6_000, usd: expect.closeTo(opus(6_000), 9) });
    const mark = (await conn.db.prepare(`SELECT floored_by, floored_at FROM model_meter WHERE ref = ?`).get(row.ref)) as { floored_by: string; floored_at: string | Date };
    expect({ by: mark.floored_by, at: new Date(mark.floored_at).toISOString() }).toEqual({ by: "process_taken", at: endOf(row, -2_200) });
    expect(await metered(a)).toEqual([expect.closeTo(opus(6_000), 9)]);
    expect(await repricePreemptedCuts(driver, { since: REPRICE_FROM, unread: "not_fast" })).toBe(0);
  });
});

describe("the migration's re-price of the models given a top rate since 9 Nov 2026 (AFK-8850)", () => {
  it("lowers the preempted cuts on Sonnet 5.5, Haiku 5.5 and Opus 5.6 the earlier steps left, and changes nothing a second time", async () => {
    const { conn, store, p, session, meter, metered } = await world();
    const [a, b, c, d] = await Promise.all(["a", "b", "c", "d"].map(session));
    const before = { fast: undefined };
    const rows = [
      cut(a, p, "2026-11-13T10:00:00.000Z", { ...before, model: "claude-sonnet-5-5" }),
      cut(b, p, "2026-12-17T03:50:00.000Z", { model: "claude-haiku-5-5" }),
      cut(c, p, "2026-12-29T05:23:00.000Z", { model: "claude-opus-5-6" }),
      // d: on Haiku 4.5, never read, so it keeps its ceiling.
      cut(d, p, "2026-12-17T03:50:00.000Z", { model: "claude-haiku-4-5-20251001" }),
    ];
    await store.recordGatewayRequests(rows, rows.map((r) => meterRowOf(r)!));
    for (const [s, i] of [[a, 0], [b, 1], [c, 2], [d, 3]] as const) await store.appendSessionEvent(s, "pod_ended", { reason: "preempted", at: endOf(rows[i], -1_000) });
    const old = await meter(rows);
    await store.recordSpend({ source: "session", at: "2026-11-13T10:20:00.000Z", sessionId: a, productId: p, label: METERED_LABEL, costUsd: old.get(rows[0].ref)!.usd });
    const driver = overDriver(await conn.db.driver);

    expect(await repricePreemptedCuts(driver, { since: REPRICE_FROM, unread: "not_fast" })).toBe(3);
    const got = await meter(rows);
    // 30 s at 280, 460 and 200 tokens a second; Sonnet 5.5 is $0.10 and $10 a million, Haiku 5.5 $0.01 and $0.50.
    const sonnet = (100_000 * 0.1 + 8_400 * 10) / 1e6;
    expect(got.get(rows[0].ref)).toMatchObject({ model: "claude-sonnet-5-5", output: 8_400, usd: expect.closeTo(sonnet, 9) });
    expect(got.get(rows[1].ref)).toMatchObject({ model: "claude-haiku-5-5", output: 13_800, usd: expect.closeTo((100_000 * 0.01 + 13_800 * 0.5) / 1e6, 9) });
    expect(got.get(rows[2].ref)).toMatchObject({ model: "claude-opus-5-6", output: 6_000 });
    expect(got.get(rows[3].ref)).toEqual(old.get(rows[3].ref));
    expect(await metered(a)).toEqual([expect.closeTo(sonnet, 9)]);
    expect(await repricePreemptedCuts(driver, { since: REPRICE_FROM, unread: "not_fast" })).toBe(0);
  });
});
