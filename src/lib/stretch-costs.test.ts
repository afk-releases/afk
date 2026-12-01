import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openStore } from "./store/index";
import { TEST_DB } from "./store/test-store";
import { readGatewayRequest, type GatewayRequestRow } from "./gateway/log";
import { meterRowOf, type MeterRow } from "./gateway/meter";
import { log } from "./log";
import type { TodoSize } from "./domain/todos";
import {
  forgetStretchCosts,
  keptStretchCosts,
  readStretchCosts,
  stretchCostNow,
  stretchCostOf,
  stretchCostsAt,
  stretchCostsClock,
  STRETCH_GAP_MS,
  STRETCH_WEEK_MS,
} from "./stretch-costs";

const MIN = 60_000;
const HOUR = 60 * MIN;
// The moment read. Nothing here reads the wall clock: every time is handed in.
const T = Date.parse("2026-10-20T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

let n = 0;
// One model call through the gateway, metered at list for `outputTokens`.
const call = (session: string, at: number, job: string, outputTokens = 100_000): GatewayRequestRow =>
  readGatewayRequest("cell1", "afk-gateway-abc", {
    ref: `${randomBytes(12).toString("hex")}${(++n).toString(16).padStart(8, "0")}`,
    at: iso(at),
    layer: "model-in",
    session,
    client: "c1",
    product: "p1",
    job,
    host: "gw:8080",
    method: "POST",
    path: "/v1/messages",
    status: 200,
    verdict: "allowed",
    details: "via_upstream",
    bytesIn: 100,
    bytesOut: 2000,
    ms: 12,
    meter: {
      spend: 1, account: "acct-a", model: "claude-opus-5-5", status: 200, inputTokens: 0, outputTokens,
      cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, webSearches: 0, maxTokens: 32000, complete: true,
    },
  })!;
const usdOf = (row: GatewayRequestRow) => meterRowOf(row)!.cost_usd;

type Store = ReturnType<typeof openStore>;
const record = (store: Store, rows: GatewayRequestRow[]) => store.recordGatewayRequests(rows, rows.map(meterRowOf).filter((m): m is MeterRow => m !== null));
const weekRead = (store: Store) => store.meterStretches({ from: iso(T - STRETCH_WEEK_MS - STRETCH_GAP_MS), to: iso(T) });

async function doSession(store: Store, size: TodoSize | null) {
  const client = await store.createClient(`Acme ${randomBytes(4).toString("hex")}`);
  const product = await store.createProduct(`Widget ${randomBytes(4).toString("hex")}`, { clientId: client.id });
  const todo = await store.createTodo(product.id, "Do it", { creator: "human" });
  if (size) await store.setTodoReading(todo.id, { kind: "feature", size, landsCode: true, reason: null, model: "Sonnet" });
  return (await store.createSession("todo", todo.id, "Do", "do")).id;
}

afterEach(() => {
  forgetStretchCosts();
  vi.restoreAllMocks();
});

describe("a stretch of a job's work, read from the gateway's meter (AFK-12488)", () => {
  it("cuts a session's calls at a gap of 60 minutes, never at 59, and gives a Do's stretch its todo's size", async () => {
    const store = openStore(TEST_DB);
    const sid = await doSession(store, "M");
    const at = T - 6 * HOUR;
    const rows = [call(sid, at, "do"), call(sid, at + 59 * MIN, "do", 200_000), call(sid, at + 119 * MIN, "do", 300_000)];
    await record(store, rows);
    const got = (await weekRead(store)).filter((s) => s.sessionId === sid);
    expect(got).toEqual([
      { sessionId: sid, job: "do", size: "M", startAt: at, endAt: at + 59 * MIN, usd: expect.closeTo(usdOf(rows[0]) + usdOf(rows[1]), 9) },
      { sessionId: sid, job: "do", size: "M", startAt: at + 119 * MIN, endAt: at + 119 * MIN, usd: expect.closeTo(usdOf(rows[2]), 9) },
    ]);
  });

  it("counts a stretch only once it has ended before the moment read, and only where it started inside the week", async () => {
    const store = openStore(TEST_DB);
    const ended = "s-ended", running = "s-running", old = "s-old";
    const rows = [
      // Its last call an hour before the moment: ended.
      call(ended, T - 90 * MIN, "verify"),
      call(ended, T - HOUR, "verify"),
      // Its last call 59 minutes before: still running, with more to spend.
      call(running, T - 59 * MIN, "verify", 900_000),
      // Started a minute before the week: not counted, nor is its tail inside the week.
      call(old, T - STRETCH_WEEK_MS - MIN, "verify", 900_000),
      call(old, T - STRETCH_WEEK_MS + 30 * MIN, "verify", 900_000),
    ];
    await record(store, rows);
    const costs = stretchCostsAt(await weekRead(store), T);
    expect(costs.stretches).toBe(1);
    expect(costs.all).toBeCloseTo(usdOf(rows[0]) + usdOf(rows[1]), 9);
    // An hour later the running one has ended too.
    expect(stretchCostsAt(await store.meterStretches({ from: iso(T - STRETCH_WEEK_MS), to: iso(T + HOUR) }), T + HOUR).stretches).toBe(2);
  });

  it("reads a job's own mean from 20 stretches, every job's below that, and per size for a Do", async () => {
    const store = openStore(TEST_DB);
    const doM = await doSession(store, "M");
    const doS = await doSession(store, "S");
    // One call a stretch, two hours apart: 20 Verify stretches, 19 an exploration's, 20 of a Do of size M and 5 of size S.
    const each = (sid: string, job: string, count: number, tokens: number) =>
      Array.from({ length: count }, (_, k) => call(sid, T - 3 * HOUR - k * 2 * HOUR, job, tokens));
    const verify = each("s-verify", "verify", 20, 100_000);
    const explore = each("s-explore", "explore", 19, 300_000);
    const m = each(doM, "do", 20, 200_000);
    const s = each(doS, "do", 5, 50_000);
    await record(store, [...verify, ...explore, ...m, ...s]);
    const costs = stretchCostsAt(await weekRead(store), T);
    const mean = (rows: GatewayRequestRow[]) => rows.reduce((a, r) => a + usdOf(r), 0) / rows.length;
    const all = mean([...verify, ...explore, ...m, ...s]);
    expect(costs.stretches).toBe(64);
    expect(costs.all).toBeCloseTo(all, 9);
    expect(stretchCostOf(costs, "verify")).toBeCloseTo(mean(verify), 9);
    // 19 stretches: every job's mean.
    expect(stretchCostOf(costs, "explore")).toBeCloseTo(all, 9);
    expect(stretchCostOf(costs, "do", "M")).toBeCloseTo(mean(m), 9);
    expect(stretchCostOf(costs, "do", "S")).toBeCloseTo(all, 9);
    // A Do on an unsized todo reads every Do's mean, here from 25.
    expect(stretchCostOf(costs, "do", null)).toBeCloseTo(mean([...m, ...s]), 9);
    expect(stretchCostOf(costs, "tech_lead")).toBeCloseTo(all, 9);
  });

  it("gives no estimate with no stretch in the week", async () => {
    const store = openStore(TEST_DB);
    // One stretch ended a day before the week, one still running: neither counts.
    await record(store, [call("s-before", T - STRETCH_WEEK_MS - 24 * HOUR, "verify"), call("s-now", T - 10 * MIN, "verify")]);
    const costs = stretchCostsAt(await weekRead(store), T);
    expect(costs.stretches).toBe(0);
    expect(costs.all).toBeNull();
    expect(stretchCostOf(costs, "do", "M")).toBeNull();
    expect(stretchCostOf(costs, "verify")).toBeNull();
  });

  it("keeps each read, keeps the last good one through a failed read, and logs the failure once", async () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const store = openStore(TEST_DB);
    await record(store, Array.from({ length: 20 }, (_, k) => call("s-kept", T - 3 * HOUR - k * 2 * HOUR, "verify")));
    expect(stretchCostNow("verify")).toBeNull();
    const good = await readStretchCosts(T, store.meterStretches);
    expect(good?.stretches).toBe(20);
    expect(keptStretchCosts()).toBe(good);
    expect(stretchCostNow("verify")).toBeCloseTo(good!.all!, 9);

    const broken = () => Promise.reject(new Error("the store is away"));
    expect(await readStretchCosts(T + HOUR, broken)).toBe(good);
    expect(await readStretchCosts(T + 2 * HOUR, broken)).toBe(good);
    expect(warn).toHaveBeenCalledTimes(1);
    // A good read again, and the next failure is logged again.
    await readStretchCosts(T, store.meterStretches);
    await readStretchCosts(T + HOUR, broken);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("is read hourly on the hub's leader", () => {
    expect(stretchCostsClock).toMatchObject({ everyMs: HOUR, on: "hub" });
  });
});
