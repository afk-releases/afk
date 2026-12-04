import type { Driver } from "./driver-types";
import { runPgMigrations } from "./migrations";
import type { PgMigration } from "./migration-types";

/**
 * What each migration step takes away from the release before it (AFK-2024).
 *
 * In a rolling update the new release's standby migrates the store while the
 * old leader still serves it, and a failed health check rolls the M5 back to
 * the release before, on the migrated store (*The Postgres store*). So a step
 * may only expand, unless it says which releases still run on it: its
 * `contracts` mark. This runs the steps one at a time and reads the catalog
 * after each, and fails closed: what passes unmarked is listed, and any other
 * change to something that existed before the step is a contraction.
 *
 * Passes: a new table, view, function or non-unique index; on an existing
 * table, a new nullable column or one with a default (an identity counts,
 * since an insert that leaves it out is given the next value); a dropped NOT NULL; a
 * dropped CHECK, or one restated as a superset of its values; a dropped
 * foreign key; a dropped non-unique index. A unique key or foreign key new on
 * columns the step itself added, with no default, passes too: the release
 * before never writes them, so leaves them null, which neither refuses,
 * unless the key's nulls are not distinct. A new CHECK on an existing table
 * never passes, since one can refuse a null (`CHECK (c IS NOT NULL) NOT
 * VALID` is how NOT NULL is added to a large table).
 *
 * Data a step writes (a backfill, a DELETE) is invisible here, and stays the
 * Verify's (Verification standard, rule 2.3).
 */

interface Column {
  type: string;
  notNull: boolean;
  hasDefault: boolean;
}

interface Check {
  table: string;
  name: string;
  columns: string[];
  def: string;
}

interface Key {
  table: string;
  columns: string[];
  predicate: string | null;
  /** NULLS NOT DISTINCT: a second null is refused. */
  nullsNotDistinct: boolean;
}

interface ForeignKey {
  table: string;
  columns: string[];
  refers: string;
  actions: string;
}

export interface Catalog {
  /** Table or view name → its kind, `r`, `p`, `v` or `m`. */
  relations: Record<string, string>;
  /** `table.column` → its shape. */
  columns: Record<string, Column>;
  checks: Check[];
  /** Unique indexes, which every primary key and unique constraint is, and which ON CONFLICT matches. */
  keys: Key[];
  foreignKeys: ForeignKey[];
  /** A function's signature → its definition. */
  functions: Record<string, string>;
  /** `table.trigger` → its definition. */
  triggers: Record<string, string>;
  /** A view's name → its definition. */
  views: Record<string, string>;
}

/** The catalog of the store's own schema, in one statement. Partitions are left out: `afk_event_partitions` adds a month's whenever it likes. */
export async function readCatalog(driver: Driver): Promise<Catalog> {
  return (await readShape(driver)).catalog;
}

/** A catalog with what a step's partial read needs beside it: each relation's name by its oid, and each index's table by the index's name. */
interface Shape {
  catalog: Catalog;
  names: Map<number, string>;
  indexes: Map<string, string>;
}

/**
 * The catalog of every relation, or of `only` (by oid) and the functions
 * where `functions` asks; a partial read runs on a driver whose planner
 * looks each relation up by the catalogs' indexes (`indexed`).
 */
