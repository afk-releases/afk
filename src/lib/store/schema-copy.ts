import type { Driver } from "./driver-types";

/**
 * A script that makes a copy of a migrated schema in whichever schema
 * `search_path` points at (AFK-3380): its functions, sequences, tables and
 * partitions, the rows its migrations seeded, its constraints, indexes and
 * triggers, and where each sequence stood. The suite runs it where its pool of
 * migrated schemas is spent (`driver.ts`), so a store opened past the pool
 * costs one script rather than every migration.
 *
 * Read through `driver`, a store's own, from the catalog of its schema as
 * its migrations left it, by Postgres's own `pg_get_*def` functions, which
 * name what is on `search_path` bare. It covers what afk's migrations
 * make: no views, rules, policies or types of their own, which
 * `schemaCopyGaps` names wherever a migration starts to make one.
 * `schema-copy.test.ts` holds a copy to the migrated schema it came from.
 */
export async function schemaCopyScript(driver: Driver): Promise<string> {
  const schema = (await driver.query("SELECT current_schema() AS s", [])).rows[0].s as string;
  const rows = async <T>(text: string): Promise<T[]> => (await driver.query(text, [schema])).rows as T[];
  const gaps = await schemaCopyGaps(driver, schema);
  if (gaps.length > 0) throw new Error(`schema ${schema} holds what a copy can't make: ${gaps.join(", ")}`);
  const own = new RegExp(`\\b${schema}\\.`, "g");
  // A function's body is checked when it runs, not when it's made, since a
  // trigger function may name a table's row type before the table is there.
  const out: string[] = ["SET LOCAL check_function_bodies = off;"];

  for (const f of await rows<{ def: string }>(
    `SELECT pg_get_functiondef(p.oid) AS def FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = $1 ORDER BY p.proname`,
  )) {
    // The definition names the function by its schema whatever the path.
    out.push(`${f.def.replace(own, "")};`);
  }

  // Sequences of their own, not an identity column's, which its table makes.
  const sequences = await rows<{ name: string; start: string; inc: string; min: string; max: string; cycle: boolean; owner: string | null }>(
    `SELECT c.relname AS name, s.seqstart::text AS start, s.seqincrement::text AS inc, s.seqmin::text AS min,
            s.seqmax::text AS max, s.seqcycle AS cycle,
            (SELECT format('%I.%I', t.relname, a.attname) FROM pg_depend d
               JOIN pg_class t ON t.oid = d.refobjid JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = d.refobjsubid
              WHERE d.objid = c.oid AND d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_class'::regclass AND d.deptype = 'a') AS owner
       FROM pg_sequence s JOIN pg_class c ON c.oid = s.seqrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.classid = 'pg_class'::regclass AND d.deptype = 'i')
      ORDER BY c.relname`,
  );
  for (const s of sequences) {
    out.push(
      `CREATE SEQUENCE ${quoted(s.name)} START ${s.start} INCREMENT ${s.inc} MINVALUE ${s.min} MAXVALUE ${s.max}${s.cycle ? " CYCLE" : ""};`,
    );
  }

  const tables = await rows<{ oid: number; name: string; kind: string; partition: boolean; key: string | null; bound: string | null; parent: string | null }>(
    `SELECT c.oid::int AS oid, c.relname AS name, c.relkind::text AS kind, c.relispartition AS partition,
            CASE WHEN c.relkind = 'p' THEN pg_get_partkeydef(c.oid) END AS key,
            pg_get_expr(c.relpartbound, c.oid) AS bound,
            (SELECT p.relname FROM pg_inherits i JOIN pg_class p ON p.oid = i.inhparent WHERE i.inhrelid = c.oid) AS parent
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relkind IN ('r', 'p')
      ORDER BY c.relispartition, c.relname`,
  );
  const columns = await rows<{
    table: string;
    name: string;
    type: string;
    collation: string | null;
    def: string | null;
    identity: string;
    generated: string;
    sequence: string | null;
  }>(
    `SELECT c.relname AS table, a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
            CASE WHEN a.attcollation <> t.typcollation THEN (SELECT quote_ident(collname) FROM pg_collation WHERE oid = a.attcollation) END AS collation,
            pg_get_expr(d.adbin, d.adrelid) AS def, a.attidentity::text AS identity, a.attgenerated::text AS generated,
            (SELECT s.relname FROM pg_depend d JOIN pg_class s ON s.oid = d.objid
              WHERE d.classid = 'pg_class'::regclass AND d.refobjid = c.oid AND d.refobjsubid = a.attnum
                AND d.deptype = 'i' AND s.relkind = 'S') AS sequence
       FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_type t ON t.oid = a.atttypid
       LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE n.nspname = $1 AND c.relkind IN ('r', 'p') AND NOT c.relispartition AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY c.relname, a.attnum`,
  );
  const byTable = new Map<string, typeof columns>();
  for (const c of columns) byTable.set(c.table, [...(byTable.get(c.table) ?? []), c]);

  // Constraints a table declares itself, not those a partition inherits:
  // each in its table's CREATE, where Postgres makes it with the table, but
  // foreign keys, one ALTER a table once every table is there. A NOT NULL
  // is one too, by name, since a table renamed since keeps the name it had.
  const constraints = await rows<{ table: string; name: string; def: string; type: string }>(
    `SELECT c.relname AS table, k.conname AS name, pg_get_constraintdef(k.oid) AS def, k.contype::text AS type
       FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND k.contype IN ('p', 'u', 'c', 'f', 'x', 'n') AND k.conparentid = 0 AND k.conislocal
      ORDER BY c.relname, k.conname`,
  );
  const declared = new Map<string, string[]>();
  const keys = new Map<string, string[]>();
  for (const k of constraints) {
    const into = k.type === "f" ? keys : declared;
    into.set(k.table, [...(into.get(k.table) ?? []), `CONSTRAINT ${quoted(k.name)} ${k.def}`]);
  }

  for (const t of tables) {
    if (t.partition) {
      out.push(`CREATE TABLE ${quoted(t.name)} PARTITION OF ${quoted(t.parent!)} ${t.bound};`);
      continue;
    }
    const cols = (byTable.get(t.name) ?? []).map((c) => {
      let col = `${quoted(c.name)} ${c.type}`;
      if (c.collation) col += ` COLLATE ${c.collation}`;
      if (c.generated === "s") col += ` GENERATED ALWAYS AS (${c.def}) STORED`;
      else if (c.generated === "v") col += ` GENERATED ALWAYS AS (${c.def}) VIRTUAL`;
      // Named as it was: a table renamed since keeps its sequence's old name.
      else if (c.identity) col += ` GENERATED ${c.identity === "a" ? "ALWAYS" : "BY DEFAULT"} AS IDENTITY (SEQUENCE NAME ${quoted(c.sequence!)})`;
      else if (c.def !== null) col += ` DEFAULT ${c.def}`;
      return col;
    });
    const body = [...cols, ...(declared.get(t.name) ?? [])].join(", ");
    out.push(`CREATE TABLE ${quoted(t.name)} (${body})${t.kind === "p" ? ` PARTITION BY ${t.key}` : ""};`);
  }

  for (const s of sequences) if (s.owner) out.push(`ALTER SEQUENCE ${quoted(s.name)} OWNED BY ${s.owner};`);

  // The rows its migrations seeded, before the foreign keys that check them.
  for (const t of tables) {
    if (t.kind !== "r") continue;
    const writable = (byTable.get(t.name) ?? byTable.get(t.parent!) ?? []).filter((c) => !c.generated);
    const list = writable.map((c) => quoted(c.name)).join(", ");
    const data = (await driver.query(`SELECT json_agg(t)::text AS data FROM ONLY ${quoted(t.name)} t`, [])).rows[0].data as string | null;
    if (!data) continue;
    out.push(
      `INSERT INTO ${quoted(t.name)} (${list}) OVERRIDING SYSTEM VALUE SELECT ${list} FROM json_populate_recordset(NULL::${quoted(t.name)}, ${literal(data)});`,
    );
  }

  for (const [table, list] of keys) out.push(`ALTER TABLE ${quoted(table)} ${list.map((k) => `ADD ${k}`).join(", ")};`);

  // Indexes no constraint made: a partitioned table's `ON ONLY` it, each
  // partition's under its own name, attached as its migration attached it.
  const indexes = await rows<{ name: string; def: string; parent: string | null }>(
    `SELECT c.relname AS name, pg_get_indexdef(c.oid) AS def,
            (SELECT p.relname FROM pg_inherits i JOIN pg_class p ON p.oid = i.inhparent WHERE i.inhrelid = c.oid) AS parent
       FROM pg_index x JOIN pg_class c ON c.oid = x.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = c.oid AND k.contype IN ('p', 'u', 'x'))
      ORDER BY c.relispartition, c.relname`,
  );
  for (const i of indexes) {
    out.push(`${i.def.replace(own, "")};`);
    if (i.parent) out.push(`ALTER INDEX ${quoted(i.parent)} ATTACH PARTITION ${quoted(i.name)};`);
  }

  // Triggers a table declares itself, not the copies a partition takes of
  // its parent's.
  for (const g of await rows<{ def: string }>(
    `SELECT pg_get_triggerdef(g.oid) AS def
       FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND NOT g.tgisinternal AND g.tgparentid = 0
      ORDER BY c.relname, g.tgname`,
  )) {
    out.push(`${g.def.replace(own, "")};`);
  }

  // Where each sequence stood, an identity column's included.
  const all = await rows<{ name: string }>(
    `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relkind = 'S' ORDER BY c.relname`,
  );
  for (const s of all) {
    const at = (await driver.query(`SELECT last_value::text AS v, is_called AS called FROM ${quoted(s.name)}`, [])).rows[0] as {
      v: string;
      called: boolean;
    };
    if (at.called) out.push(`SELECT setval(${literal(quoted(s.name))}, ${at.v}, true);`);
  }
  // An identity column's options other than its type's defaults would be
  // lost, and `schemaCopyGaps` names any.
  return out.join("\n");
}

