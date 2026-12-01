import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { gitBackend } from "../../src/lib/git-host-testing";
import { branchSha, pullCommits } from "./git";
import type { Ruleset } from "./rules";
import { checksAt, GitHubError, StandIn, type CheckRun, type Fault, type Installation, type QueueEntry, type CommitStatus, type IssueComment, type Person, type Pull, type Repo, type Review, type ReviewComment, type Token } from "./model";

/**
 * A stand-in for GitHub Enterprise Server's pull requests on loopback
 * (AFK-10410), for tests and demos of landing through a client's pull
 * requests: no copy of afk reaches real GitHub. One origin serves, as GHES
 * does:
 *
 * - git over HTTP at `/<owner>/<repo>.git` (or without `.git`), through
 *   `gitBackend` in `git-host-testing.ts`, taking a token as the basic-auth
 *   password (or user name);
 * - REST under `/api/v3`, for the calls the mode makes, answering a
 *   conditional request for an unchanged resource 304, which costs nothing
 *   against the token's hourly 5,000, as GitHub's do; main's rulesets among
 *   them, at `rules/branches/<branch>` and `rulesets/<id>` (AFK-12366);
 * - GraphQL at `/api/graphql`: the token checked, and the operations afk
 *   sends answered by name (AFK-10417): main's rules (its `refUpdateRule`
 *   classic protection alone, as GitHub's is), a pull request's place
 *   in the merge queue, `enqueuePullRequest` and `enablePullRequestAutoMerge`.
 *   Any other operation is answered in GitHub's error shape;
 * - afk's GitHub App's half (AFK-10418): `/api/v3/app/installations`, one
 *   installation and a token minted for it, taking any JWT-shaped bearer as
 *   the App's own, and `/installation/repositories`; a minted token acts as
 *   `<slug>[bot]` on the repos it was minted for alone, so a tier's App
 *   (`standIn` in `github-stub.json`) opens its pull requests here;
 * - `/_stand-in/<act>`, the script's acts, behind a control token of its own.
 *
 * Test-only, and under `scripts/`, which no image copies: `src/lib` reaches
 * the runner's image whole (`images/runner/Dockerfile`), so the stand-in
 * lives outside it, and nothing outside `scripts/` and the tests imports it
 * (`no-image.test.ts`).
 */

export type GitHubStandIn = {
  /** `http://127.0.0.1:<port>`: a fixture connection's place names repos under it. */
  origin: string;
  /** Where GHES serves REST: `<origin>/api/v3`, as afk reaches a token connection's host other than github.com. */
  api: string;
  graphql: string;
  /** A repo's git URL, as a connection's place names it. */
  gitUrl: (repo: string) => string;
  /** The token the control route takes. */
  control: string;
  state: StandIn;
  /** Every request, `METHOD path status`, in order, for a test to count what reached the stand-in. */
  seen: string[];
  /** What is left of a token's hourly 5,000. */
  remaining: (token: string) => number;
  close: () => Promise<void>;
};

const DOCS = "https://docs.github.com/enterprise-server@3.14/rest";
const HOURLY = 5000;

/** Answers an armed fault of GitHub's own, a dropped connection or its status, and says whether it did (AFK-10615, AFK-10980). */
function answeredFault(req: IncomingMessage, res: ServerResponse, fault: Fault | null): boolean {
  if (fault?.drop) req.socket.destroy();
  else if (fault) json(res, fault.status, { message: fault.said ?? "Server Error" });
  return !!fault;
}

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  const text = status === 204 ? "" : JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "x-github-enterprise-version": "3.14.0", ...headers });
  res.end(text);
}

