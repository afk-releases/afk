import { statementTokens } from "./statement";

/**
 * What a failed query_history call says beyond Postgres's message
 * (AFK-3568): its hint and detail, and for the failures sessions most often
 * meet, how to fix the statement. Postgres's message always comes first, so
 * a reading of `history_queries.error` that classifies by how it starts
 * still works.
 *
 * Names come from the catalogue as the caller's own role reads it, in a
 * fresh read-only transaction (`lookup`): a column or table the role isn't
 * granted, such as `sessions.runner_token_hash`, is never listed, and the
 * scoped role sees only what it is granted.
 */

/** Rows of one catalogue read, as the caller's role, or null where it couldn't be read. */
export type Lookup = (sql: string) => Promise<Record<string, unknown>[] | null>;

interface PgFailure {
  code: string;
  message: string;
  hint?: string;
  detail?: string;
}

function pgFailure(error: unknown): PgFailure | null {
  if (!(error instanceof Error)) return null;
  const { code, hint, detail } = error as Error & Record<string, unknown>;
  if (typeof code !== "string" || !/^[0-9A-Z]{5}$/.test(code)) return null;
  return {
    code,
    message: error.message,
    ...(typeof hint === "string" && hint ? { hint } : {}),
    ...(typeof detail === "string" && detail ? { detail } : {}),
  };
}

/**
 * The indexes on `session_events` that a timeout's advice names, as the
 * store defines them (baseline.ts, migrations.ts); a test pins them there.
 */
export const SESSION_EVENT_INDEXES = [
  { name: "idx_events_session", columns: ["session_id", "seq"] },
  { name: "idx_events_session_type", columns: ["session_id", "type", "seq"] },
  { name: "idx_events_type_at", columns: ["type", "created_at"] },
] as const;

const index = (name: string) => {
  const found = SESSION_EVENT_INDEXES.find((i) => i.name === name)!;
  return `${found.name} (${found.columns.join(", ")})`;
};

export function timeoutAdvice(limit: string, namesEvents: boolean): string {
  if (!namesEvents) {
    return `A read finishes within the ${limit} limit where an indexed column narrows it: filter on one first, aggregate in SQL, or split the read into smaller ranges.`;
  }
  return [
    `A read of session_events finishes within the ${limit} limit where its indexes narrow it:`,
    `narrowed by session_id (${index("idx_events_session")}, ${index("idx_events_session_type")}),`,
    `or by a type other than sdk together with a created_at range (${index("idx_events_type_at")}).`,
    `sdk rows are nearly all of the table, so a read of them narrowed by time alone, or a search of payload text, unpacks every payload in its range and runs past the limit.`,
    `Narrow to the sessions first, from sessions or todos, then read their events by session_id, or split the read by day.`,
  ].join(" ");
}

/** Only names the catalogue read may embed as literals. */
const SAFE = /^[A-Za-z0-9_]{1,63}$/;
const array = (names: string[]) => `ARRAY[${names.map((n) => `'${n}'`).join(",")}]::text[]`;
/** Tables, views and partitioned tables in the board's schema, never a month's partition. */
const TABLES = `c.relnamespace = current_schema()::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm') AND NOT c.relispartition`;

/** Each table among `names` the role may read, with the columns it may read. */
async function readableColumns(lookup: Lookup, names: string[]): Promise<{ t: string; cols: string }[]> {
  if (names.length === 0) return [];
  const rows = await lookup(
    `SELECT c.relname AS t, string_agg(a.attname, ', ' ORDER BY a.attnum) AS cols
       FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
      WHERE ${TABLES} AND c.relname = ANY (${array(names)}) AND has_column_privilege(c.oid, a.attnum, 'SELECT')
      GROUP BY c.relname ORDER BY c.relname`,
  );
  return (rows ?? []) as { t: string; cols: string }[];
}

/**
 * The tables a missing column could be on: where the column is qualified
 * and the statement binds that qualifier to one table (`sessions s`,
 * `sessions AS s`, or `sessions` itself), that table alone; else every table
 * the statement names.
 */
function boundTo(tokens: string[], tables: string[], qualifier: string | undefined): string[] {
  if (!qualifier) return tables;
  const bound = new Set<string>();
  tokens.forEach((token, k) => {
    if (!tables.includes(token)) return;
    if (token === qualifier || tokens[k + 1] === qualifier || (tokens[k + 1] === "as" && tokens[k + 2] === qualifier)) {
      bound.add(token);
    }
  });
  return bound.size === 1 ? [...bound] : tables;
}

