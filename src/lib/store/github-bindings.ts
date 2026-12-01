import type { PgDb } from "./connection";

/**
 * GitHub connections' installation bindings (AFK-2650). afk's reader App is
 * one App for every client, so a connection reaches only the installation
 * its client bound, through the checked flow (`connections/github-binding.ts`):
 *
 * - a **pending binding** is the state one *Install afk's reader App* link
 *   carries, for one person of one client and one GitHub owner. GitHub's
 *   callback fills in the installation and the repos that person reaches
 *   in it; only that person's Connect takes it, once, within the hour;
 * - a **claim** says which client an installation serves: the first to bind
 *   it, until its last connection is disconnected.
 */

/** Which of afk's Apps a binding was issued for: the reader App, or afk's own GitHub App, which lands (AFK-9812). */
export type BindingApp = "reader" | "landing";

/** How long a pending binding stands, from the press that made it. */
export const BINDING_HOURS = 1;

export interface GitHubBindingRow {
  state: string;
  clientId: string;
  personId: string | null;
  owner: string;
  app: BindingApp;
  installationId: number | null;
  /** The `owner/repo` names the person reached in the installation, as GitHub listed them. */
  repos: string[] | null;
  createdAt: string;
  boundAt: string | null;
}

type Raw = {
  state: string;
  client_id: string;
  person_id: string | null;
  owner: string;
  app?: BindingApp | null;
  installation_id: string | number | null;
  repos: string[] | string | null;
  created_at: string | Date;
  bound_at: string | Date | null;
};

const iso = (v: string | Date): string => (v instanceof Date ? v : new Date(v)).toISOString();

function toRow(r: Raw): GitHubBindingRow {
  return {
    state: r.state,
    clientId: r.client_id,
    personId: r.person_id,
    owner: r.owner,
    app: r.app ?? "reader",
    installationId: r.installation_id === null ? null : Number(r.installation_id),
    repos: r.repos === null ? null : typeof r.repos === "string" ? (JSON.parse(r.repos) as string[]) : r.repos,
    createdAt: iso(r.created_at),
    boundAt: r.bound_at === null ? null : iso(r.bound_at),
  };
}

const FRESH = `created_at > statement_timestamp() - interval '${BINDING_HOURS} hour'`;

export function makeGitHubBindings(db: PgDb) {
  /** A pending binding for a press of the Install button. Expired ones go first. */
  async function newGitHubBinding(b: { state: string; clientId: string; personId: string | null; owner: string; app?: BindingApp }): Promise<void> {
    await db.prepare(`DELETE FROM github_bindings WHERE NOT (${FRESH})`).run();
    await db
      .prepare(`INSERT INTO github_bindings (state, client_id, person_id, owner, app) VALUES (@state, @clientId, @personId, @owner, @app)`)
      .run({ state: b.state, clientId: b.clientId, personId: b.personId, owner: b.owner, app: b.app ?? "reader" });
  }

  /** A pending binding still within its hour, or null. */
  async function getGitHubBinding(state: string): Promise<GitHubBindingRow | null> {
    const row = (await db.prepare(`SELECT * FROM github_bindings WHERE state = ? AND ${FRESH}`).get(state)) as Raw | undefined;
    return row ? toRow(row) : null;
  }

  /** The callback's checked result, written once: false where the binding is gone, stale or filled already. */
  async function fillGitHubBinding(state: string, installationId: number, repos: string[]): Promise<boolean> {
    const row = await db
      .prepare(
        `UPDATE github_bindings SET installation_id = ?, repos = ?::jsonb, bound_at = statement_timestamp()
          WHERE state = ? AND installation_id IS NULL AND ${FRESH} RETURNING state`,
      )
      .get(installationId, JSON.stringify(repos), state);
    return !!row;
  }

  /** Take a filled binding for its own person, client and App, once: it is gone after. Null where there is none to take, and a binding for the other App is left as it was (AFK-9812). */
  async function takeGitHubBinding(state: string, clientId: string, personId: string | null, app: BindingApp = "reader"): Promise<GitHubBindingRow | null> {
    const row = (await db
      .prepare(
        `DELETE FROM github_bindings
          WHERE state = ? AND client_id = ? AND person_id IS NOT DISTINCT FROM ? AND app = ? AND installation_id IS NOT NULL AND ${FRESH}
          RETURNING *`,
      )
      .get(state, clientId, personId, app)) as Raw | undefined;
    return row ? toRow(row) : null;
  }

  /** The client an installation serves, or null where none has bound it. */
  async function githubInstallationClient(installationId: number): Promise<string | null> {
    const row = (await db.prepare(`SELECT client_id FROM github_installations WHERE installation_id = ?`).get(installationId)) as { client_id: string } | undefined;
    return row?.client_id ?? null;
  }

  /** Claim an installation for a client, or find who holds it: the client it serves once this returns. */
  async function claimGitHubInstallation(installationId: number, clientId: string, owner: string): Promise<string> {
    await db
      .prepare(`INSERT INTO github_installations (installation_id, client_id, owner) VALUES (?, ?, ?) ON CONFLICT (installation_id) DO NOTHING`)
      .run(installationId, clientId, owner);
    return (await githubInstallationClient(installationId))!;
  }

  /** Free an installation once no connection is bound to it, as Disconnect leaves it. */
  async function releaseGitHubInstallation(installationId: number): Promise<void> {
    await db
      .prepare(`DELETE FROM github_installations WHERE installation_id = ? AND NOT EXISTS (SELECT 1 FROM connections WHERE installation_id = ?)`)
      .run(installationId, installationId);
  }

  return { newGitHubBinding, getGitHubBinding, fillGitHubBinding, takeGitHubBinding, githubInstallationClient, claimGitHubInstallation, releaseGitHubInstallation };
}
