import type { PgDb } from "./connection";
import type { PersonState } from "../domain/person-state";

/**
 * A person's state on an Ask or a request as the store keeps it (AFK-14300,
 * part G of AFK-14150's plan): one nullable jsonb on the todo's own row,
 * `person_state`, read beside the todo as an Ask's team is (`ask-teams.ts`).
 */

const IDS = "(SELECT value FROM json_array_elements_text(?::json) AS value)";

export function makePersonStates(db: PgDb) {
  /** The state on each of these todos, by id; a todo nobody set one on is absent. */
  async function personStates(todoIds: readonly string[]): Promise<Map<string, PersonState>> {
    if (todoIds.length === 0) return new Map();
    const rows = (await db.prepare(`SELECT id, person_state::text AS s FROM todos WHERE id IN ${IDS} AND person_state IS NOT NULL`).all(JSON.stringify(todoIds))) as { id: string; s: string }[];
    return new Map(rows.map((r) => [r.id, JSON.parse(r.s) as PersonState]));
  }

  /**
   * Change one todo's state as `change` decides from what stands, its row
   * locked until the write, so a press and afk's own write never cross. Only
   * an open Ask or request takes one. `change` returns undefined to leave it
   * as it is. Resolves to the state written, or undefined where nothing was.
   */
  async function changePersonState(todoId: string, change: (now: PersonState | null) => PersonState | null | undefined): Promise<PersonState | null | undefined> {
    return await db.transaction(async () => {
      const row = (await db.prepare("SELECT person_state::text AS s FROM todos WHERE id = ? AND state = 'open' AND hold IN ('ask', 'request') FOR UPDATE").get(todoId)) as { s: string | null } | undefined;
      if (!row) return undefined;
      const next = change(row.s ? (JSON.parse(row.s) as PersonState) : null);
      if (next === undefined) return undefined;
      await db.prepare("UPDATE todos SET person_state = ?::jsonb WHERE id = ?").run(next === null ? null : JSON.stringify(next), todoId);
      return next;
    })();
  }

  /** The open Ask a filing session writes a team's request for (AFK-14300), by the session's id; null where it writes for none. */
  async function askFiledBy(sessionId: string): Promise<string | null> {
    const row = (await db
      .prepare("SELECT id FROM todos WHERE hold IS NOT NULL AND state = 'open' AND hold = 'ask' AND person_state->'writing'->>'sessionId' = ? LIMIT 1")
      .get(sessionId)) as { id: string } | undefined;
    return row?.id ?? null;
  }

  /** The open Asks whose block on a team waits on this request, by id. */
  async function asksBlockedOn(requestId: string): Promise<string[]> {
    const rows = (await db
      .prepare("SELECT id FROM todos WHERE hold IS NOT NULL AND state = 'open' AND hold = 'ask' AND person_state->>'state' = 'blocked' AND person_state->'block'->'request'->>'id' = ?")
      .all(requestId)) as { id: string }[];
    return rows.map((r) => r.id);
  }

  return { personStates, changePersonState, askFiledBy, asksBlockedOn };
}
