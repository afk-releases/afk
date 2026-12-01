import type { Driver } from "./driver-types";

/**
 * The statements that compact a closed month of `session_events`' indexes
 * (AFK-8755), each on the build's own connection (`../event-compaction.ts`
 * opens it), never the board's pool.
 *
 * The pruner deletes each turn's stream deltas once the turn ends (AFK-503),
 * and a btree page keeps its room until every entry on it has gone, so a
 * month's indexes end a sixth to a sixteenth full. A month whose partition no
 * longer takes rows or deletes is rebuilt once, `REINDEX INDEX CONCURRENTLY`
 * an index at a time: it takes the partition's SHARE UPDATE EXCLUSIVE lock,
 * which no read or write of the board's waits on, builds the new index beside
 * the old, and swaps them.
 *
 * A build that dies, its server gone or a migration's cancel, leaves the new
 * index invalid as `<name>_ccnew` (or `_ccold`, numbered where the name was
 * taken), which `leftovers` finds and the next run drops, under the lock.
 */

/** What the build's connection calls itself in `pg_stat_activity`, where a migration finds it. */
export const COMPACTION_APP = "afk-event-compaction";

/** The session advisory lock a run holds whole: one build at a time, across every server on the database. */
export const COMPACTION_LOCK = 0x61666b8755;

/**
 * The build's connection settings (the ops manager's terms on AFK-8755):
 * - `statement_timeout` an hour, in place of the board's 30 s, which a
 *   month's index outlasts, and of none, which a stuck build would outlive;
 * - `lock_timeout` past the board's 30 s statement cap, so a build waits out
 *   any of the board's statements, never a migration holding the table;
 * - `client_connection_check_interval`, so Postgres ends a build whose server
 *   has gone rather than finishing it alone;
 * - no parallel workers, since afk-pg's pod has 2 GiB and 2 CPUs and an OOM
 *   kill restarts production's database. `maintenance_work_mem` stays afk-pg's.
 */
export const COMPACTION_PARAMETERS = {
  application_name: COMPACTION_APP,
  statement_timeout: 3_600_000,
  lock_timeout: 60_000,
  client_connection_check_interval: 10_000,
  max_parallel_maintenance_workers: 0,
} as const;

export interface PartitionIndex {
  name: string;
  bytes: number;
}

const quoted = (name: string) => `"${name.replace(/"/g, '""')}"`;
/** A build's leftover name: Postgres's `_ccnew` or `_ccold`, numbered where the plain one was taken. */
const LEFTOVER = "_cc(new|old)[0-9]*$";

/** Take the run's lock, or say another holds it: never waits. */
export async function tryCompactionLock(driver: Driver): Promise<boolean> {
  const row = (await driver.query("SELECT pg_try_advisory_lock($1::bigint) AS got", [COMPACTION_LOCK])).rows[0];
  return row?.got === true;
}

export async function releaseCompactionLock(driver: Driver): Promise<void> {
  await driver.query("SELECT pg_advisory_unlock($1::bigint)", [COMPACTION_LOCK]);
}

/** A partition's valid indexes, by name, with their bytes: what a run rebuilds. */
export async function partitionIndexes(driver: Driver, partition: string): Promise<PartitionIndex[]> {
  const rows = (
    await driver.query(
      `SELECT c.relname AS name, pg_relation_size(c.oid) AS bytes
         FROM pg_index x JOIN pg_class c ON c.oid = x.indexrelid
        WHERE x.indrelid = to_regclass($1) AND x.indisvalid AND c.relname !~ $2
        ORDER BY c.relname`,
      [quoted(partition), LEFTOVER],
    )
  ).rows;
  return rows.map((r) => ({ name: String(r.name), bytes: Number(r.bytes) }));
}

/** The invalid indexes a build that died left on a partition. */
export async function leftovers(driver: Driver, partition: string): Promise<string[]> {
  const rows = (
    await driver.query(
      `SELECT c.relname AS name
         FROM pg_index x JOIN pg_class c ON c.oid = x.indexrelid
        WHERE x.indrelid = to_regclass($1) AND NOT x.indisvalid AND c.relname ~ $2
        ORDER BY c.relname`,
      [quoted(partition), LEFTOVER],
    )
  ).rows;
  return rows.map((r) => String(r.name));
}

export async function dropIndexConcurrently(driver: Driver, name: string): Promise<void> {
  await driver.query(`DROP INDEX CONCURRENTLY IF EXISTS ${quoted(name)}`, []);
}

/** Rebuild one index beside itself and swap it in; its bytes after. */
export async function reindexConcurrently(driver: Driver, name: string): Promise<number> {
  await driver.query(`REINDEX INDEX CONCURRENTLY ${quoted(name)}`, []);
  const row = (await driver.query("SELECT pg_relation_size(to_regclass($1)) AS bytes", [quoted(name)])).rows[0];
  return Number(row?.bytes ?? 0);
}

/**
 * Cancel any compaction build on this database (`runPgMigrations`, before it
 * runs a step): a migration that alters `session_events` would otherwise
 * queue behind a build of up to an hour while holding the table, and every
 * read and write of the board behind it. The build's run stops at the cancel,
 * and the next one drops what it left.
 */
export async function cancelCompactions(driver: Driver): Promise<number> {
  const rows = (
    await driver.query(
      `SELECT pg_cancel_backend(pid) AS cancelled FROM pg_stat_activity
        WHERE application_name = $1 AND datname = current_database() AND pid <> pg_backend_pid()`,
      [COMPACTION_APP],
    )
  ).rows;
  return rows.filter((r) => r.cancelled === true).length;
}
