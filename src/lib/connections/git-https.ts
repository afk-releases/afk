import { tmpdir } from "node:os";
import { gitUpstream, LOOPBACK_HOST, loopbackHttp } from "../git-upstream";
import { placeRepos } from "./github-binding";
import { checkGitHost as checkHost, proxyFor, proxyRefusal, proxyWords, within as withinDeadline } from "./host-check";
import { githubOwnerOf, refuseOutside } from "./place";
import { HostKeyRefused } from "../git-hosts";
import { deployKeyRead, deployKeyWho, isDeployKey, readSshRepo } from "./deploy-key";
import { ConnectionRefused, type ConnectionAdapter, type ConnectionContext, type RepoRead, type WhoAmI } from "./types";

/**
 * Git over HTTPS (AFK-9786): a code host reached with a token, on any git
 * host. Its place is one or more repo URLs on one host, and its credential a
 * token with the user name the host asks for. afk names whose the token is
 * rather than refusing it: on github.com the login `/user` gives, which
 * GitHub answers alike for a person and a machine user, and elsewhere that
 * the host doesn't name it.
 *
 * The host is HTTPS and resolves to no loopback, private, link-local or
 * cluster address, checked at every check and fetch (AFK-9808's term 4) by
 * `checkGitHost` in `host-check.ts`, which every git connection shares: git
 * is pinned to the addresses checked, or where the installation's proxy
 * carries it, held to that check's rule for a proxied hub (AFK-9972), with
 * redirects off, so neither a rebind nor a redirect moves the token inside. Plain HTTP to this
 * machine, for a fixture, only an Admin at All clients names
 * (`readGitPlace`), and the place keeps it. The client fence (AFK-7629)
 * holds on every read: a repo another client's product names is never read
 * with the token, whatever the token can read (AFK-9792), and so does the
 * connection's reach, an owner on GitHub or the host (AFK-9810). The same
 * adapter plays a deploy key over SSH (AFK-9811), whose repos a mirror
 * reads through `deploy-key.ts` (AFK-10066).
 */

/** One repo of a Git over HTTPS place. */
export interface GitRepoUrl {
  url: string;
  transport: "https" | "http";
  host: string;
  port: number | null;
}

/** A repo URL as the place holds it, or the refusal. `fixtures`: plain HTTP to this machine may pass. */
export function readGitUrl(raw: string, fixtures: boolean): GitRepoUrl {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ConnectionRefused(`afk sends a token over HTTPS only, or plain HTTP to this machine: ${raw} is neither.`);
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const http = u.protocol === "http:" && LOOPBACK_HOST.test(host);
  if (u.protocol !== "https:" && !(http && fixtures)) {
    throw new ConnectionRefused(
      u.protocol === "http:" && !fixtures
        ? "afk sends a credential over HTTPS or SSH only. A plain-HTTP fixture on this machine is an Admin at All clients' to add."
        : `afk sends a token over HTTPS only, or plain HTTP to this machine: ${raw} is neither.`,
    );
  }
  if (u.username || u.password) {
    u.username = "";
    u.password = "";
    throw new ConnectionRefused(`Give the token in its own field: ${u.toString()} carries a user name or password.`);
  }
  const repoPath = decodeURIComponent(u.pathname).replace(/^\/+|\/+$/g, "");
  if (!repoPath || u.search || u.hash) throw new ConnectionRefused(`${raw} names a host but no repo: give its path, as https://${u.host}/group/repo.`);
  return { url: `${u.protocol}//${u.host}/${repoPath}`, transport: http ? "http" : "https", host, port: u.port ? Number(u.port) : null };
}

/** A Git over HTTPS place, tidied, or the refusal: every repo on one host. A deploy key's repos are SSH URLs (AFK-10066). */
export function readGitPlace(place: string, fixtures: boolean): string {
  const repos = [...new Set(placeRepos(place))];
  if (repos.some((r) => readSshRepo(r) !== null)) return readSshPlace(repos);
  const urls = repos.map((r) => readGitUrl(r, fixtures));
  const first = urls[0];
  const other = urls.find((r) => r.host !== first.host || r.port !== first.port || r.transport !== first.transport);
  if (other) throw new ConnectionRefused(`A code connection reaches one host: ${other.url} is on ${hostWords(other)}, not ${hostWords(first)}.`);
  return [...new Set(urls.map((r) => r.url))].join(", ");
}

