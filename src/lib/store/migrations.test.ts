import { describe, expect, it, vi } from "vitest";
import { pgliteDriver } from "./driver";
import type { Driver } from "./driver-types";
import { PG_MIGRATIONS, runPgMigrations } from "./migrations";
import { openStore } from "./index";
import { TEST_DB } from "./test-store";
import { BY_HUMAN, BY_PLATFORM } from "../domain/todos";
import { namedInHistoryGrants } from "../history/grants";

// These open PGlite whatever the suite runs on, and a store's DDL there
// takes longer than a test is otherwise given under load.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * Migration 13's index on `session_events`, built a partition at a time
 * outside the migrations' transaction (AFK-726).
 */

/** Each partition of `session_events`, and whether its own index is attached to the parent's. */
async function partitions(driver: Driver): Promise<{ name: string; attached: boolean }[]> {
  return (
    await driver.query(
      `SELECT c.relname AS name,
              EXISTS (
                SELECT 1 FROM pg_inherits ii JOIN pg_index x ON x.indexrelid = ii.inhrelid
                 WHERE ii.inhparent = to_regclass('idx_events_session_type') AND x.indrelid = c.oid
              ) AS attached
         FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
        WHERE i.inhparent = to_regclass('session_events')
        ORDER BY c.relname`,
      [],
    )
  ).rows as { name: string; attached: boolean }[];
}

async function parentValid(driver: Driver): Promise<boolean | undefined> {
  const row = (
    await driver.query("SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = to_regclass('idx_events_session_type')", [])
  ).rows[0] as { valid: boolean } | undefined;
  return row?.valid;
}

describe("idx_events_session_type (migration 13)", () => {
  it("stands valid on every partition, the months made after it included", async () => {
    const driver = await pgliteDriver();
    await runPgMigrations(driver);
    expect(await parentValid(driver)).toBe(true);
    const all = await partitions(driver);
    // The default and this month's and the next two, the last three made after the build.
    expect(all.length).toBeGreaterThanOrEqual(4);
    expect(all.every((p) => p.attached)).toBe(true);
    const recorded = await driver.query("SELECT 1 FROM schema_migrations WHERE version = 13", []);
    expect(recorded.rows).toHaveLength(1);
    const runner = await driver.query("SELECT to_regclass('idx_sessions_runner_token') IS NOT NULL AS ok", []);
    expect(runner.rows[0].ok).toBe(true);
  });

  it("finishes after a crash mid-build, rebuilding an index the crash left invalid", async () => {
    const driver = await pgliteDriver(undefined, { pooled: true });
    await runPgMigrations(driver);
    // As a crash leaves it: the step unrecorded, the parent invalid, and one
    // partition's own index never attached and broken.
    await driver.query("DELETE FROM schema_migrations WHERE version = 13", []);
    await driver.query("DROP INDEX idx_events_session_type", []);
    await driver.query("CREATE INDEX idx_events_session_type ON ONLY session_events (session_id, type, seq)", []);
    await driver.query(
      "CREATE INDEX session_events_default_session_type ON session_events_default (session_id, type, seq)",
      [],
    );
    await driver.query(
      "UPDATE pg_index SET indisvalid = false WHERE indexrelid = to_regclass('session_events_default_session_type')",
      [],
    );
    expect(await parentValid(driver)).toBe(false);

    await runPgMigrations(driver);
    expect(await parentValid(driver)).toBe(true);
    expect((await partitions(driver)).every((p) => p.attached)).toBe(true);
    const own = await driver.query(
      "SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = to_regclass('session_events_default_session_type')",
      [],
    );
    expect(own.rows[0].valid).toBe(true);
  });

  it("is a step a second open passes over", async () => {
    const driver = await pgliteDriver(undefined, { pooled: true });
    await runPgMigrations(driver);
    await runPgMigrations(driver);
    expect(await parentValid(driver)).toBe(true);
  });
});

describe("the unended sessions spawned on each account (AFK-8933)", () => {
  const VERSION = 20261121215048;
  const valid = async (driver: Driver) =>
    (
      (
        await driver.query("SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = to_regclass('idx_sessions_live_spawn_account')", [])
      ).rows[0] as { valid: boolean } | undefined
    )?.valid;
  const recorded = async (driver: Driver) =>
    (await driver.query("SELECT 1 FROM schema_migrations WHERE version = $1", [VERSION])).rows.length === 1;

  it("finishes after a crash mid-build, rebuilding an index the crash left invalid", async () => {
    const driver = await pgliteDriver(undefined, { pooled: true });
    await runPgMigrations(driver);
    // As a crash or a 30 s cancel leaves it: the step unrecorded, its index there and invalid.
    await driver.query("DELETE FROM schema_migrations WHERE version = $1", [VERSION]);
    await driver.query("UPDATE pg_index SET indisvalid = false WHERE indexrelid = to_regclass('idx_sessions_live_spawn_account')", []);
    expect(await valid(driver)).toBe(false);

    await runPgMigrations(driver);
    expect(await valid(driver)).toBe(true);
    expect(await recorded(driver)).toBe(true);
  });

  it("is a step a second open passes over", async () => {
    const driver = await pgliteDriver(undefined, { pooled: true });
    await runPgMigrations(driver);
    await runPgMigrations(driver);
    expect(await valid(driver)).toBe(true);
    expect(await recorded(driver)).toBe(true);
  });
});

describe("what was told and not yet heard, by the session told (AFK-9860)", () => {
  const VERSION = 20261126094236;
  const INDEXES = ["idx_deferred_questions_unheard", "idx_do_messages_unheard"];
  const valid = async (driver: Driver) => {
    const v = (
      (await driver.query(
        "SELECT array_to_json(array_agg(indisvalid ORDER BY indexrelid::regclass::text)) AS valid FROM pg_index WHERE indexrelid IN (to_regclass($1), to_regclass($2))",
        INDEXES,
      )).rows[0] as { valid: boolean[] | string | null }
    ).valid;
    return typeof v === "string" ? (JSON.parse(v) as boolean[]) : v;
  };

  it("finishes after a crash mid-build, rebuilding each index the crash left invalid", async () => {
    const driver = await pgliteDriver(undefined, { pooled: true });
    await runPgMigrations(driver);
    expect(await valid(driver)).toEqual([true, true]);
    await driver.query("DELETE FROM schema_migrations WHERE version = $1", [VERSION]);
    await driver.query("UPDATE pg_index SET indisvalid = false WHERE indexrelid IN (to_regclass($1), to_regclass($2))", INDEXES);
    await runPgMigrations(driver);
    expect(await valid(driver)).toEqual([true, true]);
    expect((await driver.query("SELECT 1 FROM schema_migrations WHERE version = $1", [VERSION])).rows).toHaveLength(1);
  });

  it("reads a told row the release before wrote, with no told_to, as it wrote it", async () => {
    const driver = await pgliteDriver(undefined, { pooled: true });
    await runPgMigrations(driver, PG_MIGRATIONS.filter((m) => m.version < 20261126093853));
    await driver.exec(`
      INSERT INTO products (id, name, slug) VALUES ('p', 'P', 'p');
      INSERT INTO todos (id, ref, product_id, title) VALUES ('t', 'P-1', 'p', 'One');
      INSERT INTO do_messages (id, todo_id, message, event, told_at) VALUES ('m', 't', 'words', '{}', statement_timestamp());
    `);
    await runPgMigrations(driver);
    expect((await driver.query("SELECT told_at IS NOT NULL AS told, told_to, heard_at FROM do_messages WHERE id = 'm'", [])).rows).toEqual([
      { told: true, told_to: null, heard_at: null },
    ]);
  });
});

