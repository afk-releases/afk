import { openPgDb, type PgDb } from "./connection";
import type { Driver } from "./driver-types";
import { scanGuard } from "./scan-guard";
import { ClosedRates } from "../spend-pricing";
import { log } from "../log";

// Opening the store's connection, apart from the surface built over it
// (`storeOver` in index.ts), so the platform's bindings (`bound/`) open it
// without loading every store area (AFK-5228). The drivers and the
// migrations load at the connection's first open, not with this module, so
// a file that imports a binding and sends it nothing loads neither
// (AFK-12241); this module marks the process as having loaded the store, as
// `driver.ts` does, so the suite still warms PGlite for that file.
(globalThis as { __afkStoreLoaded?: boolean }).__afkStoreLoaded = true;

/**
 * Injection slots for the store's few reaches outside the database. Three: a
 * repo's `cloned` is derived by statting its directory on every read — a
 * deliberate choice (see the workspacePath comment in products.ts), and this
 * slot makes it explicit and lets tests fake cloned-ness without a
 * filesystem; and `onWrite` is how the browser hears about a write without
 * the store knowing anything about browsers.
 */
export interface StoreDeps {
  /** Is a repo checked out at this local path? Default: does `<path>/.git` exist. */
  repoStat?: (localPath: string) => boolean;
  /**
   * Called after every write any server makes, as the database's NOTIFY
   * reaches this one (AFK-274, ADR 0032). The platform passes `nudge` from `lib/live.ts`,
   * which is what makes an open page update at once instead of at its next
   * poll. Omitted — by tests, by the backfill scripts, by `next build`'s
   * in-memory store — and nothing happens, which is the point: the store
   * itself has no opinion about who is watching.
   */
  onWrite?: () => void;
  /**
   * Called the moment a write this process made is committed (AFK-723):
   * `onWrite` hears the NOTIFY, a round trip later. The platform passes `noteChange`, which is what a read it keeps
   * for its callers checks before it is served again.
   */
  onChange?: () => void;
  /**
   * The connection to open the store on, in place of the one `where` names.
   * A test passes a PGlite driver it holds too, to write what no store call
   * can (a ref-less row, a value a CHECK refuses) beside the store's own.
   */
  driver?: Driver;
  /**
   * The suite keeps this store for the file's later tests wherever it was
   * opened (AFK-2345): the platform's (`bound/connection.ts`), which a file may first import inside a
   * test. Only on the process's in-memory PGlite.
   */
  keep?: boolean;
  /**
   * Open the connection and run the migrations at the first statement, not
   * at once (`OpenOptions.lazy`): `next build`'s page-data worker, which
   * imports the store and sends it nothing (AFK-4381), and the suite, where
   * a file that imports a binding and never uses it should keep no store
   * (AFK-7068). A lazy store's `onWrite` LISTENs once its first statement has
   * opened it, never before.
   */
  lazy?: boolean;
}

/** How long a store that could not LISTEN for writes waits before trying again. */
export const LISTEN_RETRY_MS = 5_000;

/**
 * What a store is built over: the database connection, and the state that
 * has to be one per connection however many surfaces are built over it
 * (AFK-1092). Next evaluates a module once per bundle, and again on every hot
 * reload, so the platform keeps one of these on `globalThis` and builds a
 * fresh surface over it each time (`bound/connection.ts`).
 */
export interface Connection {
  db: PgDb;
  /**
   * The closed windows' rates, kept for the connection's life (AFK-722); a
   * ledger write into one of them drops it. On the connection, not the
   * surface: only writes through a surface over this connection drop it, so
   * a cache per surface would serve another bundle's stale rates.
   */
  closedRates: ClosedRates;
}

/**
 * Open the connection at `where`: a `postgres://` URL; `pglite:` for a fresh
 * schema on the process's in-memory PGlite (the suite, `next build`, and a
 * dev server nobody configured); or `pglite:<dir>` for a store PGlite keeps
 * in that directory (a scratch server's board, kept across its restarts).
 *
 * It returns at once. The connection and the migrations run behind it, and
 * every statement waits for them. `onWrite` is wired to the database's
 * NOTIFY rather than to the connection, so it hears every server's writes,
 * not only this one's — once per connection, however many surfaces are
 * built over it.
 */
export function openConnection(where: string, deps: StoreDeps = {}): Connection {
  if (!/^postgres(ql)?:\/\//.test(where) && !where.startsWith("pglite:")) {
    throw new Error(`the store is Postgres: HARNESS_DB must be a postgres:// URL or pglite:, not ${where}`);
  }
  const { driver } = deps;
  const kept = where.startsWith("pglite:") ? where.slice("pglite:".length) || undefined : undefined;
  const db = openPgDb(
    () =>
      driver
        ? Promise.resolve(driver)
        : import("./driver").then(({ pgliteDriver, postgresDriver }) =>
            where.startsWith("pglite:") ? pgliteDriver(kept, { pooled: true, keep: deps.keep }) : postgresDriver(where),
          ),
    {
      migrate: (d) => import("./migrations").then((m) => m.runPgMigrations(d)),
      // Off in production: the suite and a dev server are where a scanning
      // statement is caught, and the deployed server pays nothing.
      guard: process.env.NODE_ENV !== "production" ? scanGuard : undefined,
      onChange: deps.onChange,
      lazy: deps.lazy,
    },
  );
  if (deps.onWrite) {
    const onWrite = deps.onWrite;
    // Until it is in place: a store opened while the database is away
    // listens once it is back, rather than never hearing another server's
    // writes (AFK-1871). The first failure is said, and the recovery.
    let failed = false;
    let listened = false;
    const listen = (): void =>
      void db.ready
        .then(() => db.driver)
        .then((d) =>
          d.listen(
            d.channel,
            (payload) => {
              // Another server's tables bump here before the nudge refetches
              // anything (ADR 0062).
              db.heard(payload);
              onWrite();
            },
            () => {
              // Listening again after a drop: a NOTIFY sent while it was
              // down never arrives, so nothing kept may stand on it (AFK-3913).
              if (listened || failed) db.heard(undefined);
              listened = true;
            },
          ),
        )
        .then(
          () => {
            if (failed) log.info("store", "the store LISTENs for writes again");
          },
          (error) => {
            if (!failed) log.error("store", "the store cannot LISTEN for writes, so it tries again every few seconds", error);
            failed = true;
            setTimeout(listen, LISTEN_RETRY_MS).unref();
          },
        );
    if (deps.lazy) void db.opened.then(listen);
    else listen();
  }
  return { db, closedRates: new ClosedRates() };
}
