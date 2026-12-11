import { describe, expect, it, vi } from "vitest";
import { openPgDb } from "./connection";
import { pgliteDriver, postgresDriver } from "./driver";
import { makeIdentity } from "./identity";
import { runPgMigrations } from "./migrations";
import { makeProducts } from "./products";
import { makeSessions } from "./sessions";
import { makeInboxAssignments } from "./inbox-assignments";
import { scanGuard } from "./scan-guard";
import { BY_HUMAN } from "../domain/todos";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/**
 * AFK-13841. Two people assigning the same thing at once: each write holds
 * only while what its press saw still stands (`from`), so the first one's
 * stands and the second is refused, for a todo's owner, a session's owner
 * and an approval's or an ask's assignee alike. Each order, one after the
 * other, is held on PGlite; the interleavings, one side held mid-write while
 * the other waits on its row, only on a real Postgres
 * (`AFK_TEST_STORE=postgres`), since PGlite has one connection. The control
 * is the same waiting write with no `from`, which overwrites.
 */
const realPostgres = process.env.AFK_TEST_STORE === "postgres";

function open(url = process.env.AFK_TEST_PG_URL ?? "") {
  const db = openPgDb(() => (realPostgres ? postgresDriver(url) : pgliteDriver(undefined, { pooled: true })), { migrate: runPgMigrations, guard: scanGuard });
  const identity = makeIdentity(db);
  return { db, products: makeProducts(db, identity, () => false), sessions: makeSessions(db, identity), assignments: makeInboxAssignments(db) };
}

const ada = { id: "p-ada", name: "Ada Fixture" };
const jo = { id: "p-jo", name: "Jo Fixture" };
const sam = { id: "p-sam", name: "Sam Fixture" };
const NOW = "2026-12-11T13:00:00.000Z";

async function world(store: ReturnType<typeof open>) {
  const product = await store.products.createProduct(`Shop ${Math.random()}`);
  const todo = await store.products.createTodo(product.id, "Receipts", BY_HUMAN);
  await store.products.setTodoOwner(null, todo.id, ada);
  const session = await store.sessions.createSession("product", product.id, "An exploration");
  await store.sessions.setSessionOwner(session.id, ada);
  const key = `ask:${todo.id}`;
  return { todo, session, key };
}

/** A second process's driver on the same schema, so the side held is another's. */
async function another(store: ReturnType<typeof open>) {
  const schema = (await (await store.db.driver).query("SELECT current_schema() AS s", [])).rows[0].s as string;
  return postgresDriver((process.env.AFK_TEST_PG_URL ?? "").replace(/search_path=[^&]*/, `search_path=${schema}`));
}

/** Until another connection's statement waits on a lock, as pg_stat_activity says. */
async function untilWaiting(driver: Awaited<ReturnType<typeof postgresDriver>>, like: string) {
  for (let i = 0; i < 100; i++) {
    const rows = (await driver.query(`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE $1`, [`%${like}%`])).rows;
    if (rows.length > 0) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`nothing waited on a lock for ${like}`);
}

describe("two assigns, one after the other", () => {
  it("leaves a todo with the first, in either order", async () => {
    const store = open();
    for (const [first, second] of [[jo, sam], [sam, jo]]) {
      const { todo } = await world(store);
      await store.products.setTodoOwner(null, todo.id, first, { from: ada.id });
      expect((await store.products.setTodoOwner(null, todo.id, second, { from: ada.id }))?.owner).toEqual(first);
    }
  });

  it("leaves a session with the first, in either order", async () => {
    const store = open();
    for (const [first, second] of [[jo, sam], [sam, jo]]) {
      const { session } = await world(store);
      await store.sessions.setSessionOwner(session.id, first, { from: ada.id });
      expect((await store.sessions.setSessionOwner(session.id, second, { from: ada.id }))?.owner).toEqual(first);
    }
  });

  it("leaves an item assigned to the first, in either order, from nobody and from someone", async () => {
    const store = open();
    for (const [first, second] of [[jo, sam], [sam, jo]]) {
      const { key } = await world(store);
      expect(await store.assignments.assignInboxItem(key, { person: first, by: ada, at: NOW, from: null })).toMatchObject({ changed: true });
      expect(await store.assignments.assignInboxItem(key, { person: second, by: ada, at: NOW, from: null })).toMatchObject({ changed: false, assignment: { person: first } });
      expect(await store.assignments.assignInboxItem(key, { person: ada, by: sam, at: NOW, from: first.id })).toMatchObject({ changed: true });
      expect(await store.assignments.assignInboxItem(key, { person: second, by: sam, at: NOW, from: first.id })).toMatchObject({ changed: false, assignment: { person: ada } });
      // Nobody, on what the press saw, and on what it no longer sees.
      expect(await store.assignments.assignInboxItem(key, { person: null, by: sam, at: NOW, from: first.id })).toMatchObject({ changed: false, assignment: { person: ada } });
      expect(await store.assignments.assignInboxItem(key, { person: null, by: sam, at: NOW, from: ada.id })).toEqual({ changed: true, assignment: null });
    }
  });

  it("writes whoever has it where the press names nothing it saw, as a client before AFK-13841 sends", async () => {
    const store = open();
    const { todo, key } = await world(store);
    expect((await store.products.setTodoOwner(null, todo.id, jo))?.owner).toEqual(jo);
    await store.assignments.assignInboxItem(key, { person: jo, by: ada, at: NOW });
    expect(await store.assignments.assignInboxItem(key, { person: sam, by: ada, at: NOW })).toMatchObject({ changed: true, assignment: { person: sam } });
  });

  it("drops an assignment once its item has left, unless it is younger than the cut", async () => {
    const store = open();
    const a = await world(store);
    const b = await world(store);
    await store.assignments.assignInboxItem(a.key, { person: jo, by: ada, at: "2026-12-11T12:00:00.000Z" });
    await store.assignments.assignInboxItem(b.key, { person: jo, by: ada, at: "2026-12-11T12:59:00.000Z" });
    await store.assignments.pruneInboxAssignments([], "2026-12-11T12:50:00.000Z");
    expect(await store.assignments.getInboxAssignment(a.key)).toBeNull();
    expect(await store.assignments.getInboxAssignment(b.key)).toMatchObject({ person: jo });
  });
});