describe("a product's document versions by time, and the versions Accepts wrote (AFK-10238)", () => {
  const VERSION = 20261125234638;
  const INDEXES = ["idx_document_versions_product_at", "idx_policy_amendments_wrote"];
  const valid = async (driver: Driver) =>
    (
      (await driver.query(
        "SELECT array_to_json(array_agg(indisvalid ORDER BY indexrelid::regclass::text)) AS valid FROM pg_index WHERE indexrelid IN (to_regclass($1), to_regclass($2))",
        INDEXES,
      )).rows[0] as { valid: boolean[] | string | null }
    ).valid;
  const parsed = async (driver: Driver) => {
    const v = await valid(driver);
    return typeof v === "string" ? (JSON.parse(v) as boolean[]) : v;
  };

  it("finishes after a crash mid-build, rebuilding each index the crash left invalid", async () => {
    const driver = await pgliteDriver(undefined, { pooled: true });
    await runPgMigrations(driver);
    await driver.query("DELETE FROM schema_migrations WHERE version = $1", [VERSION]);
    await driver.query("UPDATE pg_index SET indisvalid = false WHERE indexrelid IN (to_regclass($1), to_regclass($2))", INDEXES);
    expect(await parsed(driver)).toEqual([false, false]);
    await runPgMigrations(driver);
    expect(await parsed(driver)).toEqual([true, true]);
    expect((await driver.query("SELECT 1 FROM schema_migrations WHERE version = $1", [VERSION])).rows).toHaveLength(1);
    await runPgMigrations(driver);
    expect(await parsed(driver)).toEqual([true, true]);
  });

  it("stamps a past Accept with the one version it wrote, and leaves one two amendments match unstamped", async () => {
    const driver = await pgliteDriver();
    await runPgMigrations(driver, PG_MIGRATIONS.filter((m) => m.version < VERSION));
    const version = (id: string, n: number, writer: string, at: string, kind = "accept") =>
      `('${id}', ${n}, '${kind}', 'Ops policy', '', 'x', NULL, 0, md5('x'), 'p', 'ops_manager', '${writer}', '${at}')`;
    await driver.exec(`
      INSERT INTO products (id, name, slug) VALUES ('p', 'P', 'p');
      INSERT INTO todos (id, ref, product_id, title) VALUES ('t1', 'P-1', 'p', 'One'), ('t2', 'P-2', 'p', 'Two'), ('t3', 'P-3', 'p', 'Three'),
        ('t4', 'P-4', 'p', 'Four'), ('t5', 'P-5', 'p', 'Five'), ('t6', 'P-6', 'p', 'Six');
      INSERT INTO document_versions (document_id, version, kind, title, folder, content, delta, chain, sha, product_id, role_job, writer_session_id, at) VALUES
        ${version("d", 1, "s0", "2026-11-10T09:00:00.000Z", "create")},
        ${version("d", 2, "s1", "2026-11-10T10:00:00.000Z")},
        ${version("d", 3, "s2", "2026-11-10T11:00:00.000Z")},
        ${version("d", 4, "s3", "2026-11-10T12:00:00.000Z")},
        ${version("d", 5, "s5", "2026-11-10T13:00:00.000Z")};
      INSERT INTO policy_amendments (id, product_id, trust_todo_id, session_id, old_string, new_string, document_role, outcome, answered_at, wrote_version) VALUES
        -- Settled just after the version its session wrote: stamped.
        ('a1', 'p', 't1', 's1', 'a', 'b', 'ops_manager', 'accepted', '2026-11-10T10:00:00.040Z', NULL),
        -- Another session's version at that time: no match.
        ('a2', 'p', 't2', 's9', 'a', 'b', 'ops_manager', 'accepted', '2026-11-10T11:00:00.040Z', NULL),
        -- Two amendments of one session settled just after one version: neither is stamped.
        ('a3', 'p', 't3', 's3', 'a', 'b', 'ops_manager', 'accepted', '2026-11-10T12:00:00.040Z', NULL),
        ('a4', 'p', 't4', 's3', 'a', 'b', 'ops_manager', 'accepted', '2026-11-10T12:00:00.090Z', NULL),
        -- Settled more than a second after: no match.
        ('a5', 'p', 't5', 's5', 'a', 'b', 'ops_manager', 'accepted', '2026-11-10T13:00:01.500Z', NULL),
        -- Already stamped: kept.
        ('a6', 'p', 't6', 's1', 'a', 'b', 'ops_manager', 'accepted', '2026-11-10T10:00:00.050Z', 9);
    `);
    await runPgMigrations(driver);
    expect((await driver.query("SELECT id, wrote_version AS wrote FROM policy_amendments ORDER BY id", [])).rows).toEqual([
      { id: "a1", wrote: 2 },
      { id: "a2", wrote: null },
      { id: "a3", wrote: null },
      { id: "a4", wrote: null },
      { id: "a5", wrote: null },
      { id: "a6", wrote: 9 },
    ]);
  });
});

describe("the check runs that kept readings (AFK-10240)", () => {
  const VERSION = 20261125234708;
  const valid = async (driver: Driver) =>
    (
      (await driver.query("SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = to_regclass('idx_check_runs_readings')", [])).rows[0] as
        | { valid: boolean }
        | undefined
    )?.valid;
  const recorded = async (driver: Driver) =>
    (await driver.query("SELECT 1 FROM schema_migrations WHERE version = $1", [VERSION])).rows.length === 1;

  it("finishes after a crash mid-build, rebuilding an index the crash left invalid", async () => {
    const driver = await pgliteDriver(undefined, { pooled: true });
    await runPgMigrations(driver);
    // As a crash or a 30 s cancel leaves it: the step unrecorded, its index there and invalid.
    await driver.query("DELETE FROM schema_migrations WHERE version = $1", [VERSION]);
    await driver.query("UPDATE pg_index SET indisvalid = false WHERE indexrelid = to_regclass('idx_check_runs_readings')", []);
    expect(await valid(driver)).toBe(false);

    await runPgMigrations(driver);
    expect(await valid(driver)).toBe(true);
    expect(await recorded(driver)).toBe(true);
  });

  it("is a step a second open passes over", async () => {
    const driver = await pgliteDriver(undefined, { pooled: true });
    await runPgMigrations(driver);
    await runPgMigrations(driver);
    expect(await valid(driver)).toBe(true);
    expect(await recorded(driver)).toBe(true);
  });
});

describe("a check's runs at a commit with no landing (AFK-11878)", () => {
  const VERSION = 20261129184742;
  const valid = async (driver: Driver) =>
    (
      (await driver.query("SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = to_regclass('idx_check_runs_release')", [])).rows[0] as
        | { valid: boolean }
        | undefined
    )?.valid;
  const recorded = async (driver: Driver) =>
    (await driver.query("SELECT 1 FROM schema_migrations WHERE version = $1", [VERSION])).rows.length === 1;

  it("finishes after a crash mid-build, rebuilding an index the crash left invalid", async () => {
    const driver = await pgliteDriver(undefined, { pooled: true });
    await runPgMigrations(driver);
    // As a crash or a 30 s cancel leaves it: the step unrecorded, its index there and invalid.
    await driver.query("DELETE FROM schema_migrations WHERE version = $1", [VERSION]);
    await driver.query("UPDATE pg_index SET indisvalid = false WHERE indexrelid = to_regclass('idx_check_runs_release')", []);
    expect(await valid(driver)).toBe(false);

    await runPgMigrations(driver);
    expect(await valid(driver)).toBe(true);
    expect(await recorded(driver)).toBe(true);
  });
});

describe("check runs by their end (AFK-8894)", () => {
  const VERSION = 20261204180103;
  const valid = async (driver: Driver) =>
    (
      (await driver.query("SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = to_regclass('idx_check_runs_ended_utc')", [])).rows[0] as
        | { valid: boolean }
        | undefined
    )?.valid;
  const recorded = async (driver: Driver) =>
    (await driver.query("SELECT 1 FROM schema_migrations WHERE version = $1", [VERSION])).rows.length === 1;

  it("finishes after a crash mid-build, rebuilding an index the crash left invalid", async () => {
    const driver = await pgliteDriver(undefined, { pooled: true });
    await runPgMigrations(driver);
    // As a crash or a 30 s cancel leaves it: the step unrecorded, its index there and invalid.
    await driver.query("DELETE FROM schema_migrations WHERE version = $1", [VERSION]);
    await driver.query("UPDATE pg_index SET indisvalid = false WHERE indexrelid = to_regclass('idx_check_runs_ended_utc')", []);
    expect(await valid(driver)).toBe(false);

    await runPgMigrations(driver);
    expect(await valid(driver)).toBe(true);
    expect(await recorded(driver)).toBe(true);
  });
});

