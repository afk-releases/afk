import { readFileSync } from "node:fs";
import { HISTORY_POOL } from "../store/connection-budget";
import { pgTls } from "../store/driver";
import type { HistoryConnection } from "./query";
import { readsHistory } from "./reach";
import type { SessionJob } from "../domain/jobs";

/**
 * query_history's two connections onto afk-pg's replica (AFK-652): the
 * platform role's and the scoped role's, each a pool of HISTORY_POOL (two),
 * made on first use: the role's connectionLimit of 4 over the two pods that
 * may hold one at once (`connection-budget.ts`, AFK-8993). Past it, a call
 * waits in postgres.js, then meets the role's 10 s statement_timeout. Each is told by the environment the hub chart's `postgres.history`
 * gives a hub (AFK-3925):
 *
 * - `AFK_HISTORY_DB` / `AFK_HISTORY_CLIENT_DB`: a postgres:// URL onto the
 *   replica, whose `search_path` names the board's schema where it is not
 *   public;
 * - `AFK_HISTORY_PASSWORD_FILE` / `AFK_HISTORY_CLIENT_PASSWORD_FILE`: the
 *   role's password, a 0600 file (a mounted Secret on a hub), where the URL
 *   names none.
 *
 * TLS where `AFK_PG_CA_FILE` names a CA, as the store's own connection.
 *
 * Unset, the tool says it is not set up on this instance: a scratch server
 * and the suite have no replica.
 */

export type HistoryRole = "platform" | "client";

export interface HistoryTarget {
  connection: HistoryConnection;
  schema?: string;
}

const ENV: Record<HistoryRole, { url: string; password: string }> = {
  platform: { url: "AFK_HISTORY_DB", password: "AFK_HISTORY_PASSWORD_FILE" },
  client: { url: "AFK_HISTORY_CLIENT_DB", password: "AFK_HISTORY_CLIENT_PASSWORD_FILE" },
};

const g = globalThis as unknown as { __afkHistoryPools?: Map<HistoryRole, Promise<HistoryTarget>> };
const pools = (g.__afkHistoryPools ??= new Map());

/**
 * Whether this instance names a connection for the role (AFK-10253): read
 * when a session starts, so a seat whose role has none is never served
 * query_history, and one named later is served from the next session on.
 * A named connection that fails still serves the tool, which says why.
 */
export function historySetUp(role: HistoryRole): boolean {
  return !!process.env[ENV[role].url];
}

/**
 * Whether a session with this job is served query_history itself: it reads
 * history (`readsHistory`), and this instance names a connection for the
 * role it reads as. What a Verify's brief says of query_history asks this,
 * as the seat's `historyOff` does at spawn (AFK-10253).
 */
export function servedHistory(job: SessionJob | null | undefined, platform: boolean): boolean {
  return readsHistory(job, platform) && historySetUp(platform ? "platform" : "client");
}

/** The role's connection, or null where this instance has none. */
export function historyTarget(role: HistoryRole): Promise<HistoryTarget> | null {
  const env = ENV[role];
  const raw = process.env[env.url];
  if (!raw) return null;
  let made = pools.get(role);
  if (!made) {
    made = open(role, raw, process.env[env.password]);
    made.catch(() => pools.delete(role));
    pools.set(role, made);
  }
  return made;
}

async function open(role: HistoryRole, raw: string, passwordFile: string | undefined): Promise<HistoryTarget> {
  const { default: postgres } = await import("postgres");
  const url = new URL(raw);
  const schema = url.searchParams.get("search_path") ?? undefined;
  url.searchParams.delete("search_path");
  const tls = pgTls();
  const sql = postgres(url.toString(), {
    ...(passwordFile ? { pass: readFileSync(/*turbopackIgnore: true*/ passwordFile, "utf8").trim() } : {}),
    ...(tls ? { ssl: tls } : {}),
    max: HISTORY_POOL,
    idle_timeout: 60,
    connection: { application_name: "afk-history" },
    onnotice: () => {},
    fetch_types: false,
  });
  const connection: HistoryConnection = {
    readOnly: (fn) =>
      sql.begin("read only", (tx) =>
        fn({
          exec: async (text) => {
            await tx.unsafe(text);
          },
          cursor: (text, batch) =>
            tx.unsafe(text).cursor(batch) as unknown as AsyncIterable<{ j: string; n: number }[]>,
        }),
      ) as never,
  };
  if (role === "client") await refuseUnfenced((text) => sql.unsafe(text) as unknown as Promise<{ can: boolean }[]>, () => sql.end());
  return { connection, schema };
}

/**
 * The scoped role is held to its client by settings afk's server names with
 * SET LOCAL, which only holds while the role cannot call set_config
 * (history-roles.sql revokes it, as superuser). Where it still can, as on an
 * afk-pg made without that file applied, the connection is refused rather
 * than read: a SELECT could name another client.
 */
export async function refuseUnfenced(query: (text: string) => Promise<{ can: boolean }[]>, end: () => Promise<void>): Promise<void> {
  const [row] = await query("SELECT has_function_privilege('pg_catalog.set_config(text, text, boolean)', 'EXECUTE') AS can");
  if (row?.can === false) return;
  await end();
  throw new Error(
    "query_history's scoped role may still call set_config on this afk-pg, so it could read another client's rows: apply k8s/afk-pg/history-roles.sql to it as superuser first",
  );
}
