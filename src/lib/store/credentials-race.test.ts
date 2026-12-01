import { describe, expect, it, vi } from "vitest";
import { openPgDb } from "./connection";
import { pgliteDriver, postgresDriver } from "./driver";
import { makeIdentity } from "./identity";
import { runPgMigrations } from "./migrations";
import { makeProducts } from "./products";
import { makeSessions } from "./sessions";
import { makeCredentials } from "./credentials";
import { scanGuard } from "./scan-guard";
import { BY_HUMAN, BY_PLATFORM } from "../domain/todos";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/**
 * AFK-11139. A todo's lapse at its close locks each row naming it and reads
 * the other todos' states in the same transaction, and a change of reach
 * locks the row too, so two writers on one row never leave it naming no open
 * todo with every copy taken, nor write a lapsed todo back. Each order of two
 * writers is held on a real Postgres alone (`AFK_TEST_STORE=postgres`), the
 * other side held mid-way on a second connection, since PGlite has one.
 */
const realPostgres = process.env.AFK_TEST_STORE === "postgres";

function open(url = process.env.AFK_TEST_PG_URL ?? "") {
  const db = openPgDb(() => (realPostgres ? postgresDriver(url) : pgliteDriver(undefined, { pooled: true })), { migrate: runPgMigrations, guard: scanGuard });
  const identity = makeIdentity(db);
  const products = makeProducts(db, identity, () => false);
  return { db, products, credentials: makeCredentials(db, makeSessions(db, identity)) };
}

async function world(store: ReturnType<typeof open>) {
  const product = await store.products.createProduct(`Shop ${Math.random()}`);
  const x = await store.products.createTodo(product.id, "stand it up", BY_HUMAN);
  const y = await store.products.createTodo(product.id, "take it down", BY_HUMAN);
  const z = await store.products.createTodo(product.id, "stand it up again", BY_HUMAN);
  const key = await store.credentials.createCredential({ productId: product.id }, "REHEARSAL_KEY", ["do"], `/c/${product.id}/k`, [x.id, y.id]);
  return { x, y, z, key };
}

/** A second process's driver on the same schema: a store's own transactions take its process's one turn. */
async function another(store: ReturnType<typeof open>) {
  const schema = (await (await store.db.driver).query("SELECT current_schema() AS s", [])).rows[0].s as string;
  return postgresDriver((process.env.AFK_TEST_PG_URL ?? "").replace(/search_path=[^&]*/, `search_path=${schema}`));
}

