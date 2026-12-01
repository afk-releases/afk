import { describe, expect, it, vi } from "vitest";
import { openPgDb } from "./connection";
import { pgliteDriver, postgresDriver } from "./driver";
import { makeIdentity } from "./identity";
import { runPgMigrations } from "./migrations";
import { makeProducts } from "./products";
import { scanGuard } from "./scan-guard";
import { makeSessions } from "./sessions";

// These open PGlite whatever the suite runs on, and a store's DDL there
// takes longer than a test is otherwise given under load.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * A session's events become visible in seq order (AFK-726). `seq` is drawn
 * at insert and a row is seen at commit, so each insert takes the session's
 * lock in its own statement before the seq is drawn: a second writer waits
 * for the first to commit, and draws the next seq after it.
 *
 * PGlite has one connection, so two writers can never overlap there; the
 * waiting is proved only on a real Postgres (`AFK_TEST_STORE=postgres`).
 */
const realPostgres = process.env.AFK_TEST_STORE === "postgres";
const HASH = "a token's hash";

function open(url = process.env.AFK_TEST_PG_URL ?? "") {
  const db = openPgDb(() => (realPostgres ? postgresDriver(url) : pgliteDriver(undefined, { pooled: true })), {
    migrate: runPgMigrations,
    guard: scanGuard,
  });
  const identity = makeIdentity(db);
  return { db, products: makeProducts(db, identity, () => false), sessions: makeSessions(db, identity) };
}

async function aSession(store: ReturnType<typeof open>) {
  const product = await store.products.createProduct(`Order ${Math.random()}`);
  const session = await store.sessions.createSession("product", product.id, "an order check");
  await store.sessions.setSessionRunner(session.id, HASH);
  return session;
}

describe.runIf(realPostgres)("a session's event inserts on a real Postgres", () => {
  it("wait for an earlier writer's commit before drawing their seq", async () => {
    const store = open();
    const session = await aSession(store);
    const driver = await store.db.driver;
    let appended: Promise<{ seq: number }> | null = null;
    let settled = false;
    const held = await driver.begin(async (tx) => {
      // Another writer, mid-transaction: the session's lock taken and its seq drawn.
      await tx.query("SELECT pg_advisory_xact_lock(726, hashtext($1))", [session.id]);
      const row = (await tx.query("INSERT INTO session_events (session_id, type, payload) VALUES ($1, 'x', '{}') RETURNING seq", [session.id])).rows[0];
      appended = store.sessions.appendSessionEvent(session.id, "status", { status: "running" });
      void appended.then(() => (settled = true));
      await new Promise((r) => setTimeout(r, 300));
      // Still waiting: it has not drawn a seq that could commit ahead of this one.
      expect(settled).toBe(false);
      return Number(row.seq);
    });
    const after = await appended!;
    expect(after.seq).toBeGreaterThan(held);
  });

  it("hold a delivery behind an earlier writer the same way", async () => {
    const store = open();
    const session = await aSession(store);
    const driver = await store.db.driver;
    let stored: Promise<{ event: { seq: number } }[]> | null = null;
    const held = await driver.begin(async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock(726, hashtext($1))", [session.id]);
      const row = (await tx.query("INSERT INTO session_events (session_id, type, payload) VALUES ($1, 'x', '{}') RETURNING seq", [session.id])).rows[0];
      stored = store.sessions.appendRunnerDelivery(session.id, HASH, [{ seq: 1, message: { type: "a" } }]);
      await new Promise((r) => setTimeout(r, 300));
      return Number(row.seq);
    });
    const [first] = await stored!;
    expect(first.event.seq).toBeGreaterThan(held);
  });
});

