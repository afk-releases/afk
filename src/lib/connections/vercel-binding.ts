import { randomBytes } from "node:crypto";
import { deliverySecretRef, deliveryToken } from "../delivery/secrets";
import { onHub } from "../hub";
import { log } from "../log";
import { outsideRequest } from "../request-note";
import { getClient } from "../store/bound/clients";
import { getConnection } from "../store/bound/connections";
import {
  claimVercelInstallation,
  getVercelInstallation,
  getVercelState,
  linkVercelConnection,
  listVercelInstallations,
  newVercelState,
  noteVercelRead,
  releaseVercelInstallation,
  useVercelState,
} from "../store/bound/vercel";
import type { VercelInstallationRow } from "../store/vercel";
import { connectVercelInstallation, otherClient } from "./connect";
import { readConnectionCredential } from "./credential";
import { ConnectionRefused } from "./types";
import { vercelTokenOf } from "./vercel";
import { readVercelIntegrationReady, VERCEL_READ_MS, VERCEL_SLOW, vercelCall, vercelProjects, vercelSaid, vercelStubbed, VercelUnanswered, type VercelIntegrationSecret } from "./vercel-integration";
import { stubInstallUrl } from "./vercel-oauth-stub";

/**
 * Connecting a client to Vercel (AFK-6275), after `github-binding.ts`'s
 * checked flow. afk's integration is one integration for every client, and
 * anyone can call its callback with any code and state, so afk trusts
 * neither alone:
 *
 * 1. *Connect Vercel* on a client's Settings makes a state afk issued for
 *    this person and this client, for one use within the hour, and opens
 *    Vercel's install page carrying it.
 * 2. Vercel sends the person's browser to the callback with that state, a
 *    code, the team and the installation. The callback refuses, and keeps
 *    nothing, where afk didn't issue the state, issued it to someone else,
 *    it is used or past its hour, the install is on a personal account,
 *    the team already serves another client, or the person no longer
 *    administers the client, read again just before the write.
 * 3. Otherwise it trades the code for the installation's token on afk's
 *    server, reads the team and its projects with it, and writes the token
 *    as the key of the client's connection to the team (AFK-9817), which
 *    only afk's server reads: a delivery through one of the connection's
 *    `deliver` uses, and Check. No session, check or cell ever holds it.
 *
 * Until AFK-9817 the token was the client's delivery secret
 * `vercel-<team slug>`; the boot's move (`vercel-move.ts`) copies each
 * into a connection, and a boot of a later build removes the secret
 * (AFK-10069). *Connect Vercel* now sits under *+ Connection › Vercel* on
 * the client's Connections.
 */

/** What *Connect Vercel* opens: Vercel's install page with the state, or on the tier, the callback straight away. */
export interface VercelConnectStart {
  state: string;
  installUrl: string;
}

async function requireIntegration(): Promise<VercelIntegrationSecret> {
  const integration = await readVercelIntegrationReady();
  if (!integration) throw new ConnectionRefused("afk has no Vercel integration yet: an Admin at All clients adds it in Settings › Apps and integrations.");
  return integration;
}

/** A state for one press of *Connect Vercel*. */
export async function startVercelConnect(c: { clientId: string; personId: string | null }): Promise<VercelConnectStart> {
  const integration = await requireIntegration();
  const state = randomBytes(24).toString("hex");
  await newVercelState({ state, clientId: c.clientId, personId: c.personId });
  return {
    state,
    installUrl: vercelStubbed() ? stubInstallUrl(state) : `https://vercel.com/integrations/${encodeURIComponent(integration.slug)}/new?state=${state}`,
  };
}

/** Why the callback refused, as the page it sends the browser says it. */
export class VercelRefused extends Error {
  constructor(
    message: string,
    readonly status = 403,
  ) {
    super(message);
    this.name = "VercelRefused";
  }
}

export { otherClient };

export const NOT_ISSUED = "This link didn't come from Connect Vercel in afk, it has been used, or it is more than an hour old. Start again from afk.";
export const SOMEONE_ELSE = "This connection was started by someone else in afk. Start your own from afk.";
export const PERSONAL = "Install afk's Vercel integration on a Vercel team, not a personal account. Start again from afk.";
export const noLongerAdmin = (client: string) => `You no longer administer ${client} in afk, so nothing was kept.`;
export const SLOW = `${VERCEL_SLOW}, so nothing was kept. Start again from afk.`;


