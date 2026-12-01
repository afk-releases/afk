import { fencedBy } from "../fence";
import { githubRepoOf } from "../git-of-record";
import { listProducts } from "../store/bound/products";
import type { Product } from "../domain/products";
import { LOOPBACK_HOST } from "../git-upstream";
import { ConnectionRefused, TOOLS, type ConnectionTool } from "./types";

/**
 * The place a client's connection reaches, and the fence beside it
 * (AFK-9810, the plan's Decided 20). A connection reaches one place: a
 * GitHub owner (afk's reader App, or a token on github.com, whose reach is
 * the owner's URL), a git host's origin, or an Atlassian site. Every use's
 * scope lies inside it, and leaves out each repo another client's product
 * names (`fencedBy`, AFK-7629), whatever else the credential can read. A
 * use's write and every read through a connection ask both.
 */

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const SITE = /^[a-z0-9][a-z0-9-]{0,62}\.atlassian\.net$/;
const GITHUB_OWNER_URL = /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38})$/i;

/** The repos a place names: `owner/repo` names, or repo URLs on one host. */
export function placeRepos(place: string): string[] {
  return place.split(/[\s,]+/).filter(Boolean);
}

/** The owner a GitHub token connection reaches, from its reach, or null where it is another host's. */
export function githubOwnerOf(reach: string): string | null {
  return GITHUB_OWNER_URL.exec(reach)?.[1] ?? null;
}

/**
 * The reach a person types for a new connection, tidied, or the refusal:
 * an owner for afk's reader App; for a token, an owner on GitHub or a git
 * host's origin (plain HTTP to this machine only where `fixtures` says an
 * Admin at All clients names it, AFK-9786); for a deploy key, a host over
 * SSH (AFK-9811); an Atlassian site.
 */
export function readReach(tool: ConnectionTool, raw: string, fixtures = false): string {
  const typed = raw.trim().replace(/\/+$/, "");
  if (tool === "vercel") {
    const team = typed.toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]{0,99}$/.test(team)) throw new ConnectionRefused(`${typed || "Nothing"} is not a Vercel team: name it as its dashboard shows it, such as harbour-foods.`);
    return team;
  }
  if (tool === "github" || tool === "github-issues" || tool === "github-app") {
    const owner = typed.replace(/^https:\/\/github\.com\//i, "");
    if (!OWNER.test(owner)) throw new ConnectionRefused(`${typed || "Nothing"} is not a GitHub owner: name the organization or user, such as harbour-foods.`);
    return owner;
  }
  if (tool === "jira" || tool === "confluence") {
    const site = typed.replace(/^https?:\/\//, "").toLowerCase();
    if (!SITE.test(site)) throw new ConnectionRefused(`${typed || "Nothing"} is not an Atlassian site: name it as harbour-foods.atlassian.net.`);
    return site;
  }
  if (OWNER.test(typed)) return `https://github.com/${typed}`;
  // A deploy key's host, over SSH (AFK-9811): `ssh://[user@]host[:port]`, or `user@host` as an scp-like remote names it.
  const ssh = /^ssh:\/\/(?:[^@/\s]+@)?(\[[^\]]+\]|[^:/\s]+)(?::(\d+))?\/?$/i.exec(typed) ?? /^[^@/\s:]+@(\[[^\]]+\]|[^:/\s]+):?$/.exec(typed);
  if (ssh) {
    const host = ssh[1].toLowerCase();
    // This machine is a fixture only an Admin at All clients names (AFK-9808's term 4).
    if (!fixtures && LOOPBACK_HOST.test(host.replace(/^\[|\]$/g, ""))) {
      throw new ConnectionRefused(`afk sends a credential only to a host on the open web: ${host} resolves to a loopback, private, link-local or cluster address.`);
    }
    return `ssh://${host}${ssh[2] ? `:${ssh[2]}` : ""}`;
  }
  if (/^ssh:/i.test(typed)) throw new ConnectionRefused(`Name the host alone, as ssh://${typed.replace(/^ssh:\/\/(?:[^@/]+@)?/i, "").split("/")[0]}: each product names its repos when it uses the connection.`);
  let u: URL;
  try {
    u = new URL(typed);
  } catch {
    throw new ConnectionRefused(`${typed || "Nothing"} is not a host: name it as https://gitlab.acme.dev, git@gitlab.acme.dev for a deploy key, or a GitHub owner.`);
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const http = u.protocol === "http:" && LOOPBACK_HOST.test(host);
  if (u.protocol !== "https:" && !(http && fixtures)) {
    throw new ConnectionRefused(
      u.protocol === "http:" && !fixtures
        ? "afk sends a credential over HTTPS or SSH only. A plain-HTTP fixture on this machine is an Admin at All clients' to add."
        : `afk sends a credential over HTTPS or SSH, or plain HTTP to this machine: ${typed} is none of them.`,
    );
  }
  if (u.username || u.password || u.search || u.hash) throw new ConnectionRefused(`Name the host alone, as https://${u.host}: give the token in its own field.`);
  const path = u.pathname.replace(/^\/+|\/+$/g, "");
  if (host === "github.com") {
    if (!OWNER.test(path)) throw new ConnectionRefused("On GitHub, name the owner the token is for, such as harbour-foods.");
    return `https://github.com/${path}`;
  }
  if (path) throw new ConnectionRefused(`Name the host alone, as ${u.protocol}//${u.host}: each product names its repos when it uses the connection.`);
  return `${u.protocol}//${u.host}`;
}

/**
 * The reach a product-level place lies in, as the migration reads it
 * (`afk_connection_reach`): the owner, the site, or the host's origin, an
 * owner's URL on github.com.
 */
