import { explainFailure } from "./explain";
import { oneStatement } from "./statement";

/**
 * query_history's read (AFK-652, under AFK-856's Ops policy amendment): one
 * caller's statement run on afk-pg's replica in a read-only transaction, its
 * result cut in Postgres and as it is read, so no call holds more than a few
 * megabytes in afk's server whatever the statement asks for.
 *
 * - Each row comes back as one JSON text cut to ROW_CHARS in SQL, beside its
 *   whole length, so a row of attachments costs its cut and no more.
 * - Postgres stops at ROWS + 1, and rows are fetched through a cursor in
 *   batches, so reading stops once BYTES is reached.
 *
 * Who may call it, and as which role, is `reach.ts`'s; the connection is
 * `pools.ts`'s. This module takes both as given, so the suite runs it on
 * PGlite.
 */

export const ROWS = 500;
export const BYTES = 256 * 1024;
/** One row's JSON, cut here in SQL: 501 rows of it stay well under 4 MB however the cursor batches them. */
export const ROW_CHARS = 16 * 1024;
export const TIMEOUT = "10s";
const BATCH = 25;

/** A read-only transaction on one role's connection. */
export interface HistoryTx {
  /** A statement of the server's own: SET LOCAL lines. */
  exec(sql: string): Promise<void>;
  /** The wrapped query's rows, in batches, stopping when the loop breaks. */
  cursor(sql: string, batch: number): AsyncIterable<{ j: string; n: number }[]>;
}

export interface HistoryConnection {
  readOnly<T>(fn: (tx: HistoryTx) => Promise<T>): Promise<T>;
}

/** What one call is scoped to. */
export interface HistoryScope {
  /** The caller's client, for the scoped role; absent for the platform role. */
  clientId?: string;
  /** The products the caller reaches, for the scoped role (AFK-993). */
  products?: string[];
  /** The documents a grant opens to the caller, for the scoped role (AFK-993). */
  documents?: string[];
  /** Product afk's id, whose sessions the scoped role never sees. */
  platformProductId?: string;
  /** The schema the board is in: public on the real board, tier_<port> on a tier. */
  schema?: string;
}

/** A row cut to ROW_CHARS: its JSON as far as it went, and how long it was. */
export interface CutRow {
  cut: true;
  length: number;
  json: string;
}

export interface HistoryResult {
  columns: string[];
  rows: (unknown[] | CutRow)[];
  /** Why there may be more than `rows`: the row cap or the byte cap. */
  cut?: "rows" | "bytes";
  ms: number;
}

/**
 * The caller's statement inside the caps: it is never more than a subquery here.
 * `q.*` is the whole row even where the statement has a column named `q`, which
 * a bare `q` would resolve to instead.
 */
export function wrap(statement: string): string {
  return [
    `SELECT left(r.j, ${ROW_CHARS}) AS j, length(r.j) AS n FROM (`,
    statement,
    `) AS q, LATERAL (SELECT row_to_json(q.*)::text AS j) AS r LIMIT ${ROWS + 1}`,
  ].join("\n");
}

const NAME = /^[A-Za-z0-9_-]{1,100}$/;
const literal = (value: string, what: string) => {
  if (!NAME.test(value)) throw new Error(`query_history: ${what} ${JSON.stringify(value)} is not an id it can scope by`);
  return `'${value}'`;
};

/** Ids as one comma-joined literal, each checked as `literal` checks one. */
const list = (values: string[], what: string) =>
  `'${values.map((v) => literal(v, what).slice(1, -1)).join(",")}'`;

export async function runHistoryQuery(
  connection: HistoryConnection,
  text: string,
  scope: HistoryScope,
): Promise<HistoryResult> {
  const statement = oneStatement(text);
  const started = Date.now();
  // SET LOCAL, not set_config: neither role may call set_config
  // (k8s/afk-pg/history-roles.sql), and a single statement can't SET.
  const lines = [`SET LOCAL statement_timeout = '${TIMEOUT}'`];
  if (scope.schema) lines.push(`SET LOCAL search_path TO ${literal(scope.schema, "schema").slice(1, -1)}`);
  lines.push(`SET LOCAL afk.client_id = ${scope.clientId ? literal(scope.clientId, "client") : "''"}`);
  lines.push(
    `SET LOCAL afk.platform_product = ${scope.platformProductId ? literal(scope.platformProductId, "product") : "''"}`,
  );
  lines.push(`SET LOCAL afk.products = ${list(scope.products ?? [], "product")}`);
  lines.push(`SET LOCAL afk.documents = ${list(scope.documents ?? [], "document")}`);
  // A failed statement is explained from the catalogue in a transaction of
  // its own, as the same role, since the failed one is aborted (AFK-3568).
  const lookup = (sql: string) =>
    connection
      .readOnly(async (tx) => {
        for (const line of lines) await tx.exec(line);
        const rows: Record<string, unknown>[] = [];
        for await (const batch of tx.cursor(wrap(sql), BATCH)) {
          for (const { j } of batch) rows.push(JSON.parse(j) as Record<string, unknown>);
        }
        return rows;
      })
      .catch(() => null);
  try {
    return await read(connection, statement, lines, started);
  } catch (error) {
    throw await explainFailure(error, statement, TIMEOUT, lookup);
  }
}

async function read(connection: HistoryConnection, statement: string, lines: string[], started: number): Promise<HistoryResult> {
  return connection.readOnly(async (tx) => {
    for (const line of lines) await tx.exec(line);

    const rows: (unknown[] | CutRow)[] = [];
    let columns: string[] = [];
    let bytes = 0;
    let cut: HistoryResult["cut"];
    read: for await (const batch of tx.cursor(wrap(statement), BATCH)) {
      for (const { j, n } of batch) {
        if (rows.length === ROWS) {
          cut = "rows";
          break read;
        }
        if (bytes + j.length > BYTES) {
          cut = "bytes";
          break read;
        }
        bytes += j.length;
        if (n > j.length) {
          rows.push({ cut: true, length: n, json: j });
          continue;
        }
        const row = JSON.parse(j) as Record<string, unknown>;
        if (columns.length === 0) columns = Object.keys(row);
        rows.push(Object.values(row));
      }
    }
    return { columns, rows, ...(cut ? { cut } : {}), ms: Date.now() - started };
  });
}