/** Until another connection's statement waits on a lock, as pg_stat_activity says. */
async function untilWaiting(driver: Awaited<ReturnType<typeof postgresDriver>>) {
  for (let i = 0; i < 100; i++) {
    const rows = (await driver.query(`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%credentials%'`, [])).rows;
    if (rows.length > 0) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("nothing waited on a lock on credentials");
}

describe.runIf(realPostgres)("two writers on one credential's row at once, on a real Postgres", () => {
  it("retires the row, keeping a todo and its copy, where x lapses while y's close and lapse hold it", async () => {
    const store = open();
    const { x, y, key } = await world(store);
    const driver = await another(store);
    let lapsed: Promise<Awaited<ReturnType<typeof store.credentials.lapseTodoCredentials>>> | null = null;
    await driver.begin(async (tx) => {
      // y closes and lapses in one transaction, held mid-way: it saw x open, so it took y off.
      await tx.query("UPDATE todos SET state = 'closed', outcome = 'done', closed_at = statement_timestamp() WHERE id = $1", [y.id]);
      await tx.query("SELECT id FROM credentials WHERE id = $1 FOR UPDATE", [key.id]);
      await tx.query("UPDATE credentials SET todos = $1 WHERE id = $2", [JSON.stringify([x.id]), key.id]);
      // x's close commits beside it, and its lapse starts.
      await driver.query("UPDATE todos SET state = 'closed', outcome = 'done', closed_at = statement_timestamp() WHERE id = $1", [x.id]);
      lapsed = store.credentials.lapseTodoCredentials(x.id);
      await untilWaiting(driver);
    });
    const [moved] = (await lapsed!)!;
    // y's copy went with y's lapse; x's stays, as the row's key, since nothing open is left on it.
    expect(moved.after).toMatchObject({ todos: [x.id], retiredAt: expect.any(String) });
    expect(await store.credentials.getCredential(key.id)).toMatchObject({ todos: [x.id], retiredAt: expect.any(String) });
  });

  it("takes x off what a change of reach wrote, where the change held the row first", async () => {
    const store = open();
    const { x, z, key } = await world(store);
    const driver = await another(store);
    let lapsed: Promise<unknown> | null = null;
    await driver.begin(async (tx) => {
      // A person's Change reach mid-way: the row locked, x and z written.
      await tx.query("SELECT id FROM credentials WHERE id = $1 FOR UPDATE", [key.id]);
      await tx.query("UPDATE credentials SET todos = $1 WHERE id = $2", [JSON.stringify([x.id, z.id]), key.id]);
      await driver.query("UPDATE todos SET state = 'closed', outcome = 'done', closed_at = statement_timestamp() WHERE id = $1", [x.id]);
      lapsed = store.credentials.lapseTodoCredentials(x.id);
      await untilWaiting(driver);
    });
    await lapsed;
    expect(await store.credentials.getCredential(key.id)).toMatchObject({ todos: [z.id], retiredAt: null });
  });

  it("never writes a lapsed todo back, where a change of reach waited on a lapse holding the row", async () => {
    const store = open();
    const { x, y, key } = await world(store);
    const driver = await another(store);
    let changed: Promise<unknown> | null = null;
    await driver.begin(async (tx) => {
      // x's lapse mid-way: the row locked, x taken off, its copy about to go.
      await tx.query("SELECT id FROM credentials WHERE id = $1 FOR UPDATE", [key.id]);
      await tx.query("UPDATE credentials SET todos = $1 WHERE id = $2", [JSON.stringify([y.id]), key.id]);
      // A change of the jobs alone, keeping the todos the row names.
      changed = store.credentials.setCredentialJobs(key.id, ["do"]);
      await untilWaiting(driver);
    });
    await changed;
    expect((await store.credentials.getCredential(key.id))!.todos).toEqual([y.id]);
  });
});

/**
 * AFK-12112. `moveCredentialReach` writes a reach only where the row still
 * holds the one it was read at, the guard in the UPDATE's own WHERE, so a
 * put-back or a revive never lands over a close's lapse or another change.
 */
describe("a reach written only where the row still holds what was read", () => {
  async function retired(store: ReturnType<typeof open>) {
    const w = await world(store);
    for (const t of [w.x, w.y]) {
      await store.products.setTodoState(BY_PLATFORM, t.id, "closed", "done");
      await store.credentials.lapseTodoCredentials(t.id);
    }
    return { ...w, key: (await store.credentials.getCredential(w.key.id))! };
  }

  it("puts a retired row back, stamp and all, where it still holds what the change wrote", async () => {
    const store = open();
    const { z, key } = await retired(store);
    const after = await store.credentials.moveCredentialReach(key.id, key, { jobs: ["do"], todos: [z.id], retiredAt: null });
    if (!("moved" in after)) throw new Error("the change was held");
    expect(after.moved).toMatchObject({ todos: [z.id], retiredAt: null });
    expect(await store.credentials.moveCredentialReach(key.id, after.moved, key)).toEqual({ moved: key });
    expect(await store.credentials.getCredential(key.id)).toEqual(key);
  });

  it("puts nothing back where a todo's lapse moved the row since the change", async () => {
    const store = open();
    const { x, y, z, key } = await world(store);
    const before = (await store.credentials.getCredential(key.id))!;
    const after = await store.credentials.moveCredentialReach(key.id, before, { jobs: ["do"], todos: [x.id, y.id, z.id], retiredAt: null });
    if (!("moved" in after)) throw new Error("the change was held");
    await store.products.setTodoState(BY_PLATFORM, x.id, "closed", "done");
    await store.credentials.lapseTodoCredentials(x.id);
    const held = await store.credentials.moveCredentialReach(key.id, after.moved, before);
    expect(held).toEqual({ held: expect.objectContaining({ todos: [y.id, z.id] }) });
    expect((await store.credentials.getCredential(key.id))!.todos).toEqual([y.id, z.id]);
  });

  it("puts nothing back where another change of reach moved the row since", async () => {
    const store = open();
    const { x, z, key } = await world(store);
    const before = (await store.credentials.getCredential(key.id))!;
    const after = await store.credentials.moveCredentialReach(key.id, before, { jobs: ["do"], todos: [z.id], retiredAt: null });
    if (!("moved" in after)) throw new Error("the change was held");
    await store.credentials.setCredentialJobs(key.id, ["do"], [x.id]);
    expect("held" in (await store.credentials.moveCredentialReach(key.id, after.moved, before))).toBe(true);
    expect((await store.credentials.getCredential(key.id))!.todos).toEqual([x.id]);
  });

  it("revives a retired row only while it is retired at the reach read", async () => {
    const store = open();
    const { z, key } = await retired(store);
    const live = { jobs: key.jobs, todos: key.todos, retiredAt: null };
    await store.credentials.setCredentialJobs(key.id, ["do"], [z.id]);
    expect(await store.credentials.moveCredentialReach(key.id, key, live)).toEqual({ held: expect.objectContaining({ todos: [z.id], retiredAt: null }) });
    expect((await store.credentials.getCredential(key.id))!.todos).toEqual([z.id]);
  });

  it("refuses a revive that would give a job the variable twice, writing nothing", async () => {
    const store = open();
    const { key } = await retired(store);
    const product = (await store.products.getProduct(key.productId!))!;
    await store.credentials.createCredential({ productId: product.id }, "REHEARSAL_KEY", ["do"], `/c/${product.id}/other`);
    await expect(store.credentials.moveCredentialReach(key.id, key, { jobs: key.jobs, todos: key.todos, retiredAt: null })).rejects.toThrow(
      "REHEARSAL_KEY is already set for do by another credential.",
    );
    expect(await store.credentials.getCredential(key.id)).toEqual(key);
  });
});
