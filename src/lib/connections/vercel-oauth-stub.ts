import { createHash } from "node:crypto";
import { readVercelStub } from "../delivery/vercel-stub";
import { VERCEL_SCOPES, vercelGrants } from "./vercel-scopes";

/**
 * Vercel's OAuth side, as the integration tier and the suite see it
 * (AFK-6275): what afk's integration talks to where Vercel is stubbed
 * (`vercelStubbed`), since no tier holds a registered integration.
 *
 * - **Install.** There is no install page: *Connect Vercel* on the tier
 *   goes straight to afk's callback with a code for the stand-in's first
 *   team, which has installed it on every project it holds
 *   (`stubInstallUrl`).
 * - **The token exchange** (`POST /v2/oauth/access_token`) trades that
 *   code for a token in the integration token's shape (`vci_…`), so the
 *   redaction pattern meets the shape it masks.
 * - **Reading the installation:** the team (`GET /v2/teams/:id`) and the
 *   projects its token reaches (`GET /v9/projects?teamId=`).
 * - **A person's token** (AFK-9817): who it is (`GET /v2/user`), what it
 *   reaches (`GET /v5/user/tokens/current`, with a team scope where the
 *   world scopes it to teams) and the teams it lists (`GET /v2/teams`), from
 *   the world's `people`, keyed by token. A person's token reaches the
 *   team and its projects as an installation's does.
 * - **Scopes.** An installation holds the scopes the Vercel card asks for
 *   (`VERCEL_SCOPES`), and a call whose scope they don't grant is refused
 *   as Vercel refuses it (AFK-6996): the team needs Team, the projects
 *   Projects.
 *
 * Its teams and projects are the world `vercel-stub.json` in afk's home
 * holds, the one the deployments' stand-in reads (AFK-6274), keyed by team
 * slug and project name. Only `stub://vercel` reaches it.
 */

const FILE = "vercel-stub.json";

/** The part of the stand-in's world this side reads. */
export interface VercelStubTeams {
  teams: Record<string, { id: string; projects: Record<string, { id: string }> }>;
  /**
   * People's tokens, by token: the login, the teams it reaches by slug,
   * whether it is scoped to those teams (else it reaches its account's
   * every team), and when it lapses, in milliseconds since the epoch.
   */
  people?: Record<string, { username: string; teams: string[]; scoped?: boolean; expiresAt?: number | null }>;
}

let override: VercelStubTeams | null = null;
let granted: readonly string[] = VERCEL_SCOPES;

/** For the suite: the teams alone, in place of the stand-in's world, and the scopes an installation holds; null goes back to them. */
export function setVercelOAuthStubForTests(world: VercelStubTeams | null, scopes: readonly string[] | null = null): void {
  override = world;
  granted = scopes ?? VERCEL_SCOPES;
}

function world(): VercelStubTeams {
  return override ?? readVercelStub();
}

const CODE = "stub-code-";

/** The token the stand-in gives a team's installation: always the same for a team, and shaped as Vercel's integration tokens are. */
export function stubVercelToken(teamId: string): string {
  return `vci_${createHash("sha256").update(`afk-vercel-stub ${teamId}`).digest("base64url").replace(/[^A-Za-z0-9]/g, "").slice(0, 24)}`;
}

/** Where the tier's *Connect Vercel* goes: the callback, as Vercel would send it there once the first team had installed afk. */
export function stubInstallUrl(state: string): string {
  const first = Object.entries(world().teams).sort(([a], [b]) => a.localeCompare(b))[0];
  const q = new URLSearchParams({ state, code: `${CODE}${first?.[1].id ?? "none"}`, ...(first ? { teamId: first[1].id, configurationId: `icfg_${first[1].id}` } : {}) });
  return `/api/vercel/callback?${q}`;
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** What Vercel answers a call whose scope the installation wasn't given. */
const unscoped = () => json(403, { error: { code: "forbidden", message: "You are not authorized" } });

/** The token a call carries. */
function bearer(init: RequestInit | undefined): string {
  return (new Headers(init?.headers).get("authorization") ?? "").replace(/^Bearer /, "");
}

/** The teams, by id, a call's token reaches: an installation's one team, or a person's teams. */
function bearerTeams(init: RequestInit | undefined): string[] {
  const token = bearer(init);
  const w = world();
  const team = Object.values(w.teams).find((t) => token === stubVercelToken(t.id));
  if (team) return [team.id];
  const person = w.people?.[token];
  return person ? person.teams.map((slug) => w.teams[slug]?.id).filter((id): id is string => !!id) : [];
}

export const vercelOAuthStubFetch: typeof fetch = async (input, init) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  const p = url.pathname.replace(/^\/+/, "/");
  const teams = world().teams;
  if (p === "/v2/oauth/access_token" && init?.method === "POST") {
    const form = new URLSearchParams(String(init.body ?? ""));
    const code = form.get("code") ?? "";
    const team = Object.values(teams).find((t) => code === `${CODE}${t.id}`);
    if (!form.get("client_id") || !form.get("client_secret") || !team) return json(400, { error: "invalid_grant", error_description: "the tier's Vercel issued no such code" });
    return json(200, { token_type: "Bearer", access_token: stubVercelToken(team.id), installation_id: `icfg_${team.id}`, user_id: "stub-user", team_id: team.id });
  }
  const person = world().people?.[bearer(init)];
  if (person && p === "/v2/user") return json(200, { user: { username: person.username } });
  if (person && p === "/v5/user/tokens/current") {
    const scopes = person.scoped ? person.teams.map((slug) => ({ type: "team", teamId: teams[slug]?.id, origin: "manual" })) : [{ type: "user", origin: "manual" }];
    return json(200, { token: { id: "tok_stub", name: "stub", type: "oauth2-token", scopes, expiresAt: person.expiresAt ?? null } });
  }
  if (person && p === "/v2/teams") return json(200, { teams: person.teams.filter((slug) => teams[slug]).map((slug) => ({ id: teams[slug].id, slug, name: slug })) });
  const callers = bearerTeams(init);
  if (!callers.length) return json(403, { error: { code: "forbidden", message: "Not authorized" } });
  const team = /^\/v2\/teams\/([^/]+)$/.exec(p);
  if (team && init?.method !== "POST") {
    if (!vercelGrants(granted, "Team", "Read")) return unscoped();
    const entry = Object.entries(teams).find(([, t]) => t.id === team[1]);
    if (!entry || !callers.includes(entry[1].id)) return json(404, { error: { code: "not_found", message: "the tier's Vercel has no such team" } });
    return json(200, { id: entry[1].id, slug: entry[0], name: entry[0] });
  }
  if (p === "/v9/projects") {
    if (!vercelGrants(granted, "Projects", "Read")) return unscoped();
    const entry = Object.values(teams).find((t) => t.id === url.searchParams.get("teamId"));
    if (!entry || !callers.includes(entry.id)) return json(403, { error: { code: "forbidden", message: "Not authorized" } });
    return json(200, { projects: Object.entries(entry.projects).map(([name, x]) => ({ id: x.id, name })), pagination: { count: Object.keys(entry.projects).length, next: null, prev: null } });
  }
  return json(404, { error: { code: "not_found", message: `the tier's Vercel answers no ${p}` } });
};
