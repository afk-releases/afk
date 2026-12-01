import type { PgDb } from "./connection";

/**
 * Vercel's installations of afk's integration (AFK-6275). afk reaches
 * Vercel only as an integration it registers, never as a person, and a
 * client's team installs it through the checked flow
 * (`connections/vercel-binding.ts`):
 *
 * - a **state** is what one press of *Connect Vercel* carries to Vercel's
 *   install page and back, for one person of one client. The callback uses
 *   it once, within the hour;
 * - an **installation** says which client a Vercel team serves, the
 *   client's connection its token is kept in (AFK-9817), and the projects
 *   afk last read through it. The token itself is only ever in the
 *   connection's key, and, for one made before AFK-9817, in the delivery
 *   secret it was first written to, kept for the release before until
 *   AFK-10069 takes it away.
 */

/** How long a state stands, from the press that made it. */
export const VERCEL_STATE_HOURS = 1;

export interface VercelStateRow {
  state: string;
  clientId: string;
  personId: string | null;
  createdAt: string;
  usedAt: string | null;
}

export interface VercelProject {
  id: string;
  name: string;
}

export interface VercelInstallationRow {
  teamId: string;
  teamSlug: string;
  clientId: string;
  configurationId: string;
  /** The client's delivery secret its token was first kept in, `vercel-<team slug>`, or empty for one connected since AFK-9817. */
  secretName: string;
  /** The client's connection its token is kept in (AFK-9817), or null until the boot's move has moved it. */
  connectionId: string | null;
  projects: VercelProject[];
  installedAt: string;
  /** When afk last read the team's projects through its token, whether or not the read worked, and the error where it failed. */
  readAt: string | null;
  readError: string | null;
}

type RawState = { state: string; client_id: string; person_id: string | null; created_at: string | Date; used_at: string | Date | null };

type RawInstallation = {
  team_id: string;
  team_slug: string;
  client_id: string;
  configuration_id: string;
  secret_name: string;
  projects: VercelProject[] | string;
  installed_at: string | Date;
  read_at: string | Date | null;
  read_error: string | null;
  connection_id?: string | null;
};

const iso = (v: string | Date): string => (v instanceof Date ? v : new Date(v)).toISOString();

const toState = (r: RawState): VercelStateRow => ({
  state: r.state,
  clientId: r.client_id,
  personId: r.person_id,
  createdAt: iso(r.created_at),
  usedAt: r.used_at === null ? null : iso(r.used_at),
});

const toInstallation = (r: RawInstallation): VercelInstallationRow => ({
  teamId: r.team_id,
  teamSlug: r.team_slug,
  clientId: r.client_id,
  configurationId: r.configuration_id,
  secretName: r.secret_name,
  connectionId: r.connection_id ?? null,
  projects: typeof r.projects === "string" ? (JSON.parse(r.projects) as VercelProject[]) : r.projects,
  installedAt: iso(r.installed_at),
  readAt: r.read_at === null ? null : iso(r.read_at),
  readError: r.read_error,
});

const FRESH = `created_at > statement_timestamp() - interval '${VERCEL_STATE_HOURS} hour'`;