describe("spend is Claude's alone (migration 32, AFK-925)", () => {
  it("deletes the external sources' rows, drops provider_ref, and refuses those sources from then on", async () => {
    const driver = await pgliteDriver();
    await runPgMigrations(driver, PG_MIGRATIONS.filter((m) => m.version < 32));
    await driver.exec(`
      INSERT INTO spend (at, source, cost_usd, label, provider_ref) VALUES
        ('2026-10-01T00:00:00.000Z', 'session', 1, NULL, NULL),
        ('2026-10-01T00:00:00.000Z', 'classifier', 2, 'rest-verdict', NULL),
        ('2026-10-01T00:00:00.000Z', 'eval', 3, 'suite', NULL),
        ('2026-10-01T00:00:00.000Z', 'github_actions', 4, 'afk', 'gha:afk#1'),
        ('2026-10-01T00:00:00.000Z', 'ovh', 5, 'vps', 'ovh:1'),
        ('2026-10-01T00:00:00.000Z', 'subscription', 6, 'Apple', 'sub:1');
    `);
    await runPgMigrations(driver);
    expect((await driver.query("SELECT source, cost_usd FROM spend ORDER BY id", [])).rows).toEqual([
      { source: "session", cost_usd: 1 },
      { source: "classifier", cost_usd: 2 },
      { source: "eval", cost_usd: 3 },
    ]);
    const columns = (
      await driver.query("SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'spend'", [])
    ).rows.map((r) => r.column_name);
    expect(columns).not.toContain("provider_ref");
    expect((await driver.query("SELECT to_regclass('idx_spend_provider_ref') AS idx", [])).rows[0].idx).toBeNull();
    await expect(
      driver.exec("INSERT INTO spend (at, source, cost_usd) VALUES ('2026-10-02T00:00:00.000Z', 'github_actions', 1)"),
    ).rejects.toThrow(/check/i);
  });
});

describe("the Ready mark retires into the order (migration 56, AFK-1184)", () => {
  it("places each row holding a Ready todo in the order of its first, puts upkeep's in upkeep's order, and clears the marks", async () => {
    const driver = await pgliteDriver();
    await runPgMigrations(driver, PG_MIGRATIONS.filter((m) => m.version < 56));
    await driver.exec(`
      INSERT INTO products (id, name, slug) VALUES ('p', 'P', 'p');
      INSERT INTO sessions (id, altitude, attach_id, title, status) VALUES
        ('x1', 'product', 'p', 'An exploration', 'ended'),
        ('do1', 'todo', 'a1', 'A Do', 'ended');
      INSERT INTO epics (id, ref, product_id, title, colour, creator_session_id) VALUES ('e1', 'P-90', 'p', 'Epic', 'blue', 'x1');
      INSERT INTO todos (id, ref, product_id, title, rank, creator, creator_session_id, epic_id, ready_at) VALUES
        ('a1', 'P-1', 'p', 'A1', 1, 'agent', 'x1', 'e1', statement_timestamp()),
        ('b1', 'P-2', 'p', 'B1', 2, 'agent', 'x1', NULL, statement_timestamp()),
        ('a2', 'P-3', 'p', 'A2', 3, 'agent', 'x1', 'e1', statement_timestamp()),
        ('u1', 'P-4', 'p', 'U1', 4, 'agent', 'do1', NULL, statement_timestamp()),
        ('h1', 'P-5', 'p', 'H1', 5, 'human', NULL, NULL, statement_timestamp()),
        ('h2', 'P-6', 'p', 'H2', 6, 'human', NULL, NULL, NULL);
    `);
    await runPgMigrations(driver, PG_MIGRATIONS.filter((m) => m.version <= 56));
    expect((await driver.query("SELECT key, position FROM roadmap_rows ORDER BY position", [])).rows).toEqual([
      { key: "epic:e1", position: 1 },
      { key: "exploration:x1", position: 2 },
      { key: "todo:h1", position: 3 },
    ]);
    expect((await driver.query("SELECT id, upkeep_position FROM todos WHERE upkeep_position IS NOT NULL", [])).rows).toEqual([
      { id: "u1", upkeep_position: 1 },
    ]);
    expect((await driver.query("SELECT count(*)::int AS n FROM todos WHERE ready_at IS NOT NULL", [])).rows[0].n).toBe(0);
    expect((await driver.query("SELECT upkeep_share FROM products", [])).rows[0].upkeep_share).toBe(25);
  });
});

describe("plans stay with the exploration that drew them (AFK-1315)", () => {
  it("moves every epic's documents and designs onto its creator session as plans, ids unchanged", async () => {
    const driver = await pgliteDriver();
    const step = PG_MIGRATIONS.find((m) => m.name.startsWith("documents.plan and designs.plan"))!.version;
    await runPgMigrations(driver, PG_MIGRATIONS.filter((m) => m.version < step));
    await driver.exec(`
      INSERT INTO products (id, name, slug) VALUES ('p', 'P', 'p');
      INSERT INTO sessions (id, altitude, attach_id, title, status) VALUES ('x1', 'product', 'p', 'Drew it', 'ended');
      INSERT INTO epics (id, ref, product_id, title, colour, creator_session_id) VALUES
        ('e1', 'P-90', 'p', 'Drawn', 'blue', 'x1'),
        ('e2', 'P-91', 'p', 'Nobody drew', 'red', NULL);
      INSERT INTO documents (id, epic_id, title, content) VALUES ('d1', 'e1', 'The plan', '…'), ('d2', 'e2', 'Orphan', '…');
      INSERT INTO documents (id, session_id, record, title, content) VALUES ('d3', 'x1', 1, 'A record', '…');
      INSERT INTO designs (id, epic_id, title, created_at, updated_at) VALUES ('g1', 'e1', 'Boards', now(), now());
    `);
    await runPgMigrations(driver, PG_MIGRATIONS.filter((m) => m.version <= step));
    expect((await driver.query("SELECT id, session_id, epic_id, plan, record FROM documents ORDER BY id", [])).rows).toEqual([
      { id: "d1", session_id: "x1", epic_id: null, plan: 1, record: 0 },
      { id: "d2", session_id: null, epic_id: "e2", plan: 0, record: 0 },
      { id: "d3", session_id: "x1", epic_id: null, plan: 0, record: 1 },
    ]);
    expect((await driver.query("SELECT id, session_id, epic_id, plan FROM designs", [])).rows).toEqual([
      { id: "g1", session_id: "x1", epic_id: null, plan: 1 },
    ]);
    await expect(driver.exec("UPDATE documents SET plan = 1 WHERE id = 'd3'")).rejects.toThrow(/check/i);
  });
});

describe("an exploration's work is reviewed once all of it is closed (AFK-1319)", () => {
  it("folds a session's stamps into its newest, and stamps every finished exploration now", async () => {
    const driver = await pgliteDriver();
    const step = PG_MIGRATIONS.find((m) => m.name.startsWith("work_reviews — one stamp per session"))!.version;
    await runPgMigrations(driver, PG_MIGRATIONS.filter((m) => m.version < step));
    await driver.exec(`
      INSERT INTO products (id, name, slug) VALUES ('p', 'P', 'p');
      INSERT INTO sessions (id, altitude, attach_id, title, status) VALUES
        ('done', 'product', 'p', 'All closed', 'ended'),
        ('going', 'product', 'p', 'One still open', 'ended'),
        ('do', 'todo', 't1', 'A Do', 'ended');
      INSERT INTO epics (id, ref, product_id, title, colour) VALUES ('e1', 'P-1', 'p', 'one', 'blue'), ('e2', 'P-2', 'p', 'two', 'red');
      INSERT INTO todos (id, ref, product_id, title, rank, epic_id, creator_session_id, state, outcome, closed_at) VALUES
        ('t1', 'P-3', 'p', 'a', 1, 'e1', 'done', 'closed', 'done', '2026-10-01T00:00:00.000Z'),
        ('t2', 'P-4', 'p', 'b', 2, 'e2', 'done', 'closed', 'done', '2026-10-17T00:00:00.000Z'),
        ('t3', 'P-5', 'p', 'c', 3, 'e1', 'going', 'closed', 'done', '2026-10-01T00:00:00.000Z'),
        ('t4', 'P-6', 'p', 'd', 4, NULL, 'going', 'open', NULL, NULL),
        ('t5', 'P-7', 'p', 'e', 5, NULL, 'do', 'closed', 'done', '2026-10-01T00:00:00.000Z');
      INSERT INTO work_reviews (session_id, epic_id, reviewed_at) VALUES
        ('done', 'e1', '2026-10-02T00:00:00.000Z'),
        ('going', 'e1', '2026-10-02T00:00:00.000Z'),
        ('going', NULL, '2026-09-01T00:00:00.000Z');
    `);
    await runPgMigrations(driver);
    const rows = (await driver.query(
      "SELECT session_id, reviewed_at > '2026-10-17T00:00:00Z' AS now, reviewed_at = '2026-10-02T00:00:00Z' AS kept FROM work_reviews ORDER BY session_id",
      [],
    )).rows;
    expect(rows).toEqual([
      { session_id: "done", now: true, kept: false },
      { session_id: "going", now: false, kept: true },
    ]);
    await expect(driver.exec("INSERT INTO work_reviews (session_id) VALUES ('done')")).rejects.toThrow(/duplicate|unique/i);
  });
});

