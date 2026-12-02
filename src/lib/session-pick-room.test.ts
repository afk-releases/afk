import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAccount } from "./store/bound/accounts";
import { createClient } from "./store/bound/clients";
import { recordLimitReading } from "./store/bound/limit-readings";
import { setPool } from "./store/bound/pools";
import { createProduct, getTodo } from "./store/bound/products";
import { appendSessionEvent, createSession, setSessionSpawnAccount } from "./store/bound/sessions";
import { createTodo } from "./store/bound/todo-writes";
import { BY_HUMAN } from "./domain/todos";
import { roomKeptLine } from "./hold-words";
import { readPools } from "./pool-read";
import { roomFitOf } from "./ready-sweep";
import { forgetRoom, readRoom } from "./room-reading";
import { accountForSession, pickForSession } from "./session-pick";
import type { MeterHolder } from "./store/meter-stretches";
import { forgetStretchCosts, readStretchCosts } from "./stretch-costs";

// Every account's week at $10 a point, its five hours unpriced (AFK-12491's fit reads both from the rate books).
vi.mock("./projection-pool-read", async (importOriginal) => {
  const real = await importOriginal<typeof import("./projection-pool-read")>();
  return {
    ...real,
    usdPerPointOf: async (ids: readonly string[]) => new Map(ids.map((id) => [id, 10])),
    usdPerFiveHourPointOf: async () => new Map<string, number>(),
  };
});

/**
 * The fit at its callers (AFK-12491, its plan's Derived 7): the spawn's pick
 * with room kept for the sessions running on each account, the warm keep
 * first, and the ready sweep's admission reading the same pick.
 */

const DAY = 24 * 60 * 60_000;

async function aPool() {
  const n = Math.random().toString(36).slice(2);
  const soon = await createAccount(`A soon ${n}`, `/tokens/soon-${n}`, { provider: "subscription" });
  const last = await createAccount(`Z last ${n}`, `/tokens/last-${n}`, { provider: "subscription" });
  const client = await createClient(`Room ${n}`);
  await setPool({ kind: "client", id: client.id }, [{ accountId: soon.id }, { accountId: last.id }]);
  // Both halfway through their weeks, A's resetting first: 50 points, or $500, of room each.
  await recordLimitReading({ accountId: soon.id, window: "seven_day", resetsAt: new Date(Date.now() + 2 * DAY).toISOString(), utilization: 0.5 });
  await recordLimitReading({ accountId: last.id, window: "seven_day", resetsAt: new Date(Date.now() + 3 * DAY).toISOString(), utilization: 0.5 });
  const product = await createProduct(`Room ${n}`, { clientId: client.id });
  return { soon, last, client, product };
}

/** Sessions running on `accountId` holding `usd` of it, as the meter's reading gives them. */
async function running(accountId: string, usd: number) {
  const now = Date.now();
  const h: MeterHolder = { sessionId: `run-${Math.random()}`, job: "verify", size: null, todoId: null, accountId, lastCallAt: now - 60_000, stretchUsd: 1_000, recentUsd: usd, canRunAgain: true };
  await readRoom(now, { holders: async () => [h], ended: async () => new Set<string>() });
}

beforeEach(async () => {
  // Every job's stretch at $10, so a Do's estimate is $13 at the mean plus 30%.
  const now = Date.now();
  await readStretchCosts(now, async () => [{ sessionId: "x", job: "verify", size: null, startAt: now - 3 * 3_600_000, endAt: now - 2 * 3_600_000, usd: 10 }]);
});
afterEach(() => {
  forgetRoom();
  forgetStretchCosts();
});

describe("the fit at a spawn (AFK-12491)", () => {
  it("passes over an account whose room its running sessions keep, and picks as before without it", async () => {
    const { soon, last, product } = await aPool();
    const session = await createSession("product", product.id, "Explore");
    await running(soon.id, 495);
    expect((await pickForSession(session.id, { room: {}, holder: false })).account?.id).toBe(last.id);
    expect((await pickForSession(session.id, { holder: false })).account?.id).toBe(soon.id);
  });

  it("gives the first account with room where none fits, so a spawn never waits on a reservation", async () => {
    const { soon, last, product } = await aPool();
    const session = await createSession("product", product.id, "Explore");
    await running(soon.id, 495);
    await readRoom(Date.now(), {
      holders: async () => [soon.id, last.id].map((accountId, i) => ({ sessionId: `run-${i}`, job: "verify", size: null, todoId: null, accountId, lastCallAt: Date.now() - 60_000, stretchUsd: 1_000, recentUsd: 495, canRunAgain: true })),
      ended: async () => new Set<string>(),
    });
    expect((await accountForSession(session.id, { room: {}, holder: false })).id).toBe(soon.id);
  });

  it("keeps a warm session on its account however much room its running sessions keep there", async () => {
    const { soon, last, product } = await aPool();
    const session = await createSession("product", product.id, "Explore");
    await setSessionSpawnAccount(session.id, last.id);
    await appendSessionEvent(session.id, "sdk", { type: "assistant", message: { model: "claude-opus-5-5", content: [] } });
    await running(last.id, 495);
    expect((await pickForSession(session.id, { room: {}, holder: false })).account?.id).toBe(last.id);
    expect(soon.id).not.toBe(last.id);
  });
});

describe("the fit as the ready sweep's admission reads it (AFK-12491)", () => {
  it("holds a fresh Do no account fits, in R's words at the pool's level, and fits one where an account has room", async () => {
    const { soon, last, client, product } = await aPool();
    const todo = (await getTodo((await createTodo(product.id, "Build it", BY_HUMAN)).id))!;
    const pools = await readPools();
    await running(soon.id, 495);
    expect(await roomFitOf(todo, "start", pools, Date.now())).toEqual({ accountId: last.id, usd: 13, sessionId: null });
    await readRoom(Date.now(), {
      holders: async () => [soon.id, last.id].map((accountId, i) => ({ sessionId: `run-${i}`, job: "verify", size: null, todoId: null, accountId, lastCallAt: Date.now() - 60_000, stretchUsd: 1_000, recentUsd: 495, canRunAgain: true })),
      ended: async () => new Set<string>(),
    });
    expect(await roomFitOf(todo, "start", pools, Date.now())).toEqual({ held: roomKeptLine(client.name) });
  });

  it("never holds the revive of a Do warm on an account under its ceiling, read from the meter's reading alone", async () => {
    const { soon, last, product } = await aPool();
    const todo = (await getTodo((await createTodo(product.id, "Build it", BY_HUMAN)).id))!;
    const now = Date.now();
    const holder = (sessionId: string, accountId: string, usd: number, todoId: string | null = null): MeterHolder => ({ sessionId, job: todoId ? "do" : "verify", size: null, todoId, accountId, lastCallAt: now - 60_000, stretchUsd: 1_000, recentUsd: usd, canRunAgain: true });
    // Its Do last called on Soon within the hour; both accounts' room is kept for other sessions.
    await readRoom(now, { holders: async () => [holder("parked", soon.id, 1, todo.id), holder("r1", soon.id, 495), holder("r2", last.id, 495)], ended: async () => new Set<string>() });
    const pools = await readPools();
    expect(await roomFitOf(todo, "revive", pools, now)).toEqual({ accountId: soon.id, usd: 13, sessionId: "parked" });
    expect(await roomFitOf(todo, "start", pools, now)).toEqual({ held: expect.any(String) });
  });

});