async function undefinedColumn(failure: PgFailure, tokens: string[], lookup: Lookup): Promise<string[]> {
  const words = [...new Set(tokens.filter((t) => SAFE.test(t)))];
  const tables = await readableColumns(lookup, words);
  if (tables.length === 0) return [];
  const qualified = /^column ([^\s"]+)\.[^\s"]+ does not exist/.exec(failure.message)?.[1]?.toLowerCase();
  const listed = boundTo(tokens, tables.map((t) => t.t), qualified);
  return tables.filter((t) => listed.includes(t.t)).map((t) => `The columns of ${t.t} you may read: ${t.cols}.`);
}

async function undefinedTable(lookup: Lookup): Promise<string[]> {
  const rows = await lookup(
    `SELECT string_agg(c.relname, ', ' ORDER BY c.relname) AS t FROM pg_class c
      WHERE ${TABLES} AND has_any_column_privilege(c.oid, 'SELECT')`,
  );
  const tables = rows?.[0]?.t;
  return typeof tables === "string" && tables ? [`The tables you may read: ${tables}.`] : [];
}

async function jsonOnJson(failure: PgFailure, tokens: string[], lookup: Lookup): Promise<string[]> {
  const words = [...new Set(tokens.filter((t) => SAFE.test(t)))];
  const fn = /^function (jsonb_[a-z_]+)\(/.exec(failure.message)?.[1];
  const operator = /^operator does not exist: json (\S+) /.exec(failure.message)?.[1];
  const columns = words.length
    ? ((await lookup(
        `SELECT c.relname || '.' || a.attname AS col
           FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
          WHERE ${TABLES} AND c.relname = ANY (${array(words)}) AND a.atttypid = 'json'::regtype
            AND a.attname = ANY (${array(words)}) AND has_column_privilege(c.oid, a.attnum, 'SELECT')
          ORDER BY 1`,
      )) ?? []).map((r) => String(r.col))
    : [];
  const what = columns.length
    ? `${columns.join(", ")} ${columns.length === 1 ? "is" : "are"} json, not jsonb.`
    : "That value is json, not jsonb.";
  if (fn) {
    const twin = `json_${fn.slice("jsonb_".length)}`;
    const has = SAFE.test(twin) ? await lookup(`SELECT 1 AS x FROM pg_proc WHERE proname = '${twin}' LIMIT 1`) : null;
    return has?.length
      ? [`${what} Call ${twin} in place of ${fn}, or cast the column with ::jsonb.`]
      : [`${what} ${fn} has no json form: cast the column with ::jsonb.`];
  }
  if (operator) return [`${what} The operator ${operator} takes jsonb: cast the column with ::jsonb first.`];
  return [`${what} Cast the column with ::text for a text function, or ::jsonb for a jsonb one.`];
}

/**
 * The error a failed call throws: Postgres's message, its hint and detail,
 * then what fixes the statement where this knows. Anything that isn't a
 * Postgres error comes back as it was.
 */
export async function explainFailure(error: unknown, statement: string, limit: string, lookup: Lookup): Promise<unknown> {
  const failure = pgFailure(error);
  if (!failure) return error;
  const lines = [failure.message];
  if (failure.hint) lines.push(`Hint: ${failure.hint}`);
  if (failure.detail) lines.push(`Detail: ${failure.detail}`);
  let tokens: string[] = [];
  try {
    tokens = statementTokens(statement);
  } catch {
    // oneStatement already read it; nothing more to add.
  }
  const safely = async (fn: () => Promise<string[]>) => {
    try {
      return await fn();
    } catch {
      return [];
    }
  };
  if (failure.code === "42703") lines.push(...(await safely(() => undefinedColumn(failure, tokens, lookup))));
  else if (failure.code === "42P01") lines.push(...(await safely(() => undefinedTable(lookup))));
  else if (failure.code === "42883" && /\bjson\b/.test(failure.message)) {
    lines.push(...(await safely(() => jsonOnJson(failure, tokens, lookup))));
  } else if (failure.code === "57014") lines.push(timeoutAdvice(limit, tokens.includes("session_events")));
  const explained = new Error(lines.join("\n"), { cause: error });
  return Object.assign(explained, { code: failure.code });
}
