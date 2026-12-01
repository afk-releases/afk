import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LEASE, RENEW_MS, TTL_MS, standForLeader, type LeaderWorld } from "./leader";
import { openPgDb } from "./store/connection";
import { dispatcher } from "./store/dispatch";
import type { Driver } from "./store/driver-types";
import { ASIDE_TIMEOUT_MS, RESERVE_FROM, sourceOf } from "./store/driver";
import { makeLeases } from "./store/leases";
import { requestNote, withRequestNote } from "./request-note";

/**
 * A takeover whose statements fill the store's pool (AFK-6139), over the
 * real store, its dispatcher, the lease's statements and the leader, with
 * stand-in connections on the suite's fake clock. On a hub, snctq and h76qb
 * lost the lease on 10 Nov 2026 with their threads free while the pool's
 * queue held their renewals; afk-pg still answered the standby. On 9 Nov
 * g9bkz answered no look for 40 s while its timers ran.
 */

/** How a pool connection answers: after `ms`, or never. */
type Answering = { ms: number } | "never";

function aStore(size: number, answering: (text: string) => Answering) {
  // As the driver hands statements out (`driver.ts`).
  const lanes = dispatcher(size, { sourceOf, reserve: size >= RESERVE_FROM ? 1 : 0 });
  const sent: { lane: number; text: string }[] = [];
  const answer = (text: string) => ({
    rows: /server_leases/.test(text) && /RETURNING holder/.test(text) ? [{ holder: "me" }] : [],
    count: /server_leases/.test(text) ? 1 : 0,
  });
  const run = (text: string) =>
    lanes.run(requestNote(), (lane) => {
      sent.push({ lane, text });
      // The connection of its own answers at once; the pool's as the test says.
      if (lane < 0) return Promise.resolve(answer(text));
      const a = answering(text);
      if (a === "never") return new Promise<never>(() => {});
      return new Promise<ReturnType<typeof answer>>((resolve) => setTimeout(() => resolve(answer(text)), a.ms));
    });
  const driver: Driver = {
    channel: "afk_write",
    pool: size,
    query: (text) => run(text),
    exec: async () => {},
    explain: async () => ({}),
    begin: (fn) => lanes.hold(() => fn(driver)),
    listen: async () => async () => {},
    close: async () => {},
    answeredAt: () => lanes.answeredAt?.() ?? Date.now(),
  };
  const db = openPgDb(async () => driver, { migrate: async () => {}, notify: false });
  return { db, sent, lanes, leases: makeLeases(db) };
}

/** The store migrated (nothing to run) and its schema's reach read, on the fake clock. */
async function ready(store: ReturnType<typeof aStore>): Promise<void> {
  const r = store.db.ready;
  await vi.advanceTimersByTimeAsync(2_100);
  await r;
}

/** The leader on the suite's fake clock, its lease in `store`. */
function lead(store: ReturnType<typeof aStore>, takeOver: () => Promise<void>) {
  const exits: number[] = [];
  const log: string[] = [];
  const world: LeaderWorld = {
    take: (holder, ttlMs) => store.leases.takeLease(LEASE, holder, ttlMs),
    release: (holder) => store.leases.releaseLease(LEASE, holder),
    answeredAt: () => store.leases.poolAnsweredAt(),
    publish: async () => {},
    exit: (code) => void exits.push(code),
    now: () => Date.now(),
    every: (ms, fn) => {
      const t = setInterval(fn, ms);
      return { stop: () => clearInterval(t) };
    },
    after: (ms, fn) => void setTimeout(fn, ms),
    onTerm: () => {},
    log: (line) => void log.push(line),
  };
  const leading = standForLeader(world, { takeOver, lead: async () => {} }, "me");
  return { exits, log, leading };
}

/** `n` statements outside any request, as a takeover's and the clocks' are, none awaited. */
function fill(store: ReturnType<typeof aStore>, n: number): void {
  for (let i = 0; i < n; i++) void store.db.prepare(`SELECT ${i} AS takeover`).all().catch(() => {});
}

