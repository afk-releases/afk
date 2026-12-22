import { execFile } from "node:child_process";
import { CHILD_OUTPUT_BYTES, rethrowNamed } from "./child-output";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { ProductRepo } from "./domain/products";
import { gitIncludeEnv } from "./git-remote";
import { serverFaultOf } from "./push-fault";
import { REF_PREFIX, afkOwnReady, afkOwnSecrets, deleteAfkOwn, holdsAfkOwn } from "./openbao";
import { SECRETS_DIR } from "./repo-path";
import type { ClientConnectionRow, LandUseRow } from "./store/connections";
import { checkGitHost, proxyFor, type HostPass } from "./connections/host-check";
import { ConnectionRefused, type HostKey } from "./connections/types";
import { readConnectionCredential } from "./connections/credential";

/**
 * A git of record on another host, reached through a client's git
 * connection (AFK-2635, AFK-9811), beside GitHub's App (ADR 0057). A
 * connection holds one host and one credential: a token over HTTPS, or a
 * deploy key over SSH. That reaches GitLab, Bitbucket, Azure DevOps,
 * CodeCommit, Forgejo, or GitHub without an App. A product's `land` use of
 * the connection names the repos it lands there, and is the opt-in: a repo
 * whose remote is on the connection's host, at a path the use names, lands
 * by the `host` route. The lander pushes its main there after every
 * landing, fast-forward only and never forcing, and reads the host's main
 * before each landing as it reads GitHub's (AFK-737). An `import` use only
 * clones through it.
 *
 * Over SSH the host's key is pinned. Check scans it, the client's
 * Connections show its fingerprint, and the client's Admin confirms it
 * there, which writes the one known_hosts line. Until then nothing is
 * fetched or pushed: nothing is trusted on first use. Every git call runs
 * ssh against that line alone, and before each push a fresh scan of the
 * pinned key's type must still show the same key.
 *
 * Every git call checks the host first (AFK-9808's term 4, `checkGitHost`):
 * it resolves to no loopback, private, link-local or cluster address, and
 * git is pinned to the address checked, so a rebind can't move the
 * credential inside. A loopback host is a fixture only an Admin at All
 * clients could name, and passes.
 *
 * The credential is the connection's, on afk's server alone
 * (`connections/credential.ts`). Nothing hands it to a session, nothing
 * prints it, and git gets it through a mode-600 file that goes once the
 * call ends, never its argv, its environment or a URL.
 */

export type HostCredential = { kind: "token"; user: string | null; token: string } | { kind: "deploy-key"; privateKey: string };

export type { HostKey } from "./connections/types";

/**
 * One land or import use of a client's git connection, as a repo's route
 * reads it (AFK-9811): the host and the repos it names there, how afk signs
 * in, and where the credential is kept, never the credential.
 */
export interface HostRoute {
  /** The use's id. */
  id: string;
  connectionId: string;
  clientId: string;
  /** The client's name, for the words that send a person to its Settings. */
  clientName: string;
  /** The connection's name, as its row shows it. */
  name: string;
  purpose: "land" | "import";
  /** The product it serves, or null for every product of the client. */
  productId: string | null;
  /** The connection's host, lower-cased and without its port, as the repos' remotes name it. */
  host: string;
  /** The repos the use names, as their paths on that host (`group/repo`), without `.git`. */
  repos: string[];
  kind: HostCredential["kind"];
  /** Where afk's server keeps the credential. */
  credentialRef: string;
  /** The credential itself, where a test stands in for the store. */
  credential?: HostCredential;
  /** A deploy key's pinned host key, the one known_hosts line its Admin confirmed, else null. */
  pin: string | null;
  /** A connection to this machine's loopback, which only an Admin at All clients makes: its calls alone skip the host check. */
  fixture?: boolean;
}

/* ---------- the move's source: Another host's old entries ---------- */

