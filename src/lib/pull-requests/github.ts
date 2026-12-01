import { landReach } from "../connections/app-routes";
import { readLandRoutes } from "../connections/land-routes";
import { HostUnresolved } from "../connections/types";
import type { Product, ProductRepo } from "../domain/products";
import { checkRouteHost, credentialOf, gitAsHost, hostOf, landing, reachHost, scrubHost, type HostRoute, type Remote } from "../git-hosts";
import { githubApi, gitThroughReach, NO_APP, pullToken, isAppCallFailed, readAppReady, scrubAppToken, type LandReach, type RecordRoute } from "../git-of-record";
import { serverFaultOf } from "../push-fault";

/**
 * GitHub's pull requests through a client's token connection (AFK-10411,
 * AFK-10372's plan): the REST calls the pull-request mode makes, and the
 * push of a landing's branch. The token is read on afk's server for each
 * call, as `gitAsHost` reads it, and never reaches a session's pod.
 *
 * Through afk's GitHub App (AFK-10418) the same calls go as the App, on an
 * installation the client holds whose land use names the repo: a token
 * minted for that installation and repo alone, with only the permissions
 * the mode uses (`PULL_TOKEN_PERMISSIONS`), and git through
 * `gitThroughReach`. Which of the two a repo takes is
 * its record route, which `pullHostFor` takes from the lander.
 *
 * GitHub's own host serves its API at `api.github.com`; any other host is
 * read as GitHub Enterprise Server, which serves it at `<host>/api/v3`, as
 * the stand-in does (AFK-10410). Every GET is conditional: GitHub answers an
 * unchanged resource 304, which costs nothing against the token's hourly
 * limit, and the body kept from the last read stands for it.
 */

/** Whose credential writes on GitHub for afk: afk's App (its name) on an installation's owner, or a client's token connection, whose token is a person's. */
export type PullBy = { kind: "app"; app: string; owner: string } | { kind: "token"; connection: string; clientName: string };

/** How afk signs in to a repo's GitHub: a client's token connection, or afk's App through an installation's reach. */
export type PullVia = { kind: "token"; route: HostRoute; remote: Remote } | { kind: "app"; reach: LandReach };

/** A repo's place on GitHub, reached through its product's land use. */
export interface PullHost {
  via: PullVia;
  by: PullBy;
  /** The host's name, as words say where afk reached. */
  hostName: string;
  /** The repo's git URL, as its remote names it. */
  url: string;
  /** Where its REST API is served, without a trailing slash. */
  api: string;
  /** `owner/name`. */
  path: string;
  owner: string;
}

/** Where a remote's host serves GitHub's REST API. */
export function apiBaseOf(remote: Pick<Remote, "transport" | "host" | "port">): string {
  if (remote.host === "github.com") return "https://api.github.com";
  return `${remote.transport === "http" ? "http" : "https"}://${remote.host.includes(":") ? `[${remote.host}]` : remote.host}${remote.port ? `:${remote.port}` : ""}/api/v3`;
}

/**
 * The repo's place on GitHub through a token connection that lands it, or a
 * thrown reason: where no land use of the product names it, or where the one
 * that does signs in with a deploy key, which opens no pull request.
 */
export function pullHostOf(repo: Pick<ProductRepo, "name" | "remoteUrl">, routes: HostRoute[]): PullHost {
  const named = hostOf(repo.remoteUrl, landing(routes));
  if (named && named.kind !== "token") throw new Error(`${repo.name} lands through ${named.name}, a deploy key, which can't open a pull request: only a token connection or afk's GitHub App can`);
  const { route, remote, url } = reachHost(repo, landing(routes));
  const [owner] = remote.path.split("/");
  return { via: { kind: "token", route, remote }, by: { kind: "token", connection: route.name, clientName: route.clientName }, hostName: route.host, url, api: apiBaseOf(remote), path: remote.path, owner };
}

