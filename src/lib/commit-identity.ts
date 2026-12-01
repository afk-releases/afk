import type { Actor } from "./domain/jobs";
import { tailnetHost } from "./sign-in";
import { log } from "./log";

/**
 * Who a commit names (AFK-1042, P7 of the multi-user plan). An agent never
 * poses as a person, so a session's commits are authored by afk, named with
 * its ref, at a no-reply address on the AFK's own domain, and committed by
 * afk at the same address. Until this, sessions inherited the Mac's
 * `~/.gitconfig`, and 923 of afk's first 954 commits named the user.
 *
 * A session is told its identity in its environment (`GIT_AUTHOR_*`,
 * `GIT_COMMITTER_*`), on the Mac and in a pod, and the lander's rebase
 * sets it on any commit that came without it. The person the work was done
 * for is a trailer the lander adds, `On-behalf-of`, never the author; and on
 * a repo whose landings are certified to the DCO (`ProductRepo.dco`), the
 * owner's recorded yes is their `Signed-off-by`.
 */

/** The committer every agent commit names. */
export const AFK_COMMITTER = "afk";

const g = globalThis as unknown as { __afkCommitDomain?: string };

/**
 * The domain of afk's no-reply address: `AFK_COMMIT_DOMAIN` where it's set,
 * else the board's host as a hub's chart names it (`AFK_BOARD_ORIGIN`), else
 * the Mac's tailnet name, else `localhost`. Read once per process. Dev
 * Squad's Mac sets `AFK_COMMIT_DOMAIN` to its hub's board host, so its
 * commits read the same before and after the cutover, and no tailnet name
 * reaches a public history.
 */
export async function commitDomain(): Promise<string> {
  if (g.__afkCommitDomain) return g.__afkCommitDomain;
  const told = process.env.AFK_COMMIT_DOMAIN?.trim();
  const board = boardHost(process.env.AFK_BOARD_ORIGIN);
  const domain = told || board || (await tailnetHost()) || "localhost";
  g.__afkCommitDomain = domain;
  return domain;
}

function boardHost(origin: string | undefined): string | null {
  // The first, where a hub answers at a second name too (AFK-8628).
  const first = origin?.split(",")[0].trim();
  if (!first) return null;
  try {
    return new URL(first).hostname || null;
  } catch {
    return null;
  }
}

/** afk's no-reply address on a domain. */
export function noreplyAt(domain: string): string {
  return `noreply@${domain}`;
}

/** The author an agent's commit names: afk, with the ref it worked under. */
export function agentAuthor(ref: string, domain: string): { name: string; email: string } {
  return { name: `afk (${ref})`, email: noreplyAt(domain) };
}

/** The environment that makes git name afk as author and committer. */
export function gitIdentityEnv(ref: string, domain: string): Record<string, string> {
  const author = agentAuthor(ref, domain);
  return {
    GIT_AUTHOR_NAME: author.name,
    GIT_AUTHOR_EMAIL: author.email,
    GIT_COMMITTER_NAME: AFK_COMMITTER,
    GIT_COMMITTER_EMAIL: author.email,
  };
}

/**
 * A session's git identity, by its id: its todo's ref for a Do, its own for
 * a session above a todo. Empty for a session afk doesn't know, which then
 * commits as git would have it and is corrected by the lander.
 */
export async function sessionGitEnv(sessionId: string): Promise<Record<string, string>> {
  try {
    const db = { ...(await import("./store/bound/products")), ...(await import("./store/bound/sessions")) };
    const { sessionPushScope } = await import("./push-scope");
    const session = await db.getSession(sessionId);
    if (!session) return {};
    const scope = await sessionPushScope(session, db.getTodo);
    return gitIdentityEnv(scope?.ref ?? session.ref ?? session.id, await commitDomain());
  } catch (e) {
    // A spawn never fails for this: the lander names afk on what it lands.
    log.warn("commit-identity", `${sessionId}: no git identity: ${(e as Error).message}`);
    return {};
  }
}

/**
 * A person as a trailer names them: `Name <email>`, or the name alone where
 * afk holds no address. A Mac's tailnet login (`avery@github`) is held
 * as an email but isn't one, and nothing that isn't goes into a history that
 * may be published.
 */
export function personTrailerValue(name: string, email: string | null): string {
  return email && isAddress(email) ? `${name} <${email}>` : name;
}

/** Whether a string reads as a mail address: something at a domain with a dot in it. */
export function isAddress(email: string): boolean {
  return /^[^\s@<>]+@[^\s@<>.]+(\.[^\s@<>.]+)+$/.test(email);
}

/** An actor as a trailer names them, with the email afk holds for them now. */
export async function trailerValueOf(actor: Actor): Promise<string> {
  const person = await (await import("./store/bound/people")).getPerson(actor.id);
  return personTrailerValue(person?.name ?? actor.name, person?.email ?? null);
}