/**
 * Vercel's callback: the checks, the token, then the client's connection.
 * `stillAdmin` reads afresh whether the arriving person administers the
 * state's client; it is called just before the write. Returns the team and
 * the client it was kept for; throws a `VercelRefused` saying why not.
 */
export async function completeVercelConnect(c: {
  state: string | null;
  code: string | null;
  teamId: string | null;
  configurationId: string | null;
  personId: string | null;
  /** The callback's own URL as the browser reached it, which the token exchange names. */
  redirectUri: string;
  stillAdmin: (clientId: string) => Promise<boolean>;
}): Promise<{ teamSlug: string; clientName: string; connectionId: string; projects: string[] }> {
  const issued = c.state ? await getVercelState(c.state) : null;
  if (!issued) throw new VercelRefused(NOT_ISSUED, 400);
  if (issued.personId !== c.personId) throw new VercelRefused(SOMEONE_ELSE);
  if (issued.usedAt !== null || !issued.fresh) throw new VercelRefused(NOT_ISSUED, 400);
  if (!c.teamId) throw new VercelRefused(PERSONAL, 400);
  if (!c.code) throw new VercelRefused("Vercel sent no code back, so afk can't finish connecting. Start again from afk.", 400);
  // Used here, once, before anything is traded: a second arrival with the same link is refused above.
  if (!(await useVercelState(issued.state))) throw new VercelRefused(NOT_ISSUED, 400);
  const integration = await requireIntegration().catch((e: Error) => {
    throw new VercelRefused(e.message, 409);
  });
  // Every call to Vercel ends by one deadline, well inside the door's 15 s cut, and says so in words.
  const by = Date.now() + VERCEL_READ_MS;
  let token: string;
  let teamId: string;
  let configurationId: string;
  let slug: string;
  let projects: { id: string; name: string }[];
  try {
    const traded = await vercelCall<{ access_token?: string; team_id?: string | null; installation_id?: string }>("POST", "/v2/oauth/access_token", {
      form: { client_id: integration.clientId, client_secret: integration.clientSecret, code: c.code, redirect_uri: c.redirectUri },
      by,
    });
    const got = traded.data?.access_token;
    if (traded.status !== 200 || !got) throw new VercelRefused(`Vercel didn't give afk the installation's token: ${vercelSaid(traded)}. Start again from afk.`, 502);
    token = got;
    teamId = traded.data.team_id ?? c.teamId;
    if (teamId !== c.teamId) throw new VercelRefused(PERSONAL, 400);
    configurationId = c.configurationId ?? traded.data.installation_id ?? "";
    const team = await vercelCall<{ id: string; slug: string }>("GET", `/v2/teams/${encodeURIComponent(teamId)}`, { token, by });
    if (team.status !== 200 || !team.data?.slug) throw new VercelRefused(`afk couldn't read the Vercel team: Vercel said ${vercelSaid(team)}. Start again from afk.`, 502);
    slug = team.data.slug.toLowerCase();
    projects = await vercelProjects(token, teamId, by);
  } catch (e) {
    if (e instanceof VercelRefused) throw e;
    if (e instanceof VercelUnanswered && e.message === VERCEL_SLOW) throw new VercelRefused(SLOW, 502);
    throw new VercelRefused(`${(e as Error).message}. Start again from afk.`, 502);
  }
  const held = await getVercelInstallation(teamId);
  if (held && held.clientId !== issued.clientId) throw new VercelRefused(otherClient(slug), 409);
  const client = await getClient(issued.clientId);
  if (!client || !(await c.stillAdmin(issued.clientId))) throw new VercelRefused(noLongerAdmin(client?.name ?? "that client"));
  // The claim comes first, as one conditional write, so two callbacks for one team can't both keep its token.
  const claim = await claimVercelInstallation({ teamId, teamSlug: slug, clientId: issued.clientId, configurationId, projects });
  if (!claim.took) throw new VercelRefused(otherClient(slug), 409);
  let connectionId: string;
  try {
    // An installation made again writes over the connection its last one wrote; a token connection of the client's to the team is refused.
    connectionId = (await connectVercelInstallation(issued.clientId, { token, teamId, teamSlug: slug, integration: integration.slug, replacing: claim.connectionId })).id;
    await linkVercelConnection(teamId, connectionId);
  } catch (e) {
    if (claim.made) await releaseVercelInstallation(teamId, issued.clientId);
    if (e instanceof ConnectionRefused) throw new VercelRefused(e.message, 409);
    throw e;
  }
  return { teamSlug: slug, clientName: client.name, connectionId, projects: projects.map((p) => p.name) };
}

