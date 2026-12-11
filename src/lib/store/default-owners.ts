import type { PgDb } from "./connection";
import type { Actor } from "../domain/jobs";
import type { TodoActor } from "../domain/todos";
import { BY_SET, byParam } from "./todo-history";
import { TAKES_NO_DEFAULT_OWNER } from "../domain/sessions";

/**
 * A product's default owner (AFK-13838): the person who owns from the start
 * what agents file there with no person behind it. The filing rule and the
 * session rule read it where they write an owner (`todo-writes.ts`,
 * `createSession`); this area keeps the setting, and finds the open work
 * nobody owns that setting it moves (`owners.ts`'s `setDefaultOwner`).
 */

/** The jobs a product's session takes no default owner for, as SQL's list: nobody answers them. */
const UNOWNABLE = TAKES_NO_DEFAULT_OWNER.map((m) => `'${m}'`).join(", ");

/** A product's open todos nobody owns, its id the one parameter. */
const UNOWNED_TODOS = "product_id = ? AND state = 'open' AND owner_person_id IS NULL";

/** A product's sessions no person owns that a default owner takes, not yet ended, its id the one parameter. */
const UNOWNED_SESSIONS = `altitude = 'product' AND attach_id = ? AND owner_person_id IS NULL AND status <> 'ended'
  AND (mode IS NULL OR mode NOT IN (${UNOWNABLE}))`;

/**
 * The product's default owner, or null where it names none or there is no
 * such product. Plain, so the sessions area reads it where a session is born
 * without a second instance of this area.
 */
export async function defaultOwnerIn(db: PgDb, productId: string): Promise<Actor | null> {
  const row = (await db
    .prepare("SELECT default_owner_person_id AS id, default_owner_person_name AS name FROM products WHERE id = ?")
    .get(productId)) as { id: string | null; name: string | null } | undefined;
  return row?.id ? { id: row.id, name: row.name ?? "" } : null;
}

export function makeDefaultOwners(db: PgDb) {
  /** As `defaultOwnerIn`, on this area's connection. */
  async function defaultOwnerOf(productId: string): Promise<Actor | null> {
    return await defaultOwnerIn(db, productId);
  }

  /**
   * Whose a session's filing on a product makes the todo, in one statement:
   * the session's work owner (its todo's for a Do, its own otherwise, as
   * `ownerOfSessionWork` reads it), else the product's default owner; null
   * where neither names anyone.
   */
  async function filingOwnerOf(sessionId: string, productId: string): Promise<Actor | null> {
    const row = (await db
      .prepare(
        `WITH work AS (
           SELECT CASE WHEN s.altitude = 'todo' THEN t.owner_person_id ELSE s.owner_person_id END AS id,
                  CASE WHEN s.altitude = 'todo' THEN t.owner_person_name ELSE s.owner_person_name END AS name
             FROM sessions s LEFT JOIN todos t ON s.altitude = 'todo' AND t.id = s.attach_id
            WHERE s.id = ?
         )
         SELECT COALESCE(w.id, p.default_owner_person_id) AS id,
                CASE WHEN w.id IS NOT NULL THEN w.name ELSE p.default_owner_person_name END AS name
           FROM products p LEFT JOIN work w ON true
          WHERE p.id = ?`,
      )
      .get(sessionId, productId)) as { id: string | null; name: string | null } | undefined;
    return row?.id ? { id: row.id, name: row.name ?? "" } : null;
  }

  /** Name the product's default owner, or nobody. Says whether there was a product to write. */
  async function writeDefaultOwner(productId: string, owner: Actor | null): Promise<boolean> {
    const res = await db
      .prepare("UPDATE products SET default_owner_person_id = ?, default_owner_person_name = ? WHERE id = ?")
      .run(owner?.id ?? null, owner?.name ?? null, productId);
    return res.changes > 0;
  }

  /**
   * Give the product's open work that nobody owns to its new default owner,
   * in one transaction whatever its size: its open todos, asks among them,
   * each todo's history recording `by`'s change, and its sessions no person
   * started that haven't ended, each kind of session a default owner takes
   * from the start. What moved, and the live sessions to tell: those moved,
   * and the live Dos on the todos moved, which read their todo's owner. Work
   * someone took meanwhile is left with them, as `onlyIfUnowned` leaves it.
   */
  async function moveUnowned(
    by: TodoActor | null,
    productId: string,
    owner: Actor,
  ): Promise<{ todos: number; sessions: number; tell: string[] }> {
    return await db.transaction(async () => {
      const todos = (await db
        .prepare(`UPDATE todos SET owner_person_id = ?, owner_person_name = ? WHERE ${UNOWNED_TODOS} AND ${BY_SET} RETURNING id`)
        .all(owner.id, owner.name, productId, byParam(by))) as { id: string }[];
      const sessions = (await db
        .prepare(`UPDATE sessions SET owner_person_id = ?, owner_person_name = ? WHERE ${UNOWNED_SESSIONS} RETURNING id`)
        .all(owner.id, owner.name, productId)) as { id: string }[];
      const dos = (await db
        .prepare(
          `SELECT id FROM sessions WHERE altitude = 'todo' AND status <> 'ended'
              AND attach_id IN (SELECT json_array_elements_text(?::json)) ORDER BY created_at, id`,
        )
        .all(JSON.stringify(todos.map((t) => t.id)))) as { id: string }[];
      return { todos: todos.length, sessions: sessions.length, tell: [...sessions.map((r) => r.id), ...dos.map((r) => r.id)] };
    })();
  }

  /**
   * The work `moveUnowned` would move, counted in one statement: what the
   * confirmation says setting one would move. `dos` counts the live Dos on
   * those todos, which move with them, for the confirmation's word on an
   * account (AFK-1053).
   */
  async function unownedCounts(productId: string): Promise<{ todos: number; sessions: number; dos: number }> {
    const row = (await db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM todos WHERE ${UNOWNED_TODOS}) AS todos,
                (SELECT COUNT(*) FROM sessions WHERE ${UNOWNED_SESSIONS}) AS sessions,
                (SELECT COUNT(*) FROM sessions s WHERE s.altitude = 'todo' AND s.status <> 'ended'
                    AND s.attach_id IN (SELECT id FROM todos WHERE ${UNOWNED_TODOS})) AS dos`,
      )
      .get(productId, productId, productId)) as { todos: number | string; sessions: number | string; dos: number | string };
    return { todos: Number(row.todos), sessions: Number(row.sessions), dos: Number(row.dos) };
  }

  return { defaultOwnerOf, filingOwnerOf, writeDefaultOwner, moveUnowned, unownedCounts };
}
