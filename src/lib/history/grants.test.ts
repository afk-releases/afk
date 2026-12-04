import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { pgliteDriver } from "../store/driver";
import type { Driver } from "../store/driver-types";
import { runPgMigrations } from "../store/migrations";
import { historyGrantsSql, namedInHistoryGrants } from "./grants";
import { refuseUnfenced } from "./pools";
import { ROWS, runHistoryQuery, type HistoryConnection } from "./query";

/**
 * k8s/afk-pg/history-grants.sql and history-roles.sql against the migrated
 * schema (AFK-652, AFK-856's conditions). This is also the check that keeps
 * new tables fail-closed: the grants stop on a table they don't name, so a
 * migration that adds one fails here until the file names it.
 *
 * PGlite signs in as its superuser, which passes row-level security, so
 * each read is made under SET LOCAL ROLE, as the roles afk's server signs
 * in as on the replica.
 */

let driver: Driver;
let schema: string;

const PLATFORM = "afk_history";
const SCOPED = "afk_history_client";

function as(role: string): HistoryConnection {
  return {
    readOnly: (fn) =>
      driver.begin(async (tx) => {
        await tx.exec(`SET LOCAL ROLE ${role}; SET LOCAL transaction_read_only = on`);
        return fn({
          exec: (sql) => tx.exec(sql),
          cursor: async function* (sql, batch) {
            const { rows } = await tx.query(sql, []);
            for (let i = 0; i < rows.length; i += batch) yield rows.slice(i, i + batch) as { j: string; n: number }[];
          },
        });
      }),
  };
}

const platform = (sql: string) => runHistoryQuery(as(PLATFORM), sql, { schema });
/** The scoped role as a session on a client reaching, by default, every one of that client's products. */
const CLIENT_PRODUCTS: Record<string, string[]> = { "c-dev": ["p-afk", "p-lib"], "c-acme": ["p-shop"] };
const scopedTo = (clientId: string, sql: string, reach: { products?: string[]; documents?: string[] } = {}) =>
  runHistoryQuery(as(SCOPED), sql, {
    schema,
    clientId,
    platformProductId: "p-afk",
    products: reach.products ?? CLIENT_PRODUCTS[clientId],
    documents: reach.documents ?? [],
  });
const ids = (r: { rows: unknown[] }) => r.rows.map((row) => (row as unknown[])[0]).sort();

beforeAll(async () => {
  driver = await pgliteDriver(undefined, { pooled: true });
  await runPgMigrations(driver);
  schema = (await driver.query("SELECT current_schema() AS s", [])).rows[0].s as string;
  for (const role of [PLATFORM, SCOPED, "afk_tier_history", "afk_tier_history_client", "afk", "afk_tier"]) {
    await driver.exec(`DO $$ BEGIN CREATE ROLE ${role}; EXCEPTION WHEN duplicate_object THEN NULL; END $$`);
  }
  await driver.exec(readFileSync(new URL("../../../k8s/afk-pg/history-roles.sql", import.meta.url), "utf8"));
  await driver.exec(historyGrantsSql({ schema, owner: "postgres", platform: PLATFORM, scoped: SCOPED }));
  await driver.exec(`
    INSERT INTO clients (id, name) VALUES ('c-dev', 'Dev'), ('c-acme', 'Acme');
    INSERT INTO products (id, name, slug, client_id) VALUES
      ('p-afk', 'afk', 'afk', 'c-dev'), ('p-lib', 'lib', 'lib', 'c-dev'), ('p-shop', 'shop', 'shop', 'c-acme');
    INSERT INTO todos (id, ref, product_id, title) VALUES
      ('t-afk', 'AFK-1', 'p-afk', 'afk todo'), ('t-lib', 'LIB-1', 'p-lib', 'lib todo'), ('t-shop', 'SHOP-1', 'p-shop', 'shop todo');
    INSERT INTO sessions (id, altitude, attach_id, title, runner_token_hash) VALUES
      ('s-afk-do', 'todo', 't-afk', 'afk do', 'secret-hash'),
      ('s-afk-x', 'product', 'p-afk', 'afk exploration', NULL),
      ('s-lib', 'todo', 't-lib', 'lib do', NULL),
      ('s-dev', 'client', 'c-dev', 'dev chat', NULL),
      ('s-shop', 'product', 'p-shop', 'shop exploration', NULL);
    INSERT INTO session_events (session_id, type, payload) VALUES
      ('s-afk-do', 'assistant', '{"t":"afk"}'), ('s-lib', 'assistant', '{"t":"lib"}'), ('s-shop', 'assistant', '{"t":"shop"}');
    INSERT INTO documents (id, product_id, title) VALUES ('d-lib', 'p-lib', 'lib doc'), ('d-shop', 'p-shop', 'shop doc');
    INSERT INTO ask_outputs (todo_id, step, field, text) VALUES ('t-lib', 1, 'LOG', 'lib log'), ('t-shop', 1, 'LOG', 'shop log');
    INSERT INTO ask_sent_back_outputs (todo_id, text) VALUES ('t-lib', 'lib paste'), ('t-shop', 'shop paste');
    INSERT INTO settings (key, value) VALUES ('push.vapid', 'the push key'), ('do_session_cap', '3');
    INSERT INTO push_subscriptions (endpoint, p256dh, auth) VALUES ('https://push', 'k', 'a');
  `);
});