/**
 * An *Another host* entry as afk kept it before connections belonged to
 * clients (AFK-2635): read only by the move (`connections/host-move.ts`),
 * which leaves it in place until a later build than the one that moved it,
 * so a rollback still lands by it, and then deletes it (AFK-10067).
 */
export interface GitHostSecret {
  id: string;
  /** The entry's host, lower-cased, no port. */
  host: string;
  /** The paths on the host it named (`group/repo`). */
  repos: string[];
  credential: HostCredential;
  /** The known_hosts line an Admin confirmed, where the entry was over SSH. */
  pin: string | null;
  createdAt: string;
}

export const GIT_HOSTS_PATH = path.join(/*turbopackIgnore: true*/ SECRETS_DIR, "git-hosts.json");

/** Where a hub kept an entry: `afk/app/git-host-<id>`, one field, `json`. */
const OWN_PREFIX = "app/git-host-";

function valid(x: unknown): x is GitHostSecret {
  const e = x as GitHostSecret | null;
  return !!e && typeof e.id === "string" && typeof e.host === "string" && Array.isArray(e.repos) && !!e.credential;
}

/**
 * Every old entry. On a hub it is read from afk's own secrets in memory,
 * and throws while OpenBao has not given them up yet: a sealed store is not
 * "no entry", which would move nothing and mark nothing.
 */
export function readHosts(file = GIT_HOSTS_PATH): GitHostSecret[] {
  if (file === GIT_HOSTS_PATH && holdsAfkOwn()) {
    return afkOwnSecrets()
      .filter(([p]) => p.startsWith(`afk/${OWN_PREFIX}`))
      .flatMap(([, data]) => {
        try {
          const parsed = JSON.parse(data.json ?? "null");
          return valid(parsed) ? [parsed] : [];
        } catch {
          return [];
        }
      })
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
  if (!existsSync(/*turbopackIgnore: true*/ file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(/*turbopackIgnore: true*/ file, "utf8"));
    return Array.isArray(parsed) ? parsed.filter(valid) : [];
  } catch {
    return [];
  }
}

/**
 * Delete the old entries with these ids (AFK-10067): on a hub from afk's own
 * secrets, elsewhere from the file, which goes once it holds none. Returns
 * how many it deleted.
 */
export async function dropHosts(ids: ReadonlySet<string>, file = GIT_HOSTS_PATH): Promise<number> {
  if (ids.size === 0) return 0;
  if (file === GIT_HOSTS_PATH && holdsAfkOwn()) {
    await afkOwnReady();
    let n = 0;
    for (const [p, data] of afkOwnSecrets()) {
      if (!p.startsWith(`afk/${OWN_PREFIX}`)) continue;
      let id: unknown;
      try {
        id = (JSON.parse(data.json ?? "null") as { id?: unknown } | null)?.id;
      } catch {
        continue;
      }
      if (typeof id !== "string" || !ids.has(id)) continue;
      await deleteAfkOwn(`${REF_PREFIX}${p}`);
      n++;
    }
    return n;
  }
  if (!existsSync(/*turbopackIgnore: true*/ file)) return 0;
  let all: unknown[];
  try {
    const parsed = JSON.parse(readFileSync(/*turbopackIgnore: true*/ file, "utf8"));
    if (!Array.isArray(parsed)) return 0;
    all = parsed;
  } catch {
    return 0;
  }
  const kept = all.filter((e) => !(valid(e) && ids.has(e.id)));
  if (kept.length === all.length) return 0;
  if (kept.length === 0) rmSync(/*turbopackIgnore: true*/ file, { force: true });
  else writeFileSync(/*turbopackIgnore: true*/ file, JSON.stringify(kept, null, 2), { mode: 0o600 });
  return all.length - kept.length;
}

/** `readHosts`, once afk's own secrets are loaded. */
export async function readHostsReady(file = GIT_HOSTS_PATH): Promise<GitHostSecret[]> {
  if (file === GIT_HOSTS_PATH && holdsAfkOwn()) await afkOwnReady();
  return readHosts(file);
}

/* ---------- a remote, and the route that reaches it ---------- */

/**
 * A host that is this machine, by its literal name or address: a fixture
 * only an Admin at All clients names (AFK-9808's term 4). The one decider
 * of it: `git-upstream.ts`, `place.ts`, `connect.ts` and the move read it
 * from here.
 */
export const LOOPBACK_HOST = /^(localhost|127(\.\d+){3}|::1)$/;

/** A remote URL as this adapter reads it. */
export interface Remote {
  transport: "https" | "http" | "ssh";
  host: string;
  port: number | null;
  /** The repo's path on the host, without a leading slash or `.git`. */
  path: string;
}

/** A remote URL, or null where it is no HTTPS, HTTP or SSH URL this adapter reaches. */
export function remoteOf(url: string | null): Remote | null {
  if (!url) return null;
  const u = url.trim();
  const clean = (p: string) => p.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/, "");
  // scp-like: user@host:path
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)(.+)$/.exec(u);
  if (scp && !/^[a-z+]+:\/\//i.test(u)) return { transport: "ssh", host: scp[1].toLowerCase(), port: null, path: clean(scp[2]) };
  let parsed: URL;
  try {
    parsed = new URL(u);
  } catch {
    return null;
  }
  const transport = parsed.protocol === "https:" ? "https" : parsed.protocol === "http:" ? "http" : parsed.protocol === "ssh:" ? "ssh" : null;
  if (!transport || !parsed.hostname) return null;
  return {
    transport,
    host: parsed.hostname.toLowerCase().replace(/^\[|\]$/g, ""),
    port: parsed.port ? Number(parsed.port) : null,
    path: clean(decodeURIComponent(parsed.pathname)),
  };
}