export function reachOf(tool: ConnectionTool, place: string): string {
  const first = placeRepos(place)[0] ?? "";
  if (tool !== "git") return first.split("/")[0];
  const gh = /^https:\/\/github\.com\/([^/,\s]+)/i.exec(first);
  if (gh) return `https://github.com/${gh[1]}`;
  return /^[a-z]+:\/\/[^/,\s]+/i.exec(first)?.[0] ?? first;
}

/**
 * A use's scope as a person types it, made whole inside the reach: on a
 * token's connection, `group/repo` reads as a path on its host, on a deploy
 * key's as `ssh://host/group/repo`, and on GitHub `owner/repo` as that
 * repo's URL. A URL, or an scp-like remote, stays as it is, for the reach
 * to judge.
 */
export function wholeScope(tool: ConnectionTool, reach: string, raw: string): string {
  if (tool !== "git") return raw;
  const origin = githubOwnerOf(reach) ? "https://github.com" : reach;
  return placeRepos(raw)
    // An scp-like `user@host:path`, as a deploy key's repo is often named (AFK-10066), stays as it is too.
    .map((r) => (/^[a-z]+:\/\//i.test(r) || /^[^@/\s:]+@[^:/\s]+:/.test(r) ? r : `${origin}/${r.replace(/^\/+/, "")}`))
    .join(", ");
}

/** How a person names a connection's place: "harbour-foods on GitHub", "gitlab.acme.dev", "harbour-foods.atlassian.net on Jira". */
export function connectionLabel(tool: ConnectionTool, reach: string): string {
  if (tool === "github" || tool === "github-issues" || tool === "github-app") return `${reach} on GitHub`;
  if (tool === "jira") return `${reach} on Jira`;
  if (tool === "confluence") return `${reach} on Confluence`;
  if (tool === "vercel") return `${reach} on Vercel`;
  const owner = githubOwnerOf(reach);
  if (owner) return `${owner} on GitHub`;
  try {
    return new URL(reach).host;
  } catch {
    return reach;
  }
}

function outside(item: string, where: string, under: boolean): ConnectionRefused {
  return new ConnectionRefused(`${item} isn't ${under ? "under" : "on"} ${where}, which this connection reaches, so afk won't use it there.`);
}

/**
 * Refuses a scope any part of which lies outside the connection's reach, in
 * the words table's words: a repo under another owner, or on another host,
 * or a project on another site.
 */
export function refuseOutsideReach(tool: ConnectionTool, reach: string, scope: string): void {
  // A Vercel use names a target, whose team `delivery/vercel-uses.ts` holds to the reach (AFK-9817).
  if (tool === "vercel") return;
  if (tool === "jira" || tool === "confluence") {
    const site = scope.split("/")[0];
    if (site.toLowerCase() !== reach.toLowerCase()) throw outside(scope, reach, false);
    return;
  }
  for (const repo of placeRepos(scope)) {
    if (tool === "github" || tool === "github-issues" || tool === "github-app") {
      if (repo.split("/")[0]?.toLowerCase() !== reach.toLowerCase()) throw outside(repo, reach, true);
      continue;
    }
    const owner = githubOwnerOf(reach);
    if (owner) {
      const gr = /^https:\/\/github\.com\/([^/]+)\/[^/]+/i.exec(repo);
      if (!gr || gr[1].toLowerCase() !== owner.toLowerCase()) throw outside(repo, owner, true);
      continue;
    }
    let origin: string;
    try {
      const u = new URL(repo);
      origin = `${u.protocol}//${u.host}`;
    } catch {
      origin = "";
    }
    if (origin.toLowerCase() !== reach.toLowerCase()) throw outside(repo, hostOfReach(reach), false);
  }
}

function hostOfReach(reach: string): string {
  try {
    return new URL(reach).host;
  } catch {
    return reach;
  }
}

/** A repo as the fence reads it: a URL, `owner/repo` on GitHub as its github.com URL. */
function urlOf(tool: ConnectionTool, repo: string): string {
  return tool === "git" ? repo : `https://github.com/${repo}`;
}

/**
 * Refuses a repo `fencedBy` fences for the connection's client: the same
 * repo another client's product names, and on GitHub its owner where
 * another client named it first. The client stands in as a product with no
 * repos of its own, so only its own products' checkouts open a shared owner.
 * An Atlassian place and a Vercel target name no repo, and pass.
 */
export async function refuseFenced(clientId: string, tool: ConnectionTool, scope: string, products?: Product[]): Promise<void> {
  if (tool === "jira" || tool === "confluence" || tool === "vercel") return;
  const all = products ?? (await listProducts());
  const client = { clientId, repos: [], archivedRepos: [] } as unknown as Product;
  for (const repo of placeRepos(scope)) {
    const url = urlOf(tool, repo);
    const by = fencedBy(client, url, all);
    if (!by) continue;
    const owner = githubRepoOf(url)?.owner;
    throw new ConnectionRefused(
      `Another client's product names ${by === "owner" && owner ? `the GitHub owner ${owner}` : repo}, and afk reads and writes one client's repos only for that client.`,
    );
  }
}

/** The place and the fence, both: what every use's write and every read through a connection asks. */
export async function refuseOutside(c: { tool: ConnectionTool; reach: string; clientId: string }, scope: string): Promise<void> {
  refuseOutsideReach(c.tool, c.reach, scope);
  await refuseFenced(c.clientId, c.tool, scope);
}

/** The tool's name for a row's words, with the reach's own: "GitHub". */
export function toolNameOf(tool: ConnectionTool, reach: string): string {
  if (tool === "git" && githubOwnerOf(reach)) return "GitHub";
  if (tool === "git" && /^ssh:\/\//i.test(reach)) return "Git over SSH";
  return TOOLS[tool].name;
}
