import type { PgDb } from "./connection";
import type { Epic, TodoActor } from "../domain/todos";
import { BY_SET, byParam } from "./todo-history";
import type { OrderEpic, Placement, RowKey, RowMove, RowSpot, ScopedExploration } from "../domain/roadmap";

interface PlacementRow {
  product_id: string;
  key: string;
  position: number | string | null;
  placed_at: string | null;
  iced_at: string | null;
  moved_by: string | null;
  moved_at: string | null;
  moved_back_why: string | null;
  moved_by_session_id?: string | null;
  moved_on_answer?: string | null;
}

function toPlacement(r: PlacementRow): Placement {
  return {
    productId: r.product_id,
    key: r.key,
    position: r.position === null ? null : Number(r.position),
    placedAt: r.placed_at,
    icedAt: r.iced_at,
    movedBy: r.moved_by === "person" || r.moved_by === "product_manager" || r.moved_by === "exploration" ? r.moved_by : null,
    movedAt: r.moved_at,
    movedBackWhy: r.moved_back_why,
    movedBySessionId: r.moved_by_session_id ?? null,
    movedOnAnswer: r.moved_on_answer ?? null,
  };
}

/** One milestone as the roadmap's list reads it (AFK-12522). */
export interface RoadmapMilestoneFacts {
  id: string;
  ref: string;
  title: string;
  state: "open" | "closed";
  closedAt: string | null;
  createdAt: string;
  roadmapPosition: number | null;
  criteria: string | null;
}

/** What `orderItems` reads (AFK-3591). */
export interface OrderItemReads {
  journeys: { id: string; ref: string; title: string; productId: string }[];
  /** Each open todo and a journey it names. */
  naming: { todoId: string; journeyId: string }[];
  journeyDone: { productId: string; journeyId: string; n: number }[];
  epicDone: { productId: string; epicId: string; n: number }[];
  milestoneDone: { productId: string; milestoneId: string; n: number }[];
}

/**
 * What a person did to each product's Roadmap rows (AFK-1184, ADR 0084):
 * a row's place in the hand order, its first placing and its ice. A row
 * with no record is held.
 * What a row is, and everything derived from these, is `order.ts`'s.
 *
 * Positions are reals, so a move writes one row: a place between two rows
 * is the mean of theirs.
 */
