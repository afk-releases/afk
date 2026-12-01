import { prepareQuietly, type PgDb } from "./connection";
import { log } from "../log";

/**
 * The SIEM export's queue (AFK-1061, ADR 0094): `siem_outbox`. What it is
 * for, what goes and how it leaves is `../siem-export.ts`; this is the
 * table alone.
 *
 * A row is written beside the write it records, and only while a sink is
 * on: {@link SIEM_ON} is the condition every writer's statement carries, a
 * seek on `settings`' key range, so an installation that never turns the
 * export on pays one index probe per write and stores nothing. A session
 * event's row is a pointer to the event, never its payload.
 *
 * Every statement is quiet and evicts nothing: no page reads the queue, and
 * a nudge per transcript write would have every open board refetch. A list
 * is bound as JSON and unpacked in SQL, as the store's other statements do:
 * a driver binds a JS array as text on Postgres, which PGlite forgave.
 */

/** The settings key a sink's configuration is kept under: `siem_export:all`, `siem_export:client:<id>`. */
export const SIEM_KEY_PREFIX = "siem_export:";

/** True while any sink is on: a sink is on exactly while its key exists. */
export const SIEM_ON = `EXISTS (SELECT 1 FROM settings WHERE key >= '${SIEM_KEY_PREFIX}' AND key < 'siem_export;')`;

/** The streams a record comes from. */
export type SiemStream = "session" | "decision" | "landing" | "delivery" | "sign_in" | "gateway" | "declared_tool";

/** A record as it is queued: what it is from, and whom it belongs to. */
export interface SiemQueued {
  stream: SiemStream;
  sessionId?: string | null;
  clientId?: string | null;
  productId?: string | null;
  record: Record<string, unknown>;
}

/** One queued row, as the sender reads it. */
export interface SiemRow {
  seq: number;
  sink: string | null;
  stream: SiemStream;
  sessionId: string | null;
  clientId: string | null;
  productId: string | null;
  eventSeq: number | null;
  eventAt: string | null;
  record: Record<string, unknown> | null;
  at: string;
}

/** A session event a pointer names. */
export interface SiemEvent {
  seq: number;
  sessionId: string;
  type: string;
  payload: unknown;
  createdAt: string;
}

/** Who a session works for: its todo, product and client, as a record names them. */
export interface SiemSessionContext {
  id: string;
  ref: string | null;
  title: string;
  altitude: "client" | "product" | "todo";
  todoId: string | null;
  todoRef: string | null;
  productId: string | null;
  productName: string | null;
  clientId: string | null;
}

interface Row {
  seq: string | number;
  sink: string | null;
  stream: SiemStream;
  session_id: string | null;
  client_id: string | null;
  product_id: string | null;
  event_seq: string | number | null;
  event_at: string | Date | null;
  record: Record<string, unknown> | string | null;
  at: string | Date;
}

const iso = (v: string | Date | null): string | null => (v === null ? null : new Date(v).toISOString());

function rowOf(r: Row): SiemRow {
  return {
    seq: Number(r.seq),
    sink: r.sink,
    stream: r.stream,
    sessionId: r.session_id,
    clientId: r.client_id,
    productId: r.product_id,
    eventSeq: r.event_seq === null ? null : Number(r.event_seq),
    eventAt: iso(r.event_at),
    record: typeof r.record === "string" ? (JSON.parse(r.record) as Record<string, unknown>) : r.record,
    at: iso(r.at)!,
  };
}

/**
 * A writer's own way to queue a record, for the store modules that record
 * one beside their write: decisions, landings, deliveries, declared tools'
 * calls. Never throws: the line never waits on, or fails for, the export.
 */
export function siemQueue(db: PgDb): (q: SiemQueued) => Promise<void> {
  const stmt = prepareQuietly(
    db,
    `INSERT INTO siem_outbox (stream, session_id, client_id, product_id, record)
     SELECT @stream, @sessionId, @clientId, @productId, @record::jsonb WHERE ${SIEM_ON}`,
    { evicts: false },
  );
  return async (q) => {
    try {
      await stmt.run({
        stream: q.stream,
        sessionId: q.sessionId ?? null,
        clientId: q.clientId ?? null,
        productId: q.productId ?? null,
        record: JSON.stringify(q.record),
      });
    } catch (e) {
      log.error("store", `the SIEM export could not queue a ${q.stream} record`, (e as Error).message);
    }
  };
}