/** A remote as a use's scope names it, a URL whatever the remote's form: `ssh://host[:port]/path` for an scp-like one. */
export function scopeUrlOf(url: string): string | null {
  const r = remoteOf(url);
  if (!r) return null;
  return `${r.transport}://${r.host.includes(":") ? `[${r.host}]` : r.host}${r.port ? `:${r.port}` : ""}/${r.path}`;
}

const samePath = (a: string, b: string) => a.replace(/\.git$/, "").toLowerCase() === b.replace(/\.git$/, "").toLowerCase();

/** The route that names this remote, among `routes`, or null. */
export function hostOf<R extends Pick<HostRoute, "host" | "repos">>(remoteUrl: string | null, routes: R[]): R | null {
  const r = remoteOf(remoteUrl);
  if (!r) return null;
  return routes.find((h) => h.host === r.host && h.repos.some((p) => samePath(r.path, p))) ?? null;
}

/** The routes a repo lands by: its product's `land` uses, never an import alone. */
export function landing(routes: HostRoute[]): HostRoute[] {
  return routes.filter((r) => r.purpose === "land");
}

/** The connection a route goes through, as a person names it: "Acme's connection gitlab.acme.dev". */
export function connectionWords(route: Pick<HostRoute, "clientName" | "name">): string {
  return `${route.clientName}'s connection ${route.name}`;
}

/** The words sending a person to confirm a host's key (the words table of AFK-9811). */
export function unpinnedWords(route: Pick<HostRoute, "host" | "clientName">): string {
  return `${route.host}'s key isn't pinned yet: Check the connection in ${route.clientName}'s Settings › Connections, and confirm the key it shows`;
}

/**
 * Why this route can't reach this remote, or null where it can: a token only
 * over HTTPS (HTTP only to a loopback host, a local fixture), a deploy key
 * only over SSH, and SSH only once the host's key is pinned.
 */
export function unreachable(route: HostRoute, remote: Remote): string | null {
  if (route.kind === "token") {
    if (remote.transport === "ssh") return `a token reaches ${route.host} only over HTTPS, and this remote is SSH: name it https://${route.host}/${remote.path}.git`;
    if (remote.transport === "http" && !LOOPBACK_HOST.test(remote.host)) return `afk sends a credential over HTTPS or SSH only, and this remote is plain HTTP`;
    return null;
  }
  if (remote.transport !== "ssh") return `a deploy key reaches ${route.host} only over SSH, and this remote is ${remote.transport.toUpperCase()}: name it git@${route.host}:${remote.path}.git`;
  if (!route.pin) return unpinnedWords(route);
  return null;
}

