import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pgliteDriver } from "./driver";
import type { Driver } from "./driver-types";
import { LAST_LEGACY_VERSION, LEGACY_MIGRATIONS, PG_MIGRATIONS, STEP_CODE, runPgMigrations } from "./migrations";
import { MIGRATIONS_DIR, readMigrationFiles } from "./migration-files";

// These open PGlite whatever the suite runs on, and a store's DDL there
// takes longer than a test is otherwise given under load.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A directory of migration files, each `[file, sql]`. */
function filesDir(files: [string, string][]): string {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-migration-files-"));
  dirs.push(dir);
  writeFileSync(path.join(dir, "README.md"), "not a step");
  for (const [file, sql] of files) writeFileSync(path.join(dir, file), sql);
  return dir;
}

async function recorded(driver: Driver): Promise<{ version: number; name: string }[]> {
  return (await driver.query("SELECT version, name FROM schema_migrations WHERE version > $1 ORDER BY applied_at, version", [LAST_LEGACY_VERSION])).rows.map(
    (r) => ({ version: Number(r.version), name: String(r.name) }),
  );
}

describe("the store's steps (AFK-2025)", () => {
  it("are each a version of their own", () => {
    const seen = new Map<number, string>();
    const twice = PG_MIGRATIONS.filter((m) => {
      const first = seen.get(m.version);
      seen.set(m.version, m.name);
      return first !== undefined;
    }).map((m) => `${m.version}: "${seen.get(m.version)}" and another`);
    expect(twice, "two steps share a version, and a store that ran one would skip the other for good").toEqual([]);
  });

  it("add no legacy step: a new one is a file in pg-migrations/", () => {
    const appended = LEGACY_MIGRATIONS.filter((m) => m.version > LAST_LEGACY_VERSION).map((m) => `${m.version} (${m.name})`);
    expect(
      appended,
      `the legacy array closed at ${LAST_LEGACY_VERSION}: move each of these into src/lib/store/pg-migrations/<YYYYMMDDHHMMSS>_<slug>.sql, as its README says`,
    ).toEqual([]);
    expect(LEGACY_MIGRATIONS.at(-1)!.version).toBe(LAST_LEGACY_VERSION);
    expect(PG_MIGRATIONS.filter((m) => m.file).every((m) => m.version > LAST_LEGACY_VERSION)).toBe(true);
  });

  it("register seed or outside work only for a file step", () => {
    const files = new Set(PG_MIGRATIONS.filter((m) => m.file).map((m) => m.version));
    expect(Object.keys(STEP_CODE).map(Number).filter((v) => !files.has(v))).toEqual([]);
  });

  it("read the repo's own directory, which exists", () => {
    expect(() => readMigrationFiles(MIGRATIONS_DIR)).not.toThrow();
  });
});

describe("reading migration files (AFK-2025)", () => {
  it("reads only .sql files, in version order, each named by its file", () => {
    const dir = filesDir([
      ["20261025120000_second.sql", "SELECT 2;"],
      ["20261025110000_first.sql", "-- why it is\n-- contracts: 104 the release before reads nothing it drops\nSELECT 1;"],
    ]);
    const steps = readMigrationFiles(dir, { 20261025120000: { seed: async () => {} } });
    expect(steps.map((s) => [s.version, s.name, s.file])).toEqual([
      [20261025110000, "20261025110000_first", "20261025110000_first.sql"],
      [20261025120000, "20261025120000_second", "20261025120000_second.sql"],
    ]);
    expect(steps[0].contracts).toEqual({ oldest: 104, why: "the release before reads nothing it drops" });
    expect(steps[1].contracts).toBeUndefined();
    expect(steps[1].seed).toBeTypeOf("function");
  });

  it("refuses a contracts line it can't read, a file misnamed, and a missing directory", () => {
    expect(() => readMigrationFiles(filesDir([["20261025110000_a.sql", "-- contracts: the old one\nSELECT 1;"]]))).toThrow(
      /contracts line reads/,
    );
    expect(() => readMigrationFiles(filesDir([["138_a.sql", "SELECT 1;"]]))).toThrow(/is named <YYYYMMDDHHMMSS>_<slug>\.sql/);
    expect(() => readMigrationFiles(filesDir([["20261340110000_a.sql", "SELECT 1;"]]))).toThrow(/a UTC second/);
    expect(() => readMigrationFiles(filesDir([["20261025110000_Upper.sql", "SELECT 1;"]]))).toThrow(/lower-case slug/);
    expect(() => readMigrationFiles(path.join(tmpdir(), "afk-no-such-migrations"))).toThrow(/migration files are missing/);
  });
});

