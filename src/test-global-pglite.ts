import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The variable naming a pool `pool` kept (AFK-4130), which a check that needs it sets in its env. */
export const KEPT_POOL_ENV = "AFK_PGLITE_KEPT";

/** The files of a made pool, in the directory that holds them. */
export function poolFiles(dir: string): { datadir: string; one: string; all: string; copy: string } {
  return { datadir: join(dir, "datadir.tar"), one: join(dir, "pool-one.tar"), all: join(dir, "pool-all.tar"), copy: join(dir, "pool-copy.sql") };
}

/**
 * Run PGlite's initdb into `dir`, then migrate the pool of schemas from it.
 *
 * initdb runs once a suite rather than once a file (AFK-787): in the
 * lander's container it took a worker's anonymous memory to 1.45–1.55 GB at
 * its peak, where loading a made directory peaks at about 590 MB, and took 1
 * to 1.6 s where loading takes 250 ms.
 *
 * It runs in a child process, so vitest's own process never holds that
 * peak for the length of the run. So does the pool of migrated schemas
 * made from it (AFK-2345), with the script that copies one (AFK-3380):
 * `driver.ts` says what a worker does with them.
 */
export function makePool(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const files = poolFiles(dir);
  const script = `
    const { writeFileSync } = await import("node:fs");
    const { PGlite } = await import("@electric-sql/pglite");
    const { pg_trgm } = await import("@electric-sql/pglite/contrib/pg_trgm");
    const pg = await PGlite.create({ extensions: { pg_trgm } });
    const tar = await pg.dumpDataDir("none");
    writeFileSync(process.argv[1], Buffer.from(await tar.arrayBuffer()));
    process.exit(0);
  `;
  execFileSync(process.execPath, ["--no-wasm-code-gc", "--input-type=module", "-e", script, files.datadir], { stdio: "inherit" });
  execFileSync(process.execPath, ["--liftoff-only", "--no-wasm-code-gc", "--import", "tsx", fileURLToPath(new URL("./test-pglite-pool.ts", import.meta.url)), files.datadir, files.one, files.all, files.copy], {
    stdio: "inherit",
  });
}

/**
 * The suite's global setup: hand every worker a made pool, as
 * `AFK_PGLITE_DATADIR` and `AFK_PGLITE_POOL_*`. Where `AFK_PGLITE_KEPT`
 * names a directory holding a whole pool, the one afk's `pool` check kept
 * for the checks that need it (AFK-4130), it is used as it is and left in
 * place; otherwise the pool is made into a directory of the run's own,
 * deleted once the suite ends.
 */
export default function setup(): () => void {
  const kept = process.env[KEPT_POOL_ENV];
  const keptFiles = kept ? poolFiles(kept) : null;
  const useKept = !!keptFiles && Object.values(keptFiles).every((f) => existsSync(f));
  const dir = useKept ? kept! : mkdtempSync(join(tmpdir(), "afk-pglite-"));
  if (useKept) console.log(`[afk] PGlite's pool, as \`pool\` kept it in ${dir}`);
  else makePool(dir);
  const files = poolFiles(dir);
  process.env.AFK_PGLITE_DATADIR = files.datadir;
  process.env.AFK_PGLITE_POOL_ONE = files.one;
  process.env.AFK_PGLITE_POOL_ALL = files.all;
  process.env.AFK_PGLITE_POOL_COPY = files.copy;
  return useKept ? () => {} : () => rmSync(dir, { recursive: true, force: true });
}
