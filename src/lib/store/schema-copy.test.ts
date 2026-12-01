import { describe, expect, it } from "vitest";
import { pgliteDriver } from "./driver";
import type { Driver } from "./driver-types";
import { runPgMigrations } from "./migrations";
import { schemaCopyGaps, schemaCopyScript } from "./schema-copy";

/**
 * A copy of a migrated schema is that schema (AFK-3380): `schemaCopyScript`
 * run in an empty schema leaves every relation, column, constraint, index,
 * trigger, function, sequence and seeded row as the migrations left them in the one
 * it was read from, as the catalog says, the schemas' own names aside.
 */
async function shape(d: Driver, schema: string): Promise<Record<string, unknown[]>> {
  const bare = (rows: Record<string, unknown>[]) =>
    rows.map((r) => JSON.parse(JSON.stringify(r).replaceAll(`${schema}.`, "").replaceAll(`"${schema}"`, '"·"')));
  const q = async (text: string) => bare((await d.query(text, [schema])).rows);
  const relations = await q(
    `SELECT c.relname, c.relkind, c.relispartition, pg_get_expr(c.relpartbound, c.oid) AS bound,
            (SELECT p.relname FROM pg_inherits i JOIN pg_class p ON p.oid = i.inhparent WHERE i.inhrelid = c.oid) AS parent
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 ORDER BY c.relname`,
  );
  const columns = await q(
    `SELECT c.relname, a.attname, format_type(a.atttypid, a.atttypmod) AS type, a.attcollation::regcollation::text AS collation,
            a.attnotnull, a.attidentity, a.attgenerated, pg_get_expr(d.adbin, d.adrelid) AS def,
            rank() OVER (PARTITION BY c.oid ORDER BY a.attnum) AS position
       FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE n.nspname = $1 AND a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN ('r', 'p')
      ORDER BY c.relname, a.attname`,
  );
  const constraints = await q(
    `SELECT c.relname, k.conname, k.contype, k.convalidated, k.conislocal, pg_get_constraintdef(k.oid) AS def
       FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = k.connamespace
      WHERE n.nspname = $1 ORDER BY c.relname, k.conname, def`,
  );
  const indexes = await q(
    `SELECT c.relname, pg_get_indexdef(c.oid) AS def, x.indisvalid, x.indisprimary, x.indisunique
       FROM pg_index x JOIN pg_class c ON c.oid = x.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 ORDER BY c.relname`,
  );
  const triggers = await q(
    `SELECT c.relname, g.tgname, pg_get_triggerdef(g.oid) AS def, g.tgenabled, g.tgparentid <> 0 AS inherited
       FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND NOT g.tgisinternal ORDER BY c.relname, g.tgname`,
  );
  const functions = await q(
    `SELECT pg_get_functiondef(p.oid) AS def FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1 ORDER BY 1`,
  );
  const sequences = await q(
    `SELECT c.relname, s.seqtypid::regtype::text AS type, s.seqstart, s.seqincrement, s.seqmax, s.seqmin, s.seqcycle,
            (SELECT a.attname FROM pg_depend d JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
              WHERE d.objid = c.oid AND d.classid = 'pg_class'::regclass AND d.refobjsubid > 0) AS owner
       FROM pg_sequence s JOIN pg_class c ON c.oid = s.seqrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 ORDER BY c.relname`,
  );
  const stood: Record<string, unknown>[] = [];
  for (const s of sequences) {
    const [at] = (await d.query(`SELECT last_value, is_called FROM "${schema}"."${String(s.relname)}"`, [])).rows;
    stood.push({ sequence: s.relname, ...at });
  }
  const rows: Record<string, unknown>[] = [];
  for (const r of relations.filter((r) => r.relkind === "r")) {
    const table = `"${schema}"."${String(r.relname)}"`;
    const [{ data }] = (await d.query(`SELECT json_agg(t ORDER BY t::text)::text AS data FROM ONLY ${table} t`, [])).rows;
    if (data) rows.push({ table: r.relname, data: JSON.parse(String(data)) });
  }
  return { relations, columns, constraints, indexes, triggers, functions, sequences, stood, rows };
}

const pooling = process.env.HARNESS_DB === "pglite:" && Boolean(process.env.AFK_PGLITE_POOL_ALL);

describe.runIf(pooling)("a copy of a migrated schema", () => {
  it("is the schema it was read from", async () => {
    const migrated = await pgliteDriver(undefined, { pooled: true });
    await runPgMigrations(migrated);
    const from = (await migrated.query("SELECT current_schema() AS s", [])).rows[0].s as string;
    expect(await schemaCopyGaps(migrated, from)).toEqual([]);
    const script = await schemaCopyScript(migrated);
    expect(script).not.toContain(`${from}.`);
    const copy = await pgliteDriver();
    await copy.exec(script);
    const to = (await copy.query("SELECT current_schema() AS s", [])).rows[0].s as string;
    const [a, b] = [await shape(migrated, from), await shape(copy, to)];
    for (const part of Object.keys(a)) expect({ [part]: b[part] }).toEqual({ [part]: a[part] });
  });

  it("names what it can't copy", async () => {
    const d = await pgliteDriver();
    await d.exec("CREATE TABLE t (n integer); CREATE VIEW v AS SELECT n FROM t; CREATE DOMAIN positive AS integer CHECK (VALUE > 0)");
    const schema = (await d.query("SELECT current_schema() AS s", [])).rows[0].s as string;
    expect(await schemaCopyGaps(d, schema)).toEqual(["1 views", "1 types"]);
    await expect(schemaCopyScript(d)).rejects.toThrow(/can't make: 1 views, 1 types/);
  });
});