/** A connection's reach as a route reads it: the host, and whether it signs in with a deploy key. */
export function reachHostOf(reach: string): { host: string; port: number | null; kind: HostCredential["kind"] } | null {
  try {
    const u = new URL(reach);
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return { host, port: u.port ? Number(u.port) : null, kind: u.protocol === "ssh:" ? "deploy-key" : "token" };
  } catch {
    return null;
  }
}

/** A connection's land and import uses as routes, for the connection's own client. */
export function routesOf(uses: LandUseRow[], clientName: string, nameOf: (c: ClientConnectionRow) => string): HostRoute[] {
  return uses.flatMap((u) => {
    const c = u.connection;
    if (c.tool !== "git") return [];
    const at = reachHostOf(c.reach);
    if (!at) return [];
    const repos = u.scope
      .split(/[\s,]+/)
      .filter(Boolean)
      .map((s) => remoteOf(s))
      .filter((r): r is Remote => !!r && r.host === at.host)
      .map((r) => r.path);
    return [
      {
        id: u.useId,
        connectionId: c.id,
        clientId: c.clientId,
        clientName,
        name: nameOf(c),
        purpose: u.purpose,
        productId: u.productId,
        host: at.host,
        repos,
        kind: at.kind,
        credentialRef: c.credentialRef,
        pin: c.hostKey,
        fixture: c.fixture,
      },
    ];
  });
}

/* ---------- the host's key ---------- */

/** A known_hosts line's key, with its SHA256 fingerprint as ssh-keygen -l prints it. */
export function keyOfLine(line: string): HostKey | null {
  const parts = line.trim().split(/\s+/);
  if (parts.length < 3) return null;
  const [, type, key] = parts;
  const digest = createHash("sha256").update(Buffer.from(key, "base64")).digest("base64").replace(/=+$/, "");
  return { type, fingerprint: `SHA256:${digest}`, line: parts.slice(0, 3).join(" ") };
}

/** How afk reads a host's keys: ssh-keyscan, which a test stands in for. `address` is where the host was checked to be. */
export type Keyscan = (host: string, port: number | null, types?: string, address?: string | null) => Promise<string>;

const exec = promisify(execFile);

export const keyscan: Keyscan = async (host, port, types, address) => {
  const { stdout } = await exec("ssh-keyscan", ["-T", "10", ...(port ? ["-p", String(port)] : []), ...(types ? ["-t", types] : []), address ?? host], { cwd: tmpdir(), timeout: 30_000 });
  return stdout;
};

/** The keys a host shows now, one per type. */
export async function scanHost(host: string, port: number | null, scan: Keyscan = keyscan, types?: string, address?: string | null): Promise<HostKey[]> {
  const out = await scan(host, port, types, address);
  return out
    .split("\n")
    .filter((l) => l.trim() && !l.startsWith("#"))
    .flatMap((l) => {
      const k = keyOfLine(l);
      return k ? [k] : [];
    });
}

/** The key to offer for confirming: ed25519 first, as ssh prefers it. */
export function offeredKey(keys: HostKey[]): HostKey | null {
  const order = ["ssh-ed25519", "ecdsa-sha2-nistp256", "ecdsa-sha2-nistp384", "ecdsa-sha2-nistp521", "ssh-rsa"];
  const rank = (k: HostKey) => (order.includes(k.type) ? order.indexOf(k.type) : order.length);
  return [...keys].sort((a, b) => rank(a) - rank(b))[0] ?? null;
}

/** The algorithms ssh offers for a pinned key's type: an RSA key is signed with SHA-2. */
function hostKeyAlgorithms(type: string): string {
  return type === "ssh-rsa" ? "rsa-sha2-512,rsa-sha2-256,ssh-rsa" : type;
}

