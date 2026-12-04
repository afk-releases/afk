import postgres from "postgres";
import { describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 30_000 });

/**
 * The schema a store asks for with `search_path=<prefix>*` on a real
 * Postgres (AFK-9231): named afresh in every run, even by a worker whose pid
 * an earlier run used, and dropped once a file's tests end. Runs where
 * `AFK_TEST_STORE=postgres`, against `AFK_TEST_PG_URL`'s database.
 */
const realPostgres = process.env.AFK_TEST_STORE === "postgres";

function at(searchPath: string): string {
  const u = new URL(process.env.AFK_TEST_PG_URL ?? "");
  u.searchParams.set("search_path", searchPath);
  return u.toString().replace("%2A", "*");
}

const schemaOf = (channel: string) => channel.replace(/^afk_write_/, "");

async function exists(admin: postgres.Sql, schema: string): Promise<boolean> {
  const rows = await admin`SELECT 1 FROM pg_namespace WHERE nspname = ${schema}`;
  return rows.length === 1;
}

describe.runIf(realPostgres)("a fresh schema on a real Postgres", () => {
  it("is named afresh by a second copy of the driver under the same pid", async () => {
    const first = await import("./driver");
    const a = await first.postgresDriver(at("suite_*"));
    // A new copy of the module, as a later run's worker that reuses this
    // pid loads it: on a module-level count it named `suite_<pid>_1` again
    // and failed with `already exists`.
    vi.resetModules();
    const second = await import("./driver");
    expect(second).not.toBe(first);
    const b = await second.postgresDriver(at("suite_*"));
    try {
      expect(schemaOf(a.channel)).toMatch(new RegExp(`^suite_${process.pid}_[0-9a-f]{8}_\\d+$`));
      expect(schemaOf(b.channel)).not.toBe(schemaOf(a.channel));
      await a.exec("CREATE TABLE t (x int)");
      await b.exec("CREATE TABLE t (x int)");
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
  });

  it("is waited for by the drop while a store a test never awaited is still making it", async () => {
    const { dropFreshSchemas, postgresDriver } = await import("./driver");
    const admin = postgres(at("public"), { max: 1, onnotice: () => {} });
    try {
      // async-surface.guard.ts opens a store it never reads, and its file
      // ended with that store's CREATE SCHEMA still to come, after the drop.
      const opening = postgresDriver(at("suite_*"));
      const { dropped } = await dropFreshSchemas();
      const d = await opening;
      await d.close();
      const schema = schemaOf(d.channel);
      expect(dropped).toContain(schema);
      expect(await exists(admin, schema)).toBe(false);
    } finally {
      await admin.end();
    }
  });

  it("is dropped with every other this process made, but one a transaction holds, and none it didn't make", async () => {
    const { dropFreshSchemas, postgresDriver } = await import("./driver");
    const admin = postgres(at("public"), { max: 1, onnotice: () => {} });
    const other = `suite_elsewhere_${process.pid}`;
    const held = await postgresDriver(at("suite_*"));
    const free = await postgresDriver(at("suite_*"));
    const holder = postgres(at(schemaOf(held.channel)), { max: 1, onnotice: () => {} });
    let release = () => {};
    try {
      await admin.unsafe(`CREATE SCHEMA ${other}`);
      await held.exec("CREATE TABLE t (x int)");
      await free.exec("CREATE TABLE t (x int)");
      await Promise.all([held.close(), free.close()]);
      const holding = new Promise<void>((r) => (release = r));
      let locked = () => {};
      const isLocked = new Promise<void>((r) => (locked = r));
      const tx = holder.begin(async (sql) => {
        await sql`SELECT * FROM t`;
        locked();
        await holding;
      });
      await isLocked;

      const { dropped, left } = await dropFreshSchemas();
      expect(left).toEqual([schemaOf(held.channel)]);
      expect(dropped).toContain(schemaOf(free.channel));
      expect(await exists(admin, schemaOf(free.channel))).toBe(false);
      expect(await exists(admin, schemaOf(held.channel))).toBe(true);
      expect(await exists(admin, other)).toBe(true);
      // The record is emptied, so a second drop has nothing to send.
      expect(await dropFreshSchemas()).toEqual({ dropped: [], left: [] });

      release();
      await tx;
    } finally {
      release();
      await holder.end();
      await admin.unsafe(`DROP SCHEMA IF EXISTS ${other} CASCADE; DROP SCHEMA IF EXISTS ${schemaOf(held.channel)} CASCADE`);
      await admin.end();
    }
  });
});