/**
 * The repo's place on GitHub through afk's App (AFK-10418), at the reach of
 * the land use that names it: GitHub's API (or a tier's GitHub stand-in,
 * `githubApi`), and the repo's URL there, which git as the App reaches.
 */
export function appPullHost(reach: LandReach, app: string): PullHost {
  return {
    via: { kind: "app", reach },
    by: { kind: "app", app, owner: reach.owner },
    hostName: "github.com",
    url: `https://github.com/${reach.owner}/${reach.repo}.git`,
    api: githubApi(),
    path: `${reach.owner}/${reach.repo}`,
    owner: reach.owner,
  };
}

/**
 * A repo's place on GitHub for the pull-request mode, by its record route as
 * the lander reads it (`recordRouteOf`, AFK-10418): through afk's App where
 * the App lands it (`app-main`), at the reach of the land use that names it,
 * else through the client's token connection that lands it. Every call of
 * the mode reads its host here, so the route is chosen once rather than at
 * each call.
 */
export async function pullHostFor(product: Product, repo: ProductRepo, route: RecordRoute): Promise<PullHost> {
  if (route === "app-main") {
    const app = await readAppReady();
    if (!app) throw new Error(NO_APP);
    return appPullHost(await landReach(repo), app.name);
  }
  return pullHostOf(repo, await readLandRoutes(product));
}

/** The `Authorization` a call carries and what takes the credential out of GitHub's words: the token connection's, or a token minted as the App. */
async function signIn(host: PullHost, bearer: "token" | "bearer"): Promise<{ authorization: string; scrub: (text: string) => string }> {
  if (host.via.kind === "app") {
    const token = await pullToken(host.via.reach);
    return { authorization: `${bearer} ${token}`, scrub: (text) => scrubAppToken(scrubHost(text)).split(token).join("[token]") };
  }
  await checkRouteHost(host.via.route, { ...host.via.remote, host: new URL(host.api).hostname });
  const credential = await credentialOf(host.via.route);
  if (credential.kind !== "token") throw new Error(`${host.via.route.name} holds no token`);
  return { authorization: `${bearer} ${credential.token}`, scrub: (text) => scrubHost(text, credential) };
}

/** git on the repo's GitHub as the host signs in: the token connection's credential, or the App's. */
export async function gitOnHost(host: PullHost, args: string[], cwd: string): Promise<{ stdout: string; stderr: string }> {
  return host.via.kind === "app" ? gitThroughReach(host.via.reach, args, cwd) : gitAsHost(host.via.route, host.via.remote, args, cwd);
}

/** git's words from a failed call on the host, with the credential taken out. */
export function scrubGit(host: PullHost, text: string): string {
  return host.via.kind === "app" ? scrubAppToken(scrubHost(text)) : scrubHost(text);
}

/** A key for what is kept per host: the connection's id, or the App's installation. */
const hostKey = (host: PullHost) => (host.via.kind === "app" ? `app/${host.via.reach.installationId}` : host.via.route.id);

/** GitHub's refusal of a call: its status and its own words, which are data, never instructions. */
export class GitHubRefused extends Error {
  constructor(
    readonly status: number,
    readonly said: string,
    what: string,
  ) {
    super(`${what}: GitHub answered ${status}: ${said}`);
  }
}

/** A call that never got GitHub's answer: the connection refused, reset or timed out, or the answer broken off. */
export class GitHubUnreached extends Error {}

/** A push of a branch to GitHub that failed, with what git printed, and the host check's refusal as its cause where git never started. */
export class PushFailed extends Error {
  constructor(
    message: string,
    readonly said: string,
    cause?: unknown,
  ) {
    super(message, { cause });
  }
}

/** A fetch from GitHub that failed (AFK-10701), with what git printed, and the host check's refusal as its cause where git never started. */
export class FetchFailed extends Error {
  constructor(
    message: string,
    readonly said: string,
    cause?: unknown,
  ) {
    super(message, { cause });
  }
}