async function readShape(driver: Driver, only?: number[], functions = true): Promise<Shape> {
  if (only && !only.every((oid) => Number.isInteger(oid))) throw new Error("an oid is a whole number");
  const within = only ? `AND c.oid IN (${only.length ? only.join(", ") : "0"})` : "";
  const row = (
    await driver.query(
      `WITH rel AS (
         SELECT c.oid, c.relname, c.relkind FROM pg_class c
          WHERE c.relnamespace = current_schema()::regnamespace
            AND c.relkind IN ('r','p','v','m') AND NOT c.relispartition ${within}
       )
       SELECT
         (SELECT coalesce(json_object_agg(oid, relname), '{}') FROM rel) AS names,
         (SELECT coalesce(json_object_agg(ic.relname, r.relname), '{}')
            FROM rel r JOIN pg_index i ON i.indrelid = r.oid JOIN pg_class ic ON ic.oid = i.indexrelid) AS indexes,
         (SELECT coalesce(json_object_agg(relname, relkind), '{}') FROM rel) AS relations,
         (SELECT coalesce(json_object_agg(r.relname || '.' || a.attname, json_build_object(
             'type', format_type(a.atttypid, a.atttypmod), 'notNull', a.attnotnull, 'hasDefault', a.atthasdef OR a.attidentity <> '')), '{}')
            FROM rel r JOIN pg_attribute a ON a.attrelid = r.oid
           WHERE a.attnum > 0 AND NOT a.attisdropped) AS columns,
         (SELECT coalesce(json_agg(json_build_object(
             'table', r.relname, 'name', k.conname, 'def', pg_get_constraintdef(k.oid),
             'columns', (SELECT coalesce(json_agg(a.attname ORDER BY a.attname), '[]') FROM pg_attribute a
                          WHERE a.attrelid = r.oid AND a.attnum = ANY (k.conkey)))), '[]')
            FROM rel r JOIN pg_constraint k ON k.conrelid = r.oid WHERE k.contype = 'c') AS checks,
         (SELECT coalesce(json_agg(json_build_object(
             'table', r.relname,
             'columns', (SELECT coalesce(json_agg(coalesce(a.attname, '(expr)') ORDER BY o.n), '[]')
                           FROM unnest(i.indkey::int2[]) WITH ORDINALITY o(attnum, n)
                           LEFT JOIN pg_attribute a ON a.attrelid = r.oid AND a.attnum = o.attnum),
             'predicate', nullif(concat_ws(' ', pg_get_expr(i.indexprs, i.indrelid), pg_get_expr(i.indpred, i.indrelid)), ''),
             'nullsNotDistinct', i.indnullsnotdistinct)), '[]')
            FROM rel r JOIN pg_index i ON i.indrelid = r.oid WHERE i.indisunique) AS keys,
         (SELECT coalesce(json_agg(json_build_object(
             'table', r.relname,
             'columns', (SELECT coalesce(json_agg(a.attname ORDER BY a.attname), '[]') FROM pg_attribute a
                          WHERE a.attrelid = r.oid AND a.attnum = ANY (k.conkey)),
             'refers', k.confrelid::regclass::text,
             'actions', k.confupdtype::text || k.confdeltype::text || k.confmatchtype::text)), '[]')
            FROM rel r JOIN pg_constraint k ON k.conrelid = r.oid WHERE k.contype = 'f') AS "foreignKeys",
         (SELECT coalesce(json_object_agg(p.oid::regprocedure::text, pg_get_functiondef(p.oid)), '{}')
            FROM pg_proc p WHERE ${functions} AND p.pronamespace = current_schema()::regnamespace AND p.prokind = 'f') AS functions,
         (SELECT coalesce(json_object_agg(r.relname || '.' || t.tgname, pg_get_triggerdef(t.oid)), '{}')
            FROM rel r JOIN pg_trigger t ON t.tgrelid = r.oid WHERE NOT t.tgisinternal) AS triggers,
         (SELECT coalesce(json_object_agg(relname, pg_get_viewdef(oid)), '{}') FROM rel WHERE relkind IN ('v','m')) AS views`,
      [],
    )
  ).rows[0] as Record<string, unknown>;
  const json = (v: unknown) => (typeof v === "string" ? JSON.parse(v) : v);
  const catalog = {
    relations: json(row.relations),
    columns: json(row.columns),
    checks: json(row.checks),
    keys: json(row.keys),
    foreignKeys: json(row.foreignKeys),
    functions: json(row.functions),
    triggers: json(row.triggers),
    views: json(row.views),
  } as Catalog;
  return {
    catalog,
    names: new Map(Object.entries(json(row.names) as Record<string, string>).map(([oid, name]) => [Number(oid), name])),
    indexes: new Map(Object.entries(json(row.indexes) as Record<string, string>)),
  };
}

