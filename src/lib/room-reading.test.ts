import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openStore } from "./store/index";
import { TEST_DB } from "./store/test-store";
import { readGatewayRequest, type GatewayRequestRow } from "./gateway/log";
import { meterRowOf, type MeterRow } from "./gateway/meter";
import { log } from "./log";
import { BY_PLATFORM } from "./domain/todos";
import { RESERVATION_MS } from "./account-room";
import { forgetRoom, holdingNow, pendPick, readRoom, reservedNow, ROOM_LOOK_BACK_MS, ROOM_READ_MS, roomAsk, type RoomReads } from "./room-reading";
import type { MeterHolder } from "./store/meter-stretches";
import { forgetStretchCosts, readStretchCosts } from "./stretch-costs";

/** The reservations as afk reads them (AFK-12491, its plan's Derived 6), and the store's read of the sessions holding them. */

const MIN = 60_000;
const HOUR = 60 * MIN;
// The moment read. Nothing here reads the wall clock: every time is handed in.
const T = Date.parse("2026-12-01T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

let n = 0;
// One model call through the gateway on `account`, metered at list for `outputTokens`.
const call = (session: string, at: number, job: string, account = "acct-a"): GatewayRequestRow =>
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
      spend: 1, account, model: "claude-opus-5-5", status: 200, inputTokens: 0, outputTokens: 100_000,
      cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, webSearches: 0, maxTokens: 32000, complete: true,
    },
  })!;
const usdOf = (row: GatewayRequestRow) => meterRowOf(row)!.cost_usd;

type Store = ReturnType<typeof openStore>;
const record = (store: Store, rows: GatewayRequestRow[]) => store.recordGatewayRequests(rows, rows.map(meterRowOf).filter((m): m is MeterRow => m !== null));
const holdersAt = (store: Store, at: number) => store.meterHolders({ to: iso(at), back: iso(at - ROOM_LOOK_BACK_MS), recent: iso(at - 30 * MIN) });

async function doSession(store: Store) {
  const client = await store.createClient(`Acme ${randomBytes(4).toString("hex")}`);
  const product = await store.createProduct(`Widget ${randomBytes(4).toString("hex")}`, { clientId: client.id });
  const todo = await store.createTodo(product.id, "Do it", { creator: "human" });
  await store.setTodoReading(todo.id, { kind: "feature", size: "M", landsCode: true, reason: null, model: "Sonnet" });
  return { todo, sid: (await store.createSession("todo", todo.id, "Do", "do")).id };
}

const holder = (over: Partial<MeterHolder>): MeterHolder => ({
  sessionId: "s1", job: "verify", size: null, todoId: null, accountId: "a", lastCallAt: T - MIN, stretchUsd: 0, recentUsd: 0, canRunAgain: true, ...over,
});
const reads = (holders: MeterHolder[] | (() => Promise<MeterHolder[]>), ended: (id: string) => boolean = () => false): RoomReads => ({
  holders: typeof holders === "function" ? holders : async () => holders,
  ended: async (ids) => new Set(ids.filter(ended)),
});

/** Every job's stretch at $10: one verify stretch, read an hour after it ended. */
async function tenDollarStretches() {
  await readStretchCosts(T, async () => [{ sessionId: "x", job: "verify", size: null, startAt: T - 3 * HOUR, endAt: T - 2 * HOUR, usd: 10 }]);
}

afterEach(() => {
  forgetRoom();
  forgetStretchCosts();
  vi.restoreAllMocks();
});

describe("the store's read of the sessions holding room (AFK-12491)", () => {
  it("reads each session's work with a call in the last hour: its current stretch cut at an hour's gap, its last 30 minutes, and its newest call's account", async () => {
    const store = openStore(TEST_DB);
    const { sid } = await doSession(store);
    const old = call(sid, T - 3 * HOUR, "do", "acct-a");
    const a = call(sid, T - 100 * MIN, "do", "acct-a");
    const b = call(sid, T - 50 * MIN, "do", "acct-a");
    const c = call(sid, T - 10 * MIN, "do", "acct-b");
    await record(store, [old, a, b, c]);
    const got = (await holdersAt(store, T)).filter((h) => h.sessionId === sid);
    expect(got).toEqual([
      {
        sessionId: sid,
        job: "do",
        size: "M",
        todoId: expect.any(String),
        accountId: "acct-b",
        lastCallAt: T - 10 * MIN,
        stretchUsd: expect.closeTo(usdOf(a) + usdOf(b) + usdOf(c), 9),
        recentUsd: expect.closeTo(usdOf(c), 9),
        canRunAgain: true,
      },
    ]);
  });

  it("leaves out a session whose last call is an hour old", async () => {
    const store = openStore(TEST_DB);
    await record(store, [call("s-quiet", T - HOUR - MIN, "verify")]);
    expect((await holdersAt(store, T)).filter((h) => h.sessionId === "s-quiet")).toEqual([]);
  });

  it("reads a session that ended as unable to run again, unless its open todo has a rest or a wait standing, and never once its todo closed", async () => {
    const store = openStore(TEST_DB);
    const ended = await doSession(store);
    const resting = await doSession(store);
    const closed = await doSession(store);
    for (const s of [ended, resting, closed]) {
      await record(store, [call(s.sid, T - 5 * MIN, "do")]);
      await store.recordSessionStatus(s.sid, "ended");
    }
    await store.setTodoRest(BY_PLATFORM, resting.todo.id, { at: iso(T + HOUR), why: "waiting", for: "blocked" });
    await store.setTodoRest(BY_PLATFORM, closed.todo.id, { at: iso(T + HOUR), why: "waiting", for: "blocked" });
    await store.setTodoState(BY_PLATFORM, closed.todo.id, "closed");
    const can = new Map((await holdersAt(store, T)).map((h) => [h.sessionId, h.canRunAgain]));
    expect([can.get(ended.sid), can.get(resting.sid), can.get(closed.sid)]).toEqual([false, true, false]);
  });
});

