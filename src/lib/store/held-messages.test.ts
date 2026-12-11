import { describe, expect, it, vi } from "vitest";
import { openPgDb } from "./connection";
import { pgliteDriver, postgresDriver } from "./driver";
import { makeHeldMessages } from "./held-messages";
import { makeIdentity } from "./identity";
import { runPgMigrations } from "./migrations";
import { makeProducts } from "./products";
import { scanGuard } from "./scan-guard";
import { makeSessions } from "./sessions";

// These open PGlite whatever the suite runs on, and a store's DDL there
// takes longer than a test is otherwise given under load.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * A person's messages held for their session's turn end (AFK-13833): claimed
 * once, heard at the engine's frame for the message they went in or, where
 * that names none, at a request begun after them, and put back where the life
 * they went to never heard them.
 */
const realPostgres = process.env.AFK_TEST_STORE === "postgres";
const HASH = "a runner's hash";
const REQUESTING = { type: "system", subtype: "status", status: "requesting" };
const IN = "6f1d2c1e-8f0a-4d7e-9b51-0c2f6a8e1d37";
const OTHER = "0b9e7a2d-3c44-4f5a-8a61-7d2e9c0f4b18";
const taken = (uuid: string) => ({ type: "system", subtype: "afk_taken", uuid });
const tick = () => new Promise((r) => setTimeout(r, 5));

function open(url = process.env.AFK_TEST_PG_URL ?? "") {
  const db = openPgDb(() => (realPostgres ? postgresDriver(url) : pgliteDriver(undefined, { pooled: true })), {
    migrate: runPgMigrations,
    guard: scanGuard,
  });
  const identity = makeIdentity(db);
  return { db, products: makeProducts(db, identity, () => false), sessions: makeSessions(db, identity), held: makeHeldMessages(db) };
}

type Store = ReturnType<typeof open>;

/** An exploration with a runner, and a person's message held on it. */
async function aHold(store: Store) {
  const product = await store.products.createProduct(`Held ${Math.random()}`);
  const session = await store.sessions.createSession("product", product.id, "Exploration");
  await store.sessions.setSessionRunner(session.id, HASH);
  const typed = await store.sessions.appendSessionEvent(session.id, "user_input", { text: "Read this", attachments: [], held: true });
  const id = await store.held.holdMessage(session.id, typed.seq);
  return { session, id, seq: typed.seq };
}

describe("a held message's claim (AFK-13833)", () => {
  it("is taken once, in the message the claim names", async () => {
    const store = open();
    const { session, seq } = await aHold(store);
    expect((await store.held.untoldHeldOf(session.id)).map((m) => m.eventSeq)).toEqual([seq]);
    const [claimed] = await store.held.claimHeld(session.id, session.id, IN);
    expect(claimed).toMatchObject({ eventSeq: seq, toldTo: session.id, toldIn: IN, heardAt: null });
    expect(await store.held.claimHeld(session.id, session.id, OTHER)).toEqual([]);
    expect(await store.held.untoldHeldOf(session.id)).toEqual([]);
  });

  it("is heard at the runner's frame for its message, and then never put back", async () => {
    const store = open();
    const { session } = await aHold(store);
    await store.held.claimHeld(session.id, session.id, IN);
    await store.sessions.appendRunnerDelivery(session.id, HASH, [{ seq: 1, message: taken(OTHER) }]);
    expect(await store.held.sessionsHolding(new Date(Date.now() + 60_000).toISOString())).toContain(session.id);
    await store.sessions.appendRunnerDelivery(session.id, HASH, [{ seq: 2, message: taken(IN) }]);
    expect(await store.held.sessionsHolding(new Date(Date.now() + 60_000).toISOString())).not.toContain(session.id);
    expect(await store.held.untellUnheardHeld(session.id)).toBe(0);
  });

  it("names no message where the runner can't frame one, and is heard at a request begun after it", async () => {
    const store = open();
    const { session } = await aHold(store);
    await store.held.claimHeld(session.id, session.id, null);
    await tick();
    await store.sessions.appendRunnerDelivery(session.id, HASH, [{ seq: 1, message: REQUESTING }]);
    expect(await store.held.sessionsHolding(new Date(Date.now() + 60_000).toISOString())).not.toContain(session.id);
  });

  it("goes back untold where the life it went to never heard it, and only then", async () => {
    const store = open();
    const { session, seq } = await aHold(store);
    const [claimed] = await store.held.claimHeld(session.id, session.id, IN);
    expect(await store.held.untellHeld(claimed.id, "2026-01-01T00:00:00.000Z")).toBe(0);
    expect(await store.held.untellHeld(claimed.id, claimed.toldAt!)).toBe(1);
    await store.held.claimHeld(session.id, session.id, IN);
    expect(await store.held.untellUnheardHeld(session.id)).toBe(1);
    expect((await store.held.untoldHeldOf(session.id)).map((m) => m.eventSeq)).toEqual([seq]);
  });

  it("goes back untold where an adopted runner never received the message it went in", async () => {
    const store = open();
    const { session, id } = await aHold(store);
    await store.held.claimHeld(session.id, session.id, IN);
    await tick();
    const before = new Date().toISOString();
    expect(await store.sessions.untellUnreceived(session.id, [IN], before)).toEqual({ answers: [], saved: [], held: [] });
    expect(await store.sessions.untellUnreceived(session.id, [], before)).toEqual({ answers: [], saved: [], held: [id] });
    expect((await store.held.untoldHeldOf(session.id)).map((m) => m.id)).toEqual([id]);
  });

  it("is refused once, and then waits on nothing", async () => {
    const store = open();
    const { session, id } = await aHold(store);
    expect(await store.held.refuseHeld(session.id, "its todo is closed")).toEqual([id]);
    expect(await store.held.refuseHeld(session.id, "its todo is closed")).toEqual([]);
    expect(await store.held.claimHeld(session.id, session.id, IN)).toEqual([]);
    expect(await store.held.sessionsHolding(new Date(Date.now() + 60_000).toISOString())).not.toContain(session.id);
  });

  it("waits on the sweep only once it is older than the read's bound", async () => {
    const store = open();
    const { session } = await aHold(store);
    expect(await store.held.sessionsHolding(new Date(Date.now() - 60_000).toISOString())).not.toContain(session.id);
    expect(await store.held.sessionsHolding(new Date(Date.now() + 60_000).toISOString())).toContain(session.id);
  });
});