/**
 * A host whose key isn't the one an Admin pinned, or has no pin at all: no
 * retry heals it, only an Admin's Check and confirm on the client's
 * Connections, so the lander fails the landing at once rather than hold the
 * repo (AFK-10007).
 */
export class HostKeyRefused extends Error {}

/**
 * Where a git call may go (AFK-9808's term 4): the host checked as every
 * connect is, an SSH one as a host git reaches itself, since git's ssh
 * never goes through the installation's proxy. Null for a loopback host on
 * a connection marked a fixture, which only an Admin at All clients makes;
 * any other connection's loopback host is refused as any inside address is.
 * On a hub with a proxy set, a refusal of an SSH host says so (AFK-9778's
 * answer to AFK-9811).
 */
export async function checkRouteHost(route: Pick<HostRoute, "kind" | "fixture">, remote: Remote, opts: { deadline?: number } = {}): Promise<HostPass | null> {
  if (route.fixture === true && LOOPBACK_HOST.test(remote.host)) return null;
  const ssh = route.kind === "deploy-key";
  try {
    return await checkGitHost(remote.host, remote.port ?? (ssh ? 22 : 443), { direct: ssh, deadline: opts.deadline });
  } catch (e) {
    if (ssh && e instanceof ConnectionRefused && proxyFor(remote.host)) {
      throw new ConnectionRefused(
        `${e.message} SSH doesn't go through the installation's proxy, so the hub must reach ${remote.host} itself; a token over HTTPS does go through it.`,
      );
    }
    throw e;
  }
}

/**
 * Refuse where the host's key no longer matches its pin: a fresh scan of the
 * pinned key's type alone, at the address checked, so a host that adds a
 * key of another type isn't refused, and ssh itself refuses too, against
 * the pin alone. A scan that shows no key of the type is a plain Error,
 * since a network blip can hide it. `act` is what the refusal says was
 * held back: a push of the lander's, or a mirror's fetch (AFK-10066), whose
 * line reads in the words of the host-key states on the client's
 * Connections.
 */
export async function checkPin(
  route: Pick<HostRoute, "pin" | "host" | "clientName">,
  remote: Remote,
  scan: Keyscan = keyscan,
  address: string | null = null,
  act: "push" | "fetch" = "push",
): Promise<void> {
  const pin = route.pin ? keyOfLine(route.pin) : null;
  if (!pin) throw new HostKeyRefused(unpinnedWords(route));
  const now = await scanHost(remote.host, remote.port, scan, pin.type, address).catch(() => []);
  const same = now.find((k) => k.type === pin.type);
  if (!same) throw new Error(`${route.host} showed no ${pin.type} key, so afk can't confirm it is the host it pinned: nothing was ${act === "push" ? "pushed" : "fetched"}`);
  if (same.fingerprint === pin.fingerprint) return;
  if (act === "fetch") {
    const words = (k: HostKey) => `${k.type.replace(/^ssh-/, "")} ${k.fingerprint}`;
    throw new HostKeyRefused(
      `Host key changed: ${route.host} shows ${words(same)}, and afk pinned ${words(pin)}. Nothing is fetched until the new key is confirmed in ${route.clientName}'s Settings › Connections, so check it with ${route.host}'s administrator first.`,
    );
  }
  throw new HostKeyRefused(
    `${route.host}'s ${pin.type} key is ${same.fingerprint}, not the pinned ${pin.fingerprint}: refused before any push. Where the host's administrator changed it, Check the connection in ${route.clientName}'s Settings › Connections, and confirm the new key.`,
  );
}

/* ---------- git as the connection ---------- */

/** A shell word for ssh's command line, which git runs through a shell. */
const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The ssh git runs for a deploy key: that key alone, no agent, no prompt,
 * no config, and the pin as the only host it trusts. Where the host was
 * checked to an address, ssh goes there, and matches the pin by the host's
 * name (`HostKeyAlias`). A key that isn't the pinned one, or a host that
 * offers another type, fails the call.
 */
