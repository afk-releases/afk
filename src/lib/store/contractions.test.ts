import { beforeAll, describe, expect, it, vi } from "vitest";
import { pgliteDriver } from "./driver";
import { PG_MIGRATIONS, runPgMigrations } from "./migrations";
import type { PgMigration } from "./migration-types";
import { checkValues, refusals, stepContractions, type StepContractions } from "./contractions";
import { ALERT_SOURCE_KINDS } from "./alert-poll";
import { OPS_WAKE_KINDS } from "./ops";
import { CHECK_RUN_KINDS, CHECK_RUN_STATES } from "../domain/releases";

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

describe("a step that contracts the store says so (AFK-2024)", () => {
  let steps: StepContractions[];
  beforeAll(async () => {
    steps = await stepContractions(await pgliteDriver(), [...PG_MIGRATIONS, ...FIXTURES]);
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