/**
 * An installation's token, read on afk's server: from the client's
 * connection it was moved into, else, before the boot's move has run, from
 * the delivery secret it was first kept in.
 */
export async function installationToken(i: VercelInstallationRow): Promise<string> {
  const conn = i.connectionId ? await getConnection(i.connectionId) : null;
  if (conn) return vercelTokenOf(await readConnectionCredential(conn.credentialRef));
  if (!i.secretName) throw new Error(`afk holds no token for Vercel team ${i.teamSlug}: connect it again from the client's Connections`);
  return deliveryToken(deliverySecretRef(i.clientId, i.secretName));
}

/**
 * Whether the arriving person administers a client now: their roles read
 * afresh from the store. Where they are no person, as a copy's driver or a
 * machine is, a hub finds no role, and a Mac's one person holds every one.
 */
export async function adminNow(personId: string | null, clientId: string): Promise<boolean> {
  if (!onHub()) return true;
  if (!personId) return false;
  const { isAdminAt, loadRoleWorld } = await import("../roles");
  return isAdminAt(await loadRoleWorld(), personId, { kind: "client", id: clientId });
}

/**
 * Each installation's projects read again through its token, for the All
 * clients card: those last read at least `olderThanMs` ago, all by one
 * deadline. Kept where the read worked, and the error noted beside the
 * projects last read where it didn't or ran out of time; either stamps the
 * read, so a failure is asked again no sooner than a success.
 */
export async function readVercelInstallations(
  readToken: (i: VercelInstallationRow) => Promise<string>,
  opts: { olderThanMs: number; by?: number } = { olderThanMs: 0 },
): Promise<VercelInstallationRow[]> {
  const by = opts.by ?? Date.now() + VERCEL_READ_MS;
  for (const i of await listVercelInstallations()) {
    if (i.readAt && Date.now() - Date.parse(i.readAt) < opts.olderThanMs) continue;
    // Out of time: the rest keep what afk last read, and the card says why.
    if (Date.now() >= by) {
      await noteVercelRead(i.teamId, { error: `${VERCEL_SLOW}: these are the projects afk last read` });
      continue;
    }
    try {
      await noteVercelRead(i.teamId, { projects: await vercelProjects(await readToken(i), i.teamId, by) });
    } catch (e) {
      await noteVercelRead(i.teamId, { error: e instanceof VercelUnanswered && e.message === VERCEL_SLOW ? `${VERCEL_SLOW}: these are the projects afk last read` : (e as Error).message });
    }
  }
  return listVercelInstallations();
}

/** The read a look started behind its answer, one to a process: on `globalThis`, since each bundle carries its own copy of this module. */
const g = globalThis as { __afkVercelReadV1?: { reading: Promise<void> | null } };
const behind = (g.__afkVercelReadV1 ??= { reading: null });

/**
 * `readVercelInstallations` started behind the look that asked (AFK-7830),
 * outside its request, so the look answers with the projects afk last read
 * and the card's next look shows what this read. None is started while one
 * is in flight. Whether this call started one.
 */
export function readVercelInstallationsBehind(readToken: (i: VercelInstallationRow) => Promise<string>, opts: { olderThanMs: number }): boolean {
  if (behind.reading) return false;
  const reading: Promise<void> = outsideRequest(() =>
    readVercelInstallations(readToken, opts).then(
      () => undefined,
      (e) => log.error("vercel", `the installations' projects weren't read again: ${(e as Error).message}`),
    ),
  ).finally(() => {
    if (behind.reading === reading) behind.reading = null;
  });
  behind.reading = reading;
  return true;
}

/** Whether a read started behind a look is in flight now. */
export function vercelReading(): boolean {
  return behind.reading !== null;
}

/** Until the read started behind a look, if one is in flight, has ended. */
export async function vercelReadBehind(): Promise<void> {
  await behind.reading;
}
