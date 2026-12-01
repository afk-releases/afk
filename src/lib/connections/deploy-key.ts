import { checkPin, checkRouteHost, HostKeyRefused, keyOfLine, keyscan, remoteOf, scanHost, unpinnedWords, type HostKey, type Keyscan } from "../git-hosts";
import { getClient } from "../store/bound/clients";
import { placeRepos, refuseOutside } from "./place";
import { ConnectionRefused, type ConnectionContext, type RepoRead, type WhoAmI } from "./types";

/**
 * A deploy key (AFK-9811): a git connection over SSH, whose reach is
 * `ssh://host[:port]`, moved here from Another host with its pinned host
 * key. It lands and imports, and reads code for an unmanaged product's
 * read-only mirror (AFK-10066), whose repos a use names as
 * `ssh://user@host/path` URLs on its host. Its Check holds the host to
 * AFK-9808's term 4, as a host git reaches itself, then reads the keys the
 * host shows at the address checked, which the client's Admin compares and
 * confirms before anything is fetched or pushed. Nothing is trusted on
 * first use.
 */

/** How a deploy key's Check reads its host's keys: ssh-keyscan, which a test stands in for. */
export const hostScan: { scan: Keyscan } = { scan: keyscan };

/** Whether a connection's reach is SSH, so it signs in with a deploy key. */
export function isDeployKey(reach: string): boolean {
  return /^ssh:\/\//i.test(reach);
}

/** The deploy key a connection holds, refused where it isn't one afk can use. */
export function readDeployKey(credential: Record<string, string>): string {
  const key = (credential.privateKey ?? credential.value ?? "").trim();
  if (!key) throw new ConnectionRefused("Paste the deploy key's private key.");
  if (!/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]+-----END [A-Z ]*PRIVATE KEY-----/.test(key)) throw new ConnectionRefused("Paste the deploy key's private key, in OpenSSH or PEM form.");
  if (/Proc-Type:.*ENCRYPTED/.test(key)) throw new ConnectionRefused("That key has a passphrase; afk needs one without.");
  return `${key}\n`;
}

/** How a host's key reads on a row: `ed25519 SHA256:…`. */
export function hostKeyWords(k: Pick<HostKey, "type" | "fingerprint">): string {
  return `${k.type.replace(/^ssh-/, "")} ${k.fingerprint}`;
}

/** Whether the key a connection pinned is among those the host shows now: `none` where nothing is pinned. */
export function pinState(pin: string | null, keys: HostKey[]): "none" | "matches" | "changed" {
  const pinned = pin ? keyOfLine(pin) : null;
  if (!pinned) return "none";
  return keys.some((k) => k.type === pinned.type && k.fingerprint === pinned.fingerprint) ? "matches" : "changed";
}

/** What a deploy key's Check found: whose it is, and the keys the host shows. */
export interface DeployKeyWho extends WhoAmI {
  hostKeys: HostKey[];
}

/**
 * A deploy key's Check at its reach: the key's form, the host held to term
 * 4, and the keys the host shows now, scanned at the address checked. A
 * host that shows none is no refusal: the row says it showed none afk could
 * read, as Another host's did. `fixtures`: a loopback fixture an Admin at
 * All clients names, or one already marked so; anyone else's is refused.
 */
export async function deployKeyWho(reach: string, credential: Record<string, string>, fixtures = false, scan: Keyscan = hostScan.scan): Promise<DeployKeyWho> {
  readDeployKey(credential);
  const remote = remoteOf(`${reach.replace(/\/+$/, "")}/repo`);
  if (!remote || remote.transport !== "ssh") throw new ConnectionRefused(`${reach} is not a host over SSH: name it as ssh://git.acme.dev, or git@git.acme.dev.`);
  const pass = await checkRouteHost({ kind: "deploy-key", fixture: fixtures }, remote);
  const keys = await scanHost(remote.host, remote.port, scan, undefined, pass?.address ?? null).catch(() => []);
  return { kind: "key", name: remote.port ? `${remote.host}:${remote.port}` : remote.host, hostKeys: keys };
}

/**
 * The line a client's Admin confirmed, held against a fresh scan, as the
 * one to pin: never one a scan alone chose, nor one the host no longer
 * shows. `fixtures` as {@link deployKeyWho} takes it.
 */
