import { beforeAll, describe, expect, it, vi } from "vitest";
import { pgliteDriver } from "./driver";
import { PG_MIGRATIONS, runPgMigrations } from "./migrations";
import type { PgMigration } from "./migration-types";
import { checkEnd, checkValues, refusals, stepContractions, type Catalog, type StepContractions } from "./contractions";
import { ALERT_SOURCE_KINDS } from "./alert-poll";
import { OPS_WAKE_KINDS } from "./ops";
import { CHECK_RUN_KINDS, CHECK_RUN_STATES } from "../domain/check-runs";

// Every step runs in turn on PGlite, which takes a few seconds under load.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

/**
 * A step the release before can't run on says so (AFK-2024). These fixture
 * steps follow the real ones: a CHECK restated as a superset, which passes,
 * then the same CHECK restated without a value, as a second branch landing
 * its own value would, a dropped column, a new column NOT NULL by a CHECK,
 * and one with a unique key whose nulls are not distinct, none marked; then
 * a new column with a unique key and a foreign key, which pass.
 */
const FIXTURES: PgMigration[] = [
  {
    version: 900001,
    name: "fixture: alert_sources.kind takes one more",
    sql: `ALTER TABLE alert_sources DROP CONSTRAINT alert_sources_kind_check;
          ALTER TABLE alert_sources ADD CONSTRAINT alert_sources_kind_check CHECK (kind IN (${[...ALERT_SOURCE_KINDS, "fixture_a"].map((k) => `'${k}'`).join(", ")}));`,
  },
  {
    version: 900002,
    name: "fixture: alert_sources.kind restated by a branch that never saw fixture_a",
    sql: `ALTER TABLE alert_sources DROP CONSTRAINT alert_sources_kind_check;
          ALTER TABLE alert_sources ADD CONSTRAINT alert_sources_kind_check CHECK (kind IN (${[...ALERT_SOURCE_KINDS, "fixture_b"].map((k) => `'${k}'`).join(", ")}));`,
  },
  {
    version: 900003,
    name: "fixture: todos.await_lifted dropped",
    sql: "ALTER TABLE todos DROP COLUMN await_lifted;",
  },
  {
    version: 900004,
    name: "fixture: todos.probe, NOT NULL by a CHECK",
    sql: "ALTER TABLE todos ADD COLUMN probe text; ALTER TABLE todos ADD CONSTRAINT todos_probe_nn CHECK (probe IS NOT NULL) NOT VALID;",
  },
  {
    version: 900005,
    name: "fixture: todos.probe_key, unique with its nulls not distinct",
    sql: "ALTER TABLE todos ADD COLUMN probe_key text; CREATE UNIQUE INDEX idx_todos_probe_key ON todos (probe_key) NULLS NOT DISTINCT;",
  },
  {
    version: 900006,
    name: "fixture: todos.probe_ref, unique and a foreign key, its nulls distinct",
    sql: "ALTER TABLE todos ADD COLUMN probe_ref text REFERENCES products(id); CREATE UNIQUE INDEX idx_todos_probe_ref ON todos (probe_ref);",
  },
];

/**
 * Steps that reach past what they name (AFK-12880): each is read only where
 * its DDL reached, and that read is held to a whole one at the step. A
 * referenced table renamed, under a foreign key and a view; a column's type
 * renamed; a trigger's function renamed; a unique index dropped by name; a
 * table dropped with what depends on it; and a tag the log isn't read for.
 */
