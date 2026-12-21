import type { PgDb } from "./connection";
import type { KnownLine, RequestRef, TodoRequest } from "../domain/requests";
import { lockTeamIn } from "./team-lock";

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

  // Every open request on the board, through the partial index on open holds (AFK-14296): what the team items and the daily check read.
  const allOpen = db.prepare(
    `SELECT ${COLUMNS} FROM todos t WHERE t.hold IS NOT NULL AND t.state = 'open' AND t.hold = 'request' AND t.request IS NOT NULL ORDER BY t.created_at, t.ref`,
  );

  // Every open request on the products of one client (AFK-14299): what a briefing's teams line reads.
  const openOfClient = db.prepare(
    `SELECT ${COLUMNS} FROM todos t
      WHERE t.product_id IN (SELECT p.id FROM products p WHERE p.client_id = ?)
        AND t.hold IS NOT NULL AND t.state = 'open' AND t.hold = 'request' AND t.request IS NOT NULL
      ORDER BY t.created_at, t.ref`,
  );

  /** Every open request on the products of a client, oldest first. */
  async function openRequestsOfClient(clientId: string): Promise<StoredRequest[]> {
    return ((await openOfClient.all(clientId)) as Row[]).map(toRequest);
  }

  /** Every open request on the board, oldest first. */
  async function openRequests(): Promise<StoredRequest[]> {
    return ((await allOpen.all()) as Row[]).map(toRequest);
  }

  /**
   * One request by its todo's id, its row locked until the transaction it
   * is read in ends (AFK-14296): a press reads what it decides by here, so
   * a second press on the same request waits for the first to commit and
   * then reads what that one wrote. Null where that todo is no request.
   */
  async function lockRequest(todoId: string): Promise<StoredRequest | null> {
    const r = (await db.prepare(`SELECT ${COLUMNS} FROM todos t WHERE t.id = ? AND t.hold = 'request' AND t.request IS NOT NULL FOR UPDATE`).get(todoId)) as Row | undefined;
    return r ? toRequest(r) : null;
  }

  /** One request by its todo's id, or null where that todo is no request. */
  async function getRequest(todoId: string): Promise<StoredRequest | null> {
    const r = (await one.get(todoId)) as Row | undefined;
    return r ? toRequest(r) : null;
  }

  // A team's requests closed since a time, newest first: what its item folds under Answered (AFK-14296).
  const closedOfTeam = db.prepare(
    `SELECT ${COLUMNS} FROM todos t
      WHERE t.product_id IN (SELECT p.id FROM products p JOIN teams m ON m.client_id = p.client_id WHERE m.id = ?)
        AND t.hold = 'request' AND t.state = 'closed' AND t.request->>'teamId' = ? AND t.closed_at >= ?::timestamptz
      ORDER BY t.closed_at DESC, t.ref LIMIT ?`,
  );

  /** A team's requests closed since `since`, newest first, at most `limit`. */
  async function closedRequestsOfTeamSince(teamId: string, since: string, limit: number): Promise<StoredRequest[]> {
    return ((await closedOfTeam.all(teamId, teamId, since, limit)) as Row[]).map(toRequest);
  }

  // A client's requests closed since a time, to any team, newest first: what a tidy reads as places a request may have been answered (AFK-14298).
  const closedOfClient = db.prepare(
    `SELECT ${COLUMNS} FROM todos t
      WHERE t.product_id IN (SELECT p.id FROM products p WHERE p.client_id = ?)
        AND t.hold = 'request' AND t.state = 'closed' AND t.request IS NOT NULL AND t.closed_at >= ?::timestamptz
      ORDER BY t.closed_at DESC, t.ref LIMIT ?`,
  );

  /** A client's requests closed since `since`, to any team, newest first, at most `limit`. */
  async function closedRequestsOfClientSince(clientId: string, since: string, limit: number): Promise<StoredRequest[]> {
    return ((await closedOfClient.all(clientId, since, limit)) as Row[]).map(toRequest);
  }

  /** A team's open requests, oldest first. */
  async function openRequestsOfTeam(teamId: string): Promise<StoredRequest[]> {
    return ((await openOfTeam.all(teamId, teamId)) as Row[]).map(toRequest);
  }

  /** The requests a linked todo raised in its tracker, open or closed. */
  async function requestsRaisedBy(linked: { id: string; productId: string }): Promise<StoredRequest[]> {
    return ((await raisedBy.all(linked.productId, linked.id)) as Row[]).map(toRequest);
  }

  /** Requests by their todos' ids, open or closed, in one statement whatever their number (AFK-14299); an id that is no request is left out. */
  async function requestsByIds(ids: readonly string[]): Promise<StoredRequest[]> {
    if (ids.length === 0) return [];
    const rows = await db
      .prepare(`SELECT ${COLUMNS} FROM todos t WHERE t.id IN (SELECT value FROM json_array_elements_text(?::json) AS value) AND t.hold = 'request' AND t.request IS NOT NULL ORDER BY t.created_at, t.ref`)
      .all(JSON.stringify(ids));
    return (rows as Row[]).map(toRequest);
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
  async function setRequestClosed(todoId: string, closed: TodoRequest["closed"]): Promise<void> {
    await db.prepare("UPDATE todos SET request = jsonb_set(request, '{closed}', ?::jsonb) WHERE id = ? AND hold = 'request'").run(JSON.stringify(closed), todoId);
  }

  /**
   * Reopen a closed request (AFK-14676): its team held first (`lockTeamIn`),
   * then `reopen` writes its todo open and, where it now reads open, its
   * closing is cleared, in one transaction, so a removal either waits for it
   * and is then refused by the request it reopened, or commits first and
   * leaves it closed. Null, nothing written, where the team is gone.
   */
  async function reopenBehindTeam<T extends { state: string } | null>(request: StoredRequest, reopen: () => Promise<T>): Promise<{ reopened: T } | null> {
    return db.transaction(async () => {
      if (!(await lockTeamIn(db, request.request.teamId))) return null;
      const reopened = await reopen();
      if (reopened?.state === "open") await setRequestClosed(request.id, null);
      return { reopened };
    })();
  }

  /**
   * A tidy's order of a team's open requests (AFK-14298): each named takes
   * its place, for the conversation's date it was made for, and every other
   * open request of the team loses any place an earlier tidy gave it.
   */
  async function setRequestRanks(teamId: string, ranks: readonly { id: string; rank: number }[], forAt: string): Promise<void> {
    const ids = JSON.stringify(ranks.map((r) => r.id));
    await db.transaction(async () => {
      await db
        .prepare(
          `UPDATE todos t SET request = t.request - 'tidy'
            WHERE t.hold IS NOT NULL AND t.state = 'open' AND t.hold = 'request' AND t.request->>'teamId' = ?
              AND t.id NOT IN (SELECT value FROM json_array_elements_text(?::json) AS value)`,
        )
        .run(teamId, ids);
      for (const r of ranks) {
        await db.prepare("UPDATE todos SET request = jsonb_set(request, '{tidy}', ?::jsonb) WHERE id = ? AND hold = 'request'").run(JSON.stringify({ rank: r.rank, for: forAt }), r.id);
      }
    })();
  }

  /** A request merged into the one kept (AFK-14298): the kept one names it, and takes its what-we-know lines after its own. */
  async function mergeRequestInto(keptId: string, from: RequestRef, known: readonly KnownLine[]): Promise<void> {
    await db
      .prepare(
        `UPDATE todos SET request = jsonb_set(jsonb_set(request, '{mergedFrom}', coalesce(request->'mergedFrom', '[]'::jsonb) || ?::jsonb), '{known}', coalesce(request->'known', '[]'::jsonb) || ?::jsonb)
          WHERE id = ? AND hold = 'request'`,
      )
      .run(JSON.stringify([from]), JSON.stringify(known), keptId);
  }

  /** A request's need, rewritten by a tidy (AFK-14298); its todo's title and body move by the todo writes beside it. */
  async function setRequestNeed(todoId: string, need: string): Promise<void> {
    await db.prepare("UPDATE todos SET request = jsonb_set(request, '{need}', to_jsonb(?::text)) WHERE id = ? AND hold = 'request'").run(need, todoId);
  }

  return { getRequest, lockRequest, requestsByIds, openRequests, openRequestsOfClient, openRequestsOfTeam, closedRequestsOfTeamSince, closedRequestsOfClientSince, requestsRaisedBy, unneededRequests, setRequestLinked, setRequestClosed, reopenBehindTeam, setRequestRanks, mergeRequestInto, setRequestNeed };
}