export async function githubStandIn(opts: { root?: string; control?: string; port?: number } = {}): Promise<GitHubStandIn> {
  const root = opts.root ?? mkdtempSync(path.join(tmpdir(), "github-stand-in-"));
  const owned = !opts.root;
  const state = new StandIn(root);
  const control = opts.control ?? randomBytes(18).toString("hex");
  const seen: string[] = [];
  const used = new Map<string, number>();
  let origin = "";

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://stand-in");
    res.on("finish", () => seen.push(`${req.method} ${url.pathname}${url.search} ${res.statusCode}`));
    const route = url.pathname.startsWith("/api/v3/") || url.pathname === "/api/v3" ? rest : url.pathname === "/api/graphql" ? graphql : url.pathname.startsWith("/_stand-in/") ? acts : gitHttp;
    route(req, res, url).catch((e) => {
      if (!res.headersSent) json(res, 500, { message: String((e as Error).message ?? e) });
      else res.destroy();
    });
  });

  // ---- REST ----

  /** The token a request carries, as `token X`, `Bearer X` or basic auth; `undefined` where it carries none. */
  function tokenOf(req: IncomingMessage): string | undefined {
    const h = req.headers.authorization;
    if (!h) return undefined;
    const [scheme, value = ""] = h.split(/\s+/, 2);
    if (/^(token|bearer)$/i.test(scheme)) return value;
    if (/^basic$/i.test(scheme)) {
      const pair = Buffer.from(value, "base64").toString();
      const colon = pair.indexOf(":");
      return (colon >= 0 ? pair.slice(colon + 1) : "") || (colon >= 0 ? pair.slice(0, colon) : pair);
    }
    return "";
  }

  function rateHeaders(token: string | undefined, count: boolean): Record<string, string> {
    const n = (used.get(token ?? "") ?? 0) + (count ? 1 : 0);
    if (count) used.set(token ?? "", n);
    return {
      "x-ratelimit-limit": String(HOURLY),
      "x-ratelimit-remaining": String(Math.max(0, HOURLY - n)),
      "x-ratelimit-used": String(n),
      "x-ratelimit-reset": String(Math.floor(Date.now() / 3_600_000 + 1) * 3600),
      "x-ratelimit-resource": "core",
    };
  }

  async function bodyOf(req: IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return Buffer.concat(chunks);
  }

  async function jsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    const raw = (await bodyOf(req)).toString();
    if (!raw) return {};
    try {
      const v = JSON.parse(raw);
      if (v && typeof v === "object" && !Array.isArray(v)) return v;
    } catch {}
    throw new GitHubError(400, "Problems parsing JSON");
  }

  async function rest(req: IncomingMessage, res: ServerResponse, url: URL) {
    const token = tokenOf(req);
    const who = token === undefined ? null : state.tokens.get(token);
    const fail = (e: unknown) => {
      if (!(e instanceof GitHubError)) throw e;
      json(res, e.status, { message: e.message, ...(e.errors ? { errors: e.errors } : {}), documentation_url: DOCS }, rateHeaders(token, true));
    };
    const route = url.pathname.slice("/api/v3".length);
    // afk's App and its installations (AFK-10418): the App's own JWT, which the stand-in takes as any token shaped like one, since it checks no key.
    if (route.startsWith("/app/") || route === "/app") {
      const jwt = !!token && !who && token.split(".").length === 3;
      if (!state.app || !jwt) return json(res, 401, { message: "A JSON web token could not be decoded", documentation_url: DOCS });
      // GitHub's own fault, where one is armed for a call as the App (AFK-10980).
      if (answeredFault(req, res, state.faultFor("app", "", req.method ?? "GET", `${route}${url.search}`))) return;
      const body = req.method === "POST" ? await jsonBody(req).catch(() => ({}) as Record<string, unknown>) : {};
      return appAnswer(req.method ?? "GET", route, url.searchParams, body).then(
        ({ status, value }) => json(res, status, value),
        fail,
      );
    }
    if (token !== undefined && !who) return json(res, 401, { message: "Bad credentials", documentation_url: DOCS }, rateHeaders(token, true));
    if (route === "/installation/repositories" && req.method === "GET") {
      const inst = who?.installation !== undefined ? state.installations.get(who.installation) : undefined;
      if (!inst) return json(res, 403, { message: "This endpoint requires you to be authenticated as an installation.", documentation_url: DOCS });
      const names = state.tokenRepos(who!)!;
      const shown = paged(route, url.searchParams, names.map((n) => ({ name: n, full_name: `${inst.owner}/${n}` })));
      return json(res, 200, { total_count: names.length, repositories: shown.items }, { ...rateHeaders(token, true), ...shown.headers });
    }
    // GitHub's own fault, where one is armed for this call (AFK-10615).
    const under = /^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(route);
    if (answeredFault(req, res, under ? state.faultFor("rest", under[1], req.method ?? "GET", `${under[2] ?? ""}${url.search}`) : null)) return;
    const body = req.method === "GET" || req.method === "DELETE" ? {} : await jsonBody(req).catch((e) => e as GitHubError);
    if (body instanceof GitHubError) return fail(body);
    await state
      .serial(() => answer(req.method ?? "GET", route, url.searchParams, body, who ?? null))
      .then(({ status, value, headers }) => {
        if (status !== 200 || req.method !== "GET") return json(res, status, value, { ...rateHeaders(token, true), ...headers });
        const text = JSON.stringify(value);
        const etag = `W/"${createHash("sha256").update(text).digest("hex").slice(0, 32)}"`;
        const asked = (req.headers["if-none-match"] ?? "").split(",").map((s) => s.trim());
        if (asked.includes(etag) || asked.includes(etag.slice(2))) {
          res.writeHead(304, { etag, ...rateHeaders(token, false), ...headers });
          return res.end();
        }
        json(res, 200, value, { etag, ...rateHeaders(token, true), ...headers });
      }, fail);
  }

  /** One call as the App itself (AFK-10418): its installations, and a token minted for one. */
  async function appAnswer(method: string, route: string, query: URLSearchParams, body: Record<string, unknown>): Promise<Answer> {
    const view = (i: Installation) => ({ id: i.id, account: personView(state.person(i.owner)), repository_selection: i.selection, permissions: i.permissions, app_slug: state.app!.slug });
    if (route === "/app/installations" && method === "GET") {
      const all = [...state.installations.values()];
      const shown = paged(route, query, all.map(view));
      return { status: 200, value: shown.items, headers: shown.headers };
    }
    let p: RegExpExecArray | null;
    if ((p = /^\/app\/installations\/(\d+)$/.exec(route)) && method === "GET") {
      const i = state.installations.get(Number(p[1]));
      if (!i) throw new GitHubError(404, "Not Found");
      return ok(view(i));
    }
    if ((p = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(route)) && method === "POST") {
      const repos = Array.isArray(body.repositories) ? body.repositories.filter((r): r is string => typeof r === "string") : undefined;
      const asked = body.permissions && typeof body.permissions === "object" ? (body.permissions as Record<string, string>) : undefined;
      return ok(state.mintInstallationToken(Number(p[1]), repos, asked), 201);
    }
    throw new GitHubError(404, "Not Found");
  }

  type Answer = { status: number; value: unknown; headers?: Record<string, string> };
  const ok = (value: unknown, status = 200): Answer => ({ status, value });

  /** One REST call inside the stand-in's line. */
  async function answer(method: string, route: string, query: URLSearchParams, body: Record<string, unknown>, who: Token | null): Promise<Answer> {
    if (route === "/user" && method === "GET") {
      if (!who) throw new GitHubError(401, "Requires authentication");
      return ok(personView(state.person(who.login)));
    }
    const m = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(route);
    if (!m) throw new GitHubError(404, "Not Found");
    // Every repo is private: no token, or one that can't see it, reads Not Found.
    if (!who) throw new GitHubError(404, "Not Found");
    // An installation's token reads only the repos it was minted for.
    if (!state.tokenReaches(who, m[1], m[2])) throw new GitHubError(404, "Not Found");
    const repo = state.repo(`${m[1]}/${m[2]}`);
    const rest = m[3] ?? "";
    const write = () => {
      if (!who.write && !who.permissions) throw new GitHubError(403, "Resource not accessible by personal access token");
      // An installation's token writes a pull request, its comments and its merge by Pull requests (write), as GitHub's does (AFK-10418).
      if (who.permissions && who.permissions.pull_requests !== "write") throw new GitHubError(403, "Resource not accessible by integration");
    };
    /** An installation's token reads checks and statuses only where it was granted them. */
    const reads = (permission: string) => {
      if (who.permissions && !["read", "write"].includes(who.permissions[permission] ?? "")) throw new GitHubError(403, "Resource not accessible by integration");
    };
    const me = state.person(who.login);
    const page = (all: unknown[]): Answer => {
      const shown = paged(route, query, all);
      return { status: 200, value: shown.items, headers: shown.headers };
    };
    let p: RegExpExecArray | null;

    if (rest === "" && method === "GET") return ok(repoView(repo, who));
    if (rest === "/pulls" && method === "GET") {
      await state.sync(repo);
      const want = query.get("state") ?? "open";
      const head = query.get("head")?.replace(/^[^:]+:/, "");
      const pulls = [...repo.pulls.values()].filter((x) => (want === "all" || x.state === want) && (!head || x.head === head)).reverse();
      return page(await Promise.all(pulls.map((x) => pullView(repo, x, false))));
    }
    if (rest === "/pulls" && method === "POST") {
      write();
      const pull = await state.open(repo, me, body);
      return ok(await pullView(repo, pull, true), 201);
    }
    if ((p = /^\/pulls\/(\d+)$/.exec(rest))) {
      const pull = await state.synced(repo, Number(p[1]));
      if (method === "GET") return ok(await pullView(repo, pull, true));
      if (method === "PATCH") {
        write();
        if (typeof body.title === "string") pull.title = body.title;
        if (typeof body.body === "string") pull.body = body.body;
        if (body.state === "closed") state.closePull(pull, me);
        return ok(await pullView(repo, pull, true));
      }
    }
    // The issue behind a pull request, for who closed it (AFK-10411): `closed_by`, as GitHub's issues API gives it.
    if ((p = /^\/issues\/(\d+)$/.exec(rest)) && method === "GET") {
      const pull = await state.synced(repo, Number(p[1]));
      return ok({ number: pull.number, state: pull.state, title: pull.title, pull_request: { url: `${apiRepo(repo)}/pulls/${pull.number}` }, closed_at: pull.closedAt, closed_by: pull.closedBy ? personView(pull.closedBy) : null });
    }
    if ((p = /^\/pulls\/(\d+)\/merge$/.exec(rest))) {
      const pull = state.pull(repo, Number(p[1]));
      if (method === "GET") return pull.merged ? { status: 204, value: null } : { status: 404, value: { message: "Not Found", documentation_url: DOCS } };
      if (method === "PUT") {
        write();
        return ok(await state.merge(repo, pull.number, me, body));
      }
    }
    // A comment on the conversation, as afk closes a pull request with one (AFK-10412).
    if ((p = /^\/issues\/(\d+)\/comments$/.exec(rest)) && method === "POST") {
      write();
      if (typeof body.body !== "string" || !body.body) throw new GitHubError(422, "Validation Failed");
      const pull = state.pull(repo, Number(p[1]));
      const c: IssueComment = { id: state.nextId(), user: me, body: body.body, createdAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z") };
      pull.comments.push(c);
      pull.updatedAt = c.createdAt;
      return ok(issueCommentView(repo, pull.number, c), 201);
    }
    // A reply in a line comment's thread (AFK-10414), as a Do's reply is posted.
    if ((p = /^\/pulls\/(\d+)\/comments\/(\d+)\/replies$/.exec(rest)) && method === "POST") {
      write();
      if (typeof body.body !== "string" || !body.body) throw new GitHubError(422, "Validation Failed");
      const c = await state.reply(repo, Number(p[1]), me, Number(p[2]), body.body);
      return ok(reviewCommentView(repo, state.pull(repo, Number(p[1])), c), 201);
    }
    if ((p = /^\/(pulls|issues)\/(\d+)\/(reviews|comments)$/.exec(rest)) && method === "GET" && !(p[1] === "issues" && p[3] === "reviews")) {
      const pull = state.pull(repo, Number(p[2]));
      if (p[1] === "issues") return page(pull.comments.map((c) => issueCommentView(repo, pull.number, c)));
      return page(p[3] === "reviews" ? pull.reviews.map((r) => reviewView(repo, pull, r)) : pull.reviewComments.map((c) => reviewCommentView(repo, pull, c)));
    }
    if ((p = /^\/commits\/([^/]+(?:\/[^/]+)*?)\/(check-runs|statuses|status)$/.exec(rest)) && method === "GET") {
      reads(p[2] === "check-runs" ? "checks" : "statuses");
      const ref = decodeURIComponent(p[1]);
      const sha = /^[0-9a-f]{40}$/.test(ref) ? ref : await branchSha(repo.dir, ref);
      if (!sha) throw new GitHubError(422, `No commit found for SHA: ${ref}`);
      if (p[2] === "check-runs") {
        const runs = repo.checkRuns.filter((r) => r.headSha === sha && (!query.get("check_name") || r.name === query.get("check_name"))).reverse();
        const latest = query.get("filter") === "all" ? runs : runs.filter((r, i) => runs.findIndex((x) => x.name === r.name) === i);
        const shown = paged(route, query, latest);
        return { status: 200, value: { total_count: latest.length, check_runs: shown.items.map((r) => checkRunView(repo, r)) }, headers: shown.headers };
      }
      const statuses = repo.statuses.filter((s) => s.sha === sha).reverse();
      if (p[2] === "statuses") return page(statuses.map((s) => statusView(repo, s)));
      const latest = statuses.filter((s, i) => statuses.findIndex((x) => x.context === s.context) === i);
      const combined = latest.some((s) => s.state === "failure" || s.state === "error") ? "failure" : latest.length && latest.every((s) => s.state === "success") ? "success" : "pending";
      return ok({ state: combined, statuses: latest.map((s) => statusView(repo, s)), sha, total_count: latest.length, repository: { id: repo.id, full_name: `${repo.owner}/${repo.name}` } });
    }
    const ruled = rulesetsAnswer(repo, method, rest, page);
    if (ruled) return ruled;
    if ((p = /^\/git\/ref\/heads\/(.+)$/.exec(rest)) && method === "GET") {
      const branch = decodeURIComponent(p[1]);
      const sha = await branchSha(repo.dir, branch);
      if (!sha) throw new GitHubError(404, "Not Found");
      return ok({ ref: `refs/heads/${branch}`, url: `${apiRepo(repo)}/git/refs/heads/${branch}`, object: { sha, type: "commit", url: `${apiRepo(repo)}/git/commits/${sha}` } });
    }
    if ((p = /^\/git\/refs\/heads\/(.+)$/.exec(rest)) && method === "DELETE") {
      // A branch is Contents, never Pull requests.
      if (!who.write) throw new GitHubError(403, who.permissions ? "Resource not accessible by integration" : "Resource not accessible by personal access token");
      await state.deleteBranch(repo, decodeURIComponent(p[1]));
      return { status: 204, value: null };
    }
    throw new GitHubError(404, "Not Found");
  }

  /** A list answer, `per_page` (30 unless asked, at most 100) to a page, with GitHub's Link header where more follow. */
  function paged<T>(at: string, query: URLSearchParams, all: T[]): { items: T[]; headers: Record<string, string> } {
    const per = Math.min(100, Math.max(1, Number(query.get("per_page")) || 30));
    const n = Math.max(1, Number(query.get("page")) || 1);
    const last = Math.max(1, Math.ceil(all.length / per));
    const link = (k: number, rel: string) => {
      const q = new URLSearchParams(query);
      q.set("page", String(k));
      q.set("per_page", String(per));
      return `<${origin}/api/v3${at}?${q}>; rel="${rel}"`;
    };
    const links = [...(n < last ? [link(n + 1, "next"), link(last, "last")] : []), ...(n > 1 ? [link(1, "first"), link(n - 1, "prev")] : [])];
    return { items: all.slice((n - 1) * per, n * per), headers: links.length ? { link: links.join(", ") } : {} };
  }

  // ---- the views, in GitHub's shapes ----

  const apiRepo = (r: Repo) => `${origin}/api/v3/repos/${r.owner}/${r.name}`;
  const htmlRepo = (r: Repo) => `${origin}/${r.owner}/${r.name}`;
  const personView = (p: Person) => ({ login: p.login, id: p.id, node_id: `U_${p.id}`, type: p.type, site_admin: false, html_url: `${origin}/${p.login}` });
  const repoRef = (r: Repo) => ({ id: r.id, name: r.name, full_name: `${r.owner}/${r.name}`, private: true, html_url: htmlRepo(r), url: apiRepo(r) });
  function repoView(r: Repo, who: Token) {
    return {
      ...repoRef(r),
      owner: personView(state.person(r.owner)),
      default_branch: "main",
      clone_url: `${htmlRepo(r)}.git`,
      allow_merge_commit: r.rules.methods.merge,
      allow_squash_merge: r.rules.methods.squash,
      allow_rebase_merge: r.rules.methods.rebase,
      allow_auto_merge: r.rules.autoMerge,
      delete_branch_on_merge: false,
      permissions: { admin: false, maintain: false, push: who.write, triage: who.write, pull: true },
    };
  }

  async function pullView(repo: Repo, pull: Pull, whole: boolean) {
    const read = whole ? await state.read(repo, pull) : { pull, baseSha: await branchSha(repo.dir, pull.base), mergeable: null, mergeable_state: "unknown", mergeCommitSha: pull.mergeCommitSha };
    const n = pull.number;
    const end = (ref: string, sha: string | null) => ({ label: `${repo.owner}:${ref}`, ref, sha, user: personView(state.person(repo.owner)), repo: repoRef(repo) });
    return {
      url: `${apiRepo(repo)}/pulls/${n}`,
      id: pull.id,
      node_id: `PR_${pull.id}`,
      html_url: `${htmlRepo(repo)}/pull/${n}`,
      number: n,
      state: pull.state,
      locked: false,
      title: pull.title,
      user: personView(pull.user),
      body: pull.body,
      created_at: pull.createdAt,
      updated_at: pull.updatedAt,
      closed_at: pull.closedAt,
      merged_at: pull.mergedAt,
      merge_commit_sha: read.mergeCommitSha,
      draft: false,
      head: end(pull.head, pull.headSha),
      base: end(pull.base, read.baseSha),
      auto_merge: pull.autoMerge ? { enabled_by: personView(pull.autoMerge.by), merge_method: pull.autoMerge.method, commit_title: pull.autoMerge.title ?? null, commit_message: pull.autoMerge.message ?? null } : null,
      ...(whole
        ? {
            merged: pull.merged,
            mergeable: read.mergeable,
            mergeable_state: read.mergeable_state,
            merged_by: pull.mergedBy && personView(pull.mergedBy),
            comments: pull.comments.length,
            review_comments: pull.reviewComments.length,
            commits: read.baseSha && pull.state === "open" ? (await pullCommits(repo.dir, read.baseSha, pull.headSha)).length : null,
          }
        : {}),
    };
  }

  const reviewView = (repo: Repo, pull: Pull, r: Review) => ({
    id: r.id,
    node_id: `PRR_${r.id}`,
    user: personView(r.user),
    body: r.body,
    state: r.state,
    html_url: `${htmlRepo(repo)}/pull/${pull.number}#pullrequestreview-${r.id}`,
    pull_request_url: `${apiRepo(repo)}/pulls/${pull.number}`,
    commit_id: r.commitId,
    submitted_at: r.submittedAt,
    author_association: r.user.login === repo.owner ? "OWNER" : "COLLABORATOR",
  });
  const reviewCommentView = (repo: Repo, pull: Pull, c: ReviewComment) => ({
    id: c.id,
    node_id: `PRRC_${c.id}`,
    pull_request_review_id: c.reviewId,
    ...(c.inReplyTo ? { in_reply_to_id: c.inReplyTo } : {}),
    user: personView(c.user),
    body: c.body,
    path: c.path,
    line: c.line,
    side: "RIGHT",
    commit_id: c.commitId,
    original_commit_id: c.commitId,
    created_at: c.createdAt,
    updated_at: c.createdAt,
    html_url: `${htmlRepo(repo)}/pull/${pull.number}#discussion_r${c.id}`,
    pull_request_url: `${apiRepo(repo)}/pulls/${pull.number}`,
  });
  const issueCommentView = (repo: Repo, n: number, c: IssueComment) => ({
    id: c.id,
    node_id: `IC_${c.id}`,
    user: personView(c.user),
    body: c.body,
    created_at: c.createdAt,
    updated_at: c.createdAt,
    html_url: `${htmlRepo(repo)}/pull/${n}#issuecomment-${c.id}`,
    issue_url: `${apiRepo(repo)}/issues/${n}`,
    author_association: "COLLABORATOR",
  });
  const checkRunView = (repo: Repo, r: CheckRun) => ({
    id: r.id,
    node_id: `CR_${r.id}`,
    head_sha: r.headSha,
    external_id: "",
    url: `${apiRepo(repo)}/check-runs/${r.id}`,
    html_url: `${htmlRepo(repo)}/runs/${r.id}`,
    details_url: `${htmlRepo(repo)}/runs/${r.id}`,
    status: r.status,
    conclusion: r.conclusion,
    started_at: r.startedAt,
    completed_at: r.completedAt,
    output: { title: r.title, summary: r.summary, text: null, annotations_count: 0 },
    name: r.name,
    app: { id: 1, slug: r.app, name: r.app, owner: personView(state.person(`${r.app}[bot]`)) },
    pull_requests: [...repo.pulls.values()]
      .filter((x) => x.state === "open" && x.headSha === r.headSha)
      .map((x) => ({ number: x.number, url: `${apiRepo(repo)}/pulls/${x.number}`, head: { ref: x.head, sha: x.headSha }, base: { ref: x.base } })),
  });
  const statusView = (repo: Repo, s: CommitStatus) => ({
    id: s.id,
    node_id: `SC_${s.id}`,
    url: `${apiRepo(repo)}/statuses/${s.sha}`,
    state: s.state,
    description: s.description,
    target_url: null,
    context: s.context,
    created_at: s.createdAt,
    updated_at: s.createdAt,
    creator: personView(s.creator),
  });

  // ---- GraphQL ----

  async function graphql(req: IncomingMessage, res: ServerResponse) {
    const raw = (await bodyOf(req)).toString();
    const token = tokenOf(req);
    if (token === undefined) return json(res, 401, { message: "This endpoint requires you to be authenticated.", documentation_url: `${DOCS}/../graphql` });
    const who = state.tokens.get(token);
    if (!who) return json(res, 401, { message: "Bad credentials", documentation_url: DOCS });
    let op: { operationName?: unknown; variables?: Record<string, unknown> } = {};
    try {
      op = JSON.parse(raw || "{}");
    } catch {
      return json(res, 400, { message: "Problems parsing JSON", documentation_url: DOCS });
    }
    const name = typeof op.operationName === "string" ? op.operationName : "";
    const answerOp = OPERATIONS[name];
    if (!answerOp) return json(res, 200, { data: null, errors: [{ type: "NOT_SUPPORTED", message: `The GitHub stand-in answers no GraphQL operation named ${name || "(none)"}.` }] });
    const field = FIELDS[name];
    try {
      json(res, 200, { data: await state.serial(() => answerOp(op.variables ?? {}, who)) });
    } catch (e) {
      if (!(e instanceof GitHubError)) throw e;
      json(res, 200, { data: field ? { [field]: null } : null, errors: [{ type: e.status === 404 ? "NOT_FOUND" : e.status === 403 ? "FORBIDDEN" : "UNPROCESSABLE", path: field ? [field] : undefined, locations: [{ line: 2, column: 3 }], message: e.message }] });
    }
  }

  /** The pull request a GraphQL node id names (`PR_<id>`, as the REST view gives it), with its repo. */
  function pullByNode(id: unknown): { repo: Repo; pull: Pull } {
    for (const repo of state.repos.values()) for (const pull of repo.pulls.values()) if (`PR_${pull.id}` === id) return { repo, pull };
    throw new GitHubError(404, `Could not resolve to a node with the global id of '${String(id)}'`);
  }

  const queueEntryView = (repo: Repo, e: QueueEntry) => ({ state: "AWAITING_CHECKS", position: state.position(repo, e.pull), enqueuedAt: e.at, headCommit: { oid: e.group } });
  const METHODS: Record<string, "merge" | "squash" | "rebase"> = { MERGE: "merge", SQUASH: "squash", REBASE: "rebase" };

  /** The mutation each operation's data is under, so an error nulls it as GitHub's does. */
  const FIELDS: Record<string, string> = { AfkEnqueue: "enqueuePullRequest", AfkEnableAutoMerge: "enablePullRequestAutoMerge" };

  /**
   * The GraphQL operations afk sends (`pull-requests/github.ts`), answered by
   * name rather than parsed, with the fields those queries ask for in
   * GitHub's shapes. Each query's own text is checked against GitHub's
   * schema by its Do, not here.
   */
  const OPERATIONS: Record<string, (v: Record<string, unknown>, who: Token) => Promise<unknown>> = {
    AfkMainRules: async (v) => {
      const repo = state.repo(`${v.owner}/${v.name}`);
      const queue = repo.rules.mergeQueue && v.branch === "main";
      return {
        repository: {
          autoMergeAllowed: repo.rules.autoMerge,
          mergeCommitAllowed: repo.rules.methods.merge,
          squashMergeAllowed: repo.rules.methods.squash,
          rebaseMergeAllowed: repo.rules.methods.rebase,
          mergeQueue: queue ? { url: `${htmlRepo(repo)}/queue/main`, configuration: { mergeMethod: repo.rules.queueMethod.toUpperCase() } } : null,
          // Classic protection alone: GitHub's refUpdateRule shows no ruleset's rule (AFK-12366).
          ref: v.ref === "refs/heads/main" ? { refUpdateRule: { requiredStatusCheckContexts: repo.rules.requiredChecks, requiredApprovingReviewCount: repo.rules.requiredApprovals } } : null,
        },
      };
    },
    AfkPullQueue: async (v) => {
      const repo = state.repo(`${v.owner}/${v.name}`);
      const pull = await state.synced(repo, Number(v.number));
      const entry = repo.queue.find((e) => e.pull === pull.number);
      const last = pull.removals?.at(-1);
      return {
        repository: {
          pullRequest: {
            mergeQueueEntry: entry ? queueEntryView(repo, entry) : null,
            autoMergeRequest: pull.autoMerge ? { mergeMethod: pull.autoMerge.method.toUpperCase() } : null,
            timelineItems: { nodes: last ? [{ __typename: "RemovedFromMergeQueueEvent", createdAt: last.at, reason: last.reason }] : [] },
          },
        },
      };
    },
    AfkEnqueue: async (v, who) => {
      if (!who.write) throw new GitHubError(403, "Resource not accessible by personal access token");
      const { repo, pull } = pullByNode(v.id);
      const entry = await state.enqueue(repo, pull.number, state.person(who.login), typeof v.head === "string" ? v.head : undefined);
      const still = repo.queue.includes(entry);
      return { enqueuePullRequest: { mergeQueueEntry: still ? queueEntryView(repo, entry) : { state: "MERGEABLE", position: null, enqueuedAt: entry.at, headCommit: { oid: entry.group } } } };
    },
    AfkEnableAutoMerge: async (v, who) => {
      if (!who.write) throw new GitHubError(403, "Resource not accessible by personal access token");
      const { repo, pull } = pullByNode(v.id);
      const method = METHODS[String(v.method)];
      if (!method) throw new GitHubError(422, `Variable $method of type PullRequestMergeMethod! was provided invalid value`);
      const commit = { ...(typeof v.headline === "string" ? { title: v.headline } : {}), ...(typeof v.body === "string" ? { message: v.body } : {}) };
      const after = await state.enableAutoMerge(repo, pull.number, state.person(who.login), method, typeof v.head === "string" ? v.head : undefined, commit);
      return { enablePullRequestAutoMerge: { pullRequest: { number: after.number, autoMergeRequest: after.autoMerge ? { mergeMethod: after.autoMerge.method.toUpperCase() } : null } } };
    },
  };

  // ---- git over HTTP ----

  async function gitHttp(req: IncomingMessage, res: ServerResponse, url: URL) {
    const m = /^\/([^/]+)\/([^/]+?)(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/.exec(url.pathname);
    const repo = m ? state.repos.get(`${m[1]}/${m[2]}`.toLowerCase()) : undefined;
    const say = (status: number, words: string, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": "text/plain", ...headers });
      res.end(`${words}\n`);
    };
    if (!m) return say(404, "Not Found");
    const token = tokenOf(req);
    const who = token ? state.tokens.get(token) : undefined;
    if (!who) return say(401, token ? "Invalid username or token. Password authentication is not supported for Git operations." : "Authentication required", { "www-authenticate": 'Basic realm="GitHub"' });
    if (!repo || (state.tokenRepos(who) && !state.tokenRepos(who)!.includes(repo.name.toLowerCase()))) return say(404, "Repository not found.");
    const pushing = url.searchParams.get("service") === "git-receive-pack" || m[3] === "git-receive-pack";
    if (pushing && !who.write) return say(403, `Permission to ${repo.owner}/${repo.name}.git denied to ${who.login}.`);
    // GitHub's own fault on a push (AFK-10615) or a fetch (AFK-10701), where one is armed: at the pack's send, past the refs' read.
    const on = m[3] === "git-receive-pack" ? "push" : m[3] === "git-upload-pack" ? "fetch" : null;
    const fault = on ? state.faultFor(on, `${repo.owner}/${repo.name}`, req.method ?? "POST", "") : null;
    if (fault?.drop) return void req.socket.destroy();
    if (fault) return say(fault.status, "Internal Server Error");
    // A push is read before the answer goes back, so the next read sees it, as GitHub's does.
    const before = m[3] === "git-receive-pack" ? () => state.serial(() => state.sync(repo)) : undefined;
    await gitBackend(req, res, { root, path: `/${repo.owner}/${repo.name}.git/${m[3]}`, query: url.search.slice(1), user: who.login, before });
  }

  // ---- the script's acts ----

  const ACTS: Record<string, (a: never) => unknown> = {
    repo: async (a: Parameters<StandIn["addRepo"]>[0]) => {
      const r = await state.addRepo(a);
      return { repo: `${r.owner}/${r.name}`, git: gitUrl(`${r.owner}/${r.name}`), rules: r.rules };
    },
    token: (a: Parameters<StandIn["addToken"]>[0]) => ({ token: state.addToken(a) }),
    // afk's GitHub App and an installation of it (AFK-10418), whose permissions an owner changes by the same act.
    app: async (a: Parameters<StandIn["addApp"]>[0]) => state.addApp(a),
    installation: async (a: Parameters<StandIn["addInstallation"]>[0]) => state.addInstallation(a),
    rules: (a: Parameters<StandIn["setRules"]>[0]) => state.setRules(a),
    check: (a: Parameters<StandIn["check"]>[0]) => state.check(a),
    status: (a: Parameters<StandIn["status"]>[0]) => state.status(a),
    approve: (a: { repo: string; pull: number; as: string; body?: string }) => state.review({ ...a, state: "APPROVED" }),
    "request-changes": (a: { repo: string; pull: number; as: string; body: string }) => state.review({ ...a, state: "CHANGES_REQUESTED" }),
    review: (a: Parameters<StandIn["review"]>[0]) => state.review(a),
    comment: (a: Parameters<StandIn["comment"]>[0]) => state.comment(a),
    "line-comment": (a: Parameters<StandIn["lineComment"]>[0]) => state.lineComment(a),
    push: async (a: Parameters<StandIn["push"]>[0]) => ({ sha: await state.push(a) }),
    merge: (a: Parameters<StandIn["mergeAs"]>[0]) => state.mergeAs(a),
    "update-branch": async (a: Parameters<StandIn["updateBranch"]>[0]) => ({ sha: await state.updateBranch(a) }),
    close: async (a: Parameters<StandIn["close"]>[0]) => ({ number: (await state.close(a)).number, state: "closed" }),
    race: (a: Parameters<StandIn["race"]>[0]) => state.race(a),
    // A person adds a pull request to main's merge queue, or turns on its auto-merge, and the queue removes one (AFK-10417).
    enqueue: (a: { repo: string; pull: number; as: string }) => state.serial(() => state.enqueue(state.repo(a.repo), a.pull, state.person(a.as))),
    "auto-merge": async (a: { repo: string; pull: number; as: string; method?: "merge" | "squash" | "rebase" }) =>
      state.serial(async () => ({ number: (await state.enableAutoMerge(state.repo(a.repo), a.pull, state.person(a.as), a.method ?? "merge")).number, autoMerge: true })),
    "queue-remove": (a: Parameters<StandIn["queueRemove"]>[0]) => state.queueRemove(a),
    queue: async (a: { repo: string }) => state.repo(a.repo).queue.map((e) => ({ pull: e.pull, group: e.group, branch: e.branch })),
    computing: async (a: Parameters<StandIn["computing"]>[0]) => ({ reads: await state.computing(a) }),
    fault: (a: Parameters<StandIn["fault"]>[0]) => state.fault(a),
    "refuse-pushes": async (a: Parameters<StandIn["refusePushes"]>[0]) => (await state.refusePushes(a), { refusing: a.words !== null }),
    checks: async (a: { repo: string; sha: string }) => Object.fromEntries(checksAt(state.repo(a.repo), a.sha)),
  };

  async function acts(req: IncomingMessage, res: ServerResponse, url: URL) {
    const body = await jsonBody(req).catch(() => null);
    if (req.headers.authorization !== `Bearer ${control}`) return json(res, 401, { message: "the stand-in's acts take its control token" });
    const act = ACTS[url.pathname.slice("/_stand-in/".length)];
    if (!act || req.method !== "POST") return json(res, 404, { message: `no act ${url.pathname.slice("/_stand-in/".length)}: ${Object.keys(ACTS).join(", ")}` });
    if (!body) return json(res, 400, { message: "Problems parsing JSON" });
    try {
      json(res, 200, await act(body as never));
    } catch (e) {
      if (e instanceof GitHubError) return json(res, e.status, { message: e.message, ...(e.errors ? { errors: e.errors } : {}) });
      throw e;
    }
  }

  const gitUrl = (repo: string) => `${origin}/${repo}.git`;

  await new Promise<void>((r) => server.listen(opts.port ?? 0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin,
    api: `${origin}/api/v3`,
    graphql: `${origin}/api/graphql`,
    gitUrl,
    control,
    state,
    seen,
    remaining: (token) => HOURLY - (used.get(token) ?? 0),
    close: async () => {
      await new Promise<void>((r) => server.close(() => r()));
      if (owned) await rm(root, { recursive: true, force: true });
    },
  };
}

/** GitHub's refusal of a rulesets read, where the repo is set to meet one: a private repo on GitHub Free, or an Enterprise Server too old for them. */
function rulesetsServed(repo: Repo): void {
  if (repo.rules.rulesetsRefused === 403) throw new GitHubError(403, "Upgrade to GitHub Pro or make this repository public to enable this feature.");
  if (repo.rules.rulesetsRefused === 404) throw new GitHubError(404, "Not Found");
}

const rulesetOf = (repo: Repo, r: Ruleset) => ({ ruleset_source_type: "Repository", ruleset_source: `${repo.owner}/${repo.name}`, ruleset_id: r.id });

/** A ruleset's rules on a branch, in the shape GitHub's `rules/branches` answer gives each. */
function rulesetRules(repo: Repo, r: Ruleset): { type: string; parameters?: Record<string, unknown> }[] {
  const of = rulesetOf(repo, r);
  return [
    ...(r.pullRequest
      ? [
          {
            type: "pull_request",
            parameters: {
              required_approving_review_count: r.pullRequest.approvals,
              dismiss_stale_reviews_on_push: r.pullRequest.dismissStale,
              required_reviewers: [],
              require_code_owner_review: false,
              dismissal_restriction: { enabled: false, allowed_actors: [] },
              require_last_push_approval: false,
              required_review_thread_resolution: false,
              allowed_merge_methods: r.pullRequest.methods,
            },
            ...of,
          },
        ]
      : []),
    ...(r.checks ? [{ type: "required_status_checks", parameters: { strict_required_status_checks_policy: r.checks.strict, do_not_enforce_on_create: false, required_status_checks: r.checks.contexts.map((context) => ({ context })) }, ...of }] : []),
  ];
}

/**
 * The rules rulesets apply to a branch, and one ruleset (AFK-12366), apart
 * from classic protection, as GitHub serves them to any reader of the repo;
 * null for any other route.
 */
function rulesetsAnswer<A>(repo: Repo, method: string, rest: string, page: (all: unknown[]) => A): A | { status: number; value: unknown } | null {
  if (method !== "GET") return null;
  const branch = /^\/rules\/branches\/(.+)$/.exec(rest);
  const one = /^\/rulesets\/(\d+)$/.exec(rest);
  if (!branch && !one) return null;
  rulesetsServed(repo);
  if (branch) return page(decodeURIComponent(branch[1]) === "main" ? repo.rules.rulesets.flatMap((r) => rulesetRules(repo, r)) : []);
  const r = repo.rules.rulesets.find((x) => x.id === Number(one![1]));
  if (!r) throw new GitHubError(404, "Not Found");
  const { ruleset_source_type: source_type, ruleset_source: source } = rulesetOf(repo, r);
  const rules = rulesetRules(repo, r).map(({ type, parameters }) => ({ type, ...(parameters ? { parameters } : {}) }));
  return { status: 200, value: { id: r.id, name: r.name, target: "branch", source_type, source, enforcement: "active", conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } }, rules } };
}