const READS: PgMigration[] = [
  {
    version: 900101,
    name: "fixture: a parent, a child referring to it, a view of it, a type, a trigger and a unique index",
    sql: `CREATE TABLE fx_parent (id text PRIMARY KEY);
          CREATE TYPE fx_kind AS ENUM ('a', 'b');
          CREATE TABLE fx_child (parent text REFERENCES fx_parent(id), kind fx_kind, label text);
          CREATE VIEW fx_view AS SELECT id FROM fx_parent;
          CREATE FUNCTION fx_touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
          CREATE TRIGGER fx_touch BEFORE UPDATE ON fx_child FOR EACH ROW EXECUTE FUNCTION fx_touch();
          CREATE UNIQUE INDEX fx_child_label ON fx_child (label);`,
  },
  { version: 900102, name: "fixture: the referenced table renamed", sql: "ALTER TABLE fx_parent RENAME TO fx_parent_renamed;" },
  { version: 900103, name: "fixture: a column's type renamed", sql: "ALTER TYPE fx_kind RENAME TO fx_kind_renamed;" },
  { version: 900104, name: "fixture: a trigger's function renamed", sql: "ALTER FUNCTION fx_touch() RENAME TO fx_touch_renamed;" },
  { version: 900105, name: "fixture: a unique index dropped by its name", sql: "DROP INDEX fx_child_label;" },
  { version: 900106, name: "fixture: the referenced table dropped with what depends on it", sql: "DROP TABLE fx_parent_renamed CASCADE;" },
  { version: 900107, name: "fixture: a tag the log isn't read for", sql: "COMMENT ON TABLE fx_child IS 'a fixture';" },
];

describe("a step that contracts the store says so (AFK-2024)", () => {
  let steps: StepContractions[];
  let fixtures: StepContractions[];
  beforeAll(async () => {
    const fixtureSteps = new Set([...FIXTURES, ...READS].map((f) => f.version));
    const all = await stepContractions(await pgliteDriver(), [...PG_MIGRATIONS, ...FIXTURES, ...READS], (version) => fixtureSteps.has(version));
    steps = all.slice(0, PG_MIGRATIONS.length + FIXTURES.length);
    fixtures = all.slice(PG_MIGRATIONS.length);
  });

  it("reads each fixture step only where its DDL reached, as a whole read finds it, and a tag it isn't read for whole (AFK-12880)", () => {
    expect(fixtures.map((s) => [s.version, s.read, s.matchesWhole])).toEqual([
      ...FIXTURES.map((f) => [f.version, "partial", true]),
      [900101, "partial", true],
      [900102, "partial", true],
      [900103, "partial", true],
      [900104, "partial", true],
      [900105, "partial", true],
      [900106, "partial", true],
      [900107, "whole", true],
    ]);
    const [, renamed, retyped, refunctioned, unindexed, dropped] = fixtures.slice(FIXTURES.length);
    // The child's foreign key, on a table the step never named, now refers to the new name.
    expect(renamed.found).toEqual(["fx_parent is dropped or renamed", "foreign key fx_child(parent) → fx_parent_renamed is new on an existing table", "view fx_view is redefined"]);
    expect(retyped.found).toEqual(["fx_child.kind changes type, fx_kind to fx_kind_renamed"]);
    expect(refunctioned.found).toEqual(["function fx_touch() is dropped", "trigger fx_child.fx_touch is redefined"]);
    expect(unindexed.found).toEqual(["unique key fx_child(label) goes"]);
    expect([...dropped.found].sort()).toEqual(["fx_parent_renamed is dropped or renamed", "fx_view is dropped or renamed"]);
  });

  it("throws where what its reads built differs from a whole read after the last step", () => {
    const check = (table: string, name: string) => ({ table, name, columns: ["kind"], def: `CHECK ((kind <> ''::text))` });
    const whole: Catalog = {
      relations: { a: "r", b: "r" },
      columns: { "a.kind": { type: "text", notNull: true, hasDefault: false }, "b.kind": { type: "text", notNull: false, hasDefault: true } },
      checks: [check("a", "a_kind"), check("b", "b_kind")],
      keys: [],
      foreignKeys: [],
      functions: {},
      triggers: {},
      views: {},
    };
    // Built in another order, it says the same.
    expect(() => checkEnd({ ...whole, columns: { "b.kind": whole.columns["b.kind"], "a.kind": whole.columns["a.kind"] }, checks: [...whole.checks].reverse() }, whole)).not.toThrow();
    const { "b.kind": _, ...missed } = whole.columns;
    expect(() => checkEnd({ ...whole, columns: missed }, whole)).toThrow(/differs from a whole read/);
  });

  it("finds every real step's contraction marked, and each mark naming a step at or before it", () => {
    expect(refusals(steps.slice(0, PG_MIGRATIONS.length), PG_MIGRATIONS)).toEqual([]);
  });

  it("passes a CHECK restated as a superset, and refuses one that drops a value or a dropped column, unmarked", () => {
    const [widened, narrowed, dropped, notNull, nullsNotDistinct, keyed] = steps.slice(PG_MIGRATIONS.length);
    expect(widened.found).toEqual([]);
    expect(narrowed.found).toEqual([expect.stringMatching(/^CHECK alert_sources_kind_check on alert_sources narrows/)]);
    expect(dropped.found).toEqual(["todos.await_lifted is dropped or renamed"]);
    expect(notNull.found).toEqual(["CHECK todos_probe_nn on todos is new on an existing table"]);
    expect(nullsNotDistinct.found).toEqual(["unique key todos(probe_key) NULLS NOT DISTINCT is new on an existing table"]);
    expect(keyed.found).toEqual([]);
    const all = [...PG_MIGRATIONS, ...FIXTURES];
    expect(refusals(steps, all)).toEqual([
      expect.stringMatching(/^step 900002 .* contracts with no mark/),
      expect.stringMatching(/^step 900003 .* contracts with no mark/),
      expect.stringMatching(/^step 900004 .* contracts with no mark/),
      expect.stringMatching(/^step 900005 .* contracts with no mark/),
    ]);
  });

  it("lets a marked step through, and refuses a mark naming a step after it", () => {
    const all = [
      ...PG_MIGRATIONS,
      FIXTURES[0],
      { ...FIXTURES[1], contracts: { oldest: 900002, why: "fixture" } },
      { ...FIXTURES[2], contracts: { oldest: 900004, why: "fixture" } },
      { ...FIXTURES[3], contracts: { oldest: 1, why: "fixture" } },
      { ...FIXTURES[4], contracts: { oldest: 1, why: "fixture" } },
      FIXTURES[5],
    ];
    expect(refusals(steps, all)).toEqual(["step 900003's mark names 900004, which is no step at or before it"]);
  });
});