describe("a takeover that fills the store's pool (AFK-6139)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("keeps the lease while every connection is busy with slow statements that answer, and a queue longer than the hold waits", async () => {
    // Ten connections, each statement 2 s: 400 statements are 80 s of queue.
    const store = aStore(10, () => ({ ms: 2_000 }));
    await ready(store);
    const l = lead(store, async () => fill(store, 400));
    await vi.advanceTimersByTimeAsync(4 * TTL_MS);
    expect(store.lanes.queued).toBeGreaterThan(0);
    expect(l.exits).toEqual([]);
    expect(l.leading.leading()).toBe(true);
    // Every renewal went down the connection of its own, and nothing else did.
    const aside = store.sent.filter((s) => s.lane < 0);
    expect(aside.length).toBeGreaterThanOrEqual(Math.floor((4 * TTL_MS) / RENEW_MS));
    expect(aside.every((s) => /server_leases/.test(s.text))).toBe(true);
    expect(store.sent.filter((s) => /takeover/.test(s.text)).every((s) => s.lane >= 0)).toBe(true);
  });

  it("answers a person's look while every connection is busy with slow statements and a queue longer than the hold waits", async () => {
    // The takeover's and the clocks' statements outside any request, and a runner's calls, 2 s each; a look's 5 ms.
    const store = aStore(10, (text) => ({ ms: /a_look/.test(text) ? 5 : 2_000 }));
    await ready(store);
    const l = lead(store, async () => {
      fill(store, 300);
      for (let i = 0; i < 100; i++) {
        void withRequestNote({ source: "line", statements: 0, bytes: null }, () => store.db.prepare(`SELECT ${i} AS runner_call`).all()).catch(() => {});
      }
    });
    await vi.advanceTimersByTimeAsync(TTL_MS);
    expect(store.lanes.queued).toBeGreaterThan(300);
    const asked = Date.now();
    let answeredIn = -1;
    void withRequestNote({ source: "person", statements: 0, bytes: null }, () => store.db.prepare("SELECT 1 AS a_look").get()).then(() => {
      answeredIn = Date.now() - asked;
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(answeredIn).toBeGreaterThanOrEqual(0);
    expect(answeredIn).toBeLessThan(100);
    await vi.advanceTimersByTimeAsync(2 * TTL_MS);
    expect(l.exits).toEqual([]);
    expect(l.leading.leading()).toBe(true);
    // The takeover still moves on the other nine while people look: 9 connections at 2 s each for 30 s.
    expect(store.sent.filter((s) => /takeover/.test(s.text)).length).toBeGreaterThanOrEqual(130);
  });

  it("lets the lease go within the hold when the pool answers nothing while statements wait", async () => {
    let wedged = false;
    const store = aStore(10, () => (wedged ? "never" : { ms: 1 }));
    await ready(store);
    const l = lead(store, async () => {
      wedged = true;
      fill(store, 20);
    });
    const wedgedAt = Date.now();
    await vi.advanceTimersByTimeAsync(TTL_MS - RENEW_MS + 100);
    expect(l.exits).toEqual([1]);
    expect(Date.now() - wedgedAt).toBeLessThanOrEqual(TTL_MS - RENEW_MS + 100);
    expect(l.log).toContain("the store's pool has answered nothing for 10 s, though the lease's own connection renewed it, so this server stops and comes back as a standby");
  });

  it("sends only the lease's own statements aside: one awaited after it in the same chain goes to the pool", async () => {
    const store = aStore(2, () => ({ ms: 1 }));
    await ready(store);
    const from = store.sent.length;
    const p = (async () => {
      await store.leases.takeLease(LEASE, "me", TTL_MS);
      await store.db.prepare("SELECT 1 AS after_the_lease").get();
      await store.leases.notePod("pod-a", "me", 30_000);
      await store.leases.releaseLease(LEASE, "me");
    })();
    await vi.advanceTimersByTimeAsync(10);
    await p;
    expect(store.sent.slice(from).map((s) => [s.lane < 0 ? "aside" : "pool", /after_the_lease/.test(s.text) ? "after" : "lease"])).toEqual([
      ["aside", "lease"],
      ["pool", "after"],
      ["aside", "lease"],
      ["aside", "lease"],
    ]);
  });

  it("ends a statement aside at the hold's remainder, since a renewal answered later decides nothing", () => {
    expect(ASIDE_TIMEOUT_MS).toBe(TTL_MS - RENEW_MS);
  });
});
