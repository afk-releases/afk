import { VERCEL_READ_MS, VERCEL_SLOW, vercelCall, vercelSaid, VercelUnanswered } from "./vercel-integration";
import { ConnectionRefused, type ConnectionAdapter } from "./types";

/**
 * A person's Vercel token as a client's connection (AFK-9817, the plan's
 * Decided 1 and 18): the other way in beside afk's integration, named as
 * theirs. A token is scoped to one team or reaches every team of its
 * account; afk connects it to one team either way, the connection's reach.
 * A delivery reads the team's id again through the token, so every call it
 * makes names that team (`teamId`), and a call that doesn't is refused
 * (`heldToTeam` in `delivery/vercel.ts`).
 */

/** What Vercel said of a token: whose it is, the team afk holds it to, and when it lapses. */
export interface VercelTokenRead {
  login: string;
  teamId: string;
  teamSlug: string;
  lapsesAt: string | null;
  /** True where the token reaches more than the one team. */
  wider: boolean;
}

/** A token reaching several teams where no team was named: the dialog then asks which. */
export class VercelTeamsToChoose extends ConnectionRefused {
  constructor(readonly teams: string[]) {
    super(`This token reaches ${teams.length} Vercel teams: ${listWords(teams)}. Name the team afk delivers to.`);
    this.name = "VercelTeamsToChoose";
  }
}

function listWords(items: string[]): string {
  return items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** A Vercel team's slug, as its dashboard shows it. */
export const VERCEL_TEAM = /^[a-z0-9][a-z0-9._-]{0,99}$/;

type Scope = { type?: string; teamId?: string };

/**
 * Ask Vercel whose a token is and which teams it reaches, and hold it to
 * one: `team` where the person named one, else the one team it reaches.
 * Refuses a token Vercel turns away, one reaching no team, one that doesn't
 * reach the team named, and, with no team named, one reaching several
 * (`VercelTeamsToChoose`). Every call ends by one deadline.
 */
export async function readVercelToken(token: string, team: string | null): Promise<VercelTokenRead> {
  const by = Date.now() + VERCEL_READ_MS;
  try {
    const user = await vercelCall<{ user?: { username?: string } }>("GET", "/v2/user", { token, by });
    if (user.status === 401 || user.status === 403) throw new ConnectionRefused(`Vercel turned this token away (${vercelSaid(user)}).`);
    if (user.status !== 200 || !user.data?.user?.username) throw new ConnectionRefused(`Vercel didn't say whose this token is: ${vercelSaid(user)}.`);
    const meta = await vercelCall<{ token?: { expiresAt?: number | null; scopes?: Scope[] } }>("GET", "/v5/user/tokens/current", { token, by });
    if (meta.status !== 200) throw new ConnectionRefused(`Vercel didn't say what this token reaches: ${vercelSaid(meta)}.`);
    const listed = await vercelCall<{ teams?: { id: string; slug: string }[] }>("GET", "/v2/teams?limit=100", { token, by });
    if (listed.status !== 200) throw new ConnectionRefused(`Vercel didn't list the teams this token reaches: ${vercelSaid(listed)}.`);
    const scopes = meta.data?.token?.scopes ?? [];
    // A token with a team scope and no user scope reaches those teams alone; any other reaches every team it lists.
    const scoped = scopes.some((s) => s.type === "user") ? null : new Set(scopes.filter((s) => s.type === "team" && s.teamId).map((s) => s.teamId!));
    const teams = (listed.data?.teams ?? []).filter((t) => !scoped || scoped.has(t.id)).map((t) => ({ id: t.id, slug: t.slug.toLowerCase() }));
    if (teams.length === 0) throw new ConnectionRefused("This token reaches no Vercel team. Make one scoped to the team afk delivers to.");
    const wanted = team?.trim().toLowerCase() || null;
    if (wanted && !VERCEL_TEAM.test(wanted)) throw new ConnectionRefused(`${team} is not a Vercel team's slug: name it as its dashboard shows it, such as harbour-foods.`);
    const held = wanted ? teams.find((t) => t.slug === wanted) : teams.length === 1 ? teams[0] : null;
    if (!held) {
      if (wanted) throw new ConnectionRefused(`This token doesn't reach Vercel team ${wanted}. It reaches ${listWords(teams.map((t) => t.slug))}.`);
      throw new VercelTeamsToChoose(teams.map((t) => t.slug).sort());
    }
    const expires = meta.data?.token?.expiresAt;
    return { login: user.data.user.username, teamId: held.id, teamSlug: held.slug, lapsesAt: expires ? new Date(expires).toISOString() : null, wider: teams.length > 1 };
  } catch (e) {
    if (e instanceof ConnectionRefused) throw e;
    if (e instanceof VercelUnanswered && e.message === VERCEL_SLOW) throw new ConnectionRefused(`${VERCEL_SLOW}. Check again.`);
    throw new ConnectionRefused(`afk couldn't ask Vercel about this token: ${(e as Error).message}.`);
  }
}

/** An installation's team, read with its token: its slug, or the refusal saying why not. */
export async function readVercelTeam(token: string, teamId: string): Promise<string> {
  if (!teamId) throw new ConnectionRefused("afk holds no team for this installation. Install afk's Vercel integration again.");
  try {
    const team = await vercelCall<{ slug?: string }>("GET", `/v2/teams/${encodeURIComponent(teamId)}`, { token, by: Date.now() + VERCEL_READ_MS });
    if (team.status !== 200 || !team.data?.slug) throw new ConnectionRefused(`afk couldn't read the Vercel team: Vercel said ${vercelSaid(team)}.`);
    return team.data.slug.toLowerCase();
  } catch (e) {
    if (e instanceof ConnectionRefused) throw e;
    if (e instanceof VercelUnanswered && e.message === VERCEL_SLOW) throw new ConnectionRefused(`${VERCEL_SLOW}. Check again.`);
    throw new ConnectionRefused(`afk couldn't ask Vercel about the team: ${(e as Error).message}.`);
  }
}

/** The token a Vercel connection's key holds: a pasted token is `value`, one afk wrote is `token`. */
export function vercelTokenOf(credential: Record<string, string>): string {
  return (credential.token ?? credential.value ?? "").trim();
}

/**
 * The adapter Check asks (`check.ts`): whose a Vercel connection's token is,
 * held to the team its reach names. It reads no repo, keeps no issue and
 * writes no page: a delivery is the only thing that goes through it.
 */
export const vercelAdapter: ConnectionAdapter = {
  tool: "vercel",
  capabilities: { identity: true, confidential: null, publicTracker: null },
  async whoAmI(ctx) {
    const read = await readVercelToken(vercelTokenOf(ctx.credential), ctx.reach || null);
    return { kind: "vercel", name: read.login, lapsesAt: read.lapsesAt };
  },
};