export function makeRoadmap(db: PgDb) {
  /** Every placement on these products, or on every product. */
  async function listPlacements(productIds?: string[]): Promise<Placement[]> {
    const ids = productIds ? JSON.stringify(productIds) : null;
    const rows = (await db
      .prepare(
        `SELECT product_id, key, position, placed_at, iced_at, moved_by, moved_at, moved_back_why, moved_by_session_id, moved_on_answer FROM roadmap_rows
          WHERE (?::json IS NULL OR product_id IN (SELECT json_array_elements_text(?::json)))
          ORDER BY product_id, position NULLS LAST, key`,
      )
      .all(ids, ids)) as PlacementRow[];
    return rows.map(toPlacement);
  }

  /** The position a spot names, read in the statement's own terms. */
  async function positionFor(productId: string, key: RowKey, spot: RowSpot): Promise<number> {
    if (spot === "end" || spot === "front") {
      const row = (await db
        .prepare(
          `SELECT ${spot === "end" ? "MAX(position) + 1" : "MIN(position) - 1"} AS p FROM roadmap_rows
            WHERE product_id = ? AND position IS NOT NULL AND key <> ?`,
        )
        .get(productId, key)) as { p: number | string | null } | undefined;
      return row?.p === null || row?.p === undefined ? 1 : Number(row.p);
    }
    const row = (await db
      .prepare(
        `SELECT b.position AS at,
                (SELECT MAX(position) FROM roadmap_rows
                  WHERE product_id = b.product_id AND position < b.position AND key <> ?) AS prev
           FROM roadmap_rows b WHERE b.product_id = ? AND b.key = ? AND b.position IS NOT NULL`,
      )
      .get(key, productId, spot.before)) as { at: number | string; prev: number | string | null } | undefined;
    if (!row) return positionFor(productId, key, "end");
    const at = Number(row.at);
    return row.prev === null ? at - 1 : (Number(row.prev) + at) / 2;
  }

  /**
   * Place a row in the hand order, or move it there. It is no longer iced,
   * and its first placing is stamped. Who moved it is stamped too, with the
   * why where the product manager moved it back (AFK-1190); any later move
   * replaces both.
   */
  async function placeRow(by: TodoActor | null, productId: string, key: RowKey, spot: RowSpot = "end", move: RowMove | null = { by: "person" }): Promise<Placement> {
    const position = await positionFor(productId, key, spot);
    const row = (await db
      .prepare(
        `INSERT INTO roadmap_rows (product_id, key, position, placed_at, moved_by, moved_at, moved_back_why, moved_by_session_id, moved_on_answer)
           SELECT ?, ?, ?::double precision, statement_timestamp(), ?, statement_timestamp(), ?, ?, ? WHERE ${BY_SET}
         ON CONFLICT (product_id, key) DO UPDATE
           SET position = EXCLUDED.position, iced_at = NULL,
               placed_at = COALESCE(roadmap_rows.placed_at, EXCLUDED.placed_at),
               moved_by = EXCLUDED.moved_by, moved_at = EXCLUDED.moved_at, moved_back_why = EXCLUDED.moved_back_why,
               moved_by_session_id = EXCLUDED.moved_by_session_id, moved_on_answer = EXCLUDED.moved_on_answer
         RETURNING *`,
      )
      .get(productId, key, position, move?.by ?? null, move?.why ?? null, move?.sessionId ?? null, move?.answer ?? null, byParam(by))) as PlacementRow;
    return toPlacement(row);
  }

  /** Take a row out of the hand order: it is held again, in *Not placed yet*. */
  async function unplaceRow(by: TodoActor | null, productId: string, key: RowKey, move: RowMove = { by: "person" }): Promise<void> {
    await db
      .prepare(
        `UPDATE roadmap_rows SET position = NULL, moved_by = ?, moved_at = statement_timestamp(), moved_back_why = ?,
                moved_by_session_id = ?, moved_on_answer = ?
          WHERE product_id = ? AND key = ? AND ${BY_SET}`,
      )
      .run(move.by, move.why ?? null, move.sessionId ?? null, move.answer ?? null, productId, key, byParam(by));
  }

  /**
   * The product manager moved a row back without moving it (AFK-1190): it
   * placed an epic ahead of a row a person moved last. The row keeps its
   * place and takes the why, as a row it moved itself does.
   */
  async function markRowMovedBack(productId: string, key: RowKey, why: string): Promise<void> {
    await db
      .prepare(
        `UPDATE roadmap_rows SET moved_by = 'product_manager', moved_at = statement_timestamp(), moved_back_why = ?
          WHERE product_id = ? AND key = ?`,
      )
      .run(why, productId, key);
  }

  /** Ice a row, or thaw it: an iced row starts nothing, and a thawed one is back where it was. */
  async function setRowIced(by: TodoActor | null, productId: string, key: RowKey, on: boolean): Promise<void> {
    if (on) {
      await db
        .prepare(
          `INSERT INTO roadmap_rows (product_id, key, iced_at) SELECT ?, ?, statement_timestamp() WHERE ${BY_SET}
           ON CONFLICT (product_id, key) DO UPDATE SET iced_at = statement_timestamp()`,
        )
        .run(productId, key, byParam(by));
    } else {
      await db.prepare(`UPDATE roadmap_rows SET iced_at = NULL WHERE product_id = ? AND key = ? AND ${BY_SET}`).run(productId, key, byParam(by));
    }
  }

  /** Put a todo in its product's upkeep order, at the end or the front, or take it out with null. */
  async function setUpkeepPosition(by: TodoActor | null, todoId: string, spot: "end" | "front" | null): Promise<void> {
    if (spot === null) {
      await db.prepare(`UPDATE todos SET upkeep_position = NULL WHERE id = ? AND ${BY_SET}`).run(todoId, byParam(by));
      return;
    }
    await db
      .prepare(
        `UPDATE todos t SET upkeep_position = COALESCE(
           (SELECT ${spot === "end" ? "MAX(o.upkeep_position) + 1" : "MIN(o.upkeep_position) - 1"} FROM todos o
             WHERE o.product_id = t.product_id AND o.state = 'open' AND o.upkeep_position IS NOT NULL AND o.id <> t.id), 1)
          WHERE t.id = ? AND t.state = 'open' AND ${BY_SET}`,
      )
      .run(todoId, byParam(by));
  }

  /**
   * Mark a todo a milestone, or clear the mark (AFK-2676): `milestone_at`
   * (AFK-3599). A milestone newly marked has no row, so it waits in *Not
   * placed yet* until someone places it, and clearing the mark deletes its
   * row (AFK-3591).
   */
  async function setMilestone(by: TodoActor | null, todoId: string, on: boolean): Promise<void> {
    if (!on) {
      await db.transaction(async () => {
        await db.prepare(`UPDATE todos SET milestone_at = NULL WHERE id = ? AND ${BY_SET}`).run(todoId, byParam(by));
        await db.prepare(`DELETE FROM roadmap_rows WHERE key = ? AND ${BY_SET}`).run(`milestone:${todoId}`, byParam(by));
      })();
      return;
    }
    await db.prepare(`UPDATE todos SET milestone_at = statement_timestamp() WHERE id = ? AND milestone_at IS NULL AND ${BY_SET}`).run(todoId, byParam(by));
  }

  /**
   * A milestone's place in the roadmap's order, 1 first (AFK-12521): the
   * product manager writes it, placed or waiting for work, so a list of the
   * roadmap's milestones reads them in that order. Null clears it.
   */
  async function setRoadmapPosition(todoId: string, position: number | null): Promise<void> {
    await db.prepare("UPDATE todos SET roadmap_position = ? WHERE id = ? AND milestone_at IS NOT NULL").run(position, todoId);
  }

  /** Each of a product's milestones' place in the roadmap's order, where one is written, by todo id (AFK-12521). */
  async function roadmapPositions(productId: string): Promise<Map<string, number>> {
    const rows = (await db
      .prepare("SELECT id, roadmap_position FROM todos WHERE product_id = ? AND milestone_at IS NOT NULL AND roadmap_position IS NOT NULL")
      .all(productId)) as { id: string; roadmap_position: number | string }[];
    return new Map(rows.map((r) => [r.id, Number(r.roadmap_position)]));
  }

  /**
   * A product's milestones as the roadmap's list reads them (AFK-12522): the
   * open ones and those closed done, each with its criteria, for the
   * journeys its `Journey:` line names, and its place in the roadmap's order.
   * One closed as won't do is left out.
   */
  async function roadmapMilestoneFacts(productId: string): Promise<RoadmapMilestoneFacts[]> {
    return (await db
      .prepare(
        `SELECT id, ref, title, state, closed_at AS "closedAt", created_at AS "createdAt",
                roadmap_position AS "roadmapPosition", acceptance AS criteria
           FROM todos
          WHERE product_id = ? AND milestone_at IS NOT NULL AND (state = 'open' OR outcome = 'done')
          ORDER BY created_at, id`,
      )
      .all(productId) as (Omit<RoadmapMilestoneFacts, "roadmapPosition"> & { roadmapPosition: number | string | null })[]).map((r) => ({
      ...r,
      roadmapPosition: r.roadmapPosition === null ? null : Number(r.roadmapPosition),
    }));
  }

  /**
   * Each of these milestones' needs down its closure, counted closed done and
   * still open, as a reached milestone's bar reads them (AFK-12522): a need
   * closed as won't do is walked no further and counted in neither. Ids and
   * states alone, so the read stays narrow however much the closure holds;
   * a milestone with no needs is left out.
   */
  async function closureCounts(milestoneIds: readonly string[]): Promise<Map<string, { done: number; open: number }>> {
    if (milestoneIds.length === 0) return new Map();
    const rows = (await db
      .prepare(
        `WITH RECURSIVE down(start, id) AS (
           SELECT n.todo_id, n.needs_todo_id FROM todo_needs n
            WHERE n.todo_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
           UNION
           SELECT d.start, n.needs_todo_id FROM down d
             JOIN todos t ON t.id = d.id AND (t.state = 'open' OR t.outcome IS DISTINCT FROM 'wont_do')
             JOIN todo_needs n ON n.todo_id = t.id
         )
         SELECT d.start AS id,
                count(*) FILTER (WHERE t.state = 'closed' AND t.outcome = 'done') AS done,
                count(*) FILTER (WHERE t.state = 'open') AS open
           FROM (SELECT DISTINCT start, id FROM down WHERE id <> start) d
           JOIN todos t ON t.id = d.id
          GROUP BY d.start`,
      )
      .all(JSON.stringify([...new Set(milestoneIds)]))) as { id: string; done: number | string; open: number | string }[];
    return new Map(rows.map((r) => [r.id, { done: Number(r.done), open: Number(r.open) }]));
  }

  /** The open milestones of a product, oldest filed first (AFK-2676): their order is their rows' since AFK-3591. */
  async function listMilestoneIds(productId: string): Promise<string[]> {
    const rows = (await db
      .prepare(
        `SELECT id FROM todos WHERE product_id = ? AND state = 'open' AND milestone_at IS NOT NULL
          ORDER BY created_at, id`,
      )
      .all(productId)) as { id: string }[];
    return rows.map((r) => r.id);
  }

  /**
   * Write upkeep's order as the Delivery lead gives it (AFK-1189): these
   * todos first, in this order, then whatever was in the order before and
   * is not named, keeping its own order. Only open todos on this product
   * move; the caller says which are upkeep's. Those in `drop` leave the
   * order first (AFK-2930: below upkeep's floor).
   *
   * The renumbering is one statement, naming to the history (AFK-3142) the
   * todos the Delivery lead placed: those are the moves, and the rest it
   * shifts to keep their order write nothing.
   */
  async function setUpkeepOrder(by: TodoActor | null, productId: string, todoIds: string[], drop: string[] = []): Promise<void> {
    await db.transaction(async () => {
      // A todo below upkeep's floor leaves the order (AFK-2930).
      for (const id of drop) {
        await db.prepare(`UPDATE todos SET upkeep_position = NULL WHERE id = ? AND product_id = ? AND ${BY_SET}`).run(id, productId, byParam(by));
      }
      const before = ((await db
        .prepare(
          `SELECT id FROM todos WHERE product_id = ? AND state = 'open' AND upkeep_position IS NOT NULL ORDER BY upkeep_position, id`,
        )
        .all(productId)) as { id: string }[]).map((r) => r.id);
      const named = new Set(todoIds);
      const order = [...todoIds, ...before.filter((id) => !named.has(id))];
      if (order.length === 0) return;
      // "-" names no todo: with none placed, every shift is a renumbering's.
      await db
        .prepare(
          `UPDATE todos t SET upkeep_position = o.n
             FROM json_array_elements_text(?::json) WITH ORDINALITY AS o(id, n)
            WHERE t.id = o.id AND t.product_id = ? AND t.state = 'open' AND ${BY_SET}`,
        )
        .run(JSON.stringify(order), productId, byParam(by, todoIds.length > 0 ? todoIds : ["-"]));
    })();
  }

  /** Upkeep's share of a product's line, in percent. */
  async function setUpkeepShare(productId: string, share: number): Promise<void> {
    if (!Number.isInteger(share) || share < 0 || share > 100) throw new Error("upkeep's share is a whole percent from 0 to 100");
    await db.prepare("UPDATE products SET upkeep_share = ? WHERE id = ?").run(share, productId);
  }

  /** A product's pace in dollars a day, or null to hold it to none (AFK-1187). */
  async function setPace(productId: string, usdPerDay: number | null): Promise<void> {
    if (usdPerDay !== null && (!Number.isFinite(usdPerDay) || usdPerDay < 0)) throw new Error("a pace is a number of dollars a day, at least 0");
    await db.prepare("UPDATE products SET pace_usd_per_day = ? WHERE id = ?").run(usdPerDay, productId);
  }

  /**
   * The explorations that filed these sessions' todos, by id: a product or
   * client session with no job written on its row (`jobOf`).
   */
  async function explorationsAmong(sessionIds: string[]): Promise<Map<string, ScopedExploration>> {
    if (sessionIds.length === 0) return new Map();
    const rows = (await db
      .prepare(
        `SELECT id, ref, title, altitude, attach_id FROM sessions
          WHERE id IN (SELECT json_array_elements_text(?::json)) AND altitude IN ('product', 'client') AND mode IS NULL`,
      )
      .all(JSON.stringify(sessionIds))) as { id: string; ref: string | null; title: string; altitude: "product" | "client"; attach_id: string }[];
    // Where each is attached comes with it, so its sight needs no read of its own (AFK-2365).
    return new Map(rows.map((r) => [r.id, { id: r.id, ref: r.ref, title: r.title, altitude: r.altitude, attachId: r.attach_id }]));
  }

  /** The epics among these ids, as the order needs them. */
  async function orderEpics(epicIds: string[]): Promise<Map<string, OrderEpic>> {
    if (epicIds.length === 0) return new Map();
    const rows = (await db
      .prepare(
        `SELECT id, ref, product_id, title, label, colour, creator_session_id FROM epics
          WHERE id IN (SELECT json_array_elements_text(?::json))`,
      )
      .all(JSON.stringify(epicIds))) as { id: string; ref: string; product_id: string; title: string; label: string | null; colour: Epic["colour"]; creator_session_id: string | null }[];
    return new Map(
      rows.map((r) => [
        r.id,
        { id: r.id, ref: r.ref, productId: r.product_id, title: r.title, label: r.label, colour: r.colour, creatorSessionId: r.creator_session_id },
      ]),
    );
  }

  /**
   * What the order's items are read from besides the todos (AFK-3591): the
   * journeys on these products that aren't retired; which open todo names
   * which, on a `Journey:` line of its criteria, or its epic's where it has
   * none, as `journeysNamed` reads them (`afk_names_journey`), but for the
   * journey recorder's fix todos, which are upkeep (AFK-7101); and the done
   * each journey, each epic and each open milestone counts. A journey counts
   * the todos closed as done that name it, an epic its members closed as
   * done, and a milestone those in its needs closure on its own product,
   * walked through closed work as `closureEdges` walks it.
   *
   * None of it reads closed work at large (AFK-3788): a journey's done is
   * kept on its row by the store's triggers, an epic's is counted only for
   * an epic with open work on these products, which is all the order makes
   * a row of, and a milestone's walk starts from the open ones. So its work
   * follows the open work, however much has closed.
   */
  async function orderItems(productIds: string[]): Promise<OrderItemReads> {
    if (productIds.length === 0) return { journeys: [], naming: [], journeyDone: [], epicDone: [], milestoneDone: [] };
    // One statement, so the order's read, which every tick and nudge makes, pays one round trip for them all.
    const row = (await db
      .prepare(
        `WITH RECURSIVE ids AS (SELECT json_array_elements_text(?::json) AS id),
         live AS (SELECT id, ref, title, product_id, created_at, done FROM journeys WHERE state <> 'retired' AND product_id IN (SELECT id FROM ids)),
         open AS (SELECT id, product_id, epic_id, acceptance, creator_part FROM todos WHERE state = 'open' AND product_id IN (SELECT id FROM ids)),
         down(start, id) AS (
           SELECT m.id, n.needs_todo_id FROM todos m JOIN todo_needs n ON n.todo_id = m.id
            WHERE m.state = 'open' AND m.milestone_at IS NOT NULL AND m.product_id IN (SELECT id FROM ids)
           UNION
           SELECT d.start, n.needs_todo_id FROM down d
             JOIN todos t ON t.id = d.id AND (t.state = 'open' OR t.outcome IS DISTINCT FROM 'wont_do')
             JOIN todo_needs n ON n.todo_id = t.id
         )
         SELECT
           (SELECT coalesce(json_agg(json_build_object('id', id, 'ref', ref, 'title', title, 'productId', product_id) ORDER BY created_at, ref), '[]') FROM live) AS journeys,
           (SELECT coalesce(json_agg(json_build_object('todoId', t.id, 'journeyId', j.id) ORDER BY j.created_at, j.ref), '[]')
              FROM live j JOIN open t ON t.product_id = j.product_id LEFT JOIN epics e ON e.id = t.epic_id
             WHERE t.creator_part IS DISTINCT FROM 'journey_recorder' AND afk_names_journey(coalesce(t.acceptance, e.acceptance), j.ref)) AS naming,
           (SELECT coalesce(json_agg(json_build_object('productId', product_id, 'journeyId', id, 'n', done)), '[]') FROM live WHERE done > 0) AS journey_done,
           (SELECT coalesce(json_agg(json_build_object('productId', o.product_id, 'epicId', o.epic_id, 'n', x.n)), '[]')
              FROM (SELECT DISTINCT product_id, epic_id FROM open WHERE epic_id IS NOT NULL) o
              CROSS JOIN LATERAL (SELECT count(*) AS n FROM todos c
                                   WHERE c.epic_id = o.epic_id AND c.product_id = o.product_id
                                     AND c.state = 'closed' AND c.outcome = 'done' AND c.milestone_at IS NULL) x
             WHERE x.n > 0) AS epic_done,
           (SELECT coalesce(json_agg(json_build_object('productId', x.product_id, 'milestoneId', x.start, 'n', x.n)), '[]')
              FROM (SELECT d.start, m.product_id, count(DISTINCT d.id) AS n FROM down d
                      JOIN todos t ON t.id = d.id JOIN todos m ON m.id = d.start
                     WHERE t.state = 'closed' AND t.outcome = 'done' AND t.product_id = m.product_id AND d.id <> d.start
                     GROUP BY d.start, m.product_id) x) AS milestone_done`,
      )
      .get(JSON.stringify(productIds))) as Record<"journeys" | "naming" | "journey_done" | "epic_done" | "milestone_done", unknown>;
    // The driver hands json back parsed, PGlite as text.
    const read = <T,>(v: unknown): T[] => (typeof v === "string" ? JSON.parse(v) : v) as T[];
    const counted = <T extends { n: number | string }>(rows: T[]) => rows.map((r) => ({ ...r, n: Number(r.n) }));
    return {
      journeys: read(row.journeys),
      naming: read(row.naming),
      journeyDone: counted(read(row.journey_done)),
      epicDone: counted(read(row.epic_done)),
      milestoneDone: counted(read(row.milestone_done)),
    };
  }

  return {
    orderItems,
    listPlacements,
    placeRow,
    unplaceRow,
    markRowMovedBack,
    setRowIced,
    setUpkeepPosition,
    setMilestone,
    setRoadmapPosition,
    roadmapPositions,
    listMilestoneIds,
    roadmapMilestoneFacts,
    closureCounts,
    setUpkeepOrder,
    setUpkeepShare,
    setPace,
    explorationsAmong,
    orderEpics,
  };
}