describe("an epic owns no documents or designs (AFK-1358)", () => {
  it("drops documents.epic_id and designs.epic_id, keeps the owner CHECKs, and moves a stray to its epic's product", async () => {
    const driver = await pgliteDriver();
    const step = PG_MIGRATIONS.find((m) => m.name.startsWith("documents.epic_id and designs.epic_id dropped"))!.version;
    await runPgMigrations(driver, PG_MIGRATIONS.filter((m) => m.version < step));
    await driver.exec(`
      INSERT INTO products (id, name, slug) VALUES ('p', 'P', 'p');
      INSERT INTO sessions (id, altitude, attach_id, title, status) VALUES ('x1', 'product', 'p', 'Drew it', 'ended');
      INSERT INTO epics (id, ref, product_id, title, colour, creator_session_id) VALUES ('e2', 'P-91', 'p', 'Nobody drew', 'red', NULL);
      INSERT INTO documents (id, session_id, plan, title, content) VALUES ('d1', 'x1', 1, 'The plan', '…');
      INSERT INTO documents (id, epic_id, title, content) VALUES ('d2', 'e2', 'Orphan', '…');
      INSERT INTO designs (id, session_id, plan, title, created_at, updated_at) VALUES ('g1', 'x1', 1, 'Boards', now(), now());
      INSERT INTO designs (id, epic_id, title, created_at, updated_at) VALUES ('g2', 'e2', 'Stray boards', now(), now());
      -- query_history's scoped policy as history-grants.sql made it before AFK-1358: it names the column.
      CREATE POLICY history_client ON documents FOR SELECT USING (epic_id IN (SELECT id FROM epics) OR product_id IS NOT NULL);
    `);
    await runPgMigrations(driver, PG_MIGRATIONS.filter((m) => m.version <= step));
    const columns = await driver.query(
      "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name IN ('documents', 'designs') AND column_name = 'epic_id'",
      [],
    );
    expect(columns.rows).toEqual([]);
    expect((await driver.query("SELECT policyname FROM pg_policies WHERE schemaname = current_schema() AND tablename = 'documents'", [])).rows).toEqual([]);
    expect((await driver.query("SELECT id, product_id, session_id, folder FROM documents ORDER BY id", [])).rows).toEqual([
      { id: "d1", product_id: null, session_id: "x1", folder: "" },
      { id: "d2", product_id: "p", session_id: null, folder: "epics/P-91" },
    ]);
    expect((await driver.query("SELECT id, product_id, session_id FROM designs ORDER BY id", [])).rows).toEqual([
      { id: "g1", product_id: null, session_id: "x1" },
      { id: "g2", product_id: "p", session_id: null },
    ]);
    await expect(
      driver.exec("INSERT INTO documents (id, product_id, session_id, title) VALUES ('d3', 'p', 'x1', 'Two owners')"),
    ).rejects.toThrow(/check/i);
    await expect(
      driver.exec("INSERT INTO documents (id, session_id, role_job, title) VALUES ('d4', 'x1', 'product_manager', 'Role on a session')"),
    ).rejects.toThrow(/check/i);
    await expect(driver.exec("INSERT INTO designs (id, title, created_at, updated_at) VALUES ('g3', 'No owner', now(), now())")).rejects.toThrow(
      /check/i,
    );
  });
});

describe("todos.ready_at goes (migration 71, AFK-794)", () => {
  it("drops the column, and keeps hold's CHECK without it", async () => {
    const driver = await pgliteDriver(undefined, { pooled: true });
    await runPgMigrations(driver);
    const columns = (await driver.query("SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'todos'", [])).rows;
    expect(columns.map((c) => c.column_name)).not.toContain("ready_at");
    await driver.exec("INSERT INTO products (id, name, slug) VALUES ('p', 'P', 'p')");
    await driver.exec("INSERT INTO todos (id, ref, product_id, title, hold) VALUES ('t', 'P-1', 'p', 'T', 'ask')");
    await expect(
      driver.exec("INSERT INTO todos (id, ref, product_id, title, hold) VALUES ('u', 'P-2', 'p', 'U', 'nope')"),
    ).rejects.toThrow(/check/i);
  });
});

describe("limits becomes expiries, and the ceiling moves out (migration 83, AFK-1139)", () => {
  it("keeps ids, writes a quota's cap and reading into its wording, moves the ceiling with its state, and owes a review", async () => {
    const driver = await pgliteDriver();
    const step = PG_MIGRATIONS.find((m) => m.name.startsWith("limits becomes expiries"))!.version;
    await runPgMigrations(driver, PG_MIGRATIONS.filter((m) => m.version < step));
    await driver.exec(`
      INSERT INTO products (id, name, slug) VALUES ('p', 'P', 'p'), ('q', 'Q', 'q'), ('r', 'R', 'r');
      INSERT INTO limits (id, service, what_capped, product_id, cap, current_reading, read_at, read_how) VALUES
        (16, 'HCP Terraform', 'managed resources', 'p', 500, 197, '2026-10-07T10:00:00Z', 'hand');
      INSERT INTO limits (id, service, what_capped, product_id, cap) VALUES (17, 'Microsoft 365', 'licences', 'p', 4);
      INSERT INTO limits (id, service, what_capped, product_id, expires_at, lead_days) VALUES
        (28, 'apple', 'distribution certificate', 'p', '2027-03-01T00:00:00Z', 45);
      INSERT INTO limits (id, service, what_capped, product_id) VALUES (51, 'ovh', 'cell key', 'p');
      INSERT INTO limits (id, service, what_capped, client_id) VALUES (60, 'Docker Hub', 'pulls', 'personal');
      INSERT INTO limits (id, service, what_capped, product_id, cap, current_reading, read_at, read_how, never_cross, fired_count, baseline_at)
        VALUES (58, 'spend', 'weekly_ceiling', 'q', 100, 120, '2026-10-19T10:00:00Z', 'api', 1, 3, '2026-10-01T00:00:00Z');
      INSERT INTO limit_wakes (limit_id, over, notified_at) VALUES (58, 1, '2026-10-19T10:05:00Z');
    `);
    await runPgMigrations(driver, PG_MIGRATIONS.filter((m) => m.version <= step));

    expect((await driver.query("SELECT id, service, what_lapses, product_id, lead_days FROM expiries ORDER BY id", [])).rows).toEqual([
      { id: 16, service: "HCP Terraform", what_lapses: "managed resources — cap 500; read 197 by hand on 7 Oct 2026", product_id: "p", lead_days: null },
      { id: 17, service: "Microsoft 365", what_lapses: "licences — cap 4", product_id: "p", lead_days: null },
      { id: 28, service: "apple", what_lapses: "distribution certificate", product_id: "p", lead_days: 45 },
      { id: 51, service: "ovh", what_lapses: "cell key", product_id: "p", lead_days: null },
    ]);
    const columns = (
      await driver.query(
        "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'expiries' ORDER BY column_name",
        [],
      )
    ).rows.map((r) => (r as { column_name: string }).column_name);
    expect(columns).toEqual(["created_at", "expires_at", "id", "lead_days", "product_id", "service", "updated_at", "what_lapses"]);
    expect(
      (await driver.query("SELECT product_id, cap_usd, reading_usd, fired_count, over FROM spend_ceilings", [])).rows,
    ).toEqual([{ product_id: "q", cap_usd: 100, reading_usd: 120, fired_count: 3, over: 1 }]);
    for (const gone of ["limits", "limit_wakes", "spend_wake_state"]) {
      expect((await driver.query("SELECT to_regclass($1) AS t", [gone])).rows[0]).toEqual({ t: null });
    }
    expect(
      (await driver.query("SELECT id FROM products WHERE expiry_review_owed_at IS NOT NULL ORDER BY id", [])).rows,
    ).toEqual([{ id: "p" }]);
    await driver.exec("INSERT INTO ops_wakes (product_id, kind) VALUES ('p', 'review')");
    // A new entry takes an id past the kept ones.
    const next = (await driver.query("INSERT INTO expiries (service, what_lapses, product_id) VALUES ('x', 'y', 'r') RETURNING id", [])).rows[0] as { id: number };
    expect(next.id).toBeGreaterThan(0);
  });
});

