import type { PgDb } from "./connection";
import { HELD_CTES } from "./range-reviews";
import { pathBetween } from "../wait-loops";
import type { LoopEdge, LoopEdgeKind } from "../domain/wait-loops";
import { liveConditionSql } from "../live-condition";

/**
 * The graph of what waits on what (AFK-2305), as one statement's CTE, `edge`:
 * every need, whatever its ends' states, as the store has always refused a
 * loop of them; and each open todo's unmet parked wait that names another
 * todo — a `todo` wait its todo, a `session` wait the todo its Do's or Chat's
 * name ends in; and each open todo whose live condition (`liveConditionSql`,
 * AFK-2611) is a delivery wait, a parked Do's or the Backlog's, each open fix
 * holding its target. `at` is when each was written, where the release
 * before wrote a wait without `wait_set_at` when its card went on Activity,
 * and a Backlog await's `await_set_at`. Leads with `held_fix`, so its first
 * two parameters are `HELD_CTES`'s, null for every product's.
 *
 * `SESSION_REF` is `sessionWaitRef`'s rule (`wait-loops.ts`), as SQL.
 */
const SESSION_REF = `upper(substring(w.wait_on ->> 'name' from '/(?:do|chat)/([^/]+)$'))`;
const WAIT_AT = "COALESCE(w.wait_set_at, w.on_activity_at, w.created_at)";
const PARKED = "w.state = 'open' AND w.wait_met_at IS NULL";
const LIVE = liveConditionSql("w");
/** An open todo whose live condition is a delivery wait, and that wait's target and when it was written. */
const DELIVERY = `w.state = 'open' AND ${LIVE.wait} ->> 'kind' = 'delivery'`;
const DELIVERY_TARGET = `${LIVE.wait} ->> 'target'`;
const DELIVERY_AT = `CASE WHEN ${LIVE.parked} THEN ${WAIT_AT} ELSE COALESCE(w.await_set_at, w.created_at) END`;
const EDGES = `${HELD_CTES}, edge AS (
    SELECT n.todo_id AS from_id, n.needs_todo_id AS to_id, 'need' AS kind, NULL::text AS label, n.created_at AS at, false AS awaits
      FROM todo_needs n
    UNION ALL
    SELECT w.id, b.id, 'todo', NULL, ${WAIT_AT}, false
      FROM todos w JOIN todos b ON b.id = w.wait_on ->> 'todoId' AND b.id <> w.id
     WHERE ${PARKED} AND w.wait_on ->> 'kind' = 'todo'
    UNION ALL
    SELECT w.id, b.id, 'session', w.wait_on ->> 'name', ${WAIT_AT}, false
      FROM todos w JOIN todos b ON b.ref = ${SESSION_REF} AND b.id <> w.id
     WHERE ${PARKED} AND w.wait_on ->> 'kind' = 'session'
    UNION ALL
    SELECT w.id, f.todo_id, 'delivery', f.target, ${DELIVERY_AT}, NOT ${LIVE.parked}
      FROM todos w JOIN held_fix f ON f.product_id = w.product_id AND f.target = ${DELIVERY_TARGET} AND f.todo_id <> w.id
     WHERE ${DELIVERY}
  )`;

const EDGE_COLUMNS = `e.from_id, f.ref AS from_ref, e.to_id, t.ref AS to_ref, e.kind, e.label, e.at,
       e.awaits, (f.state = 'open' AND t.state = 'open') AS open, f.product_id AS from_product_id, t.product_id AS to_product_id`;

interface EdgeRow {
  from_id: string;
  from_ref: string;
  to_id: string;
  to_ref: string;
  kind: LoopEdgeKind;
  label: string | null;
  at: string | Date;
  awaits: boolean;
  open: boolean;
  from_product_id: string;
  to_product_id: string;
}

const toEdge = (r: EdgeRow): LoopEdge => ({
  fromId: r.from_id,
  fromRef: r.from_ref,
  toId: r.to_id,
  toRef: r.to_ref,
  kind: r.kind,
  label: r.label,
  at: r.at instanceof Date ? r.at.toISOString() : String(r.at),
  open: Boolean(r.open),
  ...(r.awaits ? { awaits: true as const } : {}),
  fromProductId: r.from_product_id,
  toProductId: r.to_product_id,
});

/**
 * The edges reachable from each of `starts`, however far: the part of the
 * graph a write's loop check walks, in one statement however long the chain.
 */
export async function edgesFrom(db: PgDb, starts: readonly string[]): Promise<LoopEdge[]> {
  if (starts.length === 0) return [];
  const rows = (await db
    .prepare(
      `WITH RECURSIVE ${EDGES}, reach(id) AS (
         SELECT value FROM json_array_elements_text(?::json) AS value
         UNION
         SELECT e.to_id FROM edge e JOIN reach r ON e.from_id = r.id
       )
       SELECT ${EDGE_COLUMNS}
         FROM edge e JOIN reach r ON r.id = e.from_id
         JOIN todos f ON f.id = e.from_id JOIN todos t ON t.id = e.to_id
        ORDER BY e.at`,
    )
    .all(null, null, JSON.stringify([...new Set(starts)]))) as EdgeRow[];
  return rows.map(toEdge);
}

/**
 * The edges out of the one open todo whose id is `id`, a column of the walk
 * (AFK-1923): the same graph as `EDGES`, read from the todos a walk has
 * reached rather than built for the whole store first. Every branch finds
 * that todo by its key, so no level can be read for every open todo and
 * joined afterwards: its needs by `todo_needs`' key; its own unmet parked
 * wait's todo, by id or by the ref a Do's session name ends in; and, where
 * its live condition is a delivery wait, parked or the Backlog's, the open
 * fixes of its target's newest failed review where no later one passed,
 * which is `HELD_CTES`' hold for that one target.
 * `loops.test.ts` holds the two to the same edges.
 */