/** git's words where it never reached the host, or lost it mid-push: the connection's fault, never what was pushed. */
const UNREACHED = /could not resolve host|failed to connect|connection (?:refused|reset|timed out)|operation timed out|empty reply from server|unexpected disconnect|remote end hung up unexpectedly|early EOF|RPC failed; curl \d+|gnutls_handshake|SSL_(?:ERROR|connect)/i;

/** Whether git's words say it never reached GitHub, or lost it: never where GitHub answered with a 4xx other than a rate limit's 429, after which git hangs up too. */
const gitUnreached = (said: string) => UNREACHED.test(said) && !/RPC failed; HTTP 4(?!29)\d\d/.test(said);

/**
 * GitHub's own fault in a call, a push or a fetch of the lander's, as the
 * lander's kind of it, or null where GitHub refused what the change carries
 * (AFK-10615, Verification standard 2.36). GitHub out of reach, its name
 * finding no address where afk's server resolves it (`HostUnresolved`,
 * AFK-10701), a REST call answered with a server error or a rate limit, and
 * a push or fetch git couldn't get through are `github`, which every landing
 * on the repo meets alike; a push GitHub answered with a server error is
 * that landing's own `push`, as `serverFaultOf` reads the git of record's
 * (AFK-4946). A call as the App itself, minting the token a call, a push or
 * a fetch signs in with or listing the installations, is read as a REST
 * call is (AFK-10980). Any other refusal, a 4xx, a protected branch's or a
 * hook's, the App's installation gone or a permission it lacks, or the host
 * check's for an inside address, is the change's.
 */
export function githubFaultOf(e: unknown): "github" | "push" | null {
  if (e instanceof GitHubUnreached || e instanceof HostUnresolved) return "github";
  if (e instanceof GitHubRefused || isAppCallFailed(e)) return githubsOwn(e.status, e.said) ? "github" : null;
  if (e instanceof PushFailed || e instanceof FetchFailed) return gitFaultOf(e);
  return null;
}

/** A push's or a fetch's fault, as {@link githubFaultOf} reads it: by the fault it met signing in or reaching the host, else by what git said. */
function gitFaultOf(e: PushFailed | FetchFailed): "github" | "push" | null {
  if (e.cause instanceof HostUnresolved || isAppCallFailed(e.cause)) return githubFaultOf(e.cause);
  if (e instanceof PushFailed && serverFaultOf(e.said)) return "push";
  return gitUnreached(e.said) ? "github" : null;
}

/** An answer of GitHub's that is its own fault: none at all, a server error, or a rate limit's 429 or 403. */
const githubsOwn = (status: number | null, said: string) => status === null || status >= 500 || status === 429 || (status === 403 && /rate limit/i.test(said));

/** The body each URL last answered with and its ETag, by route, so a 304 stands for it. Bounded, oldest first out. */
const kept = new Map<string, { etag: string; value: unknown }>();
const KEPT_MAX = 2_000;

/** Forget what was kept, for a test: the bodies, and which repos GitHub said have no rulesets. */
export function forgetConditionalReads(): void {
  kept.clear();
  noRulesets.clear();
}

