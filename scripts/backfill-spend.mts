/**
 * Rebuild the spend ledger from the event log (AFK-315, ADR 0039).
 *
 *   npx tsx scripts/backfill-spend.mts <db>            # dry run
 *   npx tsx scripts/backfill-spend.mts <db> --execute  # writes
 *   npm run spend:backfill -- <db> --execute
 *   npm run spend:backfill -- <db> --repair            # dry run
 *   npm run spend:backfill -- <db> --repair --execute  # writes
 *
 * `<db>` is the store's password-less `postgres://` URL, as `HARNESS_DB`
 * names it, with its password in the file `AFK_PG_PASSWORD_FILE` names.
 * It opens the store without migrating it: a store this script's checkout
 * is behind or ahead of is one to leave alone.
 *
 * The SQLite store's migration 29 ran the same function once, on the
 * release that carried the table. This is the *repair*: the live write in `pump()` charges a turn as
 * its `result` arrives, and an afk that dies between the two loses a row. The
 * log is the record, so putting the ledger right is re-deriving it rather
 * than writing a new migration.
 *
 * Safe to run against a live afk, and safe to run twice. `event_seq` is
 * UNIQUE, so a turn already charged is ignored rather than doubled, and the
 * scan — several seconds over a multi-gigabyte `session_events` — happens
 * outside the write transaction, so a running session is never held up by it.
 *
 * `--repair` is the other correction (AFK-396): it re-charges the rows the
 * ledger already holds under today's delta rule, which a backfill cannot do
 * because `event_seq` makes it skip every row already there. The SQLite
 * store's migration 49 ran it once on boot; this is the look before, against
 * a copy, and the way to run it again if the rule changes.
 *
 * Dry by default because this one writes money figures: it prints what it
 * would insert, and what the ledger would then say, and does nothing until
 * `--execute`, and a dry run's transactions are read-only. Opened directly
 * rather than through the platform's store bindings, which
 * would reach for whichever database *this process* is configured for — the
 * path is named on the command line for the same reason `classify-todos.mts`
 * names it.
 */
import { openPgDb } from "../src/lib/store/connection";
import { postgresDriver } from "../src/lib/store/driver";
import {
  backfilledRows,
  backfillSpend,
  carriedRepairs,
  repairCarriedSpend,
} from "../src/lib/store/spend";

const [dbPath, ...flags] = process.argv.slice(2);
const execute = flags.includes("--execute");
const repair = flags.includes("--repair");

if (!dbPath) {
  console.error("usage: npx tsx scripts/backfill-spend.mts <db> [--repair] [--execute]");
  process.exit(1);
}

if (!/^postgres(ql)?:\/\//.test(dbPath)) {
  console.error(`${dbPath} is not a postgres:// URL`);
  process.exit(1);
}
const db = openPgDb(() => postgresDriver(dbPath, { timeouts: false, readOnly: !execute }), {
  migrate: async () => {},
  notify: execute,
});

if (repair) {
  const repairs = execute ? await repairCarriedSpend(db) : await carriedRepairs(db);
  const was = repairs.reduce((sum, r) => sum + r.wasUsd, 0);
  const now = repairs.reduce((sum, r) => sum + r.costUsd, 0);
  const removed = repairs.filter((r) => r.costUsd <= 0).length;
  const bySession = new Map<string, number>();
  for (const r of repairs) {
    bySession.set(r.sessionId, (bySession.get(r.sessionId) ?? 0) + r.wasUsd - r.costUsd);
  }
  console.log(
    `${repairs.length} rows across ${bySession.size} sessions re-charged: $${was.toFixed(2)} → ` +
      `$${now.toFixed(2)} (${removed} removed at zero)`,
  );
  for (const [session, less] of [...bySession].sort((a, b) => b[1] - a[1]).slice(0, 10)) {
    console.log(`  ${session}  −$${less.toFixed(2)}`);
  }
  console.log(execute ? "written" : "dry run — pass --execute to write");
  process.exit(0);
}

const started = Date.now();
const rows = await backfilledRows(db);
const scanned = Date.now() - started;

const total = rows.reduce((sum, r) => sum + r.costUsd, 0);
const sessions = new Set(rows.map((r) => r.sessionId)).size;
const from = rows.reduce((a, r) => (r.at < a ? r.at : a), rows[0]?.at ?? "");
console.log(
  `${rows.length} turns across ${sessions} sessions, $${total.toFixed(2)} from ${from}` +
    ` (scanned in ${(scanned / 1000).toFixed(1)}s)`,
);

if (!execute) {
  // What the table holds already, so a repair run says how much is missing
  // rather than how much exists.
  const have = (await db.prepare("SELECT count(*)::int AS n FROM spend WHERE source = 'session'").get()) as { n: number };
  console.log(`${have.n} session rows already in the ledger; ${rows.length - have.n} missing`);
  console.log("dry run — pass --execute to write");
  process.exit(0);
}

const written = await backfillSpend(db);
console.log(`wrote ${written} new rows (${rows.length - written} were already charged)`);
process.exit(0);