describe("the kept reading (AFK-12491)", () => {
  it("reserves each holder's estimate less its stretch, at the setting's margin, leaving out the asker's own", async () => {
    await tenDollarStretches();
    await readRoom(T, reads([holder({ sessionId: "s1", stretchUsd: 3 }), holder({ sessionId: "s2", accountId: "b" })]));
    // $10 + 30% = $13 a stretch.
    expect([...reservedNow(T)!]).toEqual([
      ["a", 10],
      ["b", 13],
    ]);
    expect([...reservedNow(T, "s2")!]).toEqual([["a", 10]]);
    expect([...holdingNow(T)]).toEqual([
      ["a", 1],
      ["b", 1],
    ]);
  });

  it("holds the recent floor where a session has spent past its estimate", async () => {
    await tenDollarStretches();
    await readRoom(T, reads([holder({ stretchUsd: 40, recentUsd: 25 })]));
    expect(reservedNow(T)!.get("a")).toBe(25);
  });

  it("leaves reservations out with no reading since a restart, logged once, so nothing waits for room", async () => {
    const info = vi.spyOn(log, "info").mockImplementation(() => {});
    expect(reservedNow(T)).toBeNull();
    expect(reservedNow(T)).toBeNull();
    expect(await roomAsk({ job: "do", size: "M" }, [], T, true)).toBeUndefined();
    expect(info.mock.calls.filter((c) => String(c[1]).includes("no reading of the sessions running on each account yet"))).toHaveLength(1);
  });

  it("leaves reservations out after a failed read, logged once until a read succeeds", async () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    vi.spyOn(log, "info").mockImplementation(() => {});
    await readRoom(T, reads([holder({})]));
    expect(reservedNow(T)).not.toBeNull();
    const broken = reads(async () => {
      throw new Error("the store is down");
    });
    await readRoom(T + ROOM_READ_MS, broken);
    await readRoom(T + 2 * ROOM_READ_MS, broken);
    expect(reservedNow(T + 2 * ROOM_READ_MS)).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    await readRoom(T + 3 * ROOM_READ_MS, reads([]));
    expect(reservedNow(T + 3 * ROOM_READ_MS)).not.toBeNull();
  });

  it("reads a reading four reads old as none, so a process that stopped leading waits on nothing", async () => {
    vi.spyOn(log, "info").mockImplementation(() => {});
    await readRoom(T, reads([]));
    expect(reservedNow(T + 4 * ROOM_READ_MS)).not.toBeNull();
    expect(reservedNow(T + 4 * ROOM_READ_MS + 1)).toBeNull();
  });

  it("ends a pending pick once the meter shows its session, once its session has ended, and an hour after a pick the meter never shows", async () => {
    await readRoom(T, reads([]));
    pendPick({ key: "todo-1", sessionId: "s-seen", accountId: "a", usd: 5 }, T);
    pendPick({ key: "todo-2", sessionId: "s-ended", accountId: "a", usd: 3 }, T);
    pendPick({ key: "todo-3", sessionId: "s-never", accountId: "a", usd: 2 }, T);
    expect(reservedNow(T)!.get("a")).toBe(10);
    await readRoom(T + ROOM_READ_MS, reads([holder({ sessionId: "s-seen", job: "do", accountId: "b" })], (id) => id === "s-ended"));
    expect(reservedNow(T + ROOM_READ_MS)!.get("a")).toBe(2);
    await readRoom(T + RESERVATION_MS, reads([]));
    expect(reservedNow(T + RESERVATION_MS)!.get("a")).toBeUndefined();
  });
});

describe("the pending picks a burst leaves (AFK-12491)", () => {
  it("asks the store once which of 40 picks' sessions have ended", async () => {
    await readRoom(T, reads([]));
    for (let i = 0; i < 40; i++) pendPick({ key: `todo-${i}`, sessionId: `s-${i}`, accountId: "a", usd: 1 }, T);
    const asked: string[][] = [];
    await readRoom(T + ROOM_READ_MS, { holders: async () => [], ended: async (ids) => (asked.push(ids), new Set(ids.slice(0, 10))) });
    expect(asked.map((ids) => ids.length)).toEqual([40]);
    expect(reservedNow(T + ROOM_READ_MS)!.get("a")).toBe(30);
  });
});