describe.runIf(realPostgres)("two assigns at once, on a real Postgres", () => {
  for (const [held, waiting] of [[jo, sam], [sam, jo]]) {
    it(`refuses ${waiting.name}'s todo assign that waited behind ${held.name}'s`, async () => {
      const store = open();
      const { todo } = await world(store);
      const driver = await another(store);
      let second: Promise<unknown> | null = null;
      await driver.begin(async (tx) => {
        await tx.query("UPDATE todos SET owner_person_id = $1, owner_person_name = $2 WHERE id = $3 AND owner_person_id IS NOT DISTINCT FROM $4::text", [held.id, held.name, todo.id, ada.id]);
        second = store.products.setTodoOwner(null, todo.id, waiting, { from: ada.id });
        await untilWaiting(driver, "UPDATE todos SET owner_person_id");
      });
      await second;
      // Read on the other connection: this store's own read may be one it kept before the other's commit.
      expect((await driver.query("SELECT owner_person_id AS id FROM todos WHERE id = $1", [todo.id])).rows).toEqual([{ id: held.id }]);
    });

    it(`refuses ${waiting.name}'s session assign that waited behind ${held.name}'s`, async () => {
      const store = open();
      const { session } = await world(store);
      const driver = await another(store);
      let second: Promise<unknown> | null = null;
      await driver.begin(async (tx) => {
        await tx.query("UPDATE sessions SET owner_person_id = $1, owner_person_name = $2 WHERE id = $3", [held.id, held.name, session.id]);
        second = store.sessions.setSessionOwner(session.id, waiting, { from: ada.id });
        await untilWaiting(driver, "UPDATE sessions SET owner_person_id");
      });
      await second;
      expect((await driver.query("SELECT owner_person_id AS id FROM sessions WHERE id = $1", [session.id])).rows).toEqual([{ id: held.id }]);
    });

    it(`refuses ${waiting.name}'s first assign of an item that waited behind ${held.name}'s, and a move from someone`, async () => {
      const store = open();
      const { key } = await world(store);
      const driver = await another(store);
      let second: Promise<unknown> | null = null;
      await driver.begin(async (tx) => {
        await tx.query("INSERT INTO inbox_assignments (key, person_id, person_name, at) VALUES ($1, $2, $3, $4)", [key, held.id, held.name, NOW]);
        second = store.assignments.assignInboxItem(key, { person: waiting, by: ada, at: NOW, from: null });
        await untilWaiting(driver, "INSERT INTO inbox_assignments");
      });
      expect(await second).toMatchObject({ changed: false, assignment: { person: held } });
      await driver.begin(async (tx) => {
        await tx.query("UPDATE inbox_assignments SET person_id = $1, person_name = $2 WHERE key = $3", [ada.id, ada.name, key]);
        second = store.assignments.assignInboxItem(key, { person: waiting, by: ada, at: NOW, from: held.id });
        await untilWaiting(driver, "UPDATE inbox_assignments SET person_id");
      });
      expect(await second).toMatchObject({ changed: false, assignment: { person: ada } });
    });
  }

  it("lets the waiting write through where it names nothing it saw: the control", async () => {
    const store = open();
    const { todo } = await world(store);
    const driver = await another(store);
    let second: Promise<unknown> | null = null;
    await driver.begin(async (tx) => {
      await tx.query("UPDATE todos SET owner_person_id = $1, owner_person_name = $2 WHERE id = $3", [jo.id, jo.name, todo.id]);
      second = store.products.setTodoOwner(null, todo.id, sam);
      await untilWaiting(driver, "UPDATE todos SET owner_person_id");
    });
    await second;
    expect((await driver.query("SELECT owner_person_id AS id FROM todos WHERE id = $1", [todo.id])).rows).toEqual([{ id: sam.id }]);
  });
});