export function sshCommand(keyFile: string, knownHosts: string, type: string, alias?: { host: string; address: string | null }): string {
  return [
    "ssh",
    "-F /dev/null",
    `-i ${sq(keyFile)}`,
    "-o IdentitiesOnly=yes",
    "-o IdentityAgent=none",
    "-o BatchMode=yes",
    "-o StrictHostKeyChecking=yes",
    `-o UserKnownHostsFile=${sq(knownHosts)}`,
    "-o GlobalKnownHostsFile=/dev/null",
    "-o UpdateHostKeys=no",
    ...(alias ? [`-o HostKeyAlias=${sq(alias.host)}`] : []),
    ...(alias?.address ? [`-o HostName=${sq(alias.address)}`] : []),
    `-o HostKeyAlgorithms=${hostKeyAlgorithms(type)}`,
  ].join(" ");
}

/** A route's credential: the one a test stands in with, else the connection's, read on afk's server. */
export async function credentialOf(route: HostRoute): Promise<HostCredential> {
  if (route.credential) return route.credential;
  const held = await readConnectionCredential(route.credentialRef);
  if (route.kind === "deploy-key") {
    if (!held.privateKey) throw new Error(`${route.name} holds no deploy key`);
    return { kind: "deploy-key", privateKey: held.privateKey.endsWith("\n") ? held.privateKey : `${held.privateKey}\n` };
  }
  const token = (held.token ?? held.value ?? "").trim();
  if (!token) throw new Error(`${route.name} holds no token`);
  return { kind: "token", user: held.user?.trim() || null, token };
}

/**
 * git with the connection's credential in files of afk's own, once the host
 * passed its check: a token as an HTTP header for that host's origin alone,
 * in a mode-600 git config the environment includes by path (as
 * {@link gitAsApp} does), with redirects off and the host pinned to the
 * address checked; a deploy key as a mode-600 key file and the pin as a
 * known_hosts file, which ssh is pointed at with nothing else trusted. All
 * of them go once the call ends, and what git says comes back with the
 * credential taken out. Each file is written and removed through
 * `node:fs/promises`, since {@link SECRETS_DIR} is on a hub's shared volume
 * (AFK-14248).
 */
export async function gitAsHost(route: HostRoute, remote: Remote, args: string[], cwd: string): Promise<{ stdout: string; stderr: string }> {
  const pass = await checkRouteHost(route, remote);
  const credential = await credentialOf(route);
  const dir = path.join(/*turbopackIgnore: true*/ SECRETS_DIR, "git-as-host");
  await mkdir(/*turbopackIgnore: true*/ dir, { recursive: true, mode: 0o700 });
  const stem = path.join(/*turbopackIgnore: true*/ dir, randomBytes(8).toString("hex"));
  const files: string[] = [];
  const put = async (file: string, text: string) => {
    files.push(file);
    await writeFile(/*turbopackIgnore: true*/ file, text, { mode: 0o600 });
    await chmod(/*turbopackIgnore: true*/ file, 0o600);
  };
  let config: string;
  const pairs: string[] = [];
  if (credential.kind === "token") {
    const origin = `${remote.transport}://${remote.host}${remote.port ? `:${remote.port}` : ""}/`;
    const basic = Buffer.from(`${credential.user || "afk"}:${credential.token}`).toString("base64");
    config = `[http "${origin}"]\n\textraHeader = Authorization: Basic ${basic}\n`;
    pairs.push("-c", "http.followRedirects=false", ...(pass?.pin ? ["-c", `http.curloptResolve=${pass.pin}`] : []));
  } else {
    const pin = route.pin ? keyOfLine(route.pin) : null;
    if (!pin) throw new HostKeyRefused(unpinnedWords(route));
    await put(`${stem}.key`, credential.privateKey);
    // Named by the host alone, which ssh matches through HostKeyAlias whatever the port or address.
    await put(`${stem}.known_hosts`, `${remote.host} ${pin.type} ${pin.line.split(/\s+/)[2]}\n`);
    const ssh = sshCommand(`${stem}.key`, `${stem}.known_hosts`, pin.type, { host: remote.host, address: pass?.address ?? null });
    config = `[core]\n\tsshCommand = "${ssh.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"\n`;
  }
  try {
    await put(`${stem}.gitconfig`, config);
    const env: Record<string, string | undefined> = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "" };
    // Either would win over core.sshCommand.
    delete env.GIT_SSH_COMMAND;
    delete env.GIT_SSH;
    return await exec("git", ["-c", "credential.helper=", ...pairs, ...args], {
      cwd,
      timeout: 300_000,
      maxBuffer: CHILD_OUTPUT_BYTES,
      env: { ...env, ...gitIncludeEnv(`${stem}.gitconfig`, env) } as NodeJS.ProcessEnv,
    }).catch(rethrowNamed);
  } catch (e) {
    throw scrubbed(e, credential);
  } finally {
    await Promise.all(files.map((f) => rm(/*turbopackIgnore: true*/ f, { force: true })));
  }
}

