import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { heldBoard, SEED_BEGUN_MARK, wipeAndMarkSql, type SeedQuery } from "./hub-seed-keep";
import { pgliteDriver } from "./store/driver";
import type { Driver } from "./store/driver-types";

// hub-seed seeds over a schema only where it is empty or where seed-tier's mark
// says a seed began and never finished (AFK-4880, Verification standard 2.40).
describe("what hub-seed finds in its schema (AFK-4880)", () => {
  let d: Driver;
  let query: SeedQuery;
  beforeAll(async () => {
    d = await pgliteDriver();
    query = async (text, params) => (await d.query(text, params)).rows;
  });
  afterAll(async () => {
    await d.close();
  });
  const board = (schema: string) =>
    d.exec(
      `CREATE TABLE ${schema}.products (id text PRIMARY KEY, name text); CREATE TABLE ${schema}.todos (id text PRIMARY KEY, product_id text, title text);` +
        `CREATE TABLE ${schema}.settings (key text PRIMARY KEY, value text);` +
        `INSERT INTO ${schema}.products VALUES ('p1', 'afk'); INSERT INTO ${schema}.todos VALUES ('t1', 'p1', 'Work');`,
    );

  it("seeds a schema with no todos", async () => {
    await d.exec("CREATE SCHEMA keep_empty");
    expect(await heldBoard(query, "keep_empty")).toBe("empty");
    expect(await heldBoard(query, "keep_missing")).toBe("empty");
  });

  it("keeps a board whose seed finished, mark and all", async () => {
    await d.exec(wipeAndMarkSql("keep_finished"));
    await board("keep_finished");
    await d.exec(`INSERT INTO keep_finished.settings VALUES ('tier_seed', '{"at":"2026-11-06T00:00:00Z"}')`);
    expect(await heldBoard(query, "keep_finished")).toBe("finished");
  });

  it("seeds afresh a board whose seed began and never finished", async () => {
    await d.exec(wipeAndMarkSql("keep_died"));
    expect(await heldBoard(query, "keep_died")).toBe("empty");
    await board("keep_died");
    expect(await heldBoard(query, "keep_died")).toBe("unfinished");
  });

  it("keeps as it stands a restored board with neither mark nor stamp, whatever comment its schema carries", async () => {
    // Postgres's own comment on a fresh database's public schema: never read as the mark.
    await d.exec("CREATE SCHEMA keep_restored; COMMENT ON SCHEMA keep_restored IS 'standard public schema'");
    await board("keep_restored");
    expect(await heldBoard(query, "keep_restored")).toBe("unmarked");
    await d.exec("CREATE SCHEMA keep_plain");
    await board("keep_plain");
    expect(await heldBoard(query, "keep_plain")).toBe("unmarked");
  });

  it("marks the schema in the statement that makes it", async () => {
    await d.exec("CREATE SCHEMA keep_wiped; CREATE TABLE keep_wiped.todos (id text)");
    await d.exec(wipeAndMarkSql("keep_wiped"));
    const [row] = await query(`SELECT obj_description(to_regnamespace('keep_wiped')::oid, 'pg_namespace') AS mark, to_regclass('keep_wiped.todos')::text AS todos`, []);
    expect(row).toEqual({ mark: SEED_BEGUN_MARK, todos: null });
  });

  it("refuses a schema name the seed never makes", async () => {
    await expect(heldBoard(query, "x; drop schema y")).rejects.toThrow(/not a schema name/);
    expect(() => wipeAndMarkSql("Public")).toThrow(/not a schema name/);
  });
});