describe("findings taken before AFK-287's audit are settled (AFK-304)", () => {
  it("discharges each still held from before 19 Oct 2026, and leaves later ones and settled ones alone", async () => {
    const driver = await pgliteDriver();
    const step = PG_MIGRATIONS.find((m) => m.name.startsWith("finding_discharged backfilled"))!.version;
    await runPgMigrations(driver, PG_MIGRATIONS.filter((m) => m.version < step));
    await driver.exec(`
      INSERT INTO products (id, name, slug) VALUES ('p', 'P', 'p');
      INSERT INTO sessions (id, altitude, attach_id, title, status) VALUES
        ('old', 'product', 'p', 'Held since September', 'ended'),
        ('carded', 'product', 'p', 'Carded it', 'ended'),
        ('new', 'product', 'p', 'Held since the audit', 'ended');
      INSERT INTO session_events (session_id, type, payload, created_at) VALUES
        ('old', 'finding_taken', '{"todo":"P-1","questions":["Q"]}', '2026-09-30T00:00:00Z'),
        ('carded', 'finding_taken', '{"todo":"P-2","questions":["R"]}', '2026-09-30T00:00:00Z'),
        ('carded', 'permission_request', '{"toolName":"mcp__harness__ask_questions"}', '2026-09-30T00:01:00Z'),
        ('new', 'finding_taken', '{"todo":"P-3","questions":["S"]}', '2026-10-20T00:00:00Z');
    `);
    await runPgMigrations(driver);
    const rows = (await driver.query(
      "SELECT session_id, payload::text AS payload FROM session_events WHERE type = 'finding_discharged' ORDER BY session_id",
      [],
    )).rows;
    expect(rows).toEqual([{ session_id: "old", payload: '{"tool":"backfill","by":"AFK-304"}' }]);
  });
});

describe("todos.rest_for takes 'verifying' again (migration 117, AFK-2170)", () => {
  it("takes the release before step 99's rest, which the store reads as proving, and still refuses a word neither release writes", async () => {
    const raw = await pgliteDriver(undefined, { pooled: true });
    const store = openStore(TEST_DB, { driver: raw });
    const product = await store.createProduct("Widget");
    const todo = await store.createTodo(product.id, "Prove it", BY_HUMAN);
    // The old leader's rest write, as it names it.
    await raw.query("UPDATE todos SET rest_at = $1, rest_why = 'a soak', rest_for = 'verifying' WHERE id = $2", [
      "2026-10-24T00:00:00.000Z",
      todo.id,
    ]);
    expect((await store.getTodo(todo.id))!.restFor).toBe("proving");
    expect((await store.listTodosForProduct(product.id)).find((t) => t.id === todo.id)!.restFor).toBe("proving");
    await expect(raw.query("UPDATE todos SET rest_for = 'nope' WHERE id = $1", [todo.id])).rejects.toThrow(/check/i);
  });
});

describe("a delivery wait on the todo's own landed commit is stamped own (migration 127, AFK-2356)", () => {
  const SHA = "a".repeat(40);
  const OTHER = "b".repeat(40);

  it("reads only a landed row of the same ref, repo and sha", async () => {
    const raw = await pgliteDriver(undefined, { pooled: true });
    const store = openStore(TEST_DB, { driver: raw });
    const product = await store.createProduct("Widget");
    const base = { productId: product.id, sessionId: null, branch: "b", headSha: "1" };
    const landed = await store.createLanding({ ...base, repoName: "app", ref: "W-1" });
    await store.updateLanding(landed.id, { state: "landed", landedSha: SHA });
    // The same sha, but the landing never landed it.
    const failed = await store.createLanding({ ...base, repoName: "app", ref: "W-3" });
    await store.updateLanding(failed.id, { state: "failed", landedSha: SHA });
    expect(await store.landedByRef(product.id, "app", "W-1", SHA)).toBe(true);
    expect(await store.landedByRef(product.id, "app", "W-2", SHA)).toBe(false);
    expect(await store.landedByRef(product.id, "deploy", "W-1", SHA)).toBe(false);
    expect(await store.landedByRef(product.id, "app", "W-1", OTHER)).toBe(false);
    expect(await store.landedByRef(product.id, "app", "W-3", SHA)).toBe(false);
  });

  it("stamps the standing waits on a commit their own todo landed, and leaves every other wait as it was", async () => {
    const driver = await pgliteDriver();
    await runPgMigrations(driver, PG_MIGRATIONS.filter((m) => m.version < 127));
    const wait = (commit: string, repo = "app") => JSON.stringify({ kind: "delivery", target: "hub", repo, commit });
    await driver.exec(`
      INSERT INTO products (id, name, slug) VALUES ('p', 'P', 'p');
      INSERT INTO landings (id, product_id, repo_name, ref, branch, head_sha, state, landed_sha, created_at) VALUES
        ('l1', 'p', 'app', 'P-1', 'b', '1', 'landed', '${SHA}', statement_timestamp()),
        ('l2', 'p', 'app', 'P-4', 'b', '1', 'failed', '${OTHER}', statement_timestamp());
      INSERT INTO todos (id, ref, product_id, title, rank, creator, wait_on) VALUES
        ('own', 'P-1', 'p', 'Own', 1, 'agent', '${wait(SHA)}'::jsonb),
        ('theirs', 'P-2', 'p', 'Theirs', 2, 'agent', '${wait(SHA)}'::jsonb),
        ('other-repo', 'P-3', 'p', 'Other repo', 3, 'agent', '${wait(SHA, "deploy")}'::jsonb),
        ('not-landed', 'P-4', 'p', 'Not landed', 4, 'agent', '${wait(OTHER)}'::jsonb),
        ('a-need', 'P-5', 'p', 'A need', 5, 'agent', '{"kind":"needs"}'::jsonb);
    `);
    await runPgMigrations(driver);
    const rows = (await driver.query("SELECT id, wait_on ->> 'own' AS own FROM todos ORDER BY id", [])).rows;
    expect(rows).toEqual([
      { id: "a-need", own: null },
      { id: "not-landed", own: null },
      { id: "other-repo", own: null },
      { id: "own", own: "true" },
      { id: "theirs", own: null },
    ]);
  });
});

describe("the record of installs (migration 129, AFK-2376)", () => {
  it("adds installs to a store from before it, keeping one row per version", async () => {
    const driver = await pgliteDriver();
    await runPgMigrations(driver, PG_MIGRATIONS.filter((m) => m.version < 129));
    expect((await driver.query("SELECT to_regclass('installs') AS t", [])).rows[0].t).toBeNull();
    await driver.exec("INSERT INTO products (id, name, slug) VALUES ('p', 'P', 'p')");
    await runPgMigrations(driver);
    const store = openStore(TEST_DB, { driver });
    expect((await store.getProduct("p"))?.name).toBe("P");
    expect(await store.recordInstall("c00b33e0", new Date("2026-10-24T09:22:00.000Z"))).toBe(true);
    expect(await store.recordInstall("c00b33e0", new Date("2026-10-24T10:00:00.000Z"))).toBe(false);
    expect((await driver.query("SELECT version, first_booted_at FROM installs", [])).rows).toEqual([
      { version: "c00b33e0", first_booted_at: "2026-10-24T09:22:00.000Z" },
    ]);
  });
});

