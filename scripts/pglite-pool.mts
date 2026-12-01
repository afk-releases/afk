/**
 * Makes the suite's PGlite pool into a directory (AFK-4130): the data
 * directory initdb makes and the pool of migrated schemas, as the suite's
 * global setup makes them (`src/test-global-pglite.ts`). afk's `pool` check
 * runs it and keeps the directory for the checks that need it, which find
 * it through `AFK_PGLITE_KEPT`.
 *
 *   node --import tsx scripts/pglite-pool.mts /cache/pglite-pool
 */
import { makePool, poolFiles } from "../src/test-global-pglite.ts";

const dir = process.argv[2];
if (!dir) {
  console.error("usage: pglite-pool.mts <directory>");
  process.exit(2);
}
const started = Date.now();
makePool(dir);
console.log(`[afk] PGlite's pool made in ${((Date.now() - started) / 1000).toFixed(1)}s: ${Object.values(poolFiles(dir)).join(", ")}`);