describe("history-grants.sql", () => {
  it("names every table the migrated schema has, and refuses one it doesn't", async () => {
    await driver.exec("CREATE TABLE stray_secrets (x text)");
    await expect(
      driver.exec(historyGrantsSql({ schema, owner: "postgres", platform: PLATFORM, scoped: SCOPED })),
    ).rejects.toThrow(/stray_secrets is not named/);
    await driver.exec("DROP TABLE stray_secrets");
  });

  it("names no table the migrated schema lacks", async () => {
    const named = namedInHistoryGrants();
    expect(named).toContain("a11y_checks");
    const { rows } = await driver.query(
      "SELECT relname FROM pg_class WHERE relnamespace = current_schema()::regnamespace AND NOT relispartition AND relkind IN ('r', 'p')",
      [],
    );
    const tables = new Set(rows.map((r) => r.relname as string));
    expect(named.filter((t) => !tables.has(t))).toEqual([]);
  });

  it("stops before changing anything when a table it puts row-level security on is not the owner's", async () => {
    await expect(
      driver.exec(historyGrantsSql({ schema, owner: "afk", platform: PLATFORM, scoped: SCOPED })),
    ).rejects.toThrow(/is not owned by afk/);
  });

  it("lets the platform role read the whole board but the push key, push subscriptions and runner token hashes", async () => {
    expect(ids(await platform("SELECT id FROM todos"))).toEqual(["t-afk", "t-lib", "t-shop"]);
    expect(ids(await platform("SELECT session_id FROM session_events"))).toEqual(["s-afk-do", "s-lib", "s-shop"]);
    expect(ids(await platform("SELECT key FROM settings"))).toEqual(["do_session_cap"]);
    await expect(platform("SELECT * FROM push_subscriptions")).rejects.toThrow(/permission denied/);
    await expect(platform("SELECT runner_token_hash FROM sessions")).rejects.toThrow(/permission denied/);
    expect(ids(await platform("SELECT id, title FROM sessions"))).toHaveLength(5);
  });

  it("holds the scoped role to its own client, and never product afk's sessions", async () => {
    expect(ids(await scopedTo("c-dev", "SELECT id FROM products"))).toEqual(["p-afk", "p-lib"]);
    expect(ids(await scopedTo("c-dev", "SELECT id FROM todos"))).toEqual(["t-afk", "t-lib"]);
    expect(ids(await scopedTo("c-dev", "SELECT id FROM sessions"))).toEqual(["s-dev", "s-lib"]);
    expect(ids(await scopedTo("c-dev", "SELECT session_id FROM session_events"))).toEqual(["s-lib"]);
    expect(ids(await scopedTo("c-dev", "SELECT id FROM documents"))).toEqual(["d-lib"]);
    expect(ids(await scopedTo("c-acme", "SELECT id FROM sessions"))).toEqual(["s-shop"]);
    expect(ids(await scopedTo("c-acme", "SELECT id FROM clients"))).toEqual(["c-acme"]);
    await expect(scopedTo("c-dev", "SELECT key FROM settings")).rejects.toThrow(/permission denied/);
    await expect(scopedTo("c-dev", "SELECT id FROM accounts")).rejects.toThrow(/permission denied/);
  });

  /* AFK-993: the scoped role reads the products its session reaches, which
     a client keeping its products apart narrows and a grant widens. */
  it("holds the scoped role to the products and documents its reach names", async () => {
    // Kept apart: p-lib's session reads p-lib alone.
    expect(ids(await scopedTo("c-dev", "SELECT id FROM products", { products: ["p-lib"] }))).toEqual(["p-lib"]);
    expect(ids(await scopedTo("c-dev", "SELECT id FROM todos", { products: ["p-lib"] }))).toEqual(["t-lib"]);
    // A todo's history is read as its todo is (AFK-3142): each todo's filing entry is all there is here.
    expect(ids(await scopedTo("c-dev", "SELECT todo_id FROM todo_history", { products: ["p-lib"] }))).toEqual(["t-lib"]);
    expect(ids(await platform("SELECT todo_id FROM todo_history"))).toEqual(["t-afk", "t-lib", "t-shop"]);
    // What a command printed on an ask's step is read as its todo is too (AFK-10868).
    expect(ids(await scopedTo("c-dev", "SELECT todo_id FROM ask_outputs", { products: ["p-lib"] }))).toEqual(["t-lib"]);
    expect(ids(await scopedTo("c-acme", "SELECT todo_id FROM ask_outputs"))).toEqual(["t-shop"]);
    // And what a command printed, sent back with Can't do this… (AFK-10869).
    expect(ids(await scopedTo("c-dev", "SELECT todo_id FROM ask_sent_back_outputs", { products: ["p-lib"] }))).toEqual(["t-lib"]);
    expect(ids(await scopedTo("c-acme", "SELECT todo_id FROM ask_sent_back_outputs"))).toEqual(["t-shop"]);
    // A whole-product grant on shop opens its rows, and its client's name.
    const granted = { products: ["p-lib", "p-shop"] };
    expect(ids(await scopedTo("c-dev", "SELECT id FROM todos", granted))).toEqual(["t-lib", "t-shop"]);
    expect(ids(await scopedTo("c-dev", "SELECT id FROM sessions", granted))).toEqual(["s-dev", "s-lib", "s-shop"]);
    expect(ids(await scopedTo("c-dev", "SELECT id FROM clients", granted))).toEqual(["c-acme", "c-dev"]);
    // A document grant opens that document and nothing else of the client's.
    const docOnly = { products: ["p-lib"], documents: ["d-shop"] };
    expect(ids(await scopedTo("c-dev", "SELECT id FROM documents", docOnly))).toEqual(["d-lib", "d-shop"]);
    expect(ids(await scopedTo("c-dev", "SELECT id FROM todos", docOnly))).toEqual(["t-lib"]);
  });

  /* AFK-1969: a version is held to the owner it was written under, and its
     text is read only through read_doc and doc_history, which redact it. */
  it("holds the scoped role to each version's own owner, and never its text", async () => {
    await driver.exec(`
      INSERT INTO document_versions (document_id, version, kind, title, folder, content, sha, product_id) VALUES
        ('d-lib', 1, 'create', 'lib doc', '', 'lib text', 'x', 'p-lib'),
        ('d-shop', 1, 'create', 'shop doc', '', 'written at lib', 'x', 'p-lib'),
        ('d-shop', 2, 'move', 'shop doc', '', 'written at lib', 'x', 'p-shop'),
        ('d-gone', 1, 'delete', 'gone doc', '', 'gone', 'x', 'p-shop');
    `);
    const versions = "SELECT document_id || ':' || version FROM document_versions";
    // Text written at lib before the move stays lib's; what came after is shop's.
    expect(ids(await scopedTo("c-dev", versions))).toEqual(["d-lib:1", "d-shop:1"]);
    expect(ids(await scopedTo("c-acme", versions))).toEqual(["d-gone:1", "d-shop:2"]);
    // A grant of d-shop opens only what was written under its owner now.
    expect(ids(await scopedTo("c-dev", versions, { products: ["p-lib"], documents: ["d-shop"] }))).toEqual(["d-lib:1", "d-shop:1", "d-shop:2"]);
    expect(ids(await scopedTo("c-dev", versions, { products: ["p-afk"], documents: ["d-shop", "d-gone"] }))).toEqual(["d-shop:2"]);
    // The text is the platform role's alone.
    await expect(scopedTo("c-dev", "SELECT content FROM document_versions")).rejects.toThrow(/permission denied/);
    await expect(scopedTo("c-dev", "SELECT delta FROM document_versions")).rejects.toThrow(/permission denied/);
    expect(ids(await platform("SELECT content FROM document_versions WHERE document_id = 'd-lib'"))).toEqual(["lib text"]);
  });

  it("refuses the scoped role set_config, so it cannot name another client", async () => {
    await expect(
      scopedTo("c-dev", "SELECT set_config('afk.client_id', 'c-acme', true), id FROM sessions"),
    ).rejects.toThrow(/permission denied for function set_config/);
    await expect(
      scopedTo("c-dev", "SELECT id FROM sessions, LATERAL (SELECT set_config('afk.client_id', 'c-acme', true)) x"),
    ).rejects.toThrow(/permission denied/);
  });

  it("lets the server open the scoped role only once set_config is revoked from it (AFK-3925)", async () => {
    const opened = (role: string) =>
      driver.begin(async (tx) => {
        await tx.exec(`SET LOCAL ROLE ${role}`);
        let ended = false;
        await refuseUnfenced(async (sql) => (await tx.query(sql, [])).rows as { can: boolean }[], async () => {
          ended = true;
        }).catch((error: Error) => {
          expect(ended).toBe(true);
          throw error;
        });
      });
    await expect(opened(SCOPED)).resolves.toBeUndefined();
    // afk's own role keeps set_config, so a role it stands for would be refused.
    await expect(opened("afk")).rejects.toThrow(/may still call set_config/);
  });

  it("refuses a write", async () => {
    await expect(platform("WITH x AS (DELETE FROM todos RETURNING id) SELECT * FROM x")).rejects.toThrow();
    expect(ids(await platform("SELECT id FROM todos"))).toHaveLength(3);
  });

  /* AFK-12760: applied again, the grants take only the locks a reader of the
     tables never waits on, and change a table's row-level security only where
     it differs from what the file wants. */
  const again = () => historyGrantsSql({ schema, owner: "postgres", platform: PLATFORM, scoped: SCOPED });
  /** The grants applied in one transaction, with the locks they held on this schema's tables at its end. */
  const grantedHolding = () =>
    driver.begin(async (tx) => {
      await tx.exec(again());
      const { rows } = await tx.query(
        `SELECT c.relname AS t, l.mode FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
          WHERE l.pid = pg_backend_pid() AND c.relnamespace = current_schema()::regnamespace ORDER BY 1, 2`,
        [],
      );
      return rows as { t: string; mode: string }[];
    });
  const commentOf = async (table: string, policy: string) =>
    (
      await driver.query(
        "SELECT obj_description(oid, 'pg_policy') AS c FROM pg_policy WHERE polrelid = $1::regclass AND polname = $2",
        [table, policy],
      )
    ).rows[0]?.c;

  it("applied again unchanged, takes no lock stronger than a reader's on any table", async () => {
    const held = await grantedHolding();
    expect(held.map((l) => l.t)).toContain("sessions");
    expect(held.filter((l) => l.mode !== "AccessShareLock")).toEqual([]);
  });

  it("replaces a policy whose comment is missing or differs, and that policy's table alone", async () => {
    const before = await commentOf("todos", "history_client");
    expect(before).toMatch(/^[0-9a-f]{32}$/);
    await driver.exec("COMMENT ON POLICY history_client ON todos IS NULL");
    await driver.exec("DROP POLICY history_platform ON settings");
    await driver.exec("CREATE POLICY history_platform ON settings FOR SELECT TO afk_history USING (true)");
    await driver.exec("COMMENT ON POLICY history_platform ON settings IS 'stale'");
    const held = await grantedHolding();
    expect(held.filter((l) => l.mode !== "AccessShareLock").map((l) => l.t).sort()).toEqual(["settings", "todos"]);
    expect(await commentOf("todos", "history_client")).toBe(before);
    expect(await commentOf("settings", "history_platform")).toMatch(/^[0-9a-f]{32}$/);
    expect(ids(await platform("SELECT key FROM settings"))).toEqual(["do_session_cap"]);
    expect(ids(await scopedTo("c-dev", "SELECT id FROM todos"))).toEqual(["t-afk", "t-lib"]);
  });

  it("puts right a policy loosened in place with ALTER POLICY, whose comment it kept", async () => {
    const before = await commentOf("sessions", "history_client");
    await driver.exec(`ALTER POLICY history_client ON sessions USING (true)`);
    await driver.exec(`ALTER POLICY history_client ON documents TO public`);
    expect(await commentOf("sessions", "history_client")).toBe(before);
    expect(ids(await scopedTo("c-acme", "SELECT id FROM sessions"))).toHaveLength(5);
    const held = await grantedHolding();
    expect(held.filter((l) => l.mode !== "AccessShareLock").map((l) => l.t).sort()).toEqual(["documents", "sessions"]);
    expect(await commentOf("sessions", "history_client")).toBe(before);
    expect(ids(await scopedTo("c-acme", "SELECT id FROM sessions"))).toEqual(["s-shop"]);
    const { rows } = await driver.query(
      "SELECT pg_get_userbyid(r) AS role FROM pg_policy, unnest(polroles) r WHERE polrelid = 'documents'::regclass AND polname = 'history_client'",
      [],
    );
    expect(rows.map((r) => r.role)).toEqual([SCOPED]);
  });

  it("turns row-level security back on where a table lost it", async () => {
    await driver.exec("ALTER TABLE sessions DISABLE ROW LEVEL SECURITY");
    const held = await grantedHolding();
    expect(held.filter((l) => l.mode !== "AccessShareLock").map((l) => l.t)).toEqual(["sessions"]);
    const { rows } = await driver.query("SELECT relrowsecurity FROM pg_class WHERE oid = 'sessions'::regclass", []);
    expect(rows[0].relrowsecurity).toBe(true);
    expect(ids(await scopedTo("c-acme", "SELECT id FROM sessions"))).toEqual(["s-shop"]);
  });
});

