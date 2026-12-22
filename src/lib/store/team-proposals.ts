import { randomUUID } from "node:crypto";
import type { PgDb } from "./connection";
import type { Actor } from "../domain/jobs";
import type { TeamDraft, TeamProposal, TeamProposalState } from "../domain/teams";

/**
 * Teams a session proposed (AFK-14771, part M of AFK-14150's plan), each
 * waiting on a person's press as an Inbox item of its own. A proposal is
 * written by `ask_questions`' `teams` and settled once: added, as proposed
 * or changed, in the transaction that makes the team (`createTeam`), or not
 * added, with the person's reason. Nothing settles one twice: each settling
 * write takes only a row still open.
 */

/** A proposal to write: who proposed it, at which client, and the draft. */
export interface NewTeamProposal {
  clientId: string;
  sessionId: string;
  todoId: string | null;
  productId: string | null;
  draft: TeamDraft;
}

interface ProposalRow {
  id: string;
  client_id: string;
  session_id: string;
  todo_id: string | null;
  product_id: string | null;
  draft: string;
  state: TeamProposalState;
  team_id: string | null;
  settled_by_person_id: string | null;
  settled_by_name: string | null;
  settled_at: string | Date | null;
  reason: string | null;
  changes: string | null;
  created_at: string | Date;
}

const iso = (v: string | Date): string => (typeof v === "string" ? v : v.toISOString());

/** The columns every read takes, the JSON as text so both drivers hand it back alike. */
const COLUMNS = `id, client_id, session_id, todo_id, product_id, draft::text AS draft, state, team_id, settled_by_person_id, settled_by_name,
  settled_at, reason, changes::text AS changes, created_at`;

function proposalOf(r: ProposalRow): TeamProposal {
  return {
    id: r.id,
    clientId: r.client_id,
    sessionId: r.session_id,
    todoId: r.todo_id,
    productId: r.product_id,
    draft: JSON.parse(r.draft) as TeamDraft,
    state: r.state,
    teamId: r.team_id,
    settledBy: r.settled_by_person_id ? { id: r.settled_by_person_id, name: r.settled_by_name ?? "" } : null,
    settledAt: r.settled_at ? iso(r.settled_at) : null,
    reason: r.reason,
    changes: r.changes ? (JSON.parse(r.changes) as string[]) : [],
    createdAt: iso(r.created_at),
  };
}

/** A proposal the store refuses, with words for the session that proposed it: a name another call proposed a moment before. */
export class TeamProposalRefused extends Error {}

/** How a proposal settled: added as proposed or changed, with the team and the changes, or not added, with a reason. */
export type TeamProposalSettling =
  | { state: "added"; teamId: string; by: Actor | null }
  | { state: "changed"; teamId: string; by: Actor | null; changes: string[] }
  | { state: "not_added"; by: Actor | null; reason: string | null };

export function makeTeamProposals(db: PgDb) {
  // Open proposals through the partial index, oldest first, a burst in the order it was written.
  const openStmt = db.prepare(`SELECT ${COLUMNS} FROM team_proposals WHERE state = 'open' ORDER BY created_at, seq`);
  const getStmt = db.prepare(`SELECT ${COLUMNS} FROM team_proposals WHERE id = ?`);
  const openNamedStmt = db.prepare(`SELECT ${COLUMNS} FROM team_proposals WHERE state = 'open' AND client_id = ? AND lower(draft->>'name') = lower(?) ORDER BY created_at, seq LIMIT 1`);

  const takenStmt = db.prepare("SELECT client_id, lower(name) AS name FROM teams WHERE client_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)");

  /** The names of these clients' teams, lower case, by client, in one statement: what locks a proposal's Add where its name is taken. */
  async function teamNamesIn(clientIds: readonly string[]): Promise<Map<string, Set<string>>> {
    const out = new Map(clientIds.map((id) => [id, new Set<string>()]));
    if (clientIds.length === 0) return out;
    for (const r of (await takenStmt.all(JSON.stringify(clientIds))) as { client_id: string; name: string }[]) out.get(r.client_id)?.add(r.name.trim());
    return out;
  }

  /** Write each proposal, in one transaction, in the order given. */
  async function proposeTeams(list: readonly NewTeamProposal[]): Promise<TeamProposal[]> {
    const ids = list.map(() => randomUUID());
    await db.transaction(async () => {
      for (const [i, p] of list.entries()) {
        const { changes } = await db
          .prepare(
            `INSERT INTO team_proposals (id, client_id, session_id, todo_id, product_id, draft) VALUES (?, ?, ?, ?, ?, ?::jsonb)
              ON CONFLICT (client_id, lower(draft->>'name')) WHERE state = 'open' DO NOTHING`,
          )
          .run(ids[i], p.clientId, p.sessionId, p.todoId, p.productId, JSON.stringify(p.draft));
        if (changes === 0) throw new TeamProposalRefused(`${p.draft.name} was proposed at this client a moment ago and waits on a person's press: propose it once. Nothing was stored`);
      }
    })();
    const made: TeamProposal[] = [];
    for (const id of ids) made.push((await getTeamProposal(id))!);
    return made;
  }

  /** Every proposal still waiting, oldest first. */
  async function openTeamProposals(): Promise<TeamProposal[]> {
    return ((await openStmt.all()) as ProposalRow[]).map(proposalOf);
  }

  async function getTeamProposal(id: string): Promise<TeamProposal | null> {
    const row = (await getStmt.get(id)) as ProposalRow | undefined;
    return row ? proposalOf(row) : null;
  }

  /** The proposal of this name still waiting at the client, the oldest where there are more; null where none. */
  async function openTeamProposalNamed(clientId: string, name: string): Promise<TeamProposal | null> {
    const row = (await openNamedStmt.get(clientId, name.trim())) as ProposalRow | undefined;
    return row ? proposalOf(row) : null;
  }

  /**
   * Settle an open proposal of the client's. Whether it was open and this
   * write settled it: false where another press settled it first, or it is
   * another client's. Run inside the team's own transaction for an add.
   */
  async function settleTeamProposal(id: string, clientId: string, how: TeamProposalSettling): Promise<boolean> {
    const teamId = how.state === "not_added" ? null : how.teamId;
    const changes = how.state === "changed" ? JSON.stringify(how.changes) : null;
    const reason = how.state === "not_added" ? how.reason : null;
    const { changes: n } = await db
      .prepare(
        `UPDATE team_proposals SET state = ?, team_id = ?, settled_by_person_id = ?, settled_by_name = ?, settled_at = ?, reason = ?, changes = ?::jsonb
          WHERE id = ? AND client_id = ? AND state = 'open'`,
      )
      .run(how.state, teamId, how.by?.id ?? null, how.by?.name ?? null, new Date().toISOString(), reason, changes, id, clientId);
    return n > 0;
  }

  return { teamNamesIn, proposeTeams, openTeamProposals, getTeamProposal, openTeamProposalNamed, settleTeamProposal };
}
