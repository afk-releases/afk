import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Driver } from "../domain/store-driver";

/**
 * k8s/afk-pg/history-grants.sql with its four names filled (AFK-652): which
 * board's schema, the role that owns it, and query_history's two roles.
 * scripts/seed-tier.mts calls this for a tier, and afk's server applies it
 * itself at every boot, once its migrations have run (`grantHistory`).
 */
export interface HistoryGrantNames {
  schema: string;
  owner: string;
  platform: string;
  scoped: string;
}

const NAME = /^[a-z_][a-z0-9_]*$/;

/** The grants file: beside this module in the repo, or under the server's working directory once bundled. */
function grantsFile(): string {
  const beside = new URL("../../../k8s/afk-pg/history-grants.sql", import.meta.url);
  if (beside.protocol === "file:" && existsSync(/*turbopackIgnore: true*/ beside)) return beside.pathname;
  return path.join(/*turbopackIgnore: true*/ process.cwd(), "k8s", "afk-pg", "history-grants.sql");
}

/**
 * Every table the grants file names, in its four lists (readable, scoped,
 * filtered, withheld), as the block's `named` holds them. The suite reads
 * them: `store/migrations.test.ts` holds the migrated schema to them, so a
 * step that adds a table the file doesn't name fails in the store's own tests
 * (AFK-2046), and `grants.test.ts` holds each name to a table.
 */
export function namedInHistoryGrants(): string[] {
  const sql = readFileSync(/*turbopackIgnore: true*/ grantsFile(), "utf8");
  const lists = [...sql.matchAll(/^\s+(?:readable|scoped|filtered|withheld) text\[\] := ARRAY\[([^\]]*)\]/gm)];
  if (lists.length !== 4) throw new Error(`history-grants: found ${lists.length} of its four lists`);
  return lists.flatMap((m) => [...m[1].matchAll(/'([a-z0-9_]+)'/g)].map((x) => x[1]));
}

export function historyGrantsSql(names: HistoryGrantNames): string {
  let sql = readFileSync(/*turbopackIgnore: true*/ grantsFile(), "utf8");
  for (const [key, value] of Object.entries(names)) {
    if (!NAME.test(value)) throw new Error(`history-grants: ${key} ${JSON.stringify(value)} is not a plain name`);
    sql = sql.replaceAll(`{{${key}}}`, value);
  }
  return sql;
}

/** query_history's two roles for a board's schema: the real board's on `public`, a tier's on `tier_<port>`. */
const ROLES: { schema: RegExp; platform: string; scoped: string }[] = [
  { schema: /^public$/, platform: "afk_history", scoped: "afk_history_client" },
  { schema: /^tier_\d+$/, platform: "afk_tier_history", scoped: "afk_tier_history_client" },
];

/**
 * Grant query_history's roles what they read of this board's schema, as the
 * schema's owner, after the server's migrations (AFK-811, at AFK-801's word).
 * A release that adds a table is granted on its first boot, with no
 * step outside the release to forget, and a new table the grants file doesn't
 * name stops the block before it changes anything, as the suite's check does.
 * Skipped where the roles don't exist (a hub without `postgres.history`, a
 * scratch server) or the file
 * isn't there; a failure is logged and never stops the boot. It locks a
 * table only to change its row-level security (below), and then waits only
 * briefly for each table's lock and tries again, so it never deadlocks the
 * boot's reads (below). Where a round of tries runs out on locks, as behind a
 * long boot read or an afk-pg switchover, it tells `gaveWay` and starts
 * another round a minute later, for as long as the process lives, since
 * nothing else applies the grants before the next leader boots (AFK-5777).
 */
export async function grantHistory(
  driver: Driver,
  gaveWay: (error: Error) => void = () => {},
): Promise<"granted" | "skipped"> {
  const at = (await driver.query("SELECT current_schema() AS schema, current_user AS owner", [])).rows[0] as { schema: string; owner: string };
  const roles = ROLES.find((r) => r.schema.test(at.schema));
  if (!roles || !existsSync(/*turbopackIgnore: true*/ grantsFile())) return "skipped";
  const found = await driver.query("SELECT rolname FROM pg_roles WHERE rolname IN ($1, $2)", [roles.platform, roles.scoped]);
  if (found.rows.length < 2) return "skipped";
  const sql = historyGrantsSql({ schema: at.schema, owner: at.owner, platform: roles.platform, scoped: roles.scoped });
  for (let attempt = 1; ; attempt++) {
    try {
      await driver.begin(async (tx) => {
        await tx.exec(`SET LOCAL lock_timeout = '${GRANT_LOCK_WAIT_MS}ms'`);
        await tx.exec(sql);
      });
      return "granted";
    } catch (error) {
      if ((error as { code?: string }).code !== LOCK_NOT_AVAILABLE) throw error;
      if (attempt % GRANT_ATTEMPTS === 0) {
        gaveWay(error as Error);
        await new Promise((r) => setTimeout(r, GRANT_ROUND_GAP_MS));
      } else {
        await new Promise((r) => setTimeout(r, GRANT_RETRY_MS * (attempt % GRANT_ATTEMPTS)));
      }
    }
  }
}

/**
 * The block's ALTER TABLE and DROP/CREATE POLICY take an AccessExclusiveLock
 * on their table, and run only where something changed: a table without row
 * level security, or a policy whose comment no longer matches its CREATE
 * statement and the policy as the catalog reads it back, so one changed in
 * place with ALTER POLICY is made again too (AFK-12760). Otherwise the block
 * grants again, which takes no lock a reader waits on. Where they do run, it
 * is in one transaction, while the boot's own reads take AccessShareLocks on
 * the same tables in their own order: two such waits crossing was a 40P01
 * deadlock that Postgres could settle by killing the reader (AFK-1500, after
 * migration 62). Waiting less than `deadlock_timeout` (1 s) for any one
 * lock, the grant gives up first and lets go of everything it holds, so a
 * reader never meets a deadlock; it tries again a moment later, once the
 * reads have passed.
 */
const GRANT_LOCK_WAIT_MS = 200;
const GRANT_RETRY_MS = 500;
const GRANT_ATTEMPTS = 10;
/**
 * The wait before another round of tries, once a round has given way. The
 * server ends a statement at 30 s, so a lock the grants wait behind seldom
 * outlives a minute (AFK-5777).
 */
const GRANT_ROUND_GAP_MS = 60_000;
/** Postgres's lock_not_available, which a lock_timeout raises. */
const LOCK_NOT_AVAILABLE = "55P03";