export async function confirmedKey(reach: string, line: string, fixtures = false, scan: Keyscan = hostScan.scan): Promise<string> {
  const wanted = keyOfLine(line);
  if (!wanted) throw new ConnectionRefused("That isn't a host key line.");
  const remote = remoteOf(`${reach.replace(/\/+$/, "")}/repo`);
  if (!remote || remote.transport !== "ssh") throw new ConnectionRefused("Only a deploy key's host has a key to confirm.");
  const pass = await checkRouteHost({ kind: "deploy-key", fixture: fixtures }, remote);
  const now = await scanHost(remote.host, remote.port, scan, undefined, pass?.address ?? null).catch(() => []);
  const seen = now.find((k) => k.type === wanted.type && k.fingerprint === wanted.fingerprint);
  if (!seen) throw new ConnectionRefused(`${remote.host} no longer shows the key ${wanted.fingerprint}: Check it again before confirming.`);
  return `${remote.host} ${seen.type} ${seen.line.split(/\s+/)[2]}`;
}

/** A pinned host key as the settings-write record keeps it (AFK-9808's term 6): its type and fingerprint. */
export function hostKeyRecord(row: { hostKey: string | null }): string | null {
  const k = row.hostKey ? keyOfLine(row.hostKey) : null;
  return k ? `${k.type} ${k.fingerprint}` : null;
}

/**
 * A repo a deploy key reads, as a use's scope keeps it (AFK-10066):
 * `ssh://user@host[:port]/path`, from that or an scp-like `user@host:path`.
 * The user a person typed is kept, and is `git` where none was, as every
 * common host takes for a deploy key (AFK-9778's answer). Null where it
 * isn't an SSH remote.
 */
export function readSshRepo(raw: string): string | null {
  const r = raw.trim();
  const remote = remoteOf(r);
  if (!remote || remote.transport !== "ssh" || !remote.path) return null;
  let user: string | null = null;
  if (/^ssh:\/\//i.test(r)) {
    try {
      user = decodeURIComponent(new URL(r).username) || null;
    } catch {
      return null;
    }
  } else user = /^([^@/\s:]+)@/.exec(r)?.[1] ?? null;
  const host = remote.host.includes(":") ? `[${remote.host}]` : remote.host;
  return `ssh://${encodeURIComponent(user ?? "git")}@${host}${remote.port ? `:${remote.port}` : ""}/${remote.path}`;
}

/**
 * How git reads one repo with a deploy key, for the read-only mirror
 * (AFK-10066): the repo named by the use, inside the reach and outside the
 * fence; the host held to AFK-9808's term 4, as a host git reaches itself;
 * and a fresh scan of the pinned key's type, at the address checked, still
 * showing the pinned key. With no pin, or a changed one, nothing is read:
 * {@link HostKeyRefused}, in the words of the host-key states. The key and
 * the pin go to git as files, never argv, the environment or a URL
 * (`git-upstream.ts`).
 */
export async function deployKeyRead(ctx: ConnectionContext, repo: string, deadline?: number): Promise<RepoRead> {
  if (!placeRepos(ctx.place).includes(repo)) throw new ConnectionRefused(`${repo} is outside this connection, so afk didn't reach it.`);
  if (!ctx.clientId) throw new Error("a deploy key's read names its client");
  await refuseOutside({ tool: "git", reach: ctx.reach, clientId: ctx.clientId }, repo);
  const remote = remoteOf(repo);
  if (!remote || remote.transport !== "ssh") throw new ConnectionRefused(`A deploy key reads over SSH only: name ${repo} as git@host:group/repo.`);
  const route = { host: remote.host, pin: ctx.hostKey ?? null, clientName: ctx.clientName ?? (await getClient(ctx.clientId))?.name ?? "its client" };
  const pin = route.pin ? keyOfLine(route.pin) : null;
  if (!pin) throw new HostKeyRefused(unpinnedWords(route));
  const pass = await checkRouteHost({ kind: "deploy-key", fixture: ctx.fixtures === true }, remote, { deadline });
  await checkPin(route, remote, hostScan.scan, pass?.address ?? null, "fetch");
  return {
    url: repo,
    ssh: {
      privateKey: readDeployKey(ctx.credential),
      // Named by the host alone, which ssh matches through HostKeyAlias whatever the port or address, as a push's is.
      knownHosts: `${remote.host} ${pin.type} ${pin.line.split(/\s+/)[2]}\n`,
      type: pin.type,
      host: remote.host,
      address: pass?.address ?? null,
    },
  };
}