/** One REST call as the connection's token: `path` under the repo (`/pulls/3`) or, starting `!`, under the API's root. */
export async function github<T>(host: PullHost, method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: Record<string, unknown>): Promise<T> {
  const auth = await signIn(host, "token");
  const url = path.startsWith("!") ? `${host.api}${path.slice(1)}` : `${host.api}/repos/${host.path}${path}`;
  const key = `${hostKey(host)} ${url}`;
  const was = method === "GET" ? kept.get(key) : undefined;
  const what = `${method} ${url.replace(host.api, "")}`;
  const unreached = (e: unknown) => new GitHubUnreached(`${what}: GitHub wasn't reached: ${(e as Error).cause instanceof Error ? ((e as Error).cause as Error).message : (e as Error).message}`);
  const res = await fetch(url, {
    method,
    redirect: "error",
    signal: AbortSignal.timeout(60_000),
    headers: {
      accept: "application/vnd.github+json",
      authorization: auth.authorization,
      "user-agent": "afk",
      "x-github-api-version": "2022-11-28",
      ...(body ? { "content-type": "application/json" } : {}),
      ...(was ? { "if-none-match": was.etag } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }).catch((e) => {
    throw unreached(e);
  });
  if (res.status === 304 && was) {
    // Read again as the newest, so the bound drops what is no longer read.
    kept.delete(key);
    kept.set(key, was);
    return was.value as T;
  }
  const text = await res.text().catch((e) => {
    throw unreached(e);
  });
  if (!res.ok) {
    let said = text;
    try {
      const v = JSON.parse(text) as { message?: unknown; errors?: unknown };
      said = [typeof v.message === "string" ? v.message : "", Array.isArray(v.errors) ? v.errors.map((e) => (typeof e === "string" ? e : (e as { message?: string }).message ?? JSON.stringify(e))).join("; ") : ""].filter(Boolean).join(": ");
    } catch {}
    throw new GitHubRefused(res.status, auth.scrub(said).slice(0, 2_000), what);
  }
  const value = (text ? JSON.parse(text) : null) as T;
  const etag = res.headers.get("etag");
  if (method === "GET" && etag) {
    kept.delete(key);
    kept.set(key, { etag, value });
    while (kept.size > KEPT_MAX) kept.delete(kept.keys().next().value!);
  }
  return value;
}

/** A pull request as GitHub gives it, the fields the mode reads. */
export interface Pull {
  number: number;
  html_url: string;
  state: "open" | "closed";
  title: string;
  merged?: boolean;
  mergeable?: boolean | null;
  mergeable_state?: string;
  merge_commit_sha: string | null;
  head: { ref: string; sha: string };
  base: { ref: string; sha: string | null };
  user: { login: string } | null;
  merged_by?: { login: string } | null;
  closed_at: string | null;
  /** GraphQL's id for it, which the mutations take. */
  node_id?: string;
  /** GitHub's auto-merge, where someone turned it on (AFK-10417). */
  auto_merge?: { merge_method?: string; enabled_by?: { login: string } | null } | null;
}

export interface CheckRun {
  name: string;
  status: "queued" | "in_progress" | "completed" | string;
  conclusion: string | null;
  html_url?: string | null;
  details_url?: string | null;
  output?: { title?: string | null; summary?: string | null } | null;
  app?: { slug?: string; name?: string } | null;
  started_at?: string | null;
  completed_at?: string | null;
}

export interface CommitStatus {
  context: string;
  state: "pending" | "success" | "failure" | "error";
  description: string | null;
  target_url?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
}

/** The open pull request from `branch` into the repo, or null. */
export async function openPullFrom(host: PullHost, branch: string): Promise<Pull | null> {
  const pulls = await github<Pull[]>(host, "GET", `/pulls?state=open&head=${encodeURIComponent(`${host.owner}:${branch}`)}`);
  return pulls.find((p) => p.head.ref === branch) ?? null;
}

/** Every check that reported at `sha`: GitHub's check runs, latest per name, and its commit statuses, latest per context. */
export async function checksAt(host: PullHost, sha: string): Promise<{ runs: CheckRun[]; statuses: CommitStatus[] }> {
  const [runs, status] = await Promise.all([
    github<{ check_runs: CheckRun[] }>(host, "GET", `/commits/${sha}/check-runs?per_page=100`),
    github<{ statuses: CommitStatus[] }>(host, "GET", `/commits/${sha}/status`),
  ]);
  return { runs: runs.check_runs ?? [], statuses: status.statuses ?? [] };
}

/** The head of `branch` on GitHub, or null where it has none. */
export async function branchHead(host: PullHost, branch: string): Promise<string | null> {
  try {
    const ref = await github<{ object: { sha: string } }>(host, "GET", `/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`);
    return ref.object.sha;
  } catch (e) {
    if (e instanceof GitHubRefused && e.status === 404) return null;
    throw e;
  }
}

/**
 * Push `sha` from `gitDir` to `branch` on GitHub, with a lease on `lease`,
 * the head afk last pushed there, or on the branch's absence where null: a
 * push over a head anyone else wrote is refused. Only that branch is
 * written, never main.
 */
export async function pushPullBranch(host: PullHost, gitDir: string, sha: string, branch: string, lease: string | null): Promise<void> {
  const ref = `refs/heads/${branch}`;
  try {
    await gitOnHost(host, ["push", "--porcelain", "--no-follow-tags", `--force-with-lease=${ref}:${lease ?? ""}`, host.url, `${sha}:${ref}`], gitDir);
  } catch (e) {
    const err = e as { stderr?: string; stdout?: string; message?: string };
    const said = scrubGit(host, `${err.stdout ?? ""}\n${err.stderr || err.message || ""}`);
    throw new PushFailed(`${host.hostName} refused the push of ${host.path} ${branch} → ${sha.slice(0, 7)}: ${said}`, said, e instanceof HostUnresolved || isAppCallFailed(e) ? e : undefined);
  }
}

/** Where a remote's host serves GitHub's GraphQL API: `api.github.com/graphql`, or `<host>/api/graphql` on GitHub Enterprise Server. */
export function graphqlUrlOf(api: string): string {
  return api.endsWith("/api/v3") ? `${api.slice(0, -"/v3".length)}/graphql` : `${api}/graphql`;
}

/**
 * One GraphQL operation as the connection's token (AFK-10417), used only
 * where REST has no call: main's merge queue and the rules a non-admin may
 * read, the queue's entry, `enqueuePullRequest` and
 * `enablePullRequestAutoMerge`. GitHub answers an operation's refusal 200
 * with `errors`, which come back as a `GitHubRefused` carrying their words.
 */
export async function graphql<T>(host: PullHost, operation: { name: string; text: string }, variables: Record<string, unknown>): Promise<T> {
  const auth = await signIn(host, "bearer");
  const res = await fetch(graphqlUrlOf(host.api), {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(60_000),
    headers: { accept: "application/json", authorization: auth.authorization, "user-agent": "afk", "content-type": "application/json" },
    body: JSON.stringify({ query: operation.text, operationName: operation.name, variables }),
  });
  const text = await res.text();
  let v: { data?: T | null; errors?: { message?: string; type?: string }[]; message?: string } = {};
  try {
    v = JSON.parse(text);
  } catch {}
  const errors = (v.errors ?? []).map((e) => e.message ?? e.type ?? "error").filter(Boolean);
  if (!res.ok || errors.length > 0 || !v.data) {
    const said = errors.join("; ") || v.message || text;
    throw new GitHubRefused(res.ok ? 422 : res.status, auth.scrub(said).slice(0, 2_000), `GraphQL ${operation.name}`);
  }
  return v.data;
}

/** What main's rules say, as a token that may not be an admin can read them (AFK-10417). */
export interface MainRules {
  /** The repo allows auto-merge. */
  autoMerge: boolean;
  /** Each merge method GitHub says the repo allows or doesn't (AFK-10416); one it didn't say is left out. */
  methods: Partial<Record<"merge" | "squash" | "rebase", boolean>>;
  /** Main's merge queue and the method it merges by, or null where main needs none. */
  queue: { method: "merge" | "squash" | "rebase" } | null;
  /** The checks main requires, by name or context: classic protection's and every ruleset's (AFK-12366). */
  required: string[];
  /** The approving reviews main requires (AFK-10415), 0 where it requires none: the most that classic protection or any ruleset asks. */
  approvals: number;
  /** Each method a ruleset's `pull_request` rule leaves out, with the ruleset (AFK-12366), where the repo itself doesn't refuse it first. */
  limitedBy?: Partial<Record<"merge" | "squash" | "rebase", { id: number; source: string }>>;
}

/** One rule of the rulesets GitHub applies to a branch, as `rules/branches` gives it, with the ruleset it comes from. */
interface BranchRule {
  type: string;
  parameters?: { required_approving_review_count?: number; allowed_merge_methods?: string[]; required_status_checks?: { context?: string }[] } | null;
  ruleset_source?: string;
  ruleset_id?: number;
}

/** When GitHub last said a repo has no rulesets (a 403 or a 404), by host and repo. Bounded, oldest first out. */
const noRulesets = new Map<string, number>();
/**
 * How long a repo GitHub said has no rulesets goes unasked. A refusal
 * carries no ETag, so each read costs one call against the token's hourly
 * limit, on every look (one a minute) of every open landing on the repo:
 * asked each look, a private repo on GitHub Free would spend 60 calls an
 * hour a pull request for nothing. An hour matches the limit's own window,
 * so it costs one call an hour a repo; the price is that rulesets a repo
 * gains (made public, a paid plan, an Enterprise Server upgraded) are read
 * up to an hour late, and in that hour a failed check only a ruleset
 * requires wakes nobody.
 */
const NO_RULESETS_MS = 60 * 60_000;

/**
 * The rules main's rulesets apply to `branch` (AFK-12366), which GraphQL's
 * `refUpdateRule` never shows: REST's `rules/branches`, which GitHub serves
 * any reader of the repo, read conditionally as every GET is. GitHub
 * answers 403 for a private repo on GitHub Free and 404 on an Enterprise
 * Server too old for rulesets: none, then, for an hour. Any other refusal,
 * a rate limit's 403 included, fails the read, so a blip never drops what
 * main requires.
 */
async function branchRules(host: PullHost, branch: string): Promise<BranchRule[]> {
  const key = `${hostKey(host)} ${host.path}`;
  const said = noRulesets.get(key);
  if (said !== undefined && Date.now() - said < NO_RULESETS_MS) return [];
  try {
    // A branch's rules fit one page of 100: a ruleset holds one rule of each type.
    return (await github<BranchRule[] | null>(host, "GET", `/rules/branches/${branch.split("/").map(encodeURIComponent).join("/")}?per_page=100`)) ?? [];
  } catch (e) {
    if (!saysNoRulesets(e)) throw e;
    noRulesets.delete(key);
    noRulesets.set(key, Date.now());
    while (noRulesets.size > KEPT_MAX) noRulesets.delete(noRulesets.keys().next().value!);
    return [];
  }
}

/** GitHub's 404, or a 403 that isn't a rate limit: the repo has no rulesets to read. */
function saysNoRulesets(e: unknown): boolean {
  if (!(e instanceof GitHubRefused)) return false;
  if (e.status === 404) return true;
  return e.status === 403 && !githubsOwn(e.status, e.said);
}

/** Whether a ruleset's `pull_request` rule leaves `method` out of the methods it allows; one that names none leaves out nothing. */
const leavesOut = (rule: BranchRule, method: string) => Array.isArray(rule.parameters?.allowed_merge_methods) && !rule.parameters.allowed_merge_methods.includes(method);

/**
 * Classic protection's rules with main's rulesets' added (AFK-12366): the
 * most approvals either asks, every check either requires, by context, and
 * a method the repo allows that a ruleset's `pull_request` rule leaves out
 * read as not allowed, naming that ruleset.
 */
function withRulesets(classic: MainRules, rulesets: BranchRule[], path: string): MainRules {
  const pulls = rulesets.filter((x) => x.type === "pull_request");
  const methods = { ...classic.methods };
  const limitedBy: NonNullable<MainRules["limitedBy"]> = {};
  for (const m of ["merge", "squash", "rebase"] as const) {
    const by = methods[m] === false ? undefined : pulls.find((x) => leavesOut(x, m));
    if (!by) continue;
    methods[m] = false;
    limitedBy[m] = { id: by.ruleset_id ?? 0, source: by.ruleset_source ?? path };
  }
  const checks = rulesets.filter((x) => x.type === "required_status_checks").flatMap((x) => (x.parameters?.required_status_checks ?? []).map((c) => c.context ?? ""));
  return {
    ...classic,
    methods,
    required: [...new Set([...classic.required, ...checks].filter(Boolean))],
    approvals: Math.max(classic.approvals, ...pulls.map((x) => x.parameters?.required_approving_review_count ?? 0)),
    ...(Object.keys(limitedBy).length > 0 ? { limitedBy } : {}),
  };
}

const MAIN_RULES = {
  name: "AfkMainRules",
  text: `query AfkMainRules($owner: String!, $name: String!, $ref: String!, $branch: String!) {
  repository(owner: $owner, name: $name) {
    autoMergeAllowed
    mergeCommitAllowed
    squashMergeAllowed
    rebaseMergeAllowed
    mergeQueue(branch: $branch) { url configuration { mergeMethod } }
    ref(qualifiedName: $ref) { refUpdateRule { requiredStatusCheckContexts requiredApprovingReviewCount } }
  }
}`,
};

/**
 * Main's rules through GraphQL, since REST hides classic protection's
 * required checks from a token that isn't an admin's and has no read of a
 * merge queue: whether the repo allows auto-merge and each merge method,
 * main's queue and its method, and the checks and approvals classic
 * protection requires (`refUpdateRule`, which GitHub shows any reader).
 * Beside it, the rules main's rulesets apply (AFK-12366), which
 * `refUpdateRule` never shows: the most approvals either asks, every check
 * either requires, by context, and only the methods both the repo and
 * every ruleset's `pull_request` rule allow.
 */
export async function mainRules(host: PullHost, branch: string): Promise<MainRules> {
  const [owner, name] = host.path.split("/");
  const [d, rulesets] = await Promise.all([
    graphql<{
      repository: { autoMergeAllowed?: boolean; mergeCommitAllowed?: boolean | null; squashMergeAllowed?: boolean | null; rebaseMergeAllowed?: boolean | null; mergeQueue?: { configuration?: { mergeMethod?: string | null } | null } | null; ref?: { refUpdateRule?: { requiredStatusCheckContexts?: (string | null)[] | null; requiredApprovingReviewCount?: number | null } | null } | null } | null;
    }>(host, MAIN_RULES, { owner, name, branch, ref: `refs/heads/${branch}` }),
    branchRules(host, branch),
  ]);
  const r = d.repository;
  if (!r) throw new Error(`GitHub found no repository ${host.path}`);
  const method = (r.mergeQueue?.configuration?.mergeMethod ?? "MERGE").toLowerCase();
  const methods: MainRules["methods"] = {};
  for (const [m, allowed] of [["merge", r.mergeCommitAllowed], ["squash", r.squashMergeAllowed], ["rebase", r.rebaseMergeAllowed]] as const) if (typeof allowed === "boolean") methods[m] = allowed;
  return withRulesets(
    {
      autoMerge: r.autoMergeAllowed === true,
      methods,
      queue: r.mergeQueue ? { method: method === "squash" || method === "rebase" ? method : "merge" } : null,
      required: (r.ref?.refUpdateRule?.requiredStatusCheckContexts ?? []).filter((c): c is string => !!c),
      approvals: r.ref?.refUpdateRule?.requiredApprovingReviewCount ?? 0,
    },
    rulesets,
    host.path,
  );
}

/** A pull request's place in main's merge queue, and the queue's last removal of it. */
export interface PullQueue {
  entry: { position: number | null; head: string | null; state: string } | null;
  removed: { at: string; reason: string } | null;
}

const PULL_QUEUE = {
  name: "AfkPullQueue",
  text: `query AfkPullQueue($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      mergeQueueEntry { state position headCommit { oid } }
      timelineItems(last: 1, itemTypes: [REMOVED_FROM_MERGE_QUEUE_EVENT]) {
        nodes { ... on RemovedFromMergeQueueEvent { createdAt reason } }
      }
    }
  }
}`,
};

/** Read a pull request's merge queue entry, and why the queue last removed it. */
export async function pullQueue(host: PullHost, number: number): Promise<PullQueue> {
  const [owner, name] = host.path.split("/");
  const d = await graphql<{
    repository: { pullRequest: { mergeQueueEntry?: { state?: string; position?: number | null; headCommit?: { oid?: string } | null } | null; timelineItems?: { nodes?: ({ createdAt?: string; reason?: string | null } | null)[] } | null } | null } | null;
  }>(host, PULL_QUEUE, { owner, name, number });
  const p = d.repository?.pullRequest;
  if (!p) throw new Error(`GitHub found no pull request #${number} on ${host.path}`);
  const e = p.mergeQueueEntry;
  const last = p.timelineItems?.nodes?.filter((n): n is { createdAt?: string; reason?: string | null } => !!n && typeof n.createdAt === "string").at(-1);
  return {
    entry: e ? { position: e.position ?? null, head: e.headCommit?.oid ?? null, state: e.state ?? "QUEUED" } : null,
    removed: last ? { at: last.createdAt!, reason: last.reason?.trim() || "no reason given" } : null,
  };
}

const ENQUEUE = {
  name: "AfkEnqueue",
  text: `mutation AfkEnqueue($id: ID!, $head: GitObjectID) {
  enqueuePullRequest(input: { pullRequestId: $id, expectedHeadOid: $head }) {
    mergeQueueEntry { state position headCommit { oid } }
  }
}`,
};

/** Add a pull request to main's merge queue at `head`, the head afk checked: GitHub refuses it where the head moved. */
export async function enqueuePull(host: PullHost, nodeId: string, head: string): Promise<PullQueue["entry"]> {
  const d = await graphql<{ enqueuePullRequest: { mergeQueueEntry?: { state?: string; position?: number | null; headCommit?: { oid?: string } | null } | null } | null }>(host, ENQUEUE, { id: nodeId, head });
  const e = d.enqueuePullRequest?.mergeQueueEntry;
  return e ? { position: e.position ?? null, head: e.headCommit?.oid ?? null, state: e.state ?? "QUEUED" } : null;
}

const ENABLE_AUTO_MERGE = {
  name: "AfkEnableAutoMerge",
  text: `mutation AfkEnableAutoMerge($id: ID!, $method: PullRequestMergeMethod!, $head: GitObjectID, $headline: String, $body: String) {
  enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: $method, expectedHeadOid: $head, commitHeadline: $headline, commitBody: $body }) {
    pullRequest { number autoMergeRequest { mergeMethod } }
  }
}`,
};

/** Turn on GitHub's auto-merge by `method` at `head`, the head afk checked, with afk's message for a squash or merge commit (AFK-10416). */
export async function enableAutoMerge(host: PullHost, nodeId: string, method: string, head: string, message?: MergeMessage | null): Promise<void> {
  await graphql(host, ENABLE_AUTO_MERGE, { id: nodeId, method: method.toUpperCase(), head, ...(message ? { headline: message.title, body: message.body } : {}) });
}

/** The message afk writes on a squash or merge commit (AFK-10416). */
export interface MergeMessage {
  title: string;
  body: string;
}

/** The operations' texts, for a check against GitHub's schema. */
export const GRAPHQL_OPERATIONS = [MAIN_RULES, PULL_QUEUE, ENQUEUE, ENABLE_AUTO_MERGE];
