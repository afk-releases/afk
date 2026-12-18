import type { PgDb } from "./connection";
import type { PersonState } from "../domain/person-state";
import { lockTeamIn } from "./team-lock";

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
      const row = await lockedState(todoId);
      return row ? await write(todoId, row.s, change) : undefined;
    })();
  }

  /**
   * Block one todo on a team, as `changePersonState` changes it, behind the
   * team's lock (`lockTeamIn`, AFK-14504), so a removal either waits for the
   * block, then finds it and refuses, or the block finds no team. False,
   * nothing written, where the team has gone.
   */
  async function changeTeamBlock(todoId: string, teamId: string, change: (now: PersonState | null) => PersonState): Promise<PersonState | undefined | false> {
    return await db.transaction(async () => {
      const row = await lockedState(todoId);
      if (!row) return undefined;
      if (!(await lockTeamIn(db, teamId))) return false;
      return (await write(todoId, row.s, change)) ?? undefined;
    })();
  }

  /** The todo's state, its row held FOR UPDATE, where it is an open Ask or request. */
  async function lockedState(todoId: string): Promise<{ s: string | null } | undefined> {
    return (await db.prepare("SELECT person_state::text AS s FROM todos WHERE id = ? AND state = 'open' AND hold IN ('ask', 'request') FOR UPDATE").get(todoId)) as { s: string | null } | undefined;
  }

  /** Write what `change` makes of the state that stands; undefined from it writes nothing. */
  async function write(todoId: string, s: string | null, change: (now: PersonState | null) => PersonState | null | undefined): Promise<PersonState | null | undefined> {
    const next = change(s ? (JSON.parse(s) as PersonState) : null);
    if (next === undefined) return undefined;
    await db.prepare("UPDATE todos SET person_state = ?::jsonb WHERE id = ?").run(next === null ? null : JSON.stringify(next), todoId);
    return next;
  }

  /** The open Ask a filing session writes a team's request for (AFK-14300), by the session's id; null where it writes for none. */
  async function askFiledBy(sessionId: string): Promise<string | null> {
    const row = (await db
      .prepare("SELECT id FROM todos WHERE hold IS NOT NULL AND state = 'open' AND hold = 'ask' AND person_state->'writing'->>'sessionId' = ? LIMIT 1")
      .get(sessionId)) as { id: string } | undefined;
    return row?.id ?? null;
  }

  /** The open Asks blocked on a team, oldest first, by ref and title: what refuses its removal (AFK-14504). */
  async function asksBlockedOnTeam(teamId: string): Promise<{ id: string; ref: string; title: string }[]> {
    return (await db
      .prepare(
        `SELECT id, ref, title FROM todos WHERE hold IS NOT NULL AND state = 'open' AND hold = 'ask' AND person_state->'block'->'team'->>'id' = ?
          ORDER BY created_at, ref`,
      )
      .all(teamId)) as { id: string; ref: string; title: string }[];
  }

  /** The open Asks whose block on a team waits on this request, by id. */
  async function asksBlockedOn(requestId: string): Promise<string[]> {
    const rows = (await db
      .prepare("SELECT id FROM todos WHERE hold IS NOT NULL AND state = 'open' AND hold = 'ask' AND person_state->>'state' = 'blocked' AND person_state->'block'->'request'->>'id' = ?")
      .all(requestId)) as { id: string }[];
    return rows.map((r) => r.id);
  }

  return { personStates, changePersonState, changeTeamBlock, askFiledBy, asksBlockedOn, asksBlockedOnTeam };
}