/**
 * What `schemaCopyScript` would leave out of `schema`: kinds of object afk's
 * migrations don't make yet. Empty for every store the suite pools.
 */
export async function schemaCopyGaps(driver: Driver, schema: string): Promise<string[]> {
  const [r] = (
    await driver.query(
      `SELECT
         (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relkind IN ('v', 'm', 'f', 'c'))::int AS views,
         (SELECT count(*) FROM pg_rewrite r JOIN pg_class c ON c.oid = r.ev_class JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND r.rulename <> '_RETURN')::int AS rules,
         (SELECT count(*) FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1)::int AS policies,
         (SELECT count(*) FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = $1 AND t.typtype IN ('e', 'd', 'r', 'm'))::int AS types,
         (SELECT count(*) FROM pg_statistic_ext e JOIN pg_namespace n ON n.oid = e.stxnamespace WHERE n.nspname = $1)::int AS statistics,
         (SELECT count(*) FROM pg_sequence s JOIN pg_class c ON c.oid = s.seqrelid JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = $1 AND (s.seqstart <> 1 OR s.seqincrement <> 1 OR s.seqcycle)
             AND EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.classid = 'pg_class'::regclass AND d.deptype = 'i'))::int AS identities`,
      [schema],
    )
  ).rows as Record<string, number>[];
  return Object.entries(r)
    .filter(([, n]) => n > 0)
    .map(([kind, n]) => `${n} ${kind}`);
}

const quoted = (name: string) => `"${name.replace(/"/g, '""')}"`;
const literal = (text: string) => `'${text.replace(/'/g, "''")}'`;