describe("running file steps after the legacy ones (AFK-2025)", () => {
  const files = () =>
    readMigrationFiles(
      filesDir([
        ["20261025110000_probe-table.sql", "CREATE TABLE probe (id text PRIMARY KEY);"],
        ["20261025120000_probe-column.sql", "ALTER TABLE probe ADD COLUMN note text;"],
      ]),
    );

  it("applies the legacy steps, then the files in order, on a fresh store", async () => {
    const driver = await pgliteDriver();
    await runPgMigrations(driver, [...LEGACY_MIGRATIONS, ...files()]);
    expect(await recorded(driver)).toEqual([
      { version: 20261025110000, name: "20261025110000_probe-table" },
      { version: 20261025120000, name: "20261025120000_probe-column" },
    ]);
    await driver.exec("INSERT INTO probe (id, note) VALUES ('a', 'b')");
  });

  it("widens an existing store's integer versions, and runs the files it lacks", async () => {
    const driver = await pgliteDriver();
    // As a store made before AFK-2025 has it.
    await driver.exec(`CREATE TABLE schema_migrations (
      version integer PRIMARY KEY, name text NOT NULL,
      applied_at timestamptz(3) NOT NULL DEFAULT statement_timestamp())`);
    await runPgMigrations(driver, LEGACY_MIGRATIONS);
    const type = async () =>
      (
        await driver.query(
          "SELECT data_type FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'schema_migrations' AND column_name = 'version'",
          [],
        )
      ).rows[0].data_type;
    expect(await type()).toBe("bigint");
    await runPgMigrations(driver, [...LEGACY_MIGRATIONS, ...files()]);
    expect((await recorded(driver)).map((r) => r.version)).toEqual([20261025110000, 20261025120000]);
  });

  it("runs a step that landed after a later one, which the store lacks", async () => {
    const driver = await pgliteDriver();
    const [table, column] = files();
    const late = { ...column, version: 20261025115959, name: "20261025115959_landed-late", file: "20261025115959_landed-late.sql", sql: "CREATE TABLE late (id text);" };
    await runPgMigrations(driver, [...LEGACY_MIGRATIONS, table, column]);
    await runPgMigrations(driver, [...LEGACY_MIGRATIONS, table, late, column]);
    expect((await recorded(driver)).map((r) => r.version)).toEqual([20261025110000, 20261025120000, 20261025115959]);
    expect((await driver.query("SELECT to_regclass('late') IS NOT NULL AS made", [])).rows[0].made).toBe(true);
  });

  it("refuses a recorded file version that names another step, rather than skipping it", async () => {
    const driver = await pgliteDriver();
    const [table] = files();
    await runPgMigrations(driver, [...LEGACY_MIGRATIONS, table]);
    const other = { ...table, name: "20261025110000_another-branch", file: "20261025110000_another-branch.sql", sql: "CREATE TABLE other (id text);" };
    await expect(runPgMigrations(driver, [...LEGACY_MIGRATIONS, other])).rejects.toThrow(
      /migration 20261025110000 is recorded as "20261025110000_probe-table", but 20261025110000_another-branch\.sql is another step/,
    );
  });
});
