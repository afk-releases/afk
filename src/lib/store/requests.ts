import type { PgDb } from "./connection";
import type { RequestClosing, TodoRequest } from "../domain/requests";

/**
 * Requests as the store keeps them (AFK-14295): a request is a todo whose
 * hold is `request`, filed by `fileHold`, and its own part sits on the
 * todo's `request` column. These read and move that part; the todo's state
 * moves by the ordinary todo writes beside them.
 */

/** A request as the reads here give it: its todo's ref, title, list and state beside its own part. */
export interface StoredRequest {
  id: string;
  ref: string;
  title: string;
  productId: string;
  state: "open" | "closed";
  createdAt: string;
  creatorSessionId: string | null;
  request: TodoRequest;
}

type Row = { id: string; ref: string; title: string; product_id: string; state: "open" | "closed"; created_at: string | Date; creator_session_id: string | null; request: string | TodoRequest };

const iso = (v: string | Date): string => (v instanceof Date ? v : new Date(v)).toISOString();

function toRequest(r: Row): StoredRequest {
  return {
    id: r.id,
    ref: r.ref,
    title: r.title,
    productId: r.product_id,
    state: r.state,
    createdAt: iso(r.created_at),
    creatorSessionId: r.creator_session_id,
    request: typeof r.request === "string" ? (JSON.parse(r.request) as TodoRequest) : r.request,
  };
}

const COLUMNS = "t.id, t.ref, t.title, t.product_id, t.state, t.created_at, t.creator_session_id, t.request::text AS request";

export function makeRequests(db: PgDb) {
  const one = db.prepare(`SELECT ${COLUMNS} FROM todos t WHERE t.id = ? AND t.hold = 'request' AND t.request IS NOT NULL`);
  // A team's open requests, on the products of its client, each seeking idx_todos_open_hold by its product.
  const openOfTeam = db.prepare(
    `SELECT ${COLUMNS} FROM todos t
      WHERE t.product_id IN (SELECT p.id FROM products p JOIN teams m ON m.client_id = p.client_id WHERE m.id = ?)
        AND t.hold = 'request' AND t.state = 'open' AND t.request->>'teamId' = ?
      ORDER BY t.created_at, t.ref`,
  );
  // The requests a linked todo raised: on the products of the client its product belongs to.
  const raisedBy = db.prepare(
    `SELECT ${COLUMNS} FROM todos t
      WHERE t.product_id IN (SELECT p.id FROM products p JOIN products l ON l.client_id = p.client_id WHERE l.id = ?)
        AND t.hold = 'request' AND t.request->>'linkedTodoId' = ?
      ORDER BY t.created_at, t.ref`,
  );
  // Open requests no open work needs any more: the partial index on open holds narrows to holds first.
  const unneeded = db.prepare(
    `SELECT ${COLUMNS} FROM todos t
      WHERE t.hold IS NOT NULL AND t.state = 'open' AND t.hold = 'request' AND t.request IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM todo_needs n JOIN todos w ON w.id = n.todo_id WHERE n.needs_todo_id = t.id AND w.state = 'open')
      ORDER BY t.created_at, t.ref`,
  );

  /** One request by its todo's id, or null where that todo is no request. */
  async function getRequest(todoId: string): Promise<StoredRequest | null> {
    const r = (await one.get(todoId)) as Row | undefined;
    return r ? toRequest(r) : null;
  }

  /** A team's open requests, oldest first. */
  async function openRequestsOfTeam(teamId: string): Promise<StoredRequest[]> {
    return ((await openOfTeam.all(teamId, teamId)) as Row[]).map(toRequest);
  }

  /** The requests a linked todo raised in its tracker, open or closed. */
  async function requestsRaisedBy(linked: { id: string; productId: string }): Promise<StoredRequest[]> {
    return ((await raisedBy.all(linked.productId, linked.id)) as Row[]).map(toRequest);
  }

  /** Every open request that no open work needs any more, for the sweep that closes them. */
  async function unneededRequests(): Promise<StoredRequest[]> {
    return ((await unneeded.all()) as Row[]).map(toRequest);
  }

  /** Name the linked todo that raised a request on the tracker route. */
  async function setRequestLinked(todoId: string, linkedTodoId: string): Promise<void> {
    await db.prepare("UPDATE todos SET request = request || ?::jsonb WHERE id = ? AND hold = 'request'").run(JSON.stringify({ linkedTodoId }), todoId);
  }

  /**
   * Record how a request closed, or clear it on a reopen (null). The todo's
   * state moves beside it, by the todo writes, so this writes the request's
   * own part alone.
   */
  async function setRequestClosed(todoId: string, closed: { how: RequestClosing; reason: string | null; at: string } | null): Promise<void> {
    await db.prepare("UPDATE todos SET request = jsonb_set(request, '{closed}', ?::jsonb) WHERE id = ? AND hold = 'request'").run(JSON.stringify(closed), todoId);
  }

  return { getRequest, openRequestsOfTeam, requestsRaisedBy, unneededRequests, setRequestLinked, setRequestClosed };
}
