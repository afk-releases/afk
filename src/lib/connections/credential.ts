import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { holdsAfkOwn, isOpenBaoRef, kvDelete, kvRead, kvWrite, openBaoConfig, REF_PREFIX, serverLogin } from "../openbao";
import { SECRETS_DIR } from "../repo-path";

/**
 * Where a connection's credential is held (AFK-2649): on afk's server
 * alone, as the landing App's key is. On an afk that holds its own secrets
 * in OpenBao (the board, a hub) it is `openbao:afk/connections/<client>/<id>`
 * on the `afk` mount, which only the server's policy reaches (`board.py`):
 * never a session's, a check's, or a cell's delivery role, which reads the
 * delivery mount's client paths. Anywhere else (a tier, a scratch server, a
 * test) it is a mode-600 file under afk's own secrets directory. No session
 * is ever handed it: an adapter reads it in afk's server for each call.
 *
 * It is not held in memory with afk's other own secrets
 * (`OWN_FOLDERS`): a connection's key is read only when its adapter calls.
 */
const MOUNT = "afk";

function kvPathOf(ref: string): string {
  return ref.slice(`${REF_PREFIX}${MOUNT}/`.length);
}

export function connectionCredentialRef(clientId: string, connectionId: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(clientId) || !/^[A-Za-z0-9-]+$/.test(connectionId)) throw new Error("not a connection's id");
  if (holdsAfkOwn(openBaoConfig())) return `${REF_PREFIX}${MOUNT}/connections/${clientId}/${connectionId}`;
  return path.join(/*turbopackIgnore: true*/ SECRETS_DIR, "connections", clientId, `${connectionId}.json`);
}

/** Write a connection's credential, returning its reference. */
export async function writeConnectionCredential(clientId: string, connectionId: string, data: Record<string, string>): Promise<string> {
  const ref = connectionCredentialRef(clientId, connectionId);
  if (isOpenBaoRef(ref)) {
    const config = openBaoConfig()!;
    await kvWrite(await serverLogin(config), MOUNT, kvPathOf(ref), data, config);
    return ref;
  }
  mkdirSync(path.dirname(ref), { recursive: true, mode: 0o700 });
  writeFileSync(ref, JSON.stringify(data), { mode: 0o600 });
  return ref;
}

/** A connection's credential, for an adapter's call in afk's server. */
export async function readConnectionCredential(ref: string): Promise<Record<string, string>> {
  if (isOpenBaoRef(ref)) {
    if (!ref.startsWith(`${REF_PREFIX}${MOUNT}/connections/`)) throw new Error(`${ref} is not a connection's key`);
    const config = openBaoConfig();
    if (!config) throw new Error(`${ref} is in OpenBao, and this afk is not on OpenBao`);
    const data = await kvRead(await serverLogin(config), MOUNT, kvPathOf(ref), config);
    if (!data) throw new Error(`${ref} holds nothing`);
    return data;
  }
  let text: string;
  try {
    text = readFileSync(/*turbopackIgnore: true*/ ref, "utf8");
  } catch {
    throw new Error(`the connection's key ${ref} can't be read`);
  }
  return JSON.parse(text) as Record<string, string>;
}

/** Forget a connection's credential, every version of it: at Disconnect, and once a Change has replaced it. */
export async function dropConnectionCredential(ref: string): Promise<void> {
  if (isOpenBaoRef(ref)) {
    const config = openBaoConfig();
    if (!config) return;
    await kvDelete(await serverLogin(config), MOUNT, kvPathOf(ref), config);
    return;
  }
  if (existsSync(/*turbopackIgnore: true*/ ref)) rmSync(ref, { force: true });
}