/** A catalog with its lists in one order, whichever rows were read and however Postgres scanned them, to compare. */
function inOrder(c: Catalog): Catalog {
  const sorted = <T>(list: T[]) => list.map((x) => [JSON.stringify(x), x] as const).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, x]) => x);
  return { ...c, checks: sorted(c.checks), keys: sorted(c.keys), foreignKeys: sorted(c.foreignKeys) };
}

/** A CHECK's quoted values, and its shape with them taken out, where it reads as a list of values; null where it doesn't. */
export function checkValues(def: string): { shape: string; values: string[] } | null {
  const values: string[] = [];
  const shape = def.replace(/ARRAY\[([^\]]*)\]/g, (_, list: string) => {
    for (const item of list.split(",")) {
      const m = /^\s*'((?:[^']|'')*)'::[a-z ]+\s*$/.exec(item);
      if (!m) throw new Error("not a list of values");
      values.push(m[1].replace(/''/g, "'"));
    }
    return "ARRAY[…]";
  });
  return values.length ? { shape, values } : null;
}

function widens(before: string, after: string): boolean {
  try {
    const b = checkValues(before);
    const a = checkValues(after);
    if (!b || !a || b.shape !== a.shape) return false;
    return b.values.every((v) => a.values.includes(v));
  } catch {
    return false;
  }
}

const keyOf = (k: Key) =>
  `${k.table}(${k.columns.join(",")})${k.predicate ? ` ${k.predicate}` : ""}${k.nullsNotDistinct ? " NULLS NOT DISTINCT" : ""}`;
const fkOf = (k: ForeignKey) => `${k.table}(${k.columns.join(",")}) → ${k.refers}`;

/** The keys and CHECKs `contractions` looks up, by what it matches them on, so no list is scanned for each entry of another. */
function lookups(before: Catalog, after: Catalog) {
  const checksByName = new Map<string, Check>();
  for (const b of before.checks) if (!checksByName.has(`${b.table}\0${b.name}`)) checksByName.set(`${b.table}\0${b.name}`, b);
  return {
    beforeKeys: new Set(before.keys.filter((k) => k.table in before.relations).map(keyOf)),
    afterKeys: new Set(after.keys.map(keyOf)),
    checkDefs: new Set(before.checks.map((b) => `${b.table}\0${b.def}`)),
    checksByName,
  };
}