/** git's error with the credential taken out of everything it says. */
function scrubbed(e: unknown, credential: HostCredential): unknown {
  const err = e as { stdout?: string; stderr?: string; message?: string };
  if (!err || typeof err !== "object") return e;
  for (const k of ["stdout", "stderr", "message"] as const) if (typeof err[k] === "string") err[k] = scrubHost(err[k]!, credential);
  return e;
}

/** What git said, with anything credential-shaped taken out: a header, a URL's user, a key, and the token itself where it is known. */
export function scrubHost(text: string, credential?: HostCredential): string {
  let out = text
    .replace(/(Authorization: )\S+( \S+)?/gi, "$1[credential]")
    .replace(/(https?:\/\/)[^@/\s]+@/gi, "$1")
    .replace(/-----BEGIN [\s\S]*?-----END [A-Z ]*-----/g, "[key]");
  if (credential?.kind === "token" && credential.token) out = out.split(credential.token).join("[token]");
  return out.trim();
}

const errText = (e: unknown) => {
  const err = e as { stderr?: string; stdout?: string; message?: string };
  return scrubHost(`${err.stdout ?? ""}\n${err.stderr || err.message || ""}`);
};

/** The route and remote for one repo, or a thrown reason. */
export function reachHost(repo: Pick<ProductRepo, "name" | "remoteUrl">, routes: HostRoute[]): { route: HostRoute; remote: Remote; url: string } {
  const route = hostOf(repo.remoteUrl, routes);
  const remote = remoteOf(repo.remoteUrl);
  if (!route || !remote) throw new Error(`no connection of this product's client lands ${repo.name} (${repo.remoteUrl ?? "no remote"})`);
  const why = unreachable(route, remote);
  if (why) {
    // An SSH host with no pin yet waits on an Admin's confirm, as a changed key does (AFK-10007).
    const unpinned = route.kind === "deploy-key" && remote.transport === "ssh" && !route.pin;
    throw new (unpinned ? HostKeyRefused : Error)(`afk can't reach ${repo.name}'s git of record on ${route.host}: ${why}`);
  }
  return { route, remote, url: repo.remoteUrl!.trim() };
}

async function lsRemote(route: HostRoute, remote: Remote, url: string, ref: string, cwd: string): Promise<string | null> {
  const r = await gitAsHost(route, remote, ["ls-remote", url, ref], cwd);
  return r.stdout.split(/\s+/)[0] || null;
}

export interface HostPushResult {
  repo: string;
  branch: string;
  pushed: string;
  before: string | null;
  upToDate: boolean;
}

/** The routes a repo's product lands by (`connections/land-routes.ts` reads them), and a test's stand-in for ssh-keyscan. */
export interface HostReads {
  routes: HostRoute[];
  scan?: Keyscan;
}

