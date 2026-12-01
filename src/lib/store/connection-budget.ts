/**
 * afk-pg's connections, worked out from each other (AFK-8993, Verification
 * standard 2.47). `max_connections` (the hub chart's `postgres.parameters`)
 * is the bound Postgres holds; every pool that signs in to afk-pg is a share
 * of it, and `hub-pg-connections-chart.test.ts` renders the chart and holds
 * the sum under it, so a raise of `server.replicas`, `server.storePool` or a
 * history role's `connectionLimit` meets the others there.
 *
 * On the primary, at most:
 *
 *   serverPods × (pool + SERVER_EXTRAS) + EXPORT
 *     + HISTORY_ROLES × connectionLimit, where query_history reads the primary
 *
 * and on a replica HISTORY_ROLES × connectionLimit, each under
 * `max_connections` less SUPERUSER_RESERVED. A replica takes the primary's
 * `max_connections`, as CloudNativePG gives every instance the same
 * parameters and a hot standby refuses to start below its primary's.
 *
 * What reaching it does: a sign-in past `max_connections` is refused, so a
 * server pod whose pool can't open a connection fails that statement, and a
 * history role past its `connectionLimit` has query_history refused. The
 * pools stay under both, so their statements queue in the store's
 * dispatcher (`dispatch.ts`) and in postgres.js instead.
 */

/**
 * Postgres's `superuser_reserved_connections`, its own default, which the
 * chart leaves alone: slots only a superuser may take. CloudNativePG's own
 * connections (its instance manager, probes and backups) sign in as
 * `postgres`, a superuser, so these keep room for them, and for an operator's
 * psql, whatever the pools hold.
 */
export const SUPERUSER_RESERVED = 3;

/**
 * What a server process holds past its board pool (`driver.ts`): the LISTEN
 * instance, the connection of its own (`aside.ts`, the lease and presence),
 * and the leader's compaction of `session_events` (`event-compaction.ts`,
 * pool 1). A pod's seed (`seedFixture`) is an init container, done before
 * its server opens anything, so it counts inside the same pod.
 */
export const SERVER_EXTRAS = 3;

/** The scheduled export's `pg_dump` (`templates/export.yaml`), one connection. */
export const EXPORT = 1;

/** query_history's roles: afk_history and afk_history_client (`history/pools.ts`). */
export const HISTORY_ROLES = 2;

/**
 * Each history role's pool in a server pod (`history/pools.ts`): the role's
 * `connectionLimit` of 4 (`templates/postgres.yaml`) over the two pods that
 * may hold one at once, the leader serving query_history and one stepping
 * down, whose idle connections close only after postgres.js's idle_timeout.
 */
export const HISTORY_POOL = 2;

/** How many pods may serve query_history's role at once: see {@link HISTORY_POOL}. */
export const HISTORY_PODS = 2;

/**
 * About what a busy backend holds of afk-pg's memory past shared_buffers:
 * AFK-3290's reading on the M5's afk-pg (30Mi each). `max_connections`
 * bounds slots, never this: the pools bound it.
 */
export const BACKEND_MI = 30;

/** The hub's afk-pg as the chart renders it. */
export interface PgShape {
  maxConnections: number;
  /** The board store's pool in each server pod: AFK_PG_POOL, or `defaultPool`. */
  pool: number;
  /** The most server pods at once, rollouts included: {@link serverPods}. */
  serverPods: number;
  /** query_history, where it is on: each role's connectionLimit, and whether it reads the primary. */
  history: { connectionLimit: number; onPrimary: boolean } | null;
}

/**
 * The most server pods at once: `replicas` under Recreate or a rollout that
 * surges none, and one more where it surges one.
 */
export function serverPods(replicas: number, maxSurge: number): number {
  return replicas + maxSurge;
}

/** What each of afk-pg's instances may hold, and the room it has for them. */
export function afkPgConnections(shape: PgShape): { primary: number; replica: number; room: number } {
  const history = shape.history ? HISTORY_ROLES * shape.history.connectionLimit : 0;
  const onPrimary = shape.history?.onPrimary ?? false;
  return {
    primary: shape.serverPods * (shape.pool + SERVER_EXTRAS) + EXPORT + (onPrimary ? history : 0),
    replica: onPrimary ? 0 : history,
    room: shape.maxConnections - SUPERUSER_RESERVED,
  };
}

/** The memory, in Mi, the primary's backends may hold past shared_buffers at {@link BACKEND_MI} each. */
export function primaryBackendsMi(shape: PgShape): number {
  return afkPgConnections(shape).primary * BACKEND_MI;
}