/** What the step from `before` to `after` takes away from the release before it, one line each; empty where it only expands. */
export function contractions(before: Catalog, after: Catalog): string[] {
  const found: string[] = [];
  const existed = (table: string) => table in before.relations;

  for (const [rel, kind] of Object.entries(before.relations)) {
    if (!(rel in after.relations)) found.push(`${rel} is dropped or renamed`);
    else if (after.relations[rel] !== kind) found.push(`${rel} changes kind`);
  }

  for (const [name, col] of Object.entries(before.columns)) {
    const now = after.columns[name];
    if (!now) {
      if (existed(name.split(".")[0]) && name.split(".")[0] in after.relations) found.push(`${name} is dropped or renamed`);
      continue;
    }
    if (now.type !== col.type) found.push(`${name} changes type, ${col.type} to ${now.type}`);
    if (now.notNull && !col.notNull) found.push(`${name} becomes NOT NULL`);
    if (now.notNull && col.hasDefault && !now.hasDefault) found.push(`${name} loses its default, and is NOT NULL`);
  }
  for (const [name, col] of Object.entries(after.columns)) {
    const table = name.split(".")[0];
    if (!existed(table) || name in before.columns) continue;
    if (col.notNull && !col.hasDefault) found.push(`${name} is new, NOT NULL with no default`);
  }

  // Columns the step itself added, with no default: the release before
  // never writes them, so leaves them null, which a unique key whose nulls
  // are distinct, or a foreign key, never refuses.
  const fresh = (table: string, columns: string[]) =>
    columns.every((c) => {
      const col = after.columns[`${table}.${c}`];
      return col && !(`${table}.${c}` in before.columns) && !col.hasDefault;
    });

  const { beforeKeys, afterKeys, checkDefs, checksByName } = lookups(before, after);
  for (const k of before.keys) {
    if (existed(k.table) && after.relations[k.table] && !afterKeys.has(keyOf(k))) {
      found.push(`unique key ${keyOf(k)} goes`);
    }
  }
  for (const k of after.keys) {
    if (existed(k.table) && !beforeKeys.has(keyOf(k)) && (k.nullsNotDistinct || !fresh(k.table, k.columns))) {
      found.push(`unique key ${keyOf(k)} is new on an existing table`);
    }
  }

  const beforeFks = new Map(before.foreignKeys.map((k) => [fkOf(k), k.actions]));
  for (const k of after.foreignKeys) {
    if (!existed(k.table)) continue;
    const was = beforeFks.get(fkOf(k));
    if (was === undefined) {
      if (!fresh(k.table, k.columns)) found.push(`foreign key ${fkOf(k)} is new on an existing table`);
    } else if (was !== k.actions) found.push(`foreign key ${fkOf(k)} changes its actions`);
  }

  for (const c of after.checks) {
    if (!existed(c.table)) continue;
    if (checkDefs.has(`${c.table}\0${c.def}`)) continue;
    const same = checksByName.get(`${c.table}\0${c.name}`);
    if (same) {
      if (!widens(same.def, c.def)) found.push(`CHECK ${c.name} on ${c.table} narrows or changes: ${same.def} → ${c.def}`);
    } else {
      found.push(`CHECK ${c.name} on ${c.table} is new on an existing table`);
    }
  }

  for (const [sig, def] of Object.entries(before.functions)) {
    if (!(sig in after.functions)) found.push(`function ${sig} is dropped`);
    else if (after.functions[sig] !== def) found.push(`function ${sig} is redefined`);
  }
  for (const [name, def] of Object.entries(before.triggers)) {
    if (!(name in after.triggers)) {
      if (after.relations[name.split(".")[0]]) found.push(`trigger ${name} is dropped`);
    } else if (after.triggers[name] !== def) found.push(`trigger ${name} is redefined`);
  }
  for (const name of Object.keys(after.triggers)) {
    if (!(name in before.triggers) && existed(name.split(".")[0])) found.push(`trigger ${name} is new on an existing table`);
  }
  for (const [name, def] of Object.entries(before.views)) {
    if (name in after.views && after.views[name] !== def) found.push(`view ${name} is redefined`);
  }
  return found;
}

export interface StepContractions {
  version: number;
  name: string;
  found: string[];
  /** Whether the catalog after the step was read whole, or only where the step's DDL reached. */
  read: "whole" | "partial";
  /** Where `wholeAt` asked: whether the catalog as read equals a whole read at the step. */
  matchesWhole?: boolean;
}

/**
 * The schema of the event triggers that log what each step's DDL names
 * (AFK-12880), with their functions, apart from the store's own schema so
 * the catalog never reads them.
 */
const WATCH = "contractions_watch";

/** The command tags a step's log is read for. Any other, as a new kind of DDL brings, reads the catalog whole. */
const HANDLED_TAGS = new Set([
  "ALTER FUNCTION", "ALTER INDEX", "ALTER OPERATOR", "ALTER OPERATOR FAMILY", "ALTER SEQUENCE", "ALTER TABLE", "ALTER TRIGGER", "ALTER TYPE", "ALTER VIEW",
  "CREATE EXTENSION", "CREATE FUNCTION", "CREATE INDEX", "CREATE OPERATOR", "CREATE OPERATOR CLASS", "CREATE OPERATOR FAMILY", "CREATE SEQUENCE",
  "CREATE TABLE", "CREATE TABLE AS", "CREATE TRIGGER", "CREATE TYPE", "CREATE VIEW",
  "DROP FUNCTION", "DROP INDEX", "DROP SEQUENCE", "DROP TABLE", "DROP TRIGGER", "DROP TYPE", "DROP VIEW",
]);

/** A dropped object's kind, as `pg_event_trigger_dropped_objects` names it, by where its relation's name sits in its address. */
const DROPPED_ON_TABLE = new Set(["table column", "table constraint", "trigger", "default value", "rule"]);
const DROPPED_RELATION = new Set(["table", "view", "materialized view"]);
/** Dropped kinds the catalog holds nothing of but functions: what depended on them was dropped and logged with them. */
const DROPPED_UNREAD = new Set(["sequence", "type", "toast table", "function"]);

