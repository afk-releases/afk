import type { PgDb } from "./connection";

/**
 * Asks and teams as the store keeps them (AFK-14303, part H of AFK-14150's
 * plan): the team an Ask names (`ask_team_id`), written in its filing's
 * transaction by `fileHold`, and how an Ask closed as superseded by a
 * request reads (`ask_superseded`). Both sit on the Ask's own todo row.
 */

/** An Ask closed as superseded: the request that took its place, and that request's team by name, as they stood at the close. */
export interface AskSuperseded {
  requestRef: string;
  team: string;
}

const IDS = "(SELECT value FROM json_array_elements_text(?::json) AS value)";

export function makeAskTeams(db: PgDb) {
  // Open Asks naming a team, through the partial index on open holds.
  const openNaming = db.prepare(
    `SELECT t.id, t.ask_team_id FROM todos t
      WHERE t.hold IS NOT NULL AND t.state = 'open' AND t.hold = 'ask' AND t.ask_team_id IS NOT NULL
      ORDER BY t.created_at, t.ref`,
  );
  const openOfTeam = db.prepare(
    `SELECT t.id, t.ref, t.title FROM todos t
      WHERE t.hold IS NOT NULL AND t.state = 'open' AND t.hold = 'ask' AND t.ask_team_id = ?
      ORDER BY t.created_at, t.ref`,
  );

  /** Every open Ask that names a team, oldest first: the Ask's id and the team's. */
  async function openAsksNamingTeams(): Promise<{ id: string; teamId: string }[]> {
    return ((await openNaming.all()) as { id: string; ask_team_id: string }[]).map((r) => ({ id: r.id, teamId: r.ask_team_id }));
  }

  /** A team's open Asks, oldest first, by ref and title. */
  async function openAsksOfTeam(teamId: string): Promise<{ id: string; ref: string; title: string }[]> {
    return (await openOfTeam.all(teamId)) as { id: string; ref: string; title: string }[];
  }

  /** The team each of these Asks names, by the Ask's id; an Ask naming none is absent. */
  async function askTeamIds(todoIds: readonly string[]): Promise<Map<string, string>> {
    if (todoIds.length === 0) return new Map();
    const rows = (await db.prepare(`SELECT id, ask_team_id FROM todos WHERE id IN ${IDS} AND ask_team_id IS NOT NULL`).all(JSON.stringify(todoIds))) as { id: string; ask_team_id: string }[];
    return new Map(rows.map((r) => [r.id, r.ask_team_id]));
  }

  /** Record what superseded an Ask, in the close's own transaction. */
  async function setAskSuperseded(todoId: string, superseded: AskSuperseded): Promise<void> {
    await db.prepare("UPDATE todos SET ask_superseded = ?::jsonb WHERE id = ? AND hold = 'ask'").run(JSON.stringify(superseded), todoId);
  }

  /** What superseded each of these Asks, by the Ask's id; one never superseded is absent. */
  async function asksSuperseded(todoIds: readonly string[]): Promise<Map<string, AskSuperseded>> {
    if (todoIds.length === 0) return new Map();
    const rows = (await db.prepare(`SELECT id, ask_superseded::text AS s FROM todos WHERE id IN ${IDS} AND ask_superseded IS NOT NULL`).all(JSON.stringify(todoIds))) as { id: string; s: string }[];
    return new Map(rows.map((r) => [r.id, JSON.parse(r.s) as AskSuperseded]));
  }

  return { openAsksNamingTeams, openAsksOfTeam, askTeamIds, setAskSuperseded, asksSuperseded };
}