/** A deploy key's place (AFK-10066): each repo an SSH URL, all on one host; the reach holds the host to the connection's. */
function readSshPlace(repos: string[]): string {
  const urls = repos.map((r) => {
    const url = readSshRepo(r);
    if (!url) throw new ConnectionRefused(`A deploy key reads over SSH only: ${r} isn't an SSH remote. Name it as group/repo, or git@host:group/repo.`);
    return url;
  });
  const origin = (u: string) => u.replace(/^ssh:\/\/[^@/]*@/, "").split("/")[0];
  const other = urls.find((u) => origin(u) !== origin(urls[0]));
  if (other) throw new ConnectionRefused(`A code connection reaches one host: ${other} is on ${origin(other)}, not ${origin(urls[0])}.`);
  return [...new Set(urls)].join(", ");
}

function hostWords(r: GitRepoUrl): string {
  return r.port ? `${r.host}:${r.port}` : r.host;
}

/**
 * How long a Check may take, all of it: every host's lookup, every repo's
 * read and GitHub's `/user` share one deadline, taken as the check starts,
 * well inside the door's 15 s cut (Verification standard 2.33). A mirror's
 * fetch keeps its own, longer bound. An object so a test can shorten it.
 */
export const GIT_CHECK_BOUND = { ms: 8_000 };

/** The refusal for a step that outran the Check's deadline, naming who didn't answer. */
function late(who: string): ConnectionRefused {
  return new ConnectionRefused(`${who} didn't answer within ${Math.round(GIT_CHECK_BOUND.ms / 1000)} s, so afk stopped waiting.`);
}

/** `step` within what is left of `deadline`, or the refusal naming `who`; with no deadline, `step` as it is. */
function within<T>(step: Promise<T>, deadline: number | undefined, who: string): Promise<T> {
  return withinDeadline(step, deadline, () => late(who));
}

/**
 * The addresses afk may reach a repo's host at, as git's `http.curloptResolve`
 * takes them (`host:port:addr,…`), or null for plain HTTP to this machine,
 * which the place already held to a fixture, and for a host the
 * installation's proxy carries git to, which the proxy resolves. Refuses as
 * {@link checkHost} does.
 */
export async function checkGitHost(repo: GitRepoUrl, deadline?: number): Promise<string | null> {
  if (repo.transport === "http") {
    if (!loopbackHttp(repo.url)) throw new ConnectionRefused(`afk sends a token over HTTPS only, or plain HTTP to this machine: ${repo.url} is neither.`);
    return null;
  }
  return (await checkHost(repo.host, repo.port ?? 443, { deadline, late })).pin;
}

/** The token and user name a connection holds: `{ user, token }`, or a pasted `value` taken as the token. */
function tokenOf(credential: Record<string, string>): { user: string; token: string } {
  const token = (credential.token ?? credential.value ?? "").trim();
  if (!token) throw new ConnectionRefused("Paste the token.");
  return { user: credential.user?.trim() || "afk", token };
}

/** How git reads one repo with the token: a header, git's redirects off, and the host pinned to the addresses checked now, within a Check's `deadline` where one is given. */
async function readOf(ctx: ConnectionContext, repo: string, deadline?: number): Promise<RepoRead> {
  // A deploy key reads over SSH, its host held to the pinned key (AFK-10066).
  if (isDeployKey(ctx.reach)) return deployKeyRead(ctx, repo, deadline);
  const named = placeRepos(ctx.place);
  if (!named.includes(repo)) throw new ConnectionRefused(`${repo} is outside this connection, so afk didn't reach it.`);
  if (!ctx.clientId) throw new Error("a Git over HTTPS connection's read names its client");
  // The place and the fence (AFK-9810): never a repo outside the connection's reach, nor one another client's product names.
  await refuseOutside({ tool: "git", reach: ctx.reach, clientId: ctx.clientId }, repo);
  const target = readGitUrl(repo, true);
  const pin = await checkGitHost(target, deadline);
  const { user, token } = tokenOf(ctx.credential);
  return {
    url: target.url,
    header: `Authorization: Basic ${Buffer.from(`${user}:${token}`).toString("base64")}`,
    config: ["http.followRedirects=false", ...(pin ? [`http.curloptResolve=${pin}`] : [])],
  };
}