describe("the passes' own interval (AFK-1906)", () => {
  it("gives a cadence product's empty pass intervals its cadence's, leaves every other as it was, and ends running deck passes", async () => {
    const driver = await pgliteDriver();
    const step = PG_MIGRATIONS.find((m) => m.name.endsWith("_passes-own-interval"))!.version;
    await runPgMigrations(driver, PG_MIGRATIONS.filter((m) => m.version < step));
    await driver.exec(`
      INSERT INTO products (id, name, slug, demo_cadence_interval_days, arch_pass_interval_days, ux_pass_interval_days) VALUES
        ('cadence', 'Cadence', 'cadence', 7, NULL, NULL),
        ('set', 'Set', 'set', 7, 3, NULL),
        ('no-pm', 'No PM', 'no-pm', 7, NULL, NULL),
        ('none', 'None', 'none', NULL, NULL, NULL);
      INSERT INTO product_roles (product_id, role) VALUES
        ('cadence', 'product_manager'), ('set', 'product_manager'), ('none', 'product_manager');
      INSERT INTO demo_decks (id, product_id) VALUES ('d', 'cadence');
      INSERT INTO demo_deck_passes (id, deck_id, pass, session_id, started_at) VALUES
        ('running', 'd', 'architecture', 's', statement_timestamp()),
        ('pending', 'd', 'ux', NULL, NULL);
    `);
    await runPgMigrations(driver);
    expect(
      (await driver.query("SELECT id, arch_pass_interval_days AS arch, ux_pass_interval_days AS ux FROM products ORDER BY id", [])).rows,
    ).toEqual([
      { id: "cadence", arch: 7, ux: 7 },
      { id: "no-pm", arch: null, ux: null },
      { id: "none", arch: null, ux: null },
      { id: "set", arch: 3, ux: 7 },
    ]);
    expect((await driver.query("SELECT count(*)::int AS n FROM demo_deck_passes WHERE ended_at IS NULL", [])).rows[0].n).toBe(0);
    expect((await driver.query("SELECT last_ask_check_wake_at FROM products WHERE id = 'cadence'", [])).rows[0].last_ask_check_wake_at).toBeNull();
  });
});

describe("a milestone's roadmap position and the milestone holding an epic (AFK-12521)", () => {
  const STEP = 20261130221521;
  it("adds both as nullable columns, leaving the rows the release before wrote as they were", async () => {
    const driver = await pgliteDriver();
    await runPgMigrations(driver, PG_MIGRATIONS.filter((m) => m.version < STEP));
    await driver.exec(`
      INSERT INTO products (id, name, slug) VALUES ('p', 'P', 'p');
      INSERT INTO todos (id, ref, product_id, title, state) VALUES ('m1', 'P-1', 'p', 'The shop takes orders', 'open');
      INSERT INTO epics (id, ref, product_id, title, colour) VALUES ('e1', 'P-2', 'p', 'Orders', 'blue');
    `);
    await runPgMigrations(driver);
    expect((await driver.query("SELECT roadmap_position FROM todos WHERE id = 'm1'", [])).rows[0].roadmap_position).toBeNull();
    expect((await driver.query("SELECT milestone_id FROM epics WHERE id = 'e1'", [])).rows[0].milestone_id).toBeNull();
    // The release before inserts naming neither.
    await driver.exec("INSERT INTO todos (id, ref, product_id, title, state) VALUES ('t2', 'P-3', 'p', 'Card payments', 'open')");
    await driver.exec("INSERT INTO epics (id, ref, product_id, title, colour) VALUES ('e2', 'P-4', 'p', 'Shipping', 'green')");
  });

  it("is what the store writes for the product manager's position and Into a milestone", async () => {
    const store = openStore(TEST_DB);
    const p = await store.createProduct(`Positions ${Math.random()}`);
    const m = await store.createTodo(p.id, "The shop takes orders", BY_HUMAN);
    const plain = await store.createTodo(p.id, "Not a milestone", BY_HUMAN);
    await store.setMilestone(BY_PLATFORM, m.id, true);
    await store.setRoadmapPosition(m.id, 2);
    // Only a milestone takes a position.
    await store.setRoadmapPosition(plain.id, 1);
    expect(Object.fromEntries(await store.roadmapPositions(p.id))).toEqual({ [m.id]: 2 });
    const e = await store.createEpic({ productId: p.id, title: "Orders" });
    await store.setEpicMilestone(e.id, m.id);
    expect(await store.milestoneOfEpic(e.id)).toBe(m.id);
  });
});

describe("a roadmap slide's journeys, and the yes that added each journey (AFK-12525)", () => {
  const STEP = 20261201100304;
  it("adds them as nullable columns, leaving the rows the release before wrote as they were", async () => {
    const driver = await pgliteDriver();
    await runPgMigrations(driver, PG_MIGRATIONS.filter((m) => m.version < STEP));
    await driver.exec(`
      INSERT INTO products (id, name, slug) VALUES ('p', 'P', 'p');
      INSERT INTO demo_decks (id, product_id) VALUES ('d', 'p');
      INSERT INTO demo_slides (id, deck_id, position, kind, title, line) VALUES ('s', 'd', 0, 'roadmap', 'Members book', 'l');
      INSERT INTO journeys (id, ref, product_id, title, why) VALUES ('j', 'P-1', 'p', 'A member books', 'It fills a class');
    `);
    await runPgMigrations(driver);
    expect((await driver.query("SELECT journeys, added_by_session_id, journeys_added_at FROM demo_slides WHERE id = 's'", [])).rows[0]).toEqual({
      journeys: null,
      added_by_session_id: null,
      journeys_added_at: null,
    });
    expect((await driver.query("SELECT slide_id, yes_person_id, yes_person_name, yes_event_seq, yes_at FROM journeys WHERE id = 'j'", [])).rows[0]).toEqual({
      slide_id: null,
      yes_person_id: null,
      yes_person_name: null,
      yes_event_seq: null,
      yes_at: null,
    });
    // The release before inserts naming none of them.
    await driver.exec("INSERT INTO demo_slides (id, deck_id, position, kind, title, line) VALUES ('s2', 'd', 1, 'note', 'Next', 'l')");
    await driver.exec("INSERT INTO journeys (id, ref, product_id, title, why) VALUES ('j2', 'P-2', 'p', 'A member cancels', 'A credit')");
  });

  it("is what the store writes on a slide's journeys and the yes that adds them", async () => {
    const store = openStore(TEST_DB);
    const p = await store.createProduct(`Slide journeys ${Math.random()}`);
    const deck = await store.createDeck(p.id);
    const s = await store.addSlide(deck.id, {
      kind: "roadmap",
      title: "Members book online",
      line: "l",
      journeys: [{ title: "A member books a class", roles: ["Member"], why: "It fills a class." }],
      sessionId: "pm-1",
    });
    expect(s.journeys).toEqual([{ title: "A member books a class", roles: ["Member"], why: "It fills a class." }]);
    const { added } = await store.addSlideJourneys(s.id, { by: { id: "person-1", name: "Sam Okafor" }, eventSeq: 42 });
    expect(added.map((j) => [j.title, j.creatorSessionId, j.state])).toEqual([["A member books a class", "pm-1", "being_built"]]);
    expect((await store.getSlide(s.id))!.journeysAddedAt).not.toBeNull();
    expect(await store.journeysOfSlides([s.id])).toEqual(new Map([[s.id, [{ ref: added[0].ref, title: "A member books a class" }]]]));
  });
});

