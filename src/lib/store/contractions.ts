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
  const row = (
    await driver.query(
      `WITH rel AS (
         SELECT c.oid, c.relname, c.relkind FROM pg_class c
          WHERE c.relnamespace = current_schema()::regnamespace
            AND c.relkind IN ('r','p','v','m') AND NOT c.relispartition
       )
       SELECT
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
            FROM pg_proc p WHERE p.pronamespace = current_schema()::regnamespace AND p.prokind = 'f') AS functions,
         (SELECT coalesce(json_object_agg(r.relname || '.' || t.tgname, pg_get_triggerdef(t.oid)), '{}')
            FROM rel r JOIN pg_trigger t ON t.tgrelid = r.oid WHERE NOT t.tgisinternal) AS triggers,
         (SELECT coalesce(json_object_agg(relname, pg_get_viewdef(oid)), '{}') FROM rel WHERE relkind IN ('v','m')) AS views`,
      [],
    )
  ).rows[0] as Record<string, unknown>;
  const json = (v: unknown) => (typeof v === "string" ? JSON.parse(v) : v);
  return {
    relations: json(row.relations),
    columns: json(row.columns),
    checks: json(row.checks),
    keys: json(row.keys),
    foreignKeys: json(row.foreignKeys),
    functions: json(row.functions),
    triggers: json(row.triggers),
    views: json(row.views),
  } as Catalog;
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

  const beforeKeys = new Set(before.keys.filter((k) => existed(k.table)).map(keyOf));
  for (const k of before.keys) {
    if (existed(k.table) && after.relations[k.table] && !after.keys.some((a) => keyOf(a) === keyOf(k))) {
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
    if (before.checks.some((b) => b.table === c.table && b.def === c.def)) continue;
    const same = before.checks.find((b) => b.table === c.table && b.name === c.name);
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
}

/** Run `migrations` on a fresh `driver` one step at a time, and say what each step contracts. */
export async function stepContractions(driver: Driver, migrations: PgMigration[]): Promise<StepContractions[]> {
  const out: StepContractions[] = [];
  let before = await readCatalog(driver);
  for (let i = 0; i < migrations.length; i++) {
    await runPgMigrations(driver, migrations.slice(0, i + 1));
    const after = await readCatalog(driver);
    // The runner's own table, made with the first step, is no step's.
    const found = i === 0 ? [] : contractions(before, after);
    out.push({ version: migrations[i].version, name: migrations[i].name, found });
    before = after;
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