export function makeSiem(db: PgDb) {
  const quiet = (source: string) => prepareQuietly(db, source, { evicts: false });
  const stmts = {
    unrouted: quiet(`SELECT * FROM siem_outbox WHERE sink IS NULL ORDER BY seq LIMIT @limit`),
    // One statement: the routed rows' copies, one per sink in the order
    // they were queued, and the originals gone. A row no sink takes goes.
    route: quiet(`
      WITH routes AS (
        SELECT r.seq, r.sink FROM json_to_recordset(@routes::json) AS r(seq bigint, sink text)
      ), moved AS (
        DELETE FROM siem_outbox WHERE sink IS NULL AND seq IN (SELECT seq FROM routes) RETURNING *
      ), copied AS (
        INSERT INTO siem_outbox (sink, stream, session_id, client_id, product_id, event_seq, event_at, record, at)
        SELECT routes.sink, m.stream, m.session_id, m.client_id, m.product_id, m.event_seq, m.event_at, m.record, m.at
          FROM moved m JOIN routes ON routes.seq = m.seq AND routes.sink IS NOT NULL
         ORDER BY m.seq, routes.sink
        RETURNING 1
      )
      SELECT (SELECT count(*)::int FROM moved) AS moved, (SELECT count(*)::int FROM copied) AS copied`),
    pending: quiet(`SELECT * FROM siem_outbox WHERE sink = @sink ORDER BY seq LIMIT @limit`),
    sent: quiet(`DELETE FROM siem_outbox WHERE sink = @sink AND seq = ANY(ARRAY(SELECT json_array_elements_text(@seqs::json)::bigint))`),
    clear: quiet(`DELETE FROM siem_outbox WHERE sink = @sink`),
    clearUnrouted: quiet(`DELETE FROM siem_outbox WHERE sink IS NULL AND NOT ${SIEM_ON}`),
    backlog: quiet(`SELECT sink, count(*)::int AS n, min(at) AS oldest FROM siem_outbox GROUP BY sink`),
    // The events a batch's pointers name, by their key (ADR 0048: a seek on
    // the primary key of each month, never a walk).
    events: quiet(`SELECT seq, session_id, type, payload, created_at FROM session_events
                    WHERE seq = ANY(ARRAY(SELECT json_array_elements_text(@seqs::json)::bigint))
                      AND created_at = ANY(ARRAY(SELECT json_array_elements_text(@ats::json)::timestamptz))`),
    sessions: quiet(`
      SELECT s.id, s.ref, s.title, s.altitude,
             t.id AS todo_id, t.ref AS todo_ref,
             p.id AS product_id, p.name AS product_name,
             COALESCE(p.client_id, CASE WHEN s.altitude = 'client' THEN s.attach_id END) AS client_id
        FROM sessions s
        LEFT JOIN todos t ON s.altitude = 'todo' AND t.id = s.attach_id
        LEFT JOIN products p ON p.id = CASE WHEN s.altitude = 'todo' THEN t.product_id WHEN s.altitude = 'product' THEN s.attach_id END
       WHERE s.id = ANY(ARRAY(SELECT json_array_elements_text(@ids::json)))`),
    productClients: quiet(`SELECT id, client_id FROM products WHERE id = ANY(ARRAY(SELECT json_array_elements_text(@ids::json)))`),
    // Clients with work here: Personal always exists, and one with no
    // product has nothing to keep apart.
    clientCount: quiet(`SELECT count(DISTINCT client_id)::int FROM products`),
  };

  /** Queue one record while any sink is on; nothing otherwise. */
  const queueSiemRecord = siemQueue(db);

  /** The oldest rows not yet routed to a sink. */
  async function unroutedSiem(limit: number): Promise<SiemRow[]> {
    return ((await stmts.unrouted.all({ limit })) as Row[]).map(rowOf);
  }

  /** Route rows: each seq to every sink named for it, none to drop it. */
  async function routeSiem(routes: { seq: number; sinks: string[] }[]): Promise<number> {
    if (routes.length === 0) return 0;
    const flat = routes.flatMap((r): { seq: number; sink: string | null }[] => (r.sinks.length ? r.sinks.map((sink) => ({ seq: r.seq, sink })) : [{ seq: r.seq, sink: null }]));
    const got = (await stmts.route.get({ routes: JSON.stringify(flat) })) as { moved: number; copied: number };
    return got.copied;
  }

  /** A sink's oldest rows, in the order they were queued. */
  async function pendingSiem(sink: string, limit: number): Promise<SiemRow[]> {
    return ((await stmts.pending.all({ sink, limit })) as Row[]).map(rowOf);
  }

  /** Rows a sink's collector acknowledged (or refused for good). */
  async function sentSiem(sink: string, seqs: number[]): Promise<void> {
    if (seqs.length) await stmts.sent.run({ sink, seqs: JSON.stringify(seqs) });
  }

  /** Everything still owed to a sink, dropped: what turning it off does. Unrouted rows go too once no sink is on. */
  async function clearSiemSink(sink: string): Promise<void> {
    await stmts.clear.run({ sink });
    await stmts.clearUnrouted.run({});
  }

  /** Per sink (null: not routed yet), how many rows wait and the oldest's time. */
  async function siemBacklog(): Promise<{ sink: string | null; count: number; oldest: string | null }[]> {
    return ((await stmts.backlog.all({})) as { sink: string | null; n: number; oldest: string | Date | null }[]).map((r) => ({
      sink: r.sink,
      count: r.n,
      oldest: iso(r.oldest),
    }));
  }

  /** The events these pointers name; one retention has dropped is absent. */
  async function siemEvents(pointers: { seq: number; at: string }[]): Promise<SiemEvent[]> {
    if (pointers.length === 0) return [];
    const rows = (await stmts.events.all({ seqs: JSON.stringify(pointers.map((p) => p.seq)), ats: JSON.stringify([...new Set(pointers.map((p) => p.at))]) })) as {
      seq: string | number;
      session_id: string;
      type: string;
      payload: unknown;
      created_at: string | Date;
    }[];
    return rows.map((r) => ({
      seq: Number(r.seq),
      sessionId: r.session_id,
      type: r.type,
      payload: typeof r.payload === "string" ? JSON.parse(r.payload) : r.payload,
      createdAt: iso(r.created_at)!,
    }));
  }

  /** Each session's todo, product and client. */
  async function siemSessions(ids: string[]): Promise<SiemSessionContext[]> {
    if (ids.length === 0) return [];
    const rows = (await stmts.sessions.all({ ids: JSON.stringify(ids) })) as {
      id: string;
      ref: string | null;
      title: string;
      altitude: SiemSessionContext["altitude"];
      todo_id: string | null;
      todo_ref: string | null;
      product_id: string | null;
      product_name: string | null;
      client_id: string | null;
    }[];
    return rows.map((r) => ({
      id: r.id,
      ref: r.ref,
      title: r.title,
      altitude: r.altitude,
      todoId: r.todo_id,
      todoRef: r.todo_ref,
      productId: r.product_id,
      productName: r.product_name,
      clientId: r.client_id,
    }));
  }

  /** Each product's client. */
  async function siemProductClients(ids: string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const rows = (await stmts.productClients.all({ ids: JSON.stringify(ids) })) as { id: string; client_id: string }[];
    return new Map(rows.map((r) => [r.id, r.client_id]));
  }

  /** How many clients this installation serves: an All-clients sink carries clients' records only where it is one. */
  async function siemClientCount(): Promise<number> {
    return (await stmts.clientCount.pluck().get({})) as number;
  }

  return {
    queueSiemRecord,
    unroutedSiem,
    routeSiem,
    pendingSiem,
    sentSiem,
    clearSiemSink,
    siemBacklog,
    siemEvents,
    siemSessions,
    siemProductClients,
    siemClientCount,
  };
}