/** What git said, with the token and anything credential-shaped taken out. */
export function scrubGit(text: string, token: string): string {
  let out = text.replace(/(Authorization: )\S+( \S+)?/gi, "$1[credential]").replace(/(https?:\/\/)[^@/\s]+@/gi, "$1");
  if (token) out = out.split(token).join("[token]");
  return out.trim();
}

/** git's last words on stderr, scrubbed, else its error's first line. */
function gitWords(e: unknown, token: string): string {
  const err = e as { stderr?: unknown; message?: unknown };
  const stderr = String(err?.stderr ?? "").trim().split("\n").filter(Boolean).pop();
  return scrubGit((stderr || String(err?.message ?? e).split("\n")[0]).slice(0, 300), token);
}

const sentence = (words: string) => (/[.!?]$/.test(words) ? words : `${words}.`);

/** GitHub's word for when a token lapses, `2027-02-03 00:00:00 UTC`, as an ISO date-time, or null. */
export function githubLapse(header: string | null): string | null {
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})\s*(UTC|Z|[+-]\d{2}:?\d{2})?$/.exec(header?.trim() ?? "");
  if (!m) return null;
  const zone = !m[3] || m[3] === "UTC" || m[3] === "Z" ? "Z" : m[3].replace(/^([+-]\d{2})(\d{2})$/, "$1:$2");
  const t = Date.parse(`${m[1]}T${m[2]}${zone}`);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

/**
 * Whose a token is on github.com: the login `/user` names, and when GitHub
 * says it lapses. GitHub refusing the token (401) refuses the check; any
 * other answer, as a token whose kind `/user` doesn't serve, reads as one
 * GitHub doesn't name.
 */
async function githubUser(token: string, deadline: number): Promise<WhoAmI> {
  const unnamed: WhoAmI = { kind: "unnamed", name: "github.com" };
  const aborts = new AbortController();
  let res: Response;
  try {
    res = await within(
      fetch("https://api.github.com/user", {
        headers: { authorization: `token ${token}`, accept: "application/vnd.github+json", "user-agent": "afk" },
        redirect: "error",
        signal: aborts.signal,
      }),
      deadline,
      "api.github.com",
    );
  } catch (e) {
    aborts.abort();
    if (e instanceof ConnectionRefused) throw e;
    return unnamed;
  }
  if (res.status === 401) throw new ConnectionRefused("GitHub refused the token: it may have lapsed or been revoked.");
  if (!res.ok) return unnamed;
  const body = (await within(res.json().catch(() => null), deadline, "api.github.com").finally(() => aborts.abort())) as { login?: unknown } | null;
  const login = typeof body?.login === "string" && body.login ? body.login : null;
  const lapsesAt = githubLapse(res.headers.get("github-authentication-token-expiration"));
  // A classic token is `ghp_…` (an OAuth app's `gho_…`), and GitHub names its scopes in X-OAuth-Scopes; a fine-grained one is `github_pat_…` (AFK-9810).
  const classic = !token.startsWith("github_pat_") && (/^gh[opu]_/.test(token) || !!res.headers.get("x-oauth-scopes")?.trim());
  return login ? { kind: "user", name: login, lapsesAt, ...(classic ? { classic } : {}) } : { ...unnamed, lapsesAt };
}

/**
 * A connection's own check, at its reach rather than a repo: the host is
 * checked as every read's is, and on GitHub the token's login, when it
 * lapses, whether it is classic, and that it sees the owner.
 */