describe("query_history's caps", () => {
  it("stops at the row cap and says so", async () => {
    const r = await platform("SELECT g FROM generate_series(1, 2000) g");
    expect(r.rows).toHaveLength(ROWS);
    expect(r.cut).toBe("rows");
    expect(r.columns).toEqual(["g"]);
  });

  it("stops at the byte cap, and cuts a long row in SQL", async () => {
    const r = await platform("SELECT g, repeat('x', 20000) AS big FROM generate_series(1, 100) g");
    expect(r.cut).toBe("bytes");
    const first = r.rows[0] as { cut: true; length: number; json: string };
    expect(first.cut).toBe(true);
    expect(first.length).toBeGreaterThan(20000);
    expect(first.json.length).toBe(16 * 1024);
  });

  it("returns the rows of a statement with a column named as the wrapper's own aliases (AFK-3566)", async () => {
    expect((await platform("SELECT 'x' AS q")).rows).toEqual([["x"]]);
    const r = await platform("WITH t AS (SELECT 1 AS q, 'a' AS r) SELECT q, r, 2 AS j, 3 AS n FROM t");
    expect(r.columns).toEqual(["q", "r", "j", "n"]);
    expect(r.rows).toEqual([[1, "a", 2, 3]]);
  });

  it("refuses a statement that would reach outside its wrapper", async () => {
    await expect(platform("SELECT 1) q, LATERAL (SELECT 1) r UNION ALL SELECT repeat('x', 9), 9 --")).rejects.toThrow(
      /one SELECT/,
    );
    await expect(platform("SELECT 1; SELECT 2")).rejects.toThrow(/more after its/);
  });
});
