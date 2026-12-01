import type { PgDb } from "./connection";
import { explorationSql } from "./sessions";

/**
 * One entry afk hands on to a product's product manager (AFK-10210): a
 * filing, or a change of title or body, that an exploration made on an open
 * todo of that product that is no ask and no trust todo.
 */
export interface HandOnEntry {
  /** The `todo_history` entry's id. */
  id: number;
  todoId: string;
  ref: string;
  title: string;
  /** `filed` for a filing; `changed` for a change of its title or body. */
  kind: "filed" | "changed";
  at: string;
  /** The exploration that made it. */
  sessionId: string;
  /** Whether that exploration's session is mid-turn now: starting, running, waiting on a permission, retrying or compacting. */
  midTurn: boolean;
  /** When afk last handed it on: null where it never has. */
  handedOnAt: string | null;
}

interface EntryRow {
  id: number | string;
  todo_id: string;
  ref: string;
  title: string;
  field: string;
  at: string;
  by_session_id: string;
  status: string | null;
  handed_on_at: string | null;
}

const iso = (t: string | null) => (t ? new Date(t).toISOString() : null);

const toEntry = (r: EntryRow): HandOnEntry => ({
  id: Number(r.id),
  todoId: r.todo_id,
  ref: r.ref,
  title: r.title,
  kind: r.field === "filed" ? "filed" : "changed",
  at: iso(r.at)!,
  sessionId: r.by_session_id,
  midTurn: !["idle", "ended", "error"].includes(r.status ?? "ended"),
  handedOnAt: iso(r.handed_on_at),
});

const floorKey = (productId: string) => `hand_on_floor:${productId}`;

/** The entries afk hands on: an exploration's filing or text change, on an open todo that is work. */
const HANDED = `h.field IN ('filed', 'title', 'body') AND h.by_kind = 'session'
  AND t.state = 'open' AND t.hold IS NULL AND ${explorationSql("s")}`;

/** No criteria cover the todo: none on it, and none on its epic. */
const UNCOVERED = `t.acceptance IS NULL
  AND NOT EXISTS (SELECT 1 FROM epics e WHERE e.id = t.epic_id AND e.acceptance IS NOT NULL)`;

/**
 * The hand-on's store (AFK-10210): which entries of `todo_history` afk has
 * told a product manager of, stamped on the entry itself, and each
 * product's floor, the history entry before which nothing is handed on, in
 * `settings`. The floor is written when the sweep first sees the product's
 * product manager on, so nothing written before that is told, and moves up
 * past entries no hand-on will ever take, so each tick reads only recent
 * history.
 */