describe("What to place next's milestones, what its press applied, and the item on a journey (AFK-12526)", () => {
  const STEP = 20261201143410;
  it("adds them as nullable columns, leaving the rows the release before wrote as they were", async () => {
    const driver = await pgliteDriver();
    await runPgMigrations(driver, PG_MIGRATIONS.filter((m) => m.version < STEP));
    await driver.exec(`
      INSERT INTO products (id, name, slug) VALUES ('p', 'P', 'p');
      INSERT INTO place_nexts (id, product_id, state, rows) VALUES ('pn', 'p', 'open', '[{"epicId":null,"proposalId":null,"milestone":"Free text","line":"l"}]');
      INSERT INTO journeys (id, ref, product_id, title, why) VALUES ('j', 'P-1', 'p', 'A member books', 'It fills a class');
    `);
    await runPgMigrations(driver);
    expect((await driver.query("SELECT milestones, applied, rows FROM place_nexts WHERE id = 'pn'", [])).rows[0]).toEqual({
      milestones: null,
      applied: null,
      rows: '[{"epicId":null,"proposalId":null,"milestone":"Free text","line":"l"}]',
    });
    expect((await driver.query("SELECT place_next_id FROM journeys WHERE id = 'j'", [])).rows[0]).toEqual({ place_next_id: null });
    // The release before inserts naming none of them.
    await driver.exec("INSERT INTO place_nexts (id, product_id, state) VALUES ('pn2', 'p', 'withdrawn')");
    await driver.exec("INSERT INTO journeys (id, ref, product_id, title, why) VALUES ('j2', 'P-2', 'p', 'A member cancels', 'A credit')");
  });

  it("is what the store reads and writes: an item from before reads as adding none, and a placed one records what it applied", async () => {
    const store = openStore(TEST_DB);
    const p = await store.createProduct(`Place next milestones ${Math.random()}`);
    const asked = (await store.requestPlaceNext(p.id, null, null))!;
    expect(asked).toMatchObject({ milestones: [], applied: null });
    const milestones = [{ todoId: null, ref: null, title: "Venues sell passes", delivers: "d", doneWhen: ["w"], journeys: [], roadmapPosition: null }];
    expect((await store.preparePlaceNext(asked.id, { rows: [], milestones, runOutAt: null, perDay: null, sessionId: null }))!.milestones).toEqual(milestones);
    await store.settlePlaceNext(asked.id, "placed");
    const applied = { milestones: [], journeysAdded: [], journeysRewritten: [], leftOut: ["l"], milestoneOf: { "Venues sell passes": "t1" } };
    expect((await store.recordPlaced(asked.id, { placed: ["P-1"], waiting: [], applied, note: null }))!).toMatchObject({ placed: ["P-1"], applied });
    const { added } = await store.addPlaceNextJourneys({ placeNextId: asked.id, productId: p.id, creator: "pm-1" }, [{ title: "A guest buys a pass", roles: ["Guest"], why: "y" }], { id: "person-1", name: "Sam Okafor" });
    expect(added.map((j) => [j.title, j.creatorSessionId])).toEqual([["A guest buys a pass", "pm-1"]]);
  });
});

