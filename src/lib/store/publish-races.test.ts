import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { openPgDb } from "./connection";
import { pgliteDriver, postgresDriver } from "./driver";
import { makeIdentity } from "./identity";
import { runPgMigrations } from "./migrations";
import { makeProducts } from "./products";
import { makeClients } from "./clients";
import { makeDocs } from "./docs";
import { makeConnections } from "./connections";
import { CLAIM_LAPSE_MS, LAPSED_WORDS, makeArtefactPublishes } from "./artefact-publishes";
import { makeArtefactReviews } from "./artefact-reviews";
import { scanGuard } from "./scan-guard";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/**
 * AFK-14487. Two presses of Publish at once, and two writes of a product's
 * publish use at once: one claim an artefact holds, a lapsed claim's page
 * record refused, and one publish use a product holds; and two writes of
 * a version's diagrams at once, the first's set never replaced (AFK-14935).
 * Each order, one
 * after the other, is held on PGlite; the interleavings, one side held
 * mid-write while the other waits on its row or its key, only on a real
 * Postgres (`AFK_TEST_STORE=postgres`), since PGlite has one connection
 * (Verification standard 1.2.16).
 */
const realPostgres = process.env.AFK_TEST_STORE === "postgres";

function open(url = process.env.AFK_TEST_PG_URL ?? "") {
  const db = openPgDb(() => (realPostgres ? postgresDriver(url) : pgliteDriver(undefined, { pooled: true })), { migrate: runPgMigrations, guard: scanGuard });
  const identity = makeIdentity(db);
  const products = makeProducts(db, identity, () => false);
  const clients = makeClients(db, identity);
  return { db, products, docs: makeDocs(db, identity, clients, products), connections: makeConnections(db), publishes: makeArtefactPublishes(db), reviews: makeArtefactReviews(db) };
}

const ARCH = { space: "ARCH", parent: "123" };

async function world(store: ReturnType<typeof open>) {
  const product = await store.products.createProduct(`Shop ${Math.random()}`);
  const doc = await store.docs.createDoc({ productId: product.id, artefact: true }, "HLD", "A body.");
  const connection = randomUUID();
  await store.db
    .prepare(
      `INSERT INTO connections (id, client_id, product_id, kind, tool, place, reach, identity_kind, identity_name, credential_ref, checked_at)
       VALUES (?, ?, NULL, 'wiki', 'confluence', 'acme.atlassian.net', 'acme.atlassian.net', 'service', 'afk', 'nowhere', now())`,
    )
    .run(connection, product.clientId);
  return { product, doc, connection };
}

const use = (productId: string, connectionId: string) => ({ id: randomUUID(), connectionId, productId, purpose: "publish" as const, scope: "acme.atlassian.net", public: false });
const page = (claimId: string, documentId: string, productId: string) =>
  ({ claimId, documentId, productId, place: "acme.atlassian.net/ARCH", pageId: "90001", url: "https://acme.atlassian.net/wiki/spaces/ARCH/pages/90001", parent: "123", parentTitle: "Solution designs", title: "HLD", documentVersion: 1, pageVersion: 1 });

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

describe("two publishes and two publish uses, one after the other", () => {
  it("leaves one claim, a lapsed claim's page record refused, and one use", async () => {
    const store = open();
    const { product, doc, connection } = await world(store);
    const first = (await store.publishes.claimPublish({ documentId: doc.id, version: 1, place: ARCH, by: null }, Date.now() - CLAIM_LAPSE_MS - 1000))!;
    expect(await store.publishes.claimPublish({ documentId: doc.id, version: 1, place: ARCH, by: null }, Date.now() - CLAIM_LAPSE_MS + 60_000)).toBeNull();
    const second = (await store.publishes.claimPublish({ documentId: doc.id, version: 1, place: ARCH, by: null }))!;
    await expect(store.publishes.putArtefactPage(page(first.id, doc.id, product.id))).rejects.toThrow(LAPSED_WORDS);
    await store.publishes.putArtefactPage(page(second.id, doc.id, product.id));
    await store.connections.putUse(use(product.id, connection));
    await store.connections.putUse(use(product.id, connection));
    const uses = await store.db.prepare("SELECT count(*)::int AS n FROM connection_uses WHERE product_id = ? AND purpose = 'publish'").get(product.id);
    expect(uses).toEqual({ n: 1 });
  });
});