describe("a CHECK's list of values", () => {
  it("reads the values, and its shape without them", () => {
    expect(checkValues("CHECK (((rest_for IS NULL) OR (rest_for = ANY (ARRAY['proving'::text, 'it''s'::text]))))")).toEqual({
      shape: "CHECK (((rest_for IS NULL) OR (rest_for = ANY (ARRAY[…]))))",
      values: ["proving", "it's"],
    });
    expect(checkValues("CHECK ((num_nonnulls(a, b) = 1))")).toBeNull();
  });
});

describe("each TypeScript list a store CHECK holds is the CHECK's own (AFK-2024)", () => {
  it("matches alert_sources, ops_wakes and check_runs' states and kinds, as migrated", async () => {
    const driver = await pgliteDriver();
    await runPgMigrations(driver);
    const values = async (name: string) => {
      const { rows } = await driver.query(
        "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = $1 AND connamespace = current_schema()::regnamespace",
        [name],
      );
      return [...checkValues((rows[0] as { def: string }).def)!.values].sort();
    };
    expect(await values("alert_sources_kind_check")).toEqual([...ALERT_SOURCE_KINDS].sort());
    expect(await values("ops_wakes_kind_check")).toEqual([...OPS_WAKE_KINDS].sort());
    expect(await values("check_runs_state_check")).toEqual([...CHECK_RUN_STATES].sort());
    expect(await values("check_runs_kind_check")).toEqual([...CHECK_RUN_KINDS].sort());
  });
});