async function reachWho(reach: string, token: string, deadline: number): Promise<WhoAmI> {
  const owner = githubOwnerOf(reach);
  const origin = readGitUrl(`${owner ? "https://github.com" : reach}/repo`, true);
  if (!owner) {
    await checkGitHost(origin, deadline);
    return { kind: "unnamed", name: origin.port ? `${origin.host}:${origin.port}` : origin.host };
  }
  const who = await githubUser(token, deadline);
  const aborts = new AbortController();
  let status: number;
  try {
    const res = await within(
      fetch(`https://api.github.com/users/${encodeURIComponent(owner)}`, {
        headers: { authorization: `token ${token}`, accept: "application/vnd.github+json", "user-agent": "afk" },
        redirect: "error",
        signal: aborts.signal,
      }),
      deadline,
      "api.github.com",
    );
    status = res.status;
  } catch (e) {
    if (e instanceof ConnectionRefused) throw e;
    throw new ConnectionRefused(`GitHub didn't say whether the token sees ${owner}: ${(e as Error).message}`);
  } finally {
    aborts.abort();
  }
  if (status === 404) throw new ConnectionRefused(`GitHub has no owner ${owner} the token can see.`);
  if (status !== 200) throw new ConnectionRefused(`GitHub didn't say whether the token sees ${owner} (it said ${status}).`);
  return who;
}

export const gitHttps: ConnectionAdapter = {
  tool: "git",
  capabilities: { identity: true, confidential: null, publicTracker: null },
  /**
   * Reads each named repo's default branch with the token, refusing by name
   * one it can't read, then names whose the token is, all within one
   * deadline ({@link GIT_CHECK_BOUND}).
   */
  async whoAmI(ctx) {
    // A deploy key's connection, over SSH (AFK-9811): its Check reads the host's key, and a use's reads each repo with the key (AFK-10066).
    const deployKey = isDeployKey(ctx.reach);
    if (deployKey && ctx.place === ctx.reach) return deployKeyWho(ctx.reach, ctx.credential, ctx.fixtures === true);
    const deadline = Date.now() + GIT_CHECK_BOUND.ms;
    const { token } = deployKey ? { token: "" } : tokenOf(ctx.credential);
    // The connection alone, at its reach (AFK-9810): the host, and on GitHub whose the token is and that it sees the owner.
    if (ctx.place === ctx.reach) return reachWho(ctx.reach, token, deadline);
    const repos = placeRepos(ctx.place);
    for (const repo of repos) {
      const read = await readOf(ctx, repo, deadline).catch((e) => {
        // No pin yet, or a changed one, refuses the use in the host-key states' words.
        throw e instanceof HostKeyRefused ? new ConnectionRefused(e.message) : e;
      });
      const host = deployKey ? new URL(repo).hostname : readGitUrl(repo, true).host;
      const left = deadline - Date.now();
      if (left <= 0) throw late(host);
      try {
        // git is killed at the deadline too, so none outlives the Check.
        await within(gitUpstream(["ls-remote", "--symref", read.url, "HEAD"], tmpdir(), read, left), deadline, host);
      } catch (e) {
        if (e instanceof ConnectionRefused) throw e;
        if ((e as { killed?: boolean }).killed) throw late(host);
        const words = gitWords(e, token);
        if (deployKey) throw new ConnectionRefused(`The deploy key can't read ${repo}: ${host} said ${sentence(words)}`);
        const proxy = read.url.startsWith("https:") ? proxyFor(host) : null;
        throw new ConnectionRefused(proxyRefusal(host, proxy && proxyWords(proxy), words) ?? `The token can't read ${repo}: ${host} said ${sentence(words)}`);
      }
    }
    if (deployKey) {
      const at = new URL(repos[0]);
      return { kind: "key", name: at.port ? `${at.hostname}:${at.port}` : at.hostname };
    }
    const host = readGitUrl(repos[0], true).host;
    if (host === "github.com") return githubUser(token, deadline);
    return { kind: "unnamed", name: host };
  },
  code: {
    readRepo: readOf,
  },
};

/** The host a Git over HTTPS connection's repo is on, for the words that name it. */
export function gitHostOf(repo: string): string {
  try {
    return new URL(repo).host;
  } catch {
    return repo;
  }
}

/** Whether git's words say the host refused the credential, rather than that it couldn't be reached. */
export function refusedCredential(words: string): boolean {
  return /Authentication failed|returned error: 40[13]|could not read Username|terminal prompts disabled|Permission denied \(publickey/i.test(words);
}
