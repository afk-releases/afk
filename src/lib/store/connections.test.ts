import { describe, expect, it, vi } from "vitest";
import { openPgDb } from "./connection";
import { pgliteDriver, postgresDriver } from "./driver";
import { makeIdentity } from "./identity";
import { runPgMigrations } from "./migrations";
import { makeProducts } from "./products";
import { makeClients } from "./clients";
import { scanGuard } from "./scan-guard";
import { makeConnections } from "./connections";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/**
 * AFK-9810. A client's connection is disconnected only while nothing uses
 * it, and a use is written only while its connection stands: of a
 * Disconnect and a use at once, either the use stands and the Disconnect
 * says so, or the connection goes and the use is refused. Each order, one
 * after the other, is held on PGlite; the interleavings, each side held at
 * the step that matters, only on a real Postgres (`AFK_TEST_STORE=postgres`),
 * since PGlite has one connection.
 */
const realPostgres = process.env.AFK_TEST_STORE === "postgres";

function open(url = process.env.AFK_TEST_PG_URL ?? "") {
  const db = openPgDb(() => (realPostgres ? postgresDriver(url) : pgliteDriver(undefined, { pooled: true })), { migrate: runPgMigrations, guard: scanGuard });
  const identity = makeIdentity(db);
  return { db, products: makeProducts(db, identity, () => false), clients: makeClients(db, identity), connections: makeConnections(db) };
}

async function world(store: ReturnType<typeof open>) {
  const client = await store.clients.createClient(`Acme ${Math.random()}`);
  const product = await store.products.createProduct(`Payments ${Math.random()}`, { clientId: client.id, managed: false });
  const id = crypto.randomUUID();
  const made = await store.connections.putConnection({ id, clientId: client.id, tool: "jira", reach: "acme.atlassian.net", identity: { kind: "service", name: "afk" }, credentialRef: "none", lapsesAt: null });
  const use = { id: crypto.randomUUID(), connectionId: id, productId: product.id, purpose: "tracker" as const, scope: "acme.atlassian.net/PAY", public: false };
  return { connection: made!.row, product, use };
}

/**
 * A second process's driver on the same schema: a store's own transactions
 * take its process's one turn, so the side held must be another's.
 */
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

describe("a Disconnect and a use, one after the other", () => {
  it("refuses a Disconnect while a use stands, and a use once its connection went", async () => {
    const store = open();
    const { connection, use } = await world(store);
    await store.connections.putUse(use);
    expect(await store.connections.deleteConnection(connection.id)).toBe("used");
    await store.connections.deleteUse(use.id);
    expect(await store.connections.deleteConnection(connection.id)).toMatchObject({ id: connection.id });
    expect(await store.connections.putUse({ ...use, id: crypto.randomUUID() })).toBeNull();
  });
});

describe.runIf(realPostgres)("a Disconnect and a use at once, on a real Postgres", () => {
  it("refuses a use that waited behind a Disconnect which took the connection away", async () => {
    const store = open();
    const { connection, use } = await world(store);
    const driver = await another(store);
    let used: Promise<unknown> | null = null;
    await driver.begin(async (tx) => {
      // A Disconnect mid-way: the row locked, no use seen, the row gone, not yet committed.
      await tx.query("SELECT id FROM connections WHERE id = $1 FOR UPDATE", [connection.id]);
      await tx.query("DELETE FROM connections WHERE id = $1", [connection.id]);
      used = store.connections.putUse(use);
      await untilWaiting(driver, "connection");
    });
    expect(await used).toBeNull();
    expect((await driver.query("SELECT id FROM connection_uses WHERE connection_id = $1", [connection.id])).rows).toEqual([]);
  });

  it("says a connection is used where a use was written while the Disconnect waited", async () => {
    const store = open();
    const { connection, use } = await world(store);
    const driver = await another(store);
    let gone: Promise<unknown> | null = null;
    await driver.begin(async (tx) => {
      // A use mid-way: the connection held, the use written, not yet committed.
      await tx.query("SELECT id FROM connections WHERE id = $1 FOR SHARE", [connection.id]);
      await tx.query("INSERT INTO connection_uses (id, connection_id, product_id, purpose, scope) VALUES ($1, $2, $3, 'tracker', $4)", [use.id, connection.id, use.productId, use.scope]);
      gone = store.connections.deleteConnection(connection.id);
      await untilWaiting(driver, "connection");
    });
    expect(await gone).toBe("used");
    expect((await driver.query("SELECT id FROM connections WHERE id = $1", [connection.id])).rows).toHaveLength(1);
  });
});

describe("a tracker use written in place of another (AFK-13039)", () => {
  /** A second connection of the client's, of the tool named, and a use of it in place of the first at the scope named. */
  async function moveTo(store: ReturnType<typeof open>, w: Awaited<ReturnType<typeof world>>, tool: "jira" | "github", scope: string) {
    const id = crypto.randomUUID();
    await store.connections.putConnection({ id, clientId: w.product.clientId, tool, reach: tool === "jira" ? "acme.atlassian.net" : "https://github.com/acme", identity: { kind: "service", name: "afk-other" }, credentialRef: "none", lapsesAt: null });
    return (await store.connections.putUse({ ...w.use, id: crypto.randomUUID(), connectionId: id, scope }))!;
  }

  it("keeps the seen time at the same place, whichever connection of the tool it moves to, and starts afresh at another tool or place", async () => {
    const store = open();
    const seen = "2026-12-04T10:00:00.000Z";
    const at = async (tool: "jira" | "github", scope: string) => {
      const w = await world(store);
      await store.connections.putUse(w.use);
      await store.connections.setIssuesSeenAt(w.use.id, seen);
      return (await moveTo(store, w, tool, scope)).row.issuesSeenAt;
    };
    expect(await at("jira", "acme.atlassian.net/PAY")).toBe(seen);
    expect(await at("github", "acme.atlassian.net/PAY")).toBeNull();
    expect(await at("jira", "acme.atlassian.net/OPS")).toBeNull();
  });
});