describe("a milestone's mark moves to milestone_at (AFK-3599)", () => {
  const STEP = 20261030075019;
  const DROP = 20261101182252;
  it("backfills each marked todo, and follows what the release before writes to the position alone", async () => {
    const driver = await pgliteDriver();
    await runPgMigrations(driver, PG_MIGRATIONS.filter((m) => m.version < STEP));
    await driver.exec(`
      INSERT INTO products (id, name, slug) VALUES ('p', 'P', 'p');
      INSERT INTO todos (id, ref, product_id, title, milestone_position, state, outcome) VALUES
        ('m1', 'P-1', 'p', 'Marked', 1, 'open', NULL),
        ('m2', 'P-2', 'p', 'Marked, done', 2, 'closed', 'done'),
        ('t1', 'P-3', 'p', 'Not marked', NULL, 'open', NULL);
    `);
    await runPgMigrations(driver, PG_MIGRATIONS.filter((m) => m.version < DROP));
    const at = async (id: string) =>
      (await driver.query("SELECT milestone_at FROM todos WHERE id = $1", [id])).rows[0].milestone_at as unknown;
    expect(await at("m1")).not.toBeNull();
    expect(await at("m2")).not.toBeNull();
    expect(await at("t1")).toBeNull();

    // The release before marks by the position alone, renumbers it as the strip moves, and clears it.
    await driver.exec("UPDATE todos SET milestone_position = 3 WHERE id = 't1'");
    const marked = await at("t1");
    expect(marked).not.toBeNull();
    await driver.exec("UPDATE todos SET milestone_position = 1 WHERE id = 't1'");
    expect(await at("t1")).toEqual(marked);
    await driver.exec("UPDATE todos SET milestone_position = NULL WHERE id = 'm1'");
    expect(await at("m1")).toBeNull();
    // A write that leaves the position alone leaves the mark alone.
    await driver.exec("UPDATE todos SET title = 'Still marked' WHERE id = 't1'");
    expect(await at("t1")).toEqual(marked);

    // The drop takes the position, its index and the trigger, and leaves the mark.
    await runPgMigrations(driver);
    const columns = (await driver.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'todos' AND table_schema = current_schema()", [])).rows.map((r) => r.column_name);
    expect(columns).toContain("milestone_at");
    expect(columns).not.toContain("milestone_position");
    expect((await driver.query("SELECT to_regclass('idx_todos_milestone') AS idx", [])).rows[0].idx).toBeNull();
    expect((await driver.query("SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'todos_milestone_at_follows'", [])).rows[0].n).toBe(0);
    expect(await at("t1")).toEqual(marked);
  });

  it("is what the store reads and writes as the mark", async () => {
    const store = openStore(TEST_DB);
    const p = await store.createProduct(`Marks ${Math.random()}`);
    const t = await store.createTodo(p.id, "Milestone: the line works", BY_HUMAN);
    expect((await store.getTodo(t.id))!.milestoneAt).toBeNull();
    await store.setMilestone(BY_PLATFORM, t.id, true);
    const marked = (await store.getTodo(t.id))!.milestoneAt;
    expect(marked).not.toBeNull();
    // Marking again keeps when it was marked.
    await store.setMilestone(BY_PLATFORM, t.id, true);
    expect((await store.getTodo(t.id))!.milestoneAt).toBe(marked);
    expect(await store.listMilestoneIds(p.id)).toEqual([t.id]);
    await store.setMilestone(BY_PLATFORM, t.id, false);
    expect((await store.getTodo(t.id))!.milestoneAt).toBeNull();
    expect(await store.listMilestoneIds(p.id)).toEqual([]);
  });
});

describe("todos.kind narrows to the five, and the pin's columns go (AFK-3456)", () => {
  const STEP = 20261030142006;
  it("maps what a release before wrote in its roll, then refuses the old words", async () => {
    const driver = await pgliteDriver();
    await runPgMigrations(driver, PG_MIGRATIONS.filter((m) => m.version < STEP));
    await driver.exec(`
      INSERT INTO products (id, name, slug) VALUES ('p', 'P', 'p');
      INSERT INTO todos (id, ref, product_id, title, kind, kind_at, kind_reason, kind_pinned) VALUES
        ('b', 'P-1', 'p', 'Bug', 'bug', '2026-10-29', 'it breaks', 0),
        ('o', 'P-2', 'p', 'Ops', 'ops', '2026-10-29', 'a command', 0),
        ('i', 'P-3', 'p', 'Investigation', 'investigation', '2026-10-29', 'a question', 1),
        ('f', 'P-4', 'p', 'Feature', 'feature', '2026-10-29', 'a new page', 0);
    `);
    await runPgMigrations(driver);
    const rows = (await driver.query("SELECT id, kind, kind_reason, kind_at IS NOT NULL AS read FROM todos ORDER BY id", [])).rows;
    expect(rows).toEqual([
      { id: "b", kind: "defect", kind_reason: "it breaks", read: true },
      { id: "f", kind: "feature", kind_reason: "a new page", read: true },
      // No kind, its read's time kept as the backfill's mark.
      { id: "i", kind: null, kind_reason: null, read: true },
      { id: "o", kind: null, kind_reason: null, read: true },
    ]);
    const columns = (
      await driver.query("SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'todos' AND column_name LIKE 'kind_pinned%'", [])
    ).rows;
    expect(columns).toEqual([]);
    for (const old of ["bug", "ops", "investigation"]) {
      await expect(driver.exec(`UPDATE todos SET kind = '${old}' WHERE id = 'f'`)).rejects.toThrow(/check/i);
    }
    for (const kind of ["feature", "defect", "debt", "proof", "research"]) {
      await driver.exec(`UPDATE todos SET kind = '${kind}' WHERE id = 'f'`);
    }
  });
});

describe("auto-mode entries leave as each owner's own record (AFK-1010)", () => {
  it("writes each product's and client's entries into a record document of its own, split past 45,000 characters, then drops the table", async () => {
    const driver = await pgliteDriver();
    const step = PG_MIGRATIONS.find((m) => m.name === "20261112083003_auto-mode-and-call-grants-drop")!.version;
    await runPgMigrations(driver, PG_MIGRATIONS.filter((m) => m.version < step));
    const long = "x".repeat(30_000);
    await driver.exec(`
      INSERT INTO products (id, name, slug) VALUES ('p', 'Ours', 'ours'), ('q', 'Theirs', 'theirs');
      INSERT INTO auto_mode_entries (id, product_id, section, text, created_at) VALUES
        ('p-allow-1', 'p', 'allow', 'Ours may read its logs.', '2026-10-02T00:00:00Z'),
        ('p-env-1', 'p', 'environment', 'Ours'' stg is disposable, 100% demo data.', '2026-10-01T00:00:00Z'),
        ('q-env-1', 'q', 'environment', '${long}', '2026-10-01T00:00:00Z'),
        ('q-env-2', 'q', 'environment', '${long}', '2026-10-02T00:00:00Z'),
        ('q-env-3', 'q', 'environment', '${long}', '2026-10-03T00:00:00Z');
      INSERT INTO auto_mode_entries (id, client_id, section, text, created_at) VALUES ('c-env-1', 'personal', 'environment', 'Personal''s rule.', '2026-10-01T00:00:00Z');
    `);
    await runPgMigrations(driver, PG_MIGRATIONS.filter((m) => m.version <= step));
    const docs = (
      await driver.query(
        "SELECT id, product_id, client_id, record, folder, title, description, content, version FROM documents ORDER BY coalesce(product_id, client_id), title",
        [],
      )
    ).rows as { id: string; product_id: string | null; client_id: string | null; record: number; folder: string; title: string; description: string; content: string; version: number }[];
    expect(docs.map((d) => [d.product_id, d.client_id, d.record, d.folder, d.title, d.version])).toEqual([
      ["p", null, 1, "records", "Retired auto-mode entries", 1],
      [null, "personal", 1, "records", "Retired auto-mode entries", 1],
      ["q", null, 1, "records", "Retired auto-mode entries, part 1 of 2", 1],
      ["q", null, 1, "records", "Retired auto-mode entries, part 2 of 2", 1],
    ]);
    const ours = docs[0];
    expect(docs[1].content).toContain("1. *c-env-1, Environment, 2026-10-01.* Personal's rule.");
    expect(ours.description).toBe("The 2 auto-mode entries Ours held when AFK-1010 dropped the auto_mode_entries table, word for word");
    // Environment before allow, oldest first, each word for word, under the first eight characters of its id.
    expect(ours.content).toContain("1. *p-env-1, Environment, 2026-10-01.* Ours' stg is disposable, 100% demo data.");
    expect(ours.content).toContain("2. *p-allow-, Allow, 2026-10-02.* Ours may read its logs.");
    expect(docs[2].description).toBe("Entries 1 to 2 of the 3 auto-mode entries Theirs held when AFK-1010 dropped the auto_mode_entries table, word for word");
    expect(docs[3].description).toBe("Entries 3 to 3 of the 3 auto-mode entries Theirs held when AFK-1010 dropped the auto_mode_entries table, word for word");
    expect(docs[2].content.split(long).length - 1 + docs[3].content.split(long).length - 1).toBe(3);
    const versions = (await driver.query("SELECT document_id, version, kind, record, folder, sha FROM document_versions ORDER BY document_id", [])).rows as {
      document_id: string;
      version: number;
      kind: string;
      record: number;
      folder: string;
      sha: string;
    }[];
    expect(versions.map((v) => v.document_id).sort()).toEqual(docs.map((d) => d.id).sort());
    expect(versions.every((v) => v.version === 1 && v.kind === "create" && v.record === 1 && v.folder === "records")).toBe(true);
    for (const table of ["auto_mode_entries", "call_grants"]) {
      expect((await driver.query("SELECT to_regclass($1) AS t", [table])).rows[0]).toEqual({ t: null });
    }
    const columns = await driver.query(
      `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = current_schema()
        AND ((table_name = 'deferred_questions' AND column_name = 'call') OR (table_name = 'do_messages' AND column_name = 'users_words'))`,
      [],
    );
    expect(columns.rows).toEqual([]);
  });
});

/**
 * Every table the steps make is named in k8s/afk-pg/history-grants.sql, as
 * readable, scoped, filtered or withheld (AFK-2046). The file's own block
 * stops on a table it doesn't name, at every boot and in
 * `history/grants.test.ts`; this holds the store's own tests to it, so a Do
 * that runs them hears of a new table before the lander does. A table that
 * holds a credential goes under `withheld`.
 */
async function unnamedTables(driver: Driver): Promise<string[]> {
  const named = new Set(namedInHistoryGrants());
  // The block's own read: every relation it would grant on, partitions read through their parent.
  const { rows } = await driver.query(
    `SELECT current_schema() AS schema, c.relname AS name FROM pg_class c
      WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND NOT c.relispartition
      ORDER BY 2`,
    [],
  );
  return (rows as { schema: string; name: string }[])
    .filter((r) => !named.has(r.name))
    .map((r) => `history-grants: table ${r.schema}.${r.name} is not named: add it to readable, scoped, filtered or withheld`);
}

describe("history-grants.sql names every table the steps make (AFK-2046)", () => {
  it("names every table of the migrated schema", async () => {
    const driver = await pgliteDriver(undefined, { pooled: true });
    await runPgMigrations(driver);
    expect(await unnamedTables(driver)).toEqual([]);
  });

  it("refuses a step that adds a table it doesn't name, with the file's own message", async () => {
    const driver = await pgliteDriver(undefined, { pooled: true });
    const step = { version: 99_991_231_235_959, name: "99991231235959_stray", sql: "CREATE TABLE stray_secrets (x text)" };
    await runPgMigrations(driver, [...PG_MIGRATIONS, step]);
    expect(await unnamedTables(driver)).toEqual([
      expect.stringMatching(/^history-grants: table \w+\.stray_secrets is not named: add it to readable, scoped, filtered or withheld$/),
    ]);
  });
});

describe("an artefact's page in Confluence, by the artefact (AFK-14487)", () => {
  const VERSION = 20261218184330;
  const valid = async (driver: Driver) =>
    ((await driver.query("SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = to_regclass('idx_wiki_pages_document')", [])).rows[0] as { valid: boolean } | undefined)?.valid;

  it("finishes after a crash mid-build, rebuilding an index the crash left invalid", async () => {
    const driver = await pgliteDriver(undefined, { pooled: true });
    await runPgMigrations(driver);
    await driver.query("DELETE FROM schema_migrations WHERE version = $1", [VERSION]);
    await driver.query("UPDATE pg_index SET indisvalid = false WHERE indexrelid = to_regclass('idx_wiki_pages_document')", []);
    expect(await valid(driver)).toBe(false);

    await runPgMigrations(driver);
    expect(await valid(driver)).toBe(true);
    expect((await driver.query("SELECT 1 FROM schema_migrations WHERE version = $1", [VERSION])).rows).toHaveLength(1);
  });
});

describe("the artefact check's redraft todos, by its part (AFK-14943)", () => {
  const VERSION = 20261223135434;
  const valid = async (driver: Driver) =>
    ((await driver.query("SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = to_regclass('idx_todos_artefact_check')", [])).rows[0] as { valid: boolean } | undefined)?.valid;

  it("finishes after a crash mid-build, rebuilding an index the crash left invalid", async () => {
    const driver = await pgliteDriver(undefined, { pooled: true });
    await runPgMigrations(driver);
    expect(await valid(driver)).toBe(true);
    await driver.query("DELETE FROM schema_migrations WHERE version = $1", [VERSION]);
    await driver.query("UPDATE pg_index SET indisvalid = false WHERE indexrelid = to_regclass('idx_todos_artefact_check')", []);
    expect(await valid(driver)).toBe(false);

    await runPgMigrations(driver);
    expect(await valid(driver)).toBe(true);
    expect((await driver.query("SELECT 1 FROM schema_migrations WHERE version = $1", [VERSION])).rows).toHaveLength(1);
  });
});