const outOf = (id: string) => `
    SELECT w.id AS from_id, w.ref AS from_ref, w.product_id AS from_product_id, o.id AS to_id, o.ref AS to_ref, o.product_id AS to_product_id,
           'need' AS kind, NULL::text AS label, n.created_at AS at, false AS awaits
      FROM todos w JOIN todo_needs n ON n.todo_id = w.id JOIN todos o ON o.id = n.needs_todo_id AND o.state = 'open'
     WHERE w.id = ${id} AND w.state = 'open'
    UNION ALL
    SELECT w.id, w.ref, w.product_id, b.id, b.ref, b.product_id, 'todo', NULL, ${WAIT_AT}, false
      FROM todos w JOIN todos b ON b.id = w.wait_on ->> 'todoId' AND b.id <> w.id AND b.state = 'open'
     WHERE w.id = ${id} AND ${PARKED} AND w.wait_on ->> 'kind' = 'todo'
    UNION ALL
    SELECT w.id, w.ref, w.product_id, b.id, b.ref, b.product_id, 'session', w.wait_on ->> 'name', ${WAIT_AT}, false
      FROM todos w JOIN todos b ON b.ref = ${SESSION_REF} AND b.id <> w.id AND b.state = 'open'
     WHERE w.id = ${id} AND ${PARKED} AND w.wait_on ->> 'kind' = 'session'
    UNION ALL
    SELECT w.id, w.ref, w.product_id, t.id, t.ref, t.product_id, 'delivery', ${DELIVERY_TARGET}, ${DELIVERY_AT}, NOT ${LIVE.parked}
      FROM todos w
      CROSS JOIN LATERAL (
        SELECT r.fix_todos, r.created_at FROM range_reviews r
         WHERE r.product_id = w.product_id AND r.target = ${DELIVERY_TARGET} AND r.state = 'failed'
         ORDER BY r.created_at DESC LIMIT 1
      ) h
      CROSS JOIN LATERAL jsonb_array_elements_text(h.fix_todos) AS x(ref)
      -- By its ref, unique across the store (LIMIT keeps it a lookup), then its product's.
      CROSS JOIN LATERAL (SELECT id, ref, product_id, state FROM todos WHERE ref = x.ref LIMIT 1) t
     WHERE w.id = ${id} AND ${DELIVERY}
       AND t.product_id = w.product_id AND t.state = 'open' AND t.id <> w.id
       AND NOT EXISTS (
         SELECT 1 FROM range_reviews p
          WHERE p.product_id = w.product_id AND p.target = ${DELIVERY_TARGET} AND p.state = 'passed' AND p.created_at > h.created_at
       )`;

/**
 * The open edges reachable from each of `starts` through open todos only
 * (AFK-1923): the part of the graph a parked card's chain runs along, for a
 * whole board in one statement however long its chains. Each level reads
 * only the edges out of the open todos the walk has reached, by their keys
 * (`outOf`), so neither the store's history of needs nor its other open
 * todos cost it anything; and a closed todo is a met wait, so the walk stops
 * at it.
 */
export async function openEdgesFrom(db: PgDb, starts: readonly string[]): Promise<LoopEdge[]> {
  if (starts.length === 0) return [];
  const rows = (await db
    .prepare(
      `WITH RECURSIVE walk AS (
         SELECT e.* FROM json_array_elements_text(?::json) AS s(id) CROSS JOIN LATERAL (${outOf("s.id")}) e
         UNION
         SELECT e.* FROM walk r CROSS JOIN LATERAL (${outOf("r.to_id")}) e
       )
       SELECT *, true AS open FROM walk ORDER BY at`,
    )
    .all(JSON.stringify([...new Set(starts)]))) as EdgeRow[];
  return rows.map(toEdge);
}

/**
 * For each of `starts` that already reaches `goal`, the path that does:
 * what a write making `goal` wait on that start would close into a loop.
 * One statement for them all; a start reaching nothing is absent.
 */
export async function loopsBack(db: PgDb, starts: readonly string[], goal: string): Promise<Map<string, LoopEdge[]>> {
  const out = new Map<string, LoopEdge[]>();
  const edges = await edgesFrom(db, starts.filter((s) => s !== goal));
  if (edges.length === 0) return out;
  for (const start of new Set(starts)) {
    const path = start === goal ? null : pathBetween(edges, start, goal);
    if (path) out.set(start, path);
  }
  return out;
}

/** Every edge whose ends are both open todos: the whole board's graph, for the loops standing in it. One statement. */
export async function openEdges(db: PgDb): Promise<LoopEdge[]> {
  const rows = (await db
    .prepare(
      `WITH ${EDGES}
       SELECT ${EDGE_COLUMNS}
         FROM edge e JOIN todos f ON f.id = e.from_id AND f.state = 'open' JOIN todos t ON t.id = e.to_id AND t.state = 'open'
        ORDER BY e.at`,
    )
    .all(null, null)) as EdgeRow[];
  return rows.map(toEdge);
}

/** The open fixes holding `target` on `productId` (AFK-2246), by id: where a delivery wait on it leads. One statement. */
export async function fixesHolding(db: PgDb, productId: string, target: string): Promise<string[]> {
  return (await db
    .prepare(`WITH ${HELD_CTES} SELECT todo_id FROM held_fix WHERE product_id = ? AND target = ? ORDER BY i`)
    .pluck()
    .all(null, null, productId, target)) as string[];
}