export function makeHandOns(db: PgDb) {
  const floorOf = db.prepare("SELECT value FROM settings WHERE key = ?").pluck();
  const startFloor = db.prepare(
    `INSERT INTO settings (key, value) SELECT ?, coalesce(max(id), 0)::text FROM todo_history ON CONFLICT (key) DO NOTHING`,
  );
  const moveFloor = db.prepare("UPDATE settings SET value = ? WHERE key = ? AND value = ?");
  const dropFloor = db.prepare("DELETE FROM settings WHERE key = ?");
  const untold = db.prepare(
    `SELECT h.id, h.todo_id, t.ref, t.title, h.field, h.at, h.by_session_id, s.status, h.handed_on_at
       FROM todo_history h
       JOIN todos t ON t.id = h.todo_id
       JOIN sessions s ON s.id = h.by_session_id
      WHERE h.id > ? AND t.product_id = ? AND h.handed_on_at IS NULL AND ${HANDED}
      ORDER BY h.id`,
  );
  // The newest entry the floor may move past: one written before `settled`, since an entry is numbered as it is inserted and an older open transaction can still commit one below the newest.
  const settledUpTo = db.prepare("SELECT max(id) FROM todo_history WHERE id > ? AND at < ?::timestamptz").pluck();
  const uncoveredFilings = db.prepare(
    `SELECT h.id, h.todo_id, t.ref, t.title, h.field, h.at, h.by_session_id, s.status, h.handed_on_at
       FROM todos t
       JOIN todo_history h ON h.todo_id = t.id AND h.field = 'filed'
       JOIN sessions s ON s.id = h.by_session_id
      WHERE t.product_id = ? AND h.handed_on_at < ?::timestamptz AND ${HANDED} AND ${UNCOVERED}
      ORDER BY h.id`,
  );
  return {
    /** The product's floor, or null where the hand-on has never seen its product manager on. */
    async handOnFloor(productId: string): Promise<number | null> {
      const value = (await floorOf.get(floorKey(productId))) as string | undefined;
      return value === undefined ? null : Number(value);
    },

    /** Set the product's floor at the newest history entry, where it has none: nothing before it is ever handed on. */
    async startHandOnFloor(productId: string): Promise<void> {
      await startFloor.run(floorKey(productId));
    },

    /** Move the floor from `from` up to `to`, where it still reads `from`. */
    async moveHandOnFloor(productId: string, from: number, to: number): Promise<void> {
      if (to > from) await moveFloor.run(String(to), floorKey(productId), String(from));
    },

    /** Forget the floor: the product manager is off, so a later switch on starts afresh. */
    async dropHandOnFloor(productId: string): Promise<void> {
      await dropFloor.run(floorKey(productId));
    },

    /** Every entry above the floor that afk hands on and never has, oldest first. */
    async untoldHandOns(productId: string, floor: number): Promise<HandOnEntry[]> {
      return ((await untold.all(floor, productId)) as EntryRow[]).map(toEntry);
    },

    /** The newest entry above the floor written before `settled`, or null. */
    async settledHistoryUpTo(floor: number, settled: string): Promise<number | null> {
      const id = (await settledUpTo.get(floor, settled)) as number | string | null;
      return id === null || id === undefined ? null : Number(id);
    },

    /** The filings afk last handed on before `before` whose open todo no criteria cover yet, oldest first. */
    async uncoveredHandOns(productId: string, before: string): Promise<HandOnEntry[]> {
      return ((await uncoveredFilings.all(productId, before)) as EntryRow[]).map(toEntry);
    },

    /**
     * Stamp these entries handed on at `at`, each where it still reads the
     * stamp it was read with (`prev`, null where never handed on): those
     * claimed, so two ticks never tell one twice.
     */
    async claimHandOns(entries: { id: number; prev: string | null }[], at: string): Promise<number[]> {
      if (entries.length === 0) return [];
      return ((await db
        .prepare(
          `UPDATE todo_history h SET handed_on_at = ?::timestamptz
             FROM json_to_recordset(?::json) AS c(id bigint, prev text)
            WHERE h.id = c.id AND h.handed_on_at IS NOT DISTINCT FROM c.prev::timestamptz
            RETURNING h.id`,
        )
        .pluck()
        .all(at, JSON.stringify(entries))) as (number | string)[]).map(Number);
    },

    /**
     * Put each claim at `at` back to the stamp it took over, where it still
     * reads `at`. An entry back to never handed on lowers its product's floor
     * below it, where the floor has passed it, so the next tick tells it
     * again. How many went back.
     */
    async unclaimHandOns(entries: { id: number; prev: string | null }[], at: string): Promise<number> {
      if (entries.length === 0) return 0;
      const back = (await db
        .prepare(
          `UPDATE todo_history h SET handed_on_at = c.prev::timestamptz
             FROM json_to_recordset(?::json) AS c(id bigint, prev text)
            WHERE h.id = c.id AND h.handed_on_at = ?::timestamptz
            RETURNING h.id, c.prev`,
        )
        .all(JSON.stringify(entries), at)) as { id: number | string; prev: string | null }[];
      const untold = back.filter((r) => r.prev === null).map((r) => Number(r.id));
      if (untold.length > 0) {
        await db
          .prepare(
            `UPDATE settings s SET value = LEAST(s.value::bigint, m.low)::text
               FROM (SELECT 'hand_on_floor:' || t.product_id AS key, min(h.id) - 1 AS low
                       FROM todo_history h JOIN todos t ON t.id = h.todo_id
                      WHERE h.id IN (SELECT value::bigint FROM json_array_elements_text(?::json) AS value)
                      GROUP BY t.product_id) m
              WHERE s.key = m.key`,
          )
          .run(JSON.stringify(untold));
      }
      return back.length;
    },
  };
}

export type HandOns = ReturnType<typeof makeHandOns>;
