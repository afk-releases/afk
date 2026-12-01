import type { Driver } from "./driver-types";

/**
 * One migration step, declared below `migrations.ts`, which loads the
 * migration files that name it (AFK-5216).
 */

/**
 * The store's migrations: the baseline, then one step per change. Steps 1 to
 * `LAST_LEGACY_VERSION` are this file's array; every step since is a file of
 * its own in `pg-migrations/`, read by `migration-files.ts` (AFK-2025).
 *
 * A step is SQL in Postgres's dialect, run in a transaction and recorded in
 * `schema_migrations`, with any work that cannot run in one (`outside`) done
 * just before that transaction. Every opener takes an advisory lock first, so two
 * processes opening one database (`next build`'s workers, a server and a
 * script) migrate it once between them.
 */
export interface PgMigration {
  version: number;
  name: string;
  sql: string;
  /** Rows the step writes that are not shape, and need a value from here. */
  seed?: (tx: Driver) => Promise<void>;
  /**
   * Work that cannot run in a transaction — `CREATE INDEX CONCURRENTLY`,
   * which is how an index is built on a populated `session_events` without
   * holding its writes for the length of the build (AFK-726). It runs on the
   * bare driver after the steps before it have committed, and the step's
   * `sql` and its record follow in a transaction of their own. It must be
   * safe to run again from wherever a crash left it, since nothing records
   * it half done, and it runs without the migrations' lock, so it must also
   * bear a second opener running it at once.
   */
  outside?: (driver: Driver) => Promise<void>;
  /**
   * The step takes away something an older release reads or writes, so
   * that release can't run on a store past it (AFK-2024). In a rolling
   * update the old leader serves the store the new standby has just
   * migrated, and the M5 rolls back onto it when a release fails its health
   * check, so a step expands unless it says so here.
   *
   * `oldest` is the step whose releases are the oldest that run on this one:
   * a release runs on it only if it carries that step, by membership in its
   * migrations, never by number, since steps land out of order. It is the
   * step itself unless the last reader went earlier, and then a step landed
   * at or after the commit that removed that reader. A step the suite flags
   * that the release before runs on anyway is marked too, with an earlier
   * `oldest`, as far back as 1. `why` says what the release before reads or
   * writes that this takes away, or why it runs on it anyway. A later step
   * that undoes one leaves its mark as written: too strict is safe.
   * `contractions.test.ts` refuses a step it flags with no mark.
   */
  contracts?: { oldest: number; why: string };
  /** The step's file in `pg-migrations/`, where it is one rather than a legacy step. */
  file?: string;
}
