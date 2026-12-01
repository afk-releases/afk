/**
 * Where a test opens its own store: `HARNESS_DB`, which `vitest.config.mts`
 * sets to `pglite:` (a fresh schema on the process's PGlite), or to a real
 * Postgres under `AFK_TEST_STORE=postgres`.
 */
export const TEST_DB = process.env.HARNESS_DB ?? "pglite:";