async function watch(driver: Driver): Promise<void> {
  await driver.exec(`
    CREATE SCHEMA ${WATCH};
    CREATE TABLE ${WATCH}.log (n bigserial, tag text, classid oid, objid oid, dropped boolean, kind text, address text[]);
    CREATE FUNCTION ${WATCH}.ended() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN
      INSERT INTO ${WATCH}.log (tag, classid, objid, dropped, kind) SELECT command_tag, classid, objid, false, object_type FROM pg_event_trigger_ddl_commands();
    END $$;
    CREATE FUNCTION ${WATCH}.dropped() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN
      INSERT INTO ${WATCH}.log (tag, classid, objid, dropped, kind, address) SELECT tg_tag, classid, objid, true, object_type, address_names FROM pg_event_trigger_dropped_objects();
    END $$;
    CREATE EVENT TRIGGER ${WATCH}_ended ON ddl_command_end EXECUTE FUNCTION ${WATCH}.ended();
    CREATE EVENT TRIGGER ${WATCH}_dropped ON sql_drop EXECUTE FUNCTION ${WATCH}.dropped();`);
}

async function unwatch(driver: Driver): Promise<void> {
  await driver.exec(`DROP EVENT TRIGGER IF EXISTS ${WATCH}_ended; DROP EVENT TRIGGER IF EXISTS ${WATCH}_dropped; DROP SCHEMA IF EXISTS ${WATCH} CASCADE;`);
}

interface Logged {
  tag: string;
  classid: number;
  objid: number;
  dropped: boolean;
  kind: string;
  address: string[] | null;
}

/** What a step's DDL reached: the relations to read again, by oid, the names of those it dropped, and whether a function may have changed. */
interface Reach {
  oids: number[];
  gone: Set<string>;
  functions: boolean;
}

/**
 * What a step's DDL reached, from the step's log, read on `tx`, a
 * transaction whose planner looks up by index (`indexed`). Null where the
 * catalog is read whole: a log that is empty (a step of data alone, or a
 * trigger that never fired), holds a tag outside `HANDLED_TAGS`, or drops
 * an object it can't place.
 */
async function reached(tx: Driver, before: Shape): Promise<Reach | null> {
  const { logged, schema } = await takeLog(tx);
  if (!logged.length || logged.some((l) => !HANDLED_TAGS.has(l.tag))) return null;
  const drops = placeDrops(logged.filter((l) => l.dropped && l.address?.[0] === schema), before);
  if (!drops) return null;
  const named = logged.filter((l) => !l.dropped).map((l) => ({ classid: l.classid, objid: l.objid }));
  const found = await dependents(tx, named, drops.tables);
  return { oids: found.oids, gone: drops.gone, functions: drops.functions || found.functions };
}

/** The step's log, in the order it was written, emptied for the next step, and the store's schema. */
async function takeLog(tx: Driver): Promise<{ logged: Logged[]; schema: string }> {
  const { rows } = await tx.query(
    `DELETE FROM ${WATCH}.log RETURNING n::int AS n, tag, classid::int AS classid, objid::int AS objid, dropped, kind, to_json(address)::text AS address, current_schema() AS schema`,
    [],
  );
  const logged = (rows as Record<string, unknown>[])
    .sort((x, y) => Number(x.n) - Number(y.n))
    .map((r) => ({ ...r, address: r.address ? JSON.parse(String(r.address)) : null }) as Logged);
  return { logged, schema: String((rows[0] as { schema?: string } | undefined)?.schema ?? "") };
}

/** Where the objects a step dropped in the store's schema leave the catalog, or null where one can't be placed. */
function placeDrops(drops: Logged[], before: Shape): { gone: Set<string>; tables: Set<string>; functions: boolean } | null {
  const gone = new Set<string>();
  const tables = new Set<string>();
  for (const l of drops) {
    const place = placeDrop(l.kind, l.address![1], before);
    if (!place) return null;
    if (place.gone) gone.add(place.gone);
    if (place.table) tables.add(place.table);
  }
  return { gone, tables, functions: drops.some((l) => l.kind === "function" || l.kind === "type") };
}

