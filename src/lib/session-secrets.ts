import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { bao, openBaoConfig, sessionLogin, type SessionIdentity } from "./openbao";
import { isSessionEntry, removeAside } from "./remove-tree";
import { SESSION_SECRETS_ROOT } from "./repo-path";

/**
 * A session's own OpenBao token and the credential files read with it
 * (AFK-643), under {@link SESSION_SECRETS_ROOT}. Settled with AFK-630: the
 * token lives as long as the session, renewed while it does and revoked when
 * it is over, and the directory goes with it, but not on a rest, which a
 * revive picks up from.
 *
 * No database import: what "over" means is the sweep's to decide
 * (`session-secrets-sweep.ts`).
 */

export function sessionSecretsDir(sessionId: string): string {
  return path.join(/*turbopackIgnore: true*/ SESSION_SECRETS_ROOT, sessionId);
}

/**
 * Where a session's OpenBao token is kept, the path its spawn is handed as
 * `BAO_TOKEN_FILE`, never the token itself (AFK-859).
 */
export function sessionBaoTokenFile(sessionId: string): string {
  return tokenFile(sessionId);
}

function tokenFile(sessionId: string): string {
  return path.join(/*turbopackIgnore: true*/ sessionSecretsDir(sessionId), "bao-token");
}

/** Through `node:fs/promises`, as every call here is: the directory is on a hub's shared volume (AFK-14253). */
async function readToken(sessionId: string): Promise<string | null> {
  try {
    return (await readFile(tokenFile(sessionId), "utf8")).trim() || null;
  } catch {
    return null;
  }
}

async function revoke(token: string): Promise<void> {
  // A token that has lapsed or was revoked already answers 403: either way it is gone.
  await bao("POST", "auth/token/revoke-self", token).catch(() => {});
}

/**
 * A fresh token for a spawn. The last spawn's, if any, is revoked first: a
 * revive is a new process, and the old one's token has nothing left to do.
 */
export async function startSessionToken(sessionId: string, identity: SessionIdentity): Promise<string> {
  const old = await readToken(sessionId);
  if (old) await revoke(old);
  const { token } = await sessionLogin(identity);
  await mkdir(sessionSecretsDir(sessionId), { recursive: true, mode: 0o700 });
  await writeFile(tokenFile(sessionId), token, { mode: 0o600 });
  return token;
}

/** The sessions that hold secrets now. */
export async function sessionsWithSecrets(): Promise<string[]> {
  const entries = await readdir(/*turbopackIgnore: true*/ SESSION_SECRETS_ROOT, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return [];
    throw e;
  });
  return entries.filter((d) => d.isDirectory() && isSessionEntry(d.name)).map((d) => d.name);
}

/** Renew a session's token for another period. False when it is gone (lapsed or revoked). */
export async function renewSessionToken(sessionId: string): Promise<boolean> {
  const token = await readToken(sessionId);
  if (!token || !openBaoConfig()) return false;
  try {
    await bao("POST", "auth/token/renew-self", token, {});
    return true;
  } catch {
    return false;
  }
}

/**
 * The session is over: revoke its token and remove its directory, moved aside
 * first (AFK-2293), so a revive's fresh token never lands in a directory being
 * emptied under it.
 */
export async function endSessionSecrets(sessionId: string): Promise<void> {
  const token = await readToken(sessionId);
  if (token && openBaoConfig()) await revoke(token);
  await removeAside(sessionSecretsDir(sessionId));
}
