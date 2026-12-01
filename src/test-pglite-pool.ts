import { writeFileSync } from "node:fs";
import { pglitePool } from "./lib/store/driver";
import { runPgMigrations } from "./lib/store/migrations";

/**
 * Global setup's pool of migrated schemas (AFK-2345), run by
 * `src/test-global-pglite.ts` in a child process of its own: from the
 * suite's initdb at `argv[2]`, the directory holding `pool_1` alone to
 * `argv[3]`, the one holding the whole pool to `argv[4]`, and the script
 * that copies a migrated schema to `argv[5]` (AFK-3380).
 */
async function main(): Promise<void> {
  const [from, one, all, copy] = process.argv.slice(2);
  const made = await pglitePool(from, runPgMigrations);
  writeFileSync(one, Buffer.from(await made.one.arrayBuffer()));
  writeFileSync(all, Buffer.from(await made.all.arrayBuffer()));
  writeFileSync(copy, made.copy);
}

// Not top-level await: tsx compiles this file as CommonJS, as the package is.
main().then(
  () => process.exit(0),
  (error: unknown) => {
    console.error(error);
    process.exit(1);
  },
);