/** One dropped object's place: a relation gone, a table to read again, nothing the catalog holds, or null where it can't be placed. */
function placeDrop(kind: string, name: string, before: Shape): { gone?: string; table?: string } | null {
  if (DROPPED_UNREAD.has(kind)) return {};
  if (DROPPED_RELATION.has(kind)) return { gone: name };
  if (DROPPED_ON_TABLE.has(kind)) return { table: name };
  const table = kind === "index" ? before.indexes.get(name) : undefined;
  return table === undefined ? null : { table };
}

/**
 * The relations what a step named belongs to, with everything that
 * depends on it, followed through pg_depend to the relation each belongs
 * to: a renamed table's views and the foreign keys referring to it, a
 * renamed type's columns, a trigger's function; and the tables `tables`
 * names. A function among them, as one taking a renamed table's row type
 * is, reads the functions again.
 */
async function dependents(tx: Driver, named: { classid: number; objid: number }[], tables: Set<string>): Promise<{ oids: number[]; functions: boolean }> {
  const found = (
    await tx.query(
      `WITH RECURSIVE dep(classid, objid) AS (
         SELECT x.classid, x.objid FROM json_to_recordset($1::json) AS x(classid oid, objid oid)
         UNION
         SELECT d.classid, d.objid FROM pg_depend d JOIN dep ON d.refclassid = dep.classid AND d.refobjid = dep.objid
       ),
       owner(oid) AS (
         SELECT CASE dep.classid
           WHEN 'pg_class'::regclass THEN coalesce((SELECT i.indrelid FROM pg_index i WHERE i.indexrelid = dep.objid), dep.objid)
           WHEN 'pg_constraint'::regclass THEN (SELECT k.conrelid FROM pg_constraint k WHERE k.oid = dep.objid)
           WHEN 'pg_trigger'::regclass THEN (SELECT t.tgrelid FROM pg_trigger t WHERE t.oid = dep.objid)
           WHEN 'pg_rewrite'::regclass THEN (SELECT w.ev_class FROM pg_rewrite w WHERE w.oid = dep.objid)
           WHEN 'pg_attrdef'::regclass THEN (SELECT a.adrelid FROM pg_attrdef a WHERE a.oid = dep.objid)
         END FROM dep
         UNION
         SELECT c.oid FROM pg_class c WHERE c.relnamespace = current_schema()::regnamespace AND c.relname IN (SELECT json_array_elements_text($2::json))
       )
       SELECT
         (SELECT coalesce(json_agg(c.oid::int), '[]') FROM pg_class c
           WHERE c.oid IN (SELECT oid FROM owner)
             AND c.relnamespace = current_schema()::regnamespace AND c.relkind IN ('r','p','v','m') AND NOT c.relispartition) AS oids,
         EXISTS (SELECT 1 FROM dep WHERE dep.classid = 'pg_proc'::regclass) AS functions`,
      [JSON.stringify(named), JSON.stringify([...tables])],
    )
  ).rows[0] as { oids: unknown; functions: boolean };
  return { oids: typeof found.oids === "string" ? JSON.parse(found.oids) : (found.oids as number[]), functions: found.functions };
}

/**
 * Run `fn` in a transaction whose planner looks a few rows up by the
 * catalogs' indexes: its merge join scans the whole of pg_depend or
 * pg_attribute for each, at several times the cost.
 */
function indexed<T>(driver: Driver, fn: (tx: Driver) => Promise<T>): Promise<T> {
  return driver.begin(async (tx) => {
    await tx.exec("SET LOCAL enable_mergejoin = off; SET LOCAL enable_hashjoin = off");
    return fn(tx);
  });
}