describe.runIf(realPostgres)("two publishes and two publish uses at once, on a real Postgres", () => {
  it("refuses the second claim that waited behind the first's uncommitted claim", async () => {
    const store = open();
    const { doc } = await world(store);
    const driver = await another(store);
    let second: Promise<unknown> | null = null;
    await driver.begin(async (tx) => {
      await tx.query("INSERT INTO artefact_publishes (id, document_id, version, space, parent, state, at) VALUES ($1, $2, 1, 'ARCH', '123', 'publishing', now())", [randomUUID(), doc.id]);
      second = store.publishes.claimPublish({ documentId: doc.id, version: 1, place: ARCH, by: null });
      await untilWaiting(driver, "INSERT INTO artefact_publishes");
    });
    expect(await second).toBeNull();
    expect((await driver.query("SELECT count(*)::int AS n FROM artefact_publishes WHERE document_id = $1 AND state = 'publishing'", [doc.id])).rows).toEqual([{ n: 1 }]);
  });

  it("refuses a claim that waited on a lapse another press is taking, leaving that press's claim alone", async () => {
    const store = open();
    const { doc } = await world(store);
    const old = (await store.publishes.claimPublish({ documentId: doc.id, version: 1, place: ARCH, by: null }, Date.now() - CLAIM_LAPSE_MS - 1000))!;
    const driver = await another(store);
    let second: Promise<unknown> | null = null;
    await driver.begin(async (tx) => {
      // Another press, mid-claim: the lapsed claim ended, its own taken.
      await tx.query("UPDATE artefact_publishes SET state = 'refused', words = $1, ended_at = now() WHERE id = $2", [LAPSED_WORDS, old.id]);
      await tx.query("INSERT INTO artefact_publishes (id, document_id, version, space, parent, state, at) VALUES ($1, $2, 1, 'ARCH', '123', 'publishing', now())", [randomUUID(), doc.id]);
      second = store.publishes.claimPublish({ documentId: doc.id, version: 1, place: ARCH, by: null });
      await untilWaiting(driver, "UPDATE artefact_publishes SET state = 'refused'");
    });
    expect(await second).toBeNull();
    expect((await driver.query("SELECT state, count(*)::int AS n FROM artefact_publishes WHERE document_id = $1 GROUP BY state ORDER BY state", [doc.id])).rows).toEqual([
      { state: "publishing", n: 1 },
      { state: "refused", n: 1 },
    ]);
  });

  it("refuses a page record from a claim that lapsed while its record waited", async () => {
    const store = open();
    const { product, doc } = await world(store);
    const old = (await store.publishes.claimPublish({ documentId: doc.id, version: 1, place: ARCH, by: null }, Date.now() - CLAIM_LAPSE_MS - 1000))!;
    const driver = await another(store);
    let record: Promise<unknown> | null = null;
    await driver.begin(async (tx) => {
      await tx.query("UPDATE artefact_publishes SET state = 'refused', words = $1, ended_at = now() WHERE id = $2", [LAPSED_WORDS, old.id]);
      record = store.publishes.putArtefactPage(page(old.id, doc.id, product.id)).then(
        () => "written",
        (e: Error) => e.message,
      );
      await untilWaiting(driver, "SELECT state FROM artefact_publishes");
    });
    expect(await record).toBe(LAPSED_WORDS);
    expect((await driver.query("SELECT count(*)::int AS n FROM wiki_pages WHERE document_id = $1", [doc.id])).rows).toEqual([{ n: 0 }]);
  });

  it("replaces, never adds beside, a publish use another write holds uncommitted", async () => {
    const store = open();
    const { product, connection } = await world(store);
    const driver = await another(store);
    let second: Promise<unknown> | null = null;
    await driver.begin(async (tx) => {
      // Another putUse, mid-write: the product's row held, its use inserted.
      await tx.query("SELECT id FROM products WHERE id = $1 FOR UPDATE", [product.id]);
      await tx.query("INSERT INTO connection_uses (id, connection_id, product_id, purpose, scope) VALUES ($1, $2, $3, 'publish', 'acme.atlassian.net')", [randomUUID(), connection, product.id]);
      second = store.connections.putUse(use(product.id, connection));
      await untilWaiting(driver, "SELECT id FROM products WHERE id");
    });
    await second;
    expect((await driver.query("SELECT count(*)::int AS n FROM connection_uses WHERE product_id = $1 AND purpose = 'publish'", [product.id])).rows).toEqual([{ n: 1 }]);
  });

  it("keeps the first of two diagram sets written at once, and tells the second it lost (AFK-14935)", async () => {
    const store = open();
    const { doc } = await world(store);
    const hash = "e".repeat(64);
    const png = (last: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, last]);
    const driver = await another(store);
    let second: Promise<boolean> | null = null;
    await driver.begin(async (tx) => {
      // A send or a press mid-write: it read none, and its set is inserted, uncommitted.
      await tx.query("INSERT INTO artefact_diagrams (document_id, version, hash, bytes, created_at) VALUES ($1, 1, $2, $3, now())", [doc.id, hash, Buffer.from(png(1))]);
      second = store.reviews.keepArtefactDiagrams(doc.id, 1, [{ hash, bytes: png(2) }]);
      await untilWaiting(driver, "INSERT INTO artefact_diagrams");
    });
    expect(await second).toBe(false);
    const rows = (await driver.query("SELECT bytes FROM artefact_diagrams WHERE document_id = $1", [doc.id])).rows as { bytes: Buffer }[];
    expect(rows.map((r) => [...new Uint8Array(r.bytes)].at(-1))).toEqual([1]);
  });
});