/**
 * Push the checkout's main to the same branch on the host, through the land
 * use of the repo's product, or to `to`, the repo's push branch, where it has
 * one (AFK-10294), creating it where it is missing. No `+` and no lease, so
 * the host refuses anything but a fast-forward, and that refusal comes back as
 * the error. Only that one branch is pushed: never a tag, another branch or a
 * deletion. Over SSH the pin is checked first.
 */
export async function pushMainToHost(repo: Pick<ProductRepo, "name" | "remoteUrl" | "localPath">, opts: HostReads & { to?: string | null }): Promise<HostPushResult> {
  const { route, remote, url } = reachHost(repo, landing(opts.routes));
  if (remote.transport === "ssh") await checkPinAt(route, remote, opts.scan);
  const git = (args: string[]) => exec("git", args, { cwd: repo.localPath, timeout: 60_000 }).then((r) => r.stdout.trim());
  const local = await git(["symbolic-ref", "--quiet", "HEAD"]).catch(() => {
    throw new Error(`${repo.name}'s checkout is on no branch, so there is no main to push`);
  });
  const ref = opts.to ? `refs/heads/${opts.to}` : local;
  const branch = ref.replace(/^refs\/heads\//, "");
  const sha = await git(["rev-parse", local]);
  const where = `${route.host}/${remote.path}`;
  const before = await lsRemote(route, remote, url, ref, repo.localPath).catch((e) => {
    if (e instanceof ConnectionRefused || e instanceof HostKeyRefused) throw e;
    throw new Error(`Reading ${where} failed: ${errText(e)}`);
  });
  if (before === sha) return { repo: where, branch, pushed: sha, before, upToDate: true };
  try {
    await gitAsHost(route, remote, ["push", "--porcelain", "--no-follow-tags", url, `${sha}:${ref}`], repo.localPath);
  } catch (e) {
    if (e instanceof ConnectionRefused) throw e;
    const said = errText(e);
    // The host's own fault (AFK-4946) is no sign of a stray write: the lander tries it again.
    if (serverFaultOf(said)) throw new Error(`${route.host} answered the push of ${remote.path} ${branch} → ${sha.slice(0, 7)} with a server error: ${said}`);
    throw new Error(
      `${route.host} refused ${remote.path} ${branch} → ${sha.slice(0, 7)}: ${said}. A rejected non-fast-forward means something other than afk wrote ${branch} there: never force or follow it; where afk's main is behind, catch_up_main brings it back, and otherwise a person decides.`,
    );
  }
  return { repo: where, branch, pushed: sha, before, upToDate: false };
}

/** {@link checkPin} at the address the host checks to now. */
async function checkPinAt(route: HostRoute, remote: Remote, scan?: Keyscan): Promise<void> {
  const pass = await checkRouteHost(route, remote);
  await checkPin(route, remote, scan, pass?.address ?? null);
}

/**
 * Fetch the host's `branch` into `gitDir` at `into`, through the land use
 * of the repo's product, and say what it is: null where the host has no such branch. The
 * lander reads it before each landing (AFK-737), as it reads GitHub's
 * through the App.
 */
export async function fetchRecordFromHost(
  repo: Pick<ProductRepo, "name" | "remoteUrl">,
  gitDir: string,
  branch: string,
  into: string,
  opts: HostReads,
): Promise<string | null> {
  const { route, remote, url } = reachHost(repo, landing(opts.routes));
  if (remote.transport === "ssh") await checkPinAt(route, remote, opts.scan);
  try {
    const sha = await lsRemote(route, remote, url, `refs/heads/${branch}`, gitDir);
    if (!sha) return null;
    await gitAsHost(route, remote, ["fetch", "--quiet", "--no-tags", url, `+refs/heads/${branch}:${into}`], gitDir);
    return sha;
  } catch (e) {
    if (e instanceof ConnectionRefused || e instanceof HostKeyRefused) throw e;
    throw new Error(`Reading ${route.host}/${remote.path} ${branch} failed: ${errText(e)}`);
  }
}