/**
 * A team's tidies before its next conversation (AFK-14298, part E of
 * AFK-14150's plan), kept on the team's row: `tidied_for`, the date a tidy
 * was claimed for, and `tidier_session_id`, the session tidying.
 */

export function makeTidies(db: PgDb) {
  /**
   * Claim the tidy of each team whose next conversation is after `now` and
   * no later than `until`, that has an open request and hasn't been tidied
   * for that date (AFK-14298): one conditional write, so a second server or
   * a retry claims none twice, and a date moved since is claimed again.
   * Each claimed team, with the date it was claimed for.
   */
  async function claimTidies(now: string, until: string): Promise<{ id: string; clientId: string; name: string; for: string }[]> {
    const rows = (await db
      .prepare(
        `UPDATE teams t SET tidied_for = t.next_conversation_at, tidier_session_id = NULL
          WHERE t.next_conversation_at > ?::timestamptz AND t.next_conversation_at <= ?::timestamptz
            AND t.tidied_for IS DISTINCT FROM t.next_conversation_at
            AND EXISTS (SELECT 1 FROM todos d WHERE d.hold IS NOT NULL AND d.state = 'open' AND d.hold = 'request' AND d.request->>'teamId' = t.id)
          RETURNING t.id, t.client_id, t.name, t.tidied_for`,
      )
      .all(now, until)) as { id: string; client_id: string; name: string; tidied_for: string | Date }[];
    return rows.map((r) => ({ id: r.id, clientId: r.client_id, name: r.name, for: iso(r.tidied_for) }));
  }

  /** Name the session tidying a team for a date, where that is still the date claimed. Whether it was named. */
  async function setTidier(teamId: string, sessionId: string, forAt: string): Promise<boolean> {
    const { changes } = await db.prepare("UPDATE teams SET tidier_session_id = ? WHERE id = ? AND tidied_for = ?::timestamptz").run(sessionId, teamId, forAt);
    return changes > 0;
  }

  /** Give a claim back where its session never started, so the next tick claims the date again. */
  async function releaseTidy(teamId: string, forAt: string): Promise<void> {
    await db.prepare("UPDATE teams SET tidied_for = NULL WHERE id = ? AND tidied_for = ?::timestamptz AND tidier_session_id IS NULL").run(teamId, forAt);
  }

  /** The team a session was started to tidy, with the date it tidies for, or null where it tidies none. */
  async function teamTidiedBy(sessionId: string): Promise<{ teamId: string; for: string } | null> {
    const r = (await db.prepare("SELECT id, tidied_for FROM teams WHERE tidier_session_id = ? AND tidied_for IS NOT NULL").get(sessionId)) as { id: string; tidied_for: string | Date } | undefined;
    return r ? { teamId: r.id, for: iso(r.tidied_for) } : null;
  }

  return { claimTidies, setTidier, releaseTidy, teamTidiedBy };
}