describe("a runner delivery", () => {
  it("stores its messages and runner_seq together, and a resend of them stores nothing", async () => {
    const store = open();
    const session = await aSession(store);
    const entries = [
      { seq: 1, message: { type: "a" } },
      { seq: 2, message: { type: "b" } },
    ];
    const stored = await store.sessions.appendRunnerDelivery(session.id, HASH, entries);
    expect(stored.map((s) => [s.seq, s.event.payload])).toEqual([
      [1, { type: "a" }],
      [2, { type: "b" }],
    ]);
    expect(stored[1].event.seq).toBeGreaterThan(stored[0].event.seq);
    expect((await store.sessions.runnerOf(session.id))?.seq).toBe(2);
    // A server that died after the statement: the runner sends the batch
    // again, with one more, and only the new one is stored.
    const again = await store.sessions.appendRunnerDelivery(session.id, HASH, [...entries, { seq: 3, message: { type: "c" } }]);
    expect(again.map((s) => s.seq)).toEqual([3]);
    const events = await store.sessions.listSessionEvents(session.id);
    expect(events.map((e) => e.payload)).toEqual([{ type: "a" }, { type: "b" }, { type: "c" }]);
    expect((await store.sessions.runnerOf(session.id))?.seq).toBe(3);
  });

  it("interleaves with the session's other events in seq order, from two paths at once", async () => {
    const store = open();
    const session = await aSession(store);
    // As a runner sends: one delivery at a time, each run on from the last
    // and sent once the one before is answered (AFK-3188), while the
    // session's own writes go in all at once beside them.
    const delivered = (async () => {
      for (let i = 1; i <= 20; i++) await store.sessions.appendRunnerDelivery(session.id, HASH, [{ seq: i, message: { n: i } }]);
    })();
    const said = Array.from({ length: 20 }, (_, i) => store.sessions.appendSessionEvent(session.id, "status", { n: i + 1 }));
    await Promise.all([delivered, ...said]);
    const events = await store.sessions.listSessionEvents(session.id);
    expect(events).toHaveLength(40);
    const seqs = events.map((e) => e.seq);
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);
    expect(events.filter((e) => e.type === "sdk").map((e) => (e.payload as { n: number }).n)).toEqual(
      Array.from({ length: 20 }, (_, i) => i + 1),
    );
  });

  it("stores nothing, and leaves runner_seq alone, for a runner the session no longer has", async () => {
    const store = open();
    const session = await aSession(store);
    // takeOver's new runner, whose seqs start again from 1.
    await store.sessions.setSessionRunner(session.id, "the new runner's hash");
    expect(await store.sessions.appendRunnerDelivery(session.id, HASH, [{ seq: 3, message: { old: 3 } }])).toEqual([]);
    expect((await store.sessions.runnerOf(session.id))?.seq).toBe(0);
    const stored = await store.sessions.appendRunnerDelivery(session.id, "the new runner's hash", [{ seq: 1, message: { new: 1 } }]);
    expect(stored.map((s) => s.seq)).toEqual([1]);
    expect((await store.sessions.listSessionEvents(session.id)).map((e) => e.payload)).toEqual([{ new: 1 }]);
  });
});

describe.runIf(realPostgres)("a runner delivery under a takeover on a real Postgres", () => {
  it("waits for the takeover's reset and then stores nothing", async () => {
    const store = open();
    const session = await aSession(store);
    const driver = await store.db.driver;
    let stored: Promise<unknown[]> | null = null;
    let settled = false;
    await driver.begin(async (tx) => {
      // takeOver's reset, not yet committed, as the old link's store starts.
      await tx.query("UPDATE sessions SET runner_token_hash = $1, runner_seq = 0 WHERE id = $2", ["the new runner's hash", session.id]);
      stored = store.sessions.appendRunnerDelivery(session.id, HASH, [
        { seq: 1, message: { old: 1 } },
        { seq: 2, message: { old: 2 } },
      ]);
      void stored.then(() => (settled = true));
      await new Promise((r) => setTimeout(r, 300));
      // Waiting on the session's row, so it reads the reset once committed.
      expect(settled).toBe(false);
    });
    expect(await stored!).toEqual([]);
    expect((await store.sessions.runnerOf(session.id))?.seq).toBe(0);
    expect(await store.sessions.listSessionEvents(session.id)).toEqual([]);
  });
});
