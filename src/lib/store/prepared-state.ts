import type { Connection } from "./index";

/**
 * A store's prepared state, restored per test rather than built per test
 * (AFK-3332). Opening a store migrates it, which on PGlite is about 1.5 s
 * once the suite's pool of migrated schemas is spent, and a file's own
 * fixtures cost more statements again. So a file builds its state once, in
 * a `beforeAll`, and `preparedState` keeps a copy of every table holding
 * rows, beside the store's own schema. The `restore` it returns empties every
 * table with a DELETE, its foreign-key triggers held off, and copies the
 * kept rows back, with each sequence where it stood: one script, whatever
 * the tests wrote. A TRUNCATE of every table took about 440 ms; this takes
 * 10 to 20 ms.
 *
 * What the store keeps in memory is dropped with it: the restore is a
 * script, which bumps every table's generation, so no cached read or read
 * memo outlives it, and the connection's settled spend windows are
 * forgotten. State held elsewhere, in a module's own cache, is the test
 * file's to reset, as it was before.
 */
export async function preparedState(connection: Connection): Promise<() => Promise<void>> {
  const { db, closedRates } = connection;
  await db.ready;
  const driver = await db.driver;
  const [{ schema }] = (await driver.query("SELECT current_schema() AS schema", [])).rows as { schema: string }[];
  const kept = `${schema}_prepared`;
  const tables = (
    await driver.query(
      `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relkind IN ('r', 'p') AND NOT c.relispartition ORDER BY c.relname`,
      [schema],
    )
  ).rows.map((r) => (r as { name: string }).name);
  const columns = new Map<string, string[]>();
  for (const r of (
    await driver.query(
      `SELECT table_name AS t, column_name AS c FROM information_schema.columns
       WHERE table_schema = $1 AND is_generated = 'NEVER' ORDER BY table_name, ordinal_position`,
      [schema],
    )
  ).rows as { t: string; c: string }[]) {
    columns.set(r.t, [...(columns.get(r.t) ?? []), `"${r.c}"`]);
  }
  const sequences = (
    await driver.query(
      `SELECT sequencename AS name, last_value::text AS value FROM pg_sequences WHERE schemaname = $1`,
      [schema],
    )
  ).rows as { name: string; value: string | null }[];
  await driver.exec(`DROP SCHEMA IF EXISTS ${kept} CASCADE; CREATE SCHEMA ${kept}`);
  const full: string[] = [];
  for (const t of tables) {
    if ((await driver.query(`SELECT 1 FROM "${t}" LIMIT 1`, [])).rows.length === 0) continue;
    await driver.exec(`CREATE TABLE ${kept}."${t}" AS SELECT * FROM "${t}"`);
    full.push(t);
  }
  const script = [
    // Foreign keys are triggers, which `replica` holds off, so no table waits on another.
    "SET session_replication_role = replica;",
    ...tables.map((t) => `DELETE FROM "${t}";`),
    ...full.map((t) => {
      const cols = columns.get(t)!.join(", ");
      return `INSERT INTO "${t}" (${cols}) OVERRIDING SYSTEM VALUE SELECT ${cols} FROM ${kept}."${t}";`;
    }),
    ...sequences.map((s) =>
      s.value === null ? `SELECT setval('"${s.name}"', 1, false);` : `SELECT setval('"${s.name}"', ${s.value}, true);`,
    ),
    "SET session_replication_role = DEFAULT;",
  ].join("\n");
  return async () => {
    await db.exec(script);
    closedRates.forgetAll();
  };
}

/** `preparedState` over the platform's one connection (`bound/connection.ts`), the one a file shares when it calls the platform's own functions. */
export async function preparedBoard(): Promise<() => Promise<void>> {
  await import("./bound/connection");
  return preparedState((globalThis as unknown as { __afkConnection: Connection }).__afkConnection);
}