/** The shape after a step from the shape before it and a read of what the step reached. */
function merged(before: Shape, part: Shape, reach: Reach): Shape {
  const out = new Set(reach.gone);
  for (const oid of reach.oids) if (before.names.has(oid)) out.add(before.names.get(oid)!);
  const kept = <T>(record: Record<string, T>, tableOf: (key: string) => string) =>
    out.size ? Object.fromEntries(Object.entries(record).filter(([key]) => !out.has(tableOf(key)))) : record;
  const table = (key: string) => key.slice(0, key.indexOf("."));
  const whole = (key: string) => key;
  const b = before.catalog;
  const p = part.catalog;
  const catalog: Catalog = {
    relations: { ...kept(b.relations, whole), ...p.relations },
    columns: { ...kept(b.columns, table), ...p.columns },
    checks: [...b.checks.filter((c) => !out.has(c.table)), ...p.checks],
    keys: [...b.keys.filter((k) => !out.has(k.table)), ...p.keys],
    foreignKeys: [...b.foreignKeys.filter((k) => !out.has(k.table)), ...p.foreignKeys],
    functions: reach.functions ? p.functions : b.functions,
    triggers: { ...kept(b.triggers, table), ...p.triggers },
    views: { ...kept(b.views, whole), ...p.views },
  };
  const names = new Map([...before.names].filter(([, name]) => !out.has(name)));
  for (const [oid, name] of part.names) names.set(oid, name);
  const indexes = new Map([...before.indexes].filter(([, t]) => !out.has(t)));
  for (const [index, t] of part.indexes) indexes.set(index, t);
  return { catalog, names, indexes };
}

/** Whether two catalogs say the same, whatever order their entries came in. */
export function sameCatalog(a: Catalog, b: Catalog): boolean {
  const canon = (c: Catalog) =>
    JSON.stringify(inOrder(c), (_, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))) : v));
  return canon(a) === canon(b);
}

/** Throws where the catalog the steps' reads built differs from a whole read after the last. */
export function checkEnd(built: Catalog, whole: Catalog): void {
  if (!sameCatalog(built, whole)) {
    throw new Error("stepContractions: the catalog its partial reads built differs from a whole read after the last step, so a step's read missed something: read it whole");
  }
}

/**
 * Run `migrations` on a fresh `driver` one step at a time, and say what each
 * step contracts. After each step it reads only the relations the step's
 * DDL reached, as `reached` finds them, and the whole catalog where that
 * can't be told; after the last, it holds what those reads built to one
 * whole read. `wholeAt` names steps at which a whole read is taken beside
 * it, to compare.
 */
export async function stepContractions(
  driver: Driver,
  migrations: PgMigration[],
  wholeAt: (version: number) => boolean = () => false,
): Promise<StepContractions[]> {
  const out: StepContractions[] = [];
  await watch(driver);
  try {
    let before = await readShape(driver);
    for (let i = 0; i < migrations.length; i++) {
      await runPgMigrations(driver, migrations.slice(0, i + 1));
      const part = await indexed(driver, async (tx) => {
        const reach = await reached(tx, before);
        return reach && merged(before, await readShape(tx, reach.oids, reach.functions), reach);
      });
      const after = part ?? (await readShape(driver));
      // The runner's own table, made with the first step, is no step's.
      const found = i === 0 ? [] : contractions(before.catalog, after.catalog);
      const step: StepContractions = { version: migrations[i].version, name: migrations[i].name, found, read: part ? "partial" : "whole" };
      if (wholeAt(migrations[i].version)) step.matchesWhole = sameCatalog(after.catalog, await readCatalog(driver));
      out.push(step);
      before = after;
    }
    checkEnd(before.catalog, await readCatalog(driver));
  } finally {
    await unwatch(driver);
  }
  return out;
}

/**
 * What the suite refuses: a step that contracts with no mark, and a mark
 * whose `oldest` is not a step at or before it in the array.
 */
export function refusals(steps: StepContractions[], migrations: PgMigration[]): string[] {
  const out: string[] = [];
  steps.forEach((step, i) => {
    const m = migrations[i];
    if (step.found.length && !m.contracts) {
      out.push(`step ${m.version} (${m.name}) contracts with no mark:\n  ${step.found.join("\n  ")}`);
    }
    if (m.contracts && !migrations.slice(0, i + 1).some((o) => o.version === m.contracts!.oldest)) {
      out.push(`step ${m.version}'s mark names ${m.contracts.oldest}, which is no step at or before it`);
    }
  });
  return out;
}