export function makeVercel(db: PgDb) {
  /** A state for one press of *Connect Vercel*. Those past their hour go first. */
  async function newVercelState(s: { state: string; clientId: string; personId: string | null }): Promise<void> {
    await db.prepare(`DELETE FROM vercel_states WHERE NOT (${FRESH})`).run();
    await db.prepare(`INSERT INTO vercel_states (state, client_id, person_id) VALUES (?, ?, ?)`).run(s.state, s.clientId, s.personId);
  }

  /** A state as afk issued it, used or not and whatever its age, or null where afk never issued it (or swept it). */
  async function getVercelState(state: string): Promise<(VercelStateRow & { fresh: boolean }) | null> {
    const row = (await db.prepare(`SELECT *, (${FRESH}) AS fresh FROM vercel_states WHERE state = ?`).get(state)) as (RawState & { fresh: boolean }) | undefined;
    return row ? { ...toState(row), fresh: Boolean(row.fresh) } : null;
  }

  /** Use a state once: false where it is used already or past its hour. */
  async function useVercelState(state: string): Promise<boolean> {
    const row = await db
      .prepare(`UPDATE vercel_states SET used_at = statement_timestamp() WHERE state = ? AND used_at IS NULL AND ${FRESH} RETURNING state`)
      .get(state);
    return !!row;
  }

  /** The installation a Vercel team made, or null. */
  async function getVercelInstallation(teamId: string): Promise<VercelInstallationRow | null> {
    const row = (await db.prepare(`SELECT * FROM vercel_installations WHERE team_id = ?`).get(teamId)) as RawInstallation | undefined;
    return row ? toInstallation(row) : null;
  }

  /**
   * Claim a team's installation for a client, in one conditional write: a new
   * team's row is made, and the same client's is written over, as when it
   * installs again; a team another client holds is left alone. Says whether
   * it took, and whether the row is new, so a claim whose secret can't be
   * written can be given back.
   */
  async function claimVercelInstallation(i: {
    teamId: string;
    teamSlug: string;
    clientId: string;
    configurationId: string;
    projects: VercelProject[];
    /** The delivery secret an installation kept its token in before AFK-9817, as the tier's seed records one; none since. */
    secretName?: string;
  }): Promise<{ took: boolean; made: boolean; connectionId: string | null }> {
    const row = (await db
      .prepare(
        `INSERT INTO vercel_installations (team_id, team_slug, client_id, configuration_id, secret_name, projects, read_at)
           VALUES (?, ?, ?, ?, ?, ?::jsonb, statement_timestamp())
         ON CONFLICT (team_id) DO UPDATE SET team_slug = EXCLUDED.team_slug, configuration_id = EXCLUDED.configuration_id,
           projects = EXCLUDED.projects, installed_at = statement_timestamp(),
           read_at = statement_timestamp(), read_error = NULL
         WHERE vercel_installations.client_id = EXCLUDED.client_id
         RETURNING (xmax = 0) AS made, connection_id`,
      )
      .get(i.teamId, i.teamSlug, i.clientId, i.configurationId, i.secretName ?? "", JSON.stringify(i.projects))) as { made: boolean; connection_id: string | null } | undefined;
    return { took: !!row, made: !!row?.made, connectionId: row?.connection_id ?? null };
  }

  /** Name the connection a team's installation keeps its token in. */
  async function linkVercelConnection(teamId: string, connectionId: string | null): Promise<void> {
    await db.prepare(`UPDATE vercel_installations SET connection_id = ? WHERE team_id = ?`).run(connectionId, teamId);
  }

  /** The installation whose token a connection keeps, or null. */
  async function vercelInstallationOf(connectionId: string): Promise<VercelInstallationRow | null> {
    const row = (await db.prepare(`SELECT * FROM vercel_installations WHERE connection_id = ?`).get(connectionId)) as RawInstallation | undefined;
    return row ? toInstallation(row) : null;
  }

  /** The installation no longer names the delivery secret its token was first kept in, once that secret is gone (AFK-10069). */
  async function forgetVercelSecret(teamId: string): Promise<void> {
    await db.prepare(`UPDATE vercel_installations SET secret_name = '' WHERE team_id = ?`).run(teamId);
  }

  /** Give back a claim this client made and couldn't finish. */
  async function releaseVercelInstallation(teamId: string, clientId: string): Promise<void> {
    await db.prepare(`DELETE FROM vercel_installations WHERE team_id = ? AND client_id = ?`).run(teamId, clientId);
  }

  /** Every installation, or one client's, by team slug. */
  async function listVercelInstallations(clientId?: string): Promise<VercelInstallationRow[]> {
    const rows = (clientId
      ? await db.prepare(`SELECT * FROM vercel_installations WHERE client_id = ? ORDER BY team_slug`).all(clientId)
      : await db.prepare(`SELECT * FROM vercel_installations ORDER BY team_slug`).all()) as RawInstallation[];
    return rows.map(toInstallation);
  }

  /**
   * What a read of a team's projects found: the projects, or the error that
   * kept afk from them, leaving the last projects read. Either stamps when,
   * so a failed read is asked again no sooner than a good one.
   */
  async function noteVercelRead(teamId: string, read: { projects: VercelProject[] } | { error: string }): Promise<void> {
    if ("projects" in read) {
      await db
        .prepare(`UPDATE vercel_installations SET projects = ?::jsonb, read_at = statement_timestamp(), read_error = NULL WHERE team_id = ?`)
        .run(JSON.stringify(read.projects), teamId);
    } else {
      await db.prepare(`UPDATE vercel_installations SET read_error = ?, read_at = statement_timestamp() WHERE team_id = ?`).run(read.error, teamId);
    }
  }

  return {
    newVercelState,
    getVercelState,
    useVercelState,
    getVercelInstallation,
    claimVercelInstallation,
    linkVercelConnection,
    forgetVercelSecret,
    vercelInstallationOf,
    releaseVercelInstallation,
    listVercelInstallations,
    noteVercelRead,
  };
}
