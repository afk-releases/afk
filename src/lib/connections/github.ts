import { claimGitHubInstallation, getGitHubBinding, githubInstallationClient, takeGitHubBinding } from "../store/bound/github-bindings";
import { placeRepos } from "./github-binding";
import { refuseOutside } from "./place";
import { gh, ghError, readReaderApp, readReaderAppReady, readerToken, type ReaderUse } from "./github-reader";
import {
  ConnectionRefused,
  type ConnectionAdapter,
  type ConnectionContext,
  type Connecting,
  type IssueChange,
  type IssueState,
  type TrackerPort,
} from "./types";

/**
 * GitHub's adapters (AFK-2650), on afk's reader App: a code host that reads
 * a repo, and GitHub Issues as a tracker. A connection's credential is the
 * installation its client bound and the repos it names, never a key, and
 * every token is minted for that installation alone, scoped to those repos
 * and to one use. GitHub has no restricted issues, so the tracker has no
 * confidential route, and GitHub has no wiki afk writes to.
 */

/** What afk keeps for a GitHub connection, in place of a key. */
interface Bound {
  installationId: number;
  owner: string;
  repos: string[];
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function boundOf(credential: Record<string, string>): Bound | null {
  const id = Number(credential.installationId);
  if (!Number.isInteger(id) || id <= 0 || !credential.owner) return null;
  return { installationId: id, owner: credential.owner, repos: placeRepos(credential.repos ?? "") };
}

function stored(b: Bound): Record<string, string> {
  return { installationId: String(b.installationId), owner: b.owner, repos: b.repos.join(", ") };
}

const INSTALL_FIRST = "Install afk's reader App from this row: on GitHub, afk connects through its App, never a key.";
const ANOTHER_CLIENT = "That installation of afk's reader App is bound to another client, so afk can't use it here.";

/** Refuses an installation another client bound: it serves only the client that bound it. */
async function requireServes(installationId: number, clientId: string): Promise<void> {
  const holder = await githubInstallationClient(installationId);
  if (holder !== null && holder !== clientId) throw new ConnectionRefused(ANOTHER_CLIENT);
}

/** The repos a call's place names: a use's scope, or none where it is the connection's owner alone. */
function namedRepos(ctx: ConnectionContext): string[] {
  return placeRepos(ctx.place).filter((r) => r.includes("/"));
}

/**
 * The bind: a pending binding the callback filled (taken once, at a write),
 * or the credential a connection already holds (a Change). The connection
 * keeps every repo GitHub listed for the installing person on the owner
 * (AFK-9810), and every repo the place names must be among them.
 */
async function bind(ctx: ConnectionContext, who: Connecting): Promise<Record<string, string>> {
  const named = namedRepos(ctx);
  const owner = (named[0] ?? ctx.reach ?? ctx.place).split("/")[0] ?? "";
  let bound: Bound;
  const state = ctx.credential.binding?.trim();
  if (state) {
    const pending = who.consume ? await takeGitHubBinding(state, who.clientId, who.personId) : await getGitHubBinding(state);
    if (!pending || pending.app !== "reader" || pending.installationId === null || pending.clientId !== who.clientId || pending.personId !== who.personId) {
      throw new ConnectionRefused("afk's reader App isn't installed from this row yet, or the install is more than an hour old: install it again.");
    }
    if (!same(pending.owner, owner)) throw new ConnectionRefused(`The install was on ${pending.owner}, and this connection is ${owner}'s: install it on ${owner}.`);
    bound = { installationId: pending.installationId, owner: pending.owner, repos: pending.repos ?? [] };
  } else {
    // Only what afk kept for this very connection passes as bound: a request's own words never do.
    const held = who.held ? boundOf(ctx.credential) : null;
    if (!held) throw new ConnectionRefused(INSTALL_FIRST);
    if (!same(held.owner, owner)) throw new ConnectionRefused(`This connection is bound on ${held.owner}: a code connection reaches one installation.`);
    bound = held;
  }
  // A repo GitHub didn't list is refused, never passed: reaching one repo of an installation opens none of the others.
  const missing = named.find((r) => !bound.repos.some((c) => same(c, r)));
  if (missing) {
    throw new ConnectionRefused(
      state
        ? `${missing} is not a repo you can reach in afk's reader App's installation on ${bound.owner}, so afk didn't bind it.`
        : `${missing} wasn't checked when this connection was bound: install afk's reader App again from the client's Connections to add it.`,
    );
  }
  if (bound.repos.length === 0) throw new ConnectionRefused(`You reach none of ${bound.owner}'s repos in afk's reader App's installation, so afk bound nothing.`);
  await requireServes(bound.installationId, who.clientId);
  if (who.consume) {
    const holder = await claimGitHubInstallation(bound.installationId, who.clientId, bound.owner);
    if (holder !== who.clientId) throw new ConnectionRefused(ANOTHER_CLIENT);
  }
  return stored(bound);
}

/**
 * A token for this connection: its installation only, scoped to `repos`
 * and to one use. Each repo must be one the place names, or where it names
 * none, one the connection was bound to; and none another client's product
 * names (AFK-9810). Refuses an installation that serves another client.
 */
async function tokenFor(ctx: ConnectionContext, use: ReaderUse, repos: string[]): Promise<string> {
  const held = boundOf(ctx.credential);
  if (!held) throw new ConnectionRefused(INSTALL_FIRST);
  if (!ctx.clientId) throw new Error("a GitHub connection's call names its client");
  const named = namedRepos(ctx);
  for (const repo of repos) {
    if (!same(repo.split("/")[0] ?? "", held.owner)) throw new ConnectionRefused(`${repo} is outside this connection's installation, so afk didn't reach it.`);
    if ((named.length > 0 && !named.some((n) => same(n, repo))) || !held.repos.some((n) => same(n, repo))) {
      throw new ConnectionRefused(`${repo} is outside this connection, so afk didn't reach it.`);
    }
  }
  await refuseOutside({ tool: "github", reach: ctx.reach, clientId: ctx.clientId }, repos.join(", "));
  await requireServes(held.installationId, ctx.clientId);
  const app = await readReaderAppReady();
  if (!app) throw new ConnectionRefused("afk has no reader App on GitHub yet.");
  return readerToken(app, held.installationId, repos.map((r) => r.split("/")[1]), use);
}

/** The repos a check mints its token for: those the place names, or one the connection was bound to. */
function checkRepos(ctx: ConnectionContext): string[] {
  const named = namedRepos(ctx);
  return named.length > 0 ? named : (boundOf(ctx.credential)?.repos ?? []).slice(0, 1);
}

/**
 * Who afk is there: the installation token's actor, as GraphQL's `viewer`
 * names it, which is always the App's bot (`afk-reader-laurence79[bot]`).
 */
async function actor(token: string): Promise<string> {
  const r = await gh<{ data?: { viewer?: { login?: string } } }>("POST", "/graphql", `token ${token}`, { query: "query { viewer { login } }" });
  const login = r.data?.data?.viewer?.login;
  if (r.status !== 200 || !login) throw ghError("Asking GitHub who the reader App's token is failed", r);
  return login;
}

const CAPABILITIES = { identity: true, confidential: null, lapses: false } as const;

/** GitHub's word for an issue's state: `open`, or why it was closed. */
function rawState(issue: { state: string; state_reason?: string | null }): string {
  return issue.state === "open" ? "open" : (issue.state_reason ?? "completed");
}

/** GitHub's states as a linked todo follows them: `completed` is done, `not_planned` and `duplicate` won't do. */
export function githubStateOf(raw: string): IssueState {
  if (raw === "completed") return "done";
  if (raw === "not_planned" || raw === "duplicate") return "wont_do";
  return "open";
}

type Issue = { number: number; html_url: string; state: string; state_reason?: string | null; updated_at: string; user?: { login?: string } | null; pull_request?: unknown };
type Comment = { issue_url: string; body?: string; created_at: string; user?: { login?: string } | null };

async function list<T>(path: string, token: string, what: string): Promise<T[]> {
  const all: T[] = [];
  // Every page, until GitHub answers a short one (AFK-8984).
  for (let page = 1; ; page++) {
    const r = await gh<T[]>("GET", `${path}&per_page=100&page=${page}`, `token ${token}`);
    if (r.status !== 200) throw ghError(what, r);
    all.push(...r.data);
    if (r.data.length < 100) return all;
  }
}

const tracker: TrackerPort = {
  // Its labels, and its issue templates as the types a filing can take (AFK-2654). GitHub requires no field of an issue.
  async describe(ctx) {
    const issues = await tokenFor(ctx, "issues", [ctx.place]);
    const labels = await list<{ name: string }>(`/repos/${ctx.place}/labels?`, issues, `Reading ${ctx.place}'s labels failed`);
    const code = await tokenFor(ctx, "code", [ctx.place]);
    const r = await gh<{ name: string; type: string }[]>("GET", `/repos/${ctx.place}/contents/.github/ISSUE_TEMPLATE`, `token ${code}`);
    if (r.status !== 200 && r.status !== 404) throw ghError(`Reading ${ctx.place}'s issue templates failed`, r);
    const templates = r.status === 200 && Array.isArray(r.data) ? r.data.filter((f) => f.type === "file" && /\.(md|ya?ml)$/i.test(f.name) && !/^config\.ya?ml$/i.test(f.name)) : [];
    return { issueTypes: templates.map((f) => ({ name: f.name, required: [] })), labels: labels.map((l) => l.name) };
  },
  async file(ctx, issue) {
    const token = await tokenFor(ctx, "issues", [ctx.place]);
    const labels = (issue.fields?.labels ?? "")
      .split(",")
      .map((l) => l.trim())
      .filter(Boolean);
    const r = await gh<{ number: number; html_url: string }>("POST", `/repos/${ctx.place}/issues`, `token ${token}`, {
      title: issue.title,
      body: issue.body,
      ...(labels.length ? { labels } : {}),
    });
    if (r.status !== 201) throw ghError(`Filing an issue in ${ctx.place} failed`, r);
    return { key: String(r.data.number), url: r.data.html_url };
  },
  async comment(ctx, key, body) {
    const token = await tokenFor(ctx, "issues", [ctx.place]);
    const r = await gh("POST", `/repos/${ctx.place}/issues/${encodeURIComponent(key)}/comments`, `token ${token}`, { body });
    if (r.status !== 201) throw ghError(`Commenting on ${ctx.place}#${key} failed`, r);
  },
  async changedSince(ctx, since, also = [], alone = false) {
    const token = await tokenFor(ctx, "issues", [ctx.place]);
    const me = alone ? null : await actor(token);
    const others = new Set(also);
    const q = `since=${encodeURIComponent(since)}`;
    const issues = (await list<Issue>(`/repos/${ctx.place}/issues?state=all&${q}`, token, `Reading ${ctx.place}'s issues failed`)).filter(
      (i) => !i.pull_request && ((me !== null && same(i.user?.login ?? "", me)) || others.has(String(i.number))) && i.updated_at > since,
    );
    if (issues.length === 0) return [];
    const comments = await list<Comment>(`/repos/${ctx.place}/issues/comments?${q}`, token, `Reading ${ctx.place}'s comments failed`);
    return issues.map((i): IssueChange => {
      const raw = rawState(i);
      return {
        key: String(i.number),
        state: githubStateOf(raw),
        raw,
        updatedAt: i.updated_at,
        comments: comments
          .filter((c) => c.issue_url.endsWith(`/issues/${i.number}`) && c.created_at > since)
          .sort((a, b) => a.created_at.localeCompare(b.created_at))
          .map((c) => ({ author: c.user?.login ?? "", body: c.body ?? "", at: c.created_at })),
      };
    });
  },
  // One of afk's open issues carrying the team's stop label (AFK-2656).
  async pausedBy(ctx, label, also = [], alone = false) {
    const token = await tokenFor(ctx, "issues", [ctx.place]);
    const me = alone ? null : await actor(token);
    const others = new Set(also);
    const labelled = await list<Issue>(`/repos/${ctx.place}/issues?state=open&labels=${encodeURIComponent(label)}`, token, `Reading ${ctx.place}'s issues labelled ${label} failed`);
    const mine = labelled.find((i) => !i.pull_request && ((me !== null && same(i.user?.login ?? "", me)) || others.has(String(i.number))));
    return mine ? String(mine.number) : null;
  },
  // GitHub answers a deleted issue 410, and sends a transferred one on to a repo the token may not read, where it answers 404.
  async look(ctx, key) {
    const token = await tokenFor(ctx, "issues", [ctx.place]);
    const r = await gh<Issue & { repository_url?: string }>("GET", `/repos/${ctx.place}/issues/${encodeURIComponent(key)}`, `token ${token}`);
    if (r.status === 410) return { found: false, why: `${ctx.place}#${key} was deleted` };
    if (r.status === 404) return { found: false, why: `${ctx.place}#${key} can no longer be read there (GitHub said 404): it was moved out of ${ctx.place} or deleted` };
    if (r.status !== 200) throw ghError(`Reading ${ctx.place}#${key} failed`, r);
    if (r.data.repository_url && !same(r.data.repository_url.replace(/^.*\/repos\//, ""), ctx.place)) return { found: false, why: `${ctx.place}#${key} was moved out of ${ctx.place}` };
    return { found: true, key: String(r.data.number), url: r.data.html_url };
  },
  stateOf: githubStateOf,
  async close(ctx, key, as) {
    const token = await tokenFor(ctx, "issues", [ctx.place]);
    const r = await gh("PATCH", `/repos/${ctx.place}/issues/${encodeURIComponent(key)}`, `token ${token}`, {
      state: "closed",
      state_reason: as === "done" ? "completed" : "not_planned",
    });
    if (r.status !== 200) throw ghError(`Closing ${ctx.place}#${key} failed`, r);
  },
};

/** The code host: a repo the connection names, fetched with a token that only reads it. */
export const githubCode: ConnectionAdapter = {
  tool: "github",
  capabilities: { ...CAPABILITIES, publicTracker: null },
  bind,
  async whoAmI(ctx) {
    return { kind: "app", name: await actor(await tokenFor(ctx, "code", checkRepos(ctx))) };
  },
  code: {
    async readRepo(ctx, repo) {
      const token = await tokenFor(ctx, "code", [repo]);
      return { url: `https://github.com/${repo}.git`, header: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}` };
    },
    // GitHub says a repo's size in KiB.
    async sizeOf(ctx, repo) {
      const token = await tokenFor(ctx, "code", [repo]);
      const r = await gh<{ size?: number }>("GET", `/repos/${repo}`, `token ${token}`);
      if (r.status !== 200) throw ghError(`Reading ${repo} failed`, r);
      return typeof r.data.size === "number" ? r.data.size * 1024 : null;
    },
  },
};

/** GitHub Issues: whether anyone can read it is the repo's visibility, read from GitHub. */
export const githubIssues: ConnectionAdapter = {
  tool: "github-issues",
  capabilities: { ...CAPABILITIES, publicTracker: "reads" },
  bind,
  async whoAmI(ctx) {
    const token = await tokenFor(ctx, "issues", [ctx.place]);
    const repo = await gh<{ private?: boolean }>("GET", `/repos/${ctx.place}`, `token ${token}`);
    if (repo.status !== 200) throw ghError(`Reading ${ctx.place} failed`, repo);
    return { kind: "app", name: await actor(token), public: repo.data.private === false };
  },
  tracker,
};

/**
 * Whether GitHub's own adapters play GitHub here: wherever afk has its
 * reader App, and wherever stand-ins aren't allowed (where, without the
 * App, they refuse by name). The suite and the integration tier without the
 * App keep the test adapter.
 */
export function githubReaderHere(standIns: boolean): boolean {
  if (!standIns) return true;
  try {
    return readReaderApp() !== null;
  } catch {
    // Where stand-ins play, a store that hasn't given up afk's own secrets yet leaves them playing.
    return false;
  }
}
