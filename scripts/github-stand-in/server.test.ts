import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { githubStandIn, type GitHubStandIn } from "./server";

/**
 * The GitHub stand-in (AFK-10410) through its real edges, git and HTTP: a
 * client opens a pull request over REST, a check reports, a person approves
 * and the client merges by rebase; tokens are refused as GitHub refuses
 * them; an unchanged read is answered 304; the rules decide
 * `mergeable_state` and refuse a merge in GitHub's words; the script's acts
 * reach it over its control route; and the race lands a push to main between
 * the client's read of main and its merge.
 */

let gh: GitHubStandIn;
let afk: string; // the client's token, as a connection holds it
let readOnly: string;
const work = mkdtempSync(path.join(tmpdir(), "gh-stand-in-client-"));

beforeAll(async () => {
  gh = await githubStandIn();
  afk = gh.state.addToken({ login: "afk-bot" });
  readOnly = gh.state.addToken({ login: "reader", write: false });
});
afterAll(async () => {
  await gh.close();
  rmSync(work, { recursive: true, force: true });
});

/** REST as a client calls it, with `token` (none where null). */
async function api(method: string, route: string, token: string | null = afk, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${gh.api}${route}`, {
    method,
    headers: { accept: "application/vnd.github+json", ...(token ? { authorization: `token ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
}

/** An act of the script, over the control route. */
async function act(name: string, args: object) {
  const res = await fetch(`${gh.origin}/_stand-in/${name}`, { method: "POST", headers: { authorization: `Bearer ${gh.control}`, "content-type": "application/json" }, body: JSON.stringify(args) });
  const body = await res.json();
  if (!res.ok) throw new Error(`${name}: ${res.status} ${body.message}`);
  return body;
}

/** git as the client runs it, the token in a header as afk's connections send it: never sync, since the stand-in answers in this process. */
async function git(args: string[], cwd = work, token = afk): Promise<string> {
  const auth = `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
  const { stdout } = await promisify(execFile)("git", ["-c", `http.extraHeader=${auth}`, "-c", "user.name=afk", "-c", "user.email=afk@fixture.example", ...args], { cwd, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  return stdout.trim();
}

let repos = 0;
/** A new repo under `rules`, cloned by the client, with a branch of `n` commits pushed. */
async function repoWithBranch(rules: object = {}, branch = "s/AFK-1/change", n = 2) {
  const name = `acme/app${++repos}`;
  await act("repo", { repo: name, rules });
  const dir = path.join(work, name.replace("/", "-"));
  await git(["clone", "-q", gh.gitUrl(name), dir]);
  await git(["checkout", "-q", "-b", branch], dir);
  for (let i = 1; i <= n; i++) {
    execFileSync("sh", ["-c", `echo change ${i} > file${i}.txt`], { cwd: dir });
    await git(["add", "."], dir);
    await git(["commit", "-q", "-m", `Change ${i} (AFK-1)\n\nAfk-Todo: AFK-1`], dir);
  }
  await git(["push", "-q", "origin", `HEAD:refs/heads/${branch}`], dir);
  return { name, dir, branch, head: await git(["rev-parse", "HEAD"], dir) };
}

const open = (name: string, branch: string) => api("POST", `/repos/${name}/pulls`, afk, { title: "A change (AFK-1)", head: branch, base: "main", body: "Opened by afk" });
const bare = (name: string) => path.join(gh.state.root, `${name}.git`);
const inBare = (name: string, args: string[]) => execFileSync("git", args, { cwd: bare(name), encoding: "utf8" }).trim();

describe("a pull request from open to a rebase merge", () => {
  it("opens, takes a check and an approval, merges by rebase at the head it was read at, and deletes its branch", async () => {
    const r = await repoWithBranch({ requiredApprovals: 1, requiredChecks: ["ci"] });
    const opened = await open(r.name, r.branch);
    expect(opened.status).toBe(201);
    const n = opened.body.number;
    expect(opened.body).toMatchObject({ number: 1, state: "open", head: { ref: r.branch, sha: r.head }, base: { ref: "main" }, mergeable_state: "blocked", merged: false, html_url: `${gh.origin}/${r.name}/pull/1` });

    await act("check", { repo: r.name, pull: n, name: "ci", conclusion: "success", summary: "All green" });
    await act("status", { repo: r.name, pull: n, context: "codescene", state: "success", description: "Code health 9.8" });
    expect((await api("GET", `/repos/${r.name}/pulls/${n}`)).body.mergeable_state).toBe("blocked");
    await act("approve", { repo: r.name, pull: n, as: "jo" });
    await act("comment", { repo: r.name, pull: n, as: "jo", body: "Looks right" });
    await act("line-comment", { repo: r.name, pull: n, as: "codescene[bot]", path: "file1.txt", line: 1, body: "Complex method" });

    const read = await api("GET", `/repos/${r.name}/pulls/${n}`);
    expect(read.body).toMatchObject({ state: "open", mergeable: true, mergeable_state: "clean", head: { sha: r.head }, comments: 1, review_comments: 1, commits: 2 });
    expect(read.body.merge_commit_sha).toMatch(/^[0-9a-f]{40}$/);
    const runs = await api("GET", `/repos/${r.name}/commits/${r.head}/check-runs`);
    expect(runs.body).toMatchObject({ total_count: 1, check_runs: [{ name: "ci", status: "completed", conclusion: "success", head_sha: r.head, output: { summary: "All green" }, pull_requests: [{ number: n }] }] });
    expect((await api("GET", `/repos/${r.name}/commits/${r.head}/status`)).body).toMatchObject({ state: "success", statuses: [{ context: "codescene", state: "success" }] });
    expect((await api("GET", `/repos/${r.name}/commits/${r.head}/statuses`)).body).toHaveLength(1);
    expect((await api("GET", `/repos/${r.name}/pulls/${n}/reviews`)).body.map((x: { user: { login: string }; state: string; commit_id: string }) => [x.user.login, x.state, x.commit_id])).toEqual([
      ["jo", "APPROVED", r.head],
      ["codescene[bot]", "COMMENTED", r.head],
    ]);
    expect((await api("GET", `/repos/${r.name}/pulls/${n}/comments`)).body).toMatchObject([{ path: "file1.txt", line: 1, body: "Complex method", user: { login: "codescene[bot]", type: "Bot" } }]);
    expect((await api("GET", `/repos/${r.name}/issues/${n}/comments`)).body).toMatchObject([{ body: "Looks right", user: { login: "jo" } }]);

    const mainBefore = (await api("GET", `/repos/${r.name}/git/ref/heads/main`)).body.object.sha;
    const merged = await api("PUT", `/repos/${r.name}/pulls/${n}/merge`, afk, { merge_method: "rebase", sha: r.head });
    expect(merged).toMatchObject({ status: 200, body: { merged: true, message: "Pull Request successfully merged" } });
    // What a rebase puts on main: each commit anew, its author and message kept, GitHub as committer, on the main that was read.
    expect(inBare(r.name, ["rev-parse", "main"])).toBe(merged.body.sha);
    expect(inBare(r.name, ["log", "--format=%an|%cn|%s", `${mainBefore}..main`]).split("\n")).toEqual(["afk|GitHub|Change 2 (AFK-1)", "afk|GitHub|Change 1 (AFK-1)"]);
    expect(inBare(r.name, ["log", "-1", "--format=%B", "main"])).toBe("Change 2 (AFK-1)\n\nAfk-Todo: AFK-1");
    expect(inBare(r.name, ["rev-parse", `${merged.body.sha}~2`])).toBe(mainBefore);
    expect(inBare(r.name, ["rev-parse", `${merged.body.sha}^{tree}`])).toBe(inBare(r.name, ["rev-parse", `${r.head}^{tree}`]));
    expect((await api("GET", `/repos/${r.name}/pulls/${n}`)).body).toMatchObject({ state: "closed", merged: true, merge_commit_sha: merged.body.sha, merged_by: { login: "afk-bot" } });

    expect((await api("DELETE", `/repos/${r.name}/git/refs/heads/${r.branch}`)).status).toBe(204);
    expect((await api("GET", `/repos/${r.name}/git/ref/heads/${r.branch}`)).status).toBe(404);
    expect((await api("DELETE", `/repos/${r.name}/git/refs/heads/${r.branch}`)).body.message).toBe("Reference does not exist");
  });

  it("replies in a comment's thread, refusing a reply to a reply and a comment on another pull request, as GitHub does (AFK-10414)", async () => {
    const r = await repoWithBranch({});
    const n = (await open(r.name, r.branch)).body.number;
    const root = await act("line-comment", { repo: r.name, pull: n, as: "codescene[bot]", path: "file1.txt", line: 1, body: "Complex method" });
    const reply = await api("POST", `/repos/${r.name}/pulls/${n}/comments/${root.id}/replies`, afk, { body: "Inherent" });
    expect(reply).toMatchObject({ status: 201, body: { in_reply_to_id: root.id, path: "file1.txt", line: 1, body: "Inherent", user: { login: "afk-bot" } } });
    expect(reply.body.html_url).toBe(`${gh.origin}/${r.name}/pull/${n}#discussion_r${reply.body.id}`);
    expect((await api("POST", `/repos/${r.name}/pulls/${n}/comments/${reply.body.id}/replies`, afk, { body: "Again" })).status).toBe(422);
    expect((await api("POST", `/repos/${r.name}/pulls/${n}/comments/999999/replies`, afk, { body: "Lost" })).status).toBe(404);
    expect((await api("GET", `/repos/${r.name}/pulls/${n}/comments`)).body.map((c: { body: string }) => c.body)).toEqual(["Complex method", "Inherent"]);
  });

  it("refuses a second pull request for the same head, and a head with nothing to merge, as GitHub's validation does", async () => {
    const r = await repoWithBranch();
    expect((await open(r.name, r.branch)).status).toBe(201);
    const again = await open(r.name, r.branch);
    expect(again.status).toBe(422);
    expect(again.body.errors[0].message).toBe(`A pull request already exists for acme:${r.branch}.`);
    expect((await open(r.name, "main")).body.errors[0].message).toBe("No commits between main and main");
    expect((await open(r.name, "nowhere")).body.errors).toEqual([{ resource: "PullRequest", code: "invalid", field: "head" }]);
  });
});

describe("tokens", () => {
  it("refuses a wrong token 401, reads Not Found without one, and refuses a write with a read-only one, as GitHub does", async () => {
    const r = await repoWithBranch();
    expect(await api("GET", `/repos/${r.name}`, "ghp_wrong")).toMatchObject({ status: 401, body: { message: "Bad credentials" } });
    expect(await api("GET", `/repos/${r.name}`, null)).toMatchObject({ status: 404, body: { message: "Not Found" } });
    expect(await api("GET", "/user", null)).toMatchObject({ status: 401, body: { message: "Requires authentication" } });
    expect((await api("GET", "/user")).body).toMatchObject({ login: "afk-bot", type: "User" });
    expect((await api("GET", `/repos/${r.name}`, readOnly)).body).toMatchObject({ full_name: r.name, permissions: { push: false, pull: true } });
    expect(await api("POST", `/repos/${r.name}/pulls`, readOnly, { title: "t", head: r.branch, base: "main" })).toMatchObject({ status: 403, body: { message: "Resource not accessible by personal access token" } });
  });

  it("takes git only with a token, and a push only with one that writes", async () => {
    const r = await repoWithBranch();
    await expect(git(["ls-remote", gh.gitUrl(r.name)], work, "ghp_wrong")).rejects.toThrow(/401|Authentication failed|could not read Username/);
    expect(await git(["ls-remote", gh.gitUrl(r.name), "main"], work, readOnly)).toMatch(/refs\/heads\/main$/);
    // Without .git, as GitHub serves a repo's URL too.
    expect(await git(["ls-remote", gh.gitUrl(r.name).replace(/\.git$/, ""), "main"], work, readOnly)).toMatch(/refs\/heads\/main$/);
    await expect(git(["push", "-q", "origin", "HEAD:refs/heads/other"], r.dir, readOnly)).rejects.toThrow(/403/);
  });

  it("checks the token at /api/graphql and answers an operation it doesn't know in GitHub's error shape", async () => {
    const post = (token: string | null) =>
      fetch(gh.graphql, { method: "POST", headers: { ...(token ? { authorization: `bearer ${token}` } : {}), "content-type": "application/json" }, body: JSON.stringify({ query: "{ viewer { login } }" }) });
    expect((await post(null)).status).toBe(401);
    expect(await (await post("ghp_wrong")).json()).toMatchObject({ message: "Bad credentials" });
    const answered = await post(afk);
    expect(answered.status).toBe(200);
    expect(await answered.json()).toMatchObject({ data: null, errors: [{ type: "NOT_SUPPORTED" }] });
  });
});

/** A GraphQL operation as afk sends it, by name, with `token`. */
async function graphql(operationName: string, variables: object, token = afk) {
  const res = await fetch(gh.graphql, { method: "POST", headers: { authorization: `bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ query: "(afk's text)", operationName, variables }) });
  expect(res.status).toBe(200);
  return res.json();
}

describe("GraphQL's auto-merge and merge queue (AFK-10417)", () => {
  it("reads main's rules, as a token that isn't an admin's may", async () => {
    const r = await repoWithBranch({ requiredChecks: ["ci"], mergeQueue: true, queueMethod: "rebase", autoMerge: true });
    const [owner, name] = r.name.split("/");
    expect(await graphql("AfkMainRules", { owner, name, branch: "main", ref: "refs/heads/main" })).toEqual({
      data: { repository: { autoMergeAllowed: true, mergeCommitAllowed: true, squashMergeAllowed: true, rebaseMergeAllowed: true, mergeQueue: { url: expect.any(String), configuration: { mergeMethod: "REBASE" } }, ref: { refUpdateRule: { requiredStatusCheckContexts: ["ci"], requiredApprovingReviewCount: 0 } } } },
    });
  });

  it("serves main's rulesets apart from classic protection, in the shape GitHub gives (AFK-12366)", async () => {
    const rulesets = [{ id: 41, name: "main", pullRequest: { approvals: 1, dismissStale: false, methods: ["merge", "squash", "rebase"] }, checks: { contexts: ["check"], strict: false } }];
    const r = await repoWithBranch({ requiredChecks: ["ci"], rulesets });
    const [owner, name] = r.name.split("/");
    // refUpdateRule shows classic protection alone, as GitHub's does.
    expect((await graphql("AfkMainRules", { owner, name, branch: "main", ref: "refs/heads/main" })).data.repository.ref).toEqual({ refUpdateRule: { requiredStatusCheckContexts: ["ci"], requiredApprovingReviewCount: 0 } });
    const source = { ruleset_source_type: "Repository", ruleset_source: r.name, ruleset_id: 41 };
    const read = await api("GET", `/repos/${r.name}/rules/branches/main`);
    expect(read.status).toBe(200);
    expect(read.body).toEqual([
      {
        type: "pull_request",
        parameters: {
          required_approving_review_count: 1,
          dismiss_stale_reviews_on_push: false,
          required_reviewers: [],
          require_code_owner_review: false,
          dismissal_restriction: { enabled: false, allowed_actors: [] },
          require_last_push_approval: false,
          required_review_thread_resolution: false,
          allowed_merge_methods: ["merge", "squash", "rebase"],
        },
        ...source,
      },
      { type: "required_status_checks", parameters: { strict_required_status_checks_policy: false, do_not_enforce_on_create: false, required_status_checks: [{ context: "check" }] }, ...source },
    ]);
    const other = await api("GET", `/repos/${r.name}/rules/branches/${encodeURIComponent(r.branch)}`);
    expect(other.body).toEqual([]);
    const one = await api("GET", `/repos/${r.name}/rulesets/41`);
    expect(one.body).toMatchObject({ id: 41, name: "main", source_type: "Repository", source: r.name, enforcement: "active" });
    // An unchanged read is answered 304.
    const again = await api("GET", `/repos/${r.name}/rules/branches/main`, afk, undefined, { "if-none-match": read.headers.get("etag")! });
    expect(again.status).toBe(304);
    // A pull request into main meets the ruleset's approval and check, which classic protection doesn't ask.
    const pull = (await open(r.name, r.branch)).body;
    await act("check", { repo: r.name, pull: pull.number, name: "ci", conclusion: "success" });
    expect((await api("GET", `/repos/${r.name}/pulls/${pull.number}`)).body.mergeable_state).toBe("blocked");
    // GitHub's refusals where it keeps no rulesets for the repo.
    await act("rules", { repo: r.name, rulesetsRefused: 403 });
    expect(await api("GET", `/repos/${r.name}/rules/branches/main`)).toMatchObject({ status: 403, body: { message: "Upgrade to GitHub Pro or make this repository public to enable this feature." } });
    await act("rules", { repo: r.name, rulesetsRefused: 404 });
    expect((await api("GET", `/repos/${r.name}/rules/branches/main`)).status).toBe(404);
  });

  it("turns on auto-merge, refuses it where the repo doesn't allow it or the pull request can merge now, and merges once the rules allow", async () => {
    const r = await repoWithBranch({ requiredChecks: ["ci"] });
    const pull = (await open(r.name, r.branch)).body;
    const enable = (token = afk) => graphql("AfkEnableAutoMerge", { id: pull.node_id, method: "REBASE", head: r.head }, token);
    expect(await enable()).toMatchObject({ data: { enablePullRequestAutoMerge: null }, errors: [{ type: "UNPROCESSABLE", message: "Auto merge is not allowed for this repository" }] });
    await act("rules", { repo: r.name, autoMerge: true });
    expect(await enable(readOnly)).toMatchObject({ errors: [{ type: "FORBIDDEN" }] });
    expect(await enable()).toEqual({ data: { enablePullRequestAutoMerge: { pullRequest: { number: pull.number, autoMergeRequest: { mergeMethod: "REBASE" } } } } });
    expect((await api("GET", `/repos/${r.name}/pulls/${pull.number}`)).body.auto_merge).toMatchObject({ merge_method: "rebase", enabled_by: { login: "afk-bot" } });
    await act("check", { repo: r.name, pull: pull.number, name: "ci", conclusion: "success" });
    const merged = (await api("GET", `/repos/${r.name}/pulls/${pull.number}`)).body;
    expect(merged).toMatchObject({ merged: true, merged_by: { login: "afk-bot" } });
    expect(inBare(r.name, ["log", "-1", "--format=%s", "main"])).toBe("Change 2 (AFK-1)");

    const clean = await repoWithBranch({ autoMerge: true });
    const now = (await open(clean.name, clean.branch)).body;
    expect(await graphql("AfkEnableAutoMerge", { id: now.node_id, method: "REBASE" })).toMatchObject({ errors: [{ message: "Pull request is in clean status" }] });
  });

  it("queues a pull request, merges the front once its required checks pass on the queue's branch, and removes one whose check fails there, with its reason", async () => {
    const r = await repoWithBranch({ requiredChecks: ["ci"], mergeQueue: true, queueMethod: "rebase" });
    const pull = (await open(r.name, r.branch)).body;
    const [owner, name] = r.name.split("/");
    const enqueue = () => graphql("AfkEnqueue", { id: pull.node_id, head: r.head });
    // Its required check hasn't passed on the pull request: GitHub won't queue it, and a merge through REST is refused for the queue.
    expect(await enqueue()).toMatchObject({ data: { enqueuePullRequest: null }, errors: [{ message: 'Required status check "ci" is expected.' }] });
    await act("check", { repo: r.name, pull: pull.number, name: "ci", conclusion: "success" });
    expect((await api("PUT", `/repos/${r.name}/pulls/${pull.number}/merge`, afk, { merge_method: "rebase" })).body.message).toBe("Changes must be made through the merge queue");
    const queued = (await enqueue()).data.enqueuePullRequest.mergeQueueEntry;
    expect(queued).toMatchObject({ state: "AWAITING_CHECKS", position: 1, headCommit: { oid: expect.stringMatching(/^[0-9a-f]{40}$/) } });
    expect(inBare(r.name, ["rev-parse", `gh-readonly-queue/main/pr-${pull.number}-${r.head}`])).toBe(queued.headCommit.oid);
    const read = () => graphql("AfkPullQueue", { owner, name, number: pull.number });
    expect((await read()).data.repository.pullRequest).toMatchObject({ mergeQueueEntry: { position: 1 }, timelineItems: { nodes: [] } });
    await act("check", { repo: r.name, queue: pull.number, name: "ci", conclusion: "failure" });
    expect((await read()).data.repository.pullRequest).toMatchObject({ mergeQueueEntry: null, timelineItems: { nodes: [{ __typename: "RemovedFromMergeQueueEvent", reason: "failed status checks" }] } });
    expect(inBare(r.name, ["for-each-ref", "refs/heads/gh-readonly-queue"])).toBe("");

    // Queued again, its check passes on the queue's branch and the queue merges it.
    const again = (await enqueue()).data.enqueuePullRequest.mergeQueueEntry;
    await act("check", { repo: r.name, queue: pull.number, name: "ci", conclusion: "success" });
    expect((await api("GET", `/repos/${r.name}/pulls/${pull.number}`)).body).toMatchObject({ merged: true, merge_commit_sha: again.headCommit.oid, merged_by: { login: "github-merge-queue[bot]" } });
    expect(inBare(r.name, ["rev-parse", "main"])).toBe(again.headCommit.oid);
  });
});

describe("conditional requests", () => {
  it("answer an unchanged pull request 304, which costs nothing against the hour's 5,000, and a changed one 200", async () => {
    const r = await repoWithBranch();
    const n = (await open(r.name, r.branch)).body.number;
    const first = await api("GET", `/repos/${r.name}/pulls/${n}`);
    const etag = first.headers.get("etag")!;
    expect(etag).toMatch(/^W\/"[0-9a-f]+"$/);
    const left = Number(first.headers.get("x-ratelimit-remaining"));
    const unchanged = await fetch(`${gh.api}/repos/${r.name}/pulls/${n}`, { headers: { authorization: `token ${afk}`, "if-none-match": etag } });
    expect(unchanged.status).toBe(304);
    expect(await unchanged.text()).toBe("");
    expect(Number(unchanged.headers.get("x-ratelimit-remaining"))).toBe(left);
    expect(gh.remaining(afk)).toBe(left);
    for (const route of [`/repos/${r.name}/commits/${r.head}/check-runs`, `/repos/${r.name}/pulls/${n}/reviews`, `/repos/${r.name}/git/ref/heads/main`]) {
      const tag = (await api("GET", route)).headers.get("etag")!;
      expect((await fetch(`${gh.api}${route}`, { headers: { authorization: `token ${afk}`, "if-none-match": tag } })).status, route).toBe(304);
    }
    await act("comment", { repo: r.name, pull: n, as: "jo", body: "A question" });
    const changed = await fetch(`${gh.api}/repos/${r.name}/pulls/${n}`, { headers: { authorization: `token ${afk}`, "if-none-match": etag } });
    expect(changed.status).toBe(200);
    expect(changed.headers.get("etag")).not.toBe(etag);
  });
});

describe("the rules", () => {
  it("dismiss an approval at a push to the pull request's branch where the repo says so, and keep it where not", async () => {
    for (const dismiss of [true, false]) {
      const r = await repoWithBranch({ requiredApprovals: 1, dismissStaleApprovals: dismiss });
      const n = (await open(r.name, r.branch)).body.number;
      await act("approve", { repo: r.name, pull: n, as: "jo" });
      expect((await api("GET", `/repos/${r.name}/pulls/${n}`)).body.mergeable_state).toBe("clean");
      await act("push", { repo: r.name, branch: r.branch, files: { "jo.txt": "jo's fix\n" }, as: "jo" });
      const after = await api("GET", `/repos/${r.name}/pulls/${n}`);
      expect(after.body.mergeable_state, `dismiss ${dismiss}`).toBe(dismiss ? "blocked" : "clean");
      expect((await api("GET", `/repos/${r.name}/pulls/${n}/reviews`)).body[0].state).toBe(dismiss ? "DISMISSED" : "APPROVED");
    }
  });

  it("read a branch behind main as behind only where the repo requires it up to date, and a conflict as dirty", async () => {
    const r = await repoWithBranch({ strict: true });
    const n = (await open(r.name, r.branch)).body.number;
    await act("push", { repo: r.name, branch: "main", files: { "elsewhere.txt": "x\n" }, as: "jo" });
    expect((await api("GET", `/repos/${r.name}/pulls/${n}`)).body.mergeable_state).toBe("behind");
    expect((await api("PUT", `/repos/${r.name}/pulls/${n}/merge`, afk, { merge_method: "rebase" })).body.message).toBe("Head branch is not up to date with the base branch.");
    await act("rules", { repo: r.name, strict: false });
    expect((await api("GET", `/repos/${r.name}/pulls/${n}`)).body.mergeable_state).toBe("clean");
    await act("push", { repo: r.name, branch: "main", files: { "file1.txt": "someone else's line\n" }, as: "jo" });
    expect((await api("GET", `/repos/${r.name}/pulls/${n}`)).body).toMatchObject({ mergeable: false, mergeable_state: "dirty", merge_commit_sha: null });
    expect(await api("PUT", `/repos/${r.name}/pulls/${n}/merge`, afk, { merge_method: "rebase" })).toMatchObject({ status: 405, body: { message: "Pull Request is not mergeable" } });
  });

  it("refuse a merge in GitHub's words: a method the repo doesn't allow, the merge queue, a missing check, a head moved since it was read", async () => {
    const r = await repoWithBranch({ methods: { rebase: false } });
    const n = (await open(r.name, r.branch)).body.number;
    expect(await api("PUT", `/repos/${r.name}/pulls/${n}/merge`, afk, { merge_method: "rebase" })).toMatchObject({ status: 405, body: { message: "Rebase merges are not allowed on this repository." } });
    await act("rules", { repo: r.name, methods: { rebase: true }, mergeQueue: true, autoMerge: true });
    expect((await api("GET", `/repos/${r.name}`)).body).toMatchObject({ allow_rebase_merge: true, allow_auto_merge: true });
    expect((await api("PUT", `/repos/${r.name}/pulls/${n}/merge`, afk, { merge_method: "rebase" })).body.message).toBe("Changes must be made through the merge queue");
    await act("rules", { repo: r.name, mergeQueue: false, requiredChecks: ["ci"] });
    expect((await api("PUT", `/repos/${r.name}/pulls/${n}/merge`, afk, { merge_method: "rebase" })).body.message).toBe('Required status check "ci" is expected.');
    await act("check", { repo: r.name, pull: n, name: "ci", conclusion: "failure", summary: "2 tests failed" });
    expect((await api("PUT", `/repos/${r.name}/pulls/${n}/merge`, afk, { merge_method: "rebase" })).body.message).toBe('Required status check "ci" is failing.');
    await act("check", { repo: r.name, pull: n, name: "ci", conclusion: "success" });
    expect(await api("PUT", `/repos/${r.name}/pulls/${n}/merge`, afk, { merge_method: "rebase", sha: "0".repeat(40) })).toMatchObject({ status: 409, body: { message: "Head branch was modified. Review and try the merge again." } });
  });

  it("read a pull request GitHub is still working out as unknown, then as it is", async () => {
    const r = await repoWithBranch();
    const n = (await open(r.name, r.branch)).body.number;
    await act("computing", { repo: r.name, pull: n, reads: 1 });
    expect((await api("GET", `/repos/${r.name}/pulls/${n}`)).body).toMatchObject({ mergeable: null, mergeable_state: "unknown" });
    expect((await api("GET", `/repos/${r.name}/pulls/${n}`)).body).toMatchObject({ mergeable: true, mergeable_state: "clean" });
  });
});

describe("the script's acts", () => {
  it("ask for changes, close a pull request, and merge one as a person by squash or a merge commit", async () => {
    const r = await repoWithBranch({ requiredApprovals: 1 });
    const n = (await open(r.name, r.branch)).body.number;
    await act("request-changes", { repo: r.name, pull: n, as: "jo", body: "Please split this" });
    expect((await api("GET", `/repos/${r.name}/pulls/${n}`)).body.mergeable_state).toBe("blocked");
    await expect(act("approve", { repo: r.name, pull: n, as: "afk-bot" })).rejects.toThrow("422 Can not approve your own pull request");
    await act("close", { repo: r.name, pull: n, as: "jo" });
    expect((await api("GET", `/repos/${r.name}/pulls/${n}`)).body).toMatchObject({ state: "closed", merged: false, mergeable_state: "unknown" });

    const squash = await repoWithBranch();
    const s = (await open(squash.name, squash.branch)).body.number;
    const squashed = await act("merge", { repo: squash.name, pull: s, as: "jo", method: "squash" });
    expect(inBare(squash.name, ["log", "-1", "--format=%P|%an|%cn|%B", "main"]).split("|")).toEqual([
      inBare(squash.name, ["rev-parse", `${squashed.sha}^`]),
      "afk-bot",
      "GitHub",
      `A change (AFK-1) (#${s})\n\n* Change 1 (AFK-1)\n\n* Change 2 (AFK-1)`,
    ]);
    expect(inBare(squash.name, ["rev-list", "--count", "main"])).toBe("2");

    const merge = await repoWithBranch();
    const m = (await open(merge.name, merge.branch)).body.number;
    const made = await act("merge", { repo: merge.name, pull: m, as: "jo", method: "merge" });
    expect(inBare(merge.name, ["log", "-1", "--format=%P", made.sha]).split(" ")[1]).toBe(merge.head);
    expect((await api("GET", `/repos/${merge.name}/pulls/${m}`)).body).toMatchObject({ merged: true, merged_by: { login: "jo" } });
  });

  it("are refused without the control token", async () => {
    const res = await fetch(`${gh.origin}/_stand-in/token`, { method: "POST", body: JSON.stringify({ login: "mallory" }) });
    expect(res.status).toBe(401);
  });
});

describe("the race", () => {
  it("lands a push to main between the client's read of main and its merge, so the merge goes onto a main the client didn't read", async () => {
    const r = await repoWithBranch({ requiredApprovals: 1 });
    const n = (await open(r.name, r.branch)).body.number;
    await act("approve", { repo: r.name, pull: n, as: "jo" });
    await act("race", { repo: r.name, as: "jo", files: { "racing.txt": "unchecked\n" }, message: "Jo's push during the merge\n" });
    const read = (await api("GET", `/repos/${r.name}/git/ref/heads/main`)).body.object.sha;
    const merged = await api("PUT", `/repos/${r.name}/pulls/${n}/merge`, afk, { merge_method: "rebase", sha: r.head });
    expect(merged.status).toBe(200);
    const base = inBare(r.name, ["rev-parse", `${merged.body.sha}~2`]);
    expect(base).not.toBe(read);
    expect(inBare(r.name, ["log", "-1", "--format=%an|%s", base])).toBe("jo|Jo's push during the merge");
    expect(inBare(r.name, ["rev-parse", `${base}^`])).toBe(read);
    // The tree on main isn't the head the client checked: it holds Jo's file too.
    expect(inBare(r.name, ["rev-parse", `${merged.body.sha}^{tree}`])).not.toBe(inBare(r.name, ["rev-parse", `${r.head}^{tree}`]));
    // One merge only: the next meets main as it stands.
    const next = await repoWithBranch();
    expect((await api("PUT", `/repos/${next.name}/pulls/${(await open(next.name, next.branch)).body.number}/merge`, afk, { merge_method: "rebase" })).status).toBe(200);
  });

  it("stamps what it writes, a script's acts and a client's comment alike, by its own clock, which a case moves (AFK-13118)", async () => {
    const r = await repoWithBranch();
    const n = (await open(r.name, r.branch)).body.number;
    const at = Date.parse("2026-03-01T09:30:15.750Z");
    gh.state.now = () => at;
    try {
      await gh.state.review({ repo: r.name, pull: n, as: "jo", state: "COMMENTED", body: "Seen" });
      expect((await api("POST", `/repos/${r.name}/issues/${n}/comments`, afk, { body: "Thanks" })).status).toBe(201);
    } finally {
      gh.state.now = Date.now;
    }
    // GitHub writes a time to the second.
    expect((await api("GET", `/repos/${r.name}/pulls/${n}/reviews`)).body.map((v: { submitted_at: string }) => v.submitted_at)).toEqual(["2026-03-01T09:30:15Z"]);
    expect((await api("GET", `/repos/${r.name}/issues/${n}/comments`)).body.map((c: { created_at: string }) => c.created_at)).toEqual(["2026-03-01T09:30:15Z"]);
    // Put back, it stamps now again.
    await gh.state.comment({ repo: r.name, pull: n, as: "jo", body: "Later" });
    expect(Date.parse((await api("GET", `/repos/${r.name}/issues/${n}/comments`)).body.at(-1).created_at)).toBeGreaterThan(Date.now() - 60_000);
  });
});

describe("afk's GitHub App on the stand-in (AFK-10418)", () => {
  it("lists the App's installations to its JWT, mints a token per installation and repo, and that token acts as the App's bot on those repos alone", async () => {
    gh.state.addApp({ slug: "afk-fixture", name: "afk fixture" });
    for (const repo of ["harbour/web", "harbour/api"]) if (!gh.state.repos.has(repo)) await gh.state.addRepo({ repo });
    const grants = { contents: "write", metadata: "read", pull_requests: "write", checks: "read", statuses: "read" };
    gh.state.addInstallation({ id: 31, owner: "harbour", repos: ["web", "api"], permissions: grants });
    const jwt = "eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiI5In0.sig";
    const app = (method: string, route: string, body?: unknown) =>
      fetch(`${gh.api}${route}`, { method, headers: { authorization: `Bearer ${jwt}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
    // A person's token is no App's JWT.
    expect((await api("GET", "/app/installations")).status).toBe(401);
    const listed = await app("GET", "/app/installations");
    expect(await listed.json()).toEqual([expect.objectContaining({ id: 31, account: expect.objectContaining({ login: "harbour" }), repository_selection: "selected", permissions: grants })]);
    const minted = await app("POST", "/app/installations/31/access_tokens", { repositories: ["web"] });
    expect(minted.status).toBe(201);
    const { token, permissions } = (await minted.json()) as { token: string; permissions: Record<string, string> };
    expect(permissions).toEqual(grants);
    expect((await api("GET", "/installation/repositories", token)).body).toMatchObject({ total_count: 1, repositories: [{ name: "web" }] });
    expect((await api("GET", "/repos/harbour/web", token)).status).toBe(200);
    // The token reaches only the repo it was minted for, and a repo the installation doesn't reach can't be asked for.
    expect((await api("GET", "/repos/harbour/api", token)).status).toBe(404);
    expect((await app("POST", "/app/installations/31/access_tokens", { repositories: ["elsewhere"] })).status).toBe(422);
    expect((await api("GET", "/user", token)).body).toMatchObject({ login: "afk-fixture[bot]", type: "Bot" });
    // A token asked with fewer permissions holds those alone, and one asking more than the grant is refused.
    const narrow = (await (await app("POST", "/app/installations/31/access_tokens", { repositories: ["web"], permissions: { contents: "write", pull_requests: "read" } })).json()) as { token: string };
    expect((await api("GET", "/repos/harbour/web/commits/main/check-runs", narrow.token)).status).toBe(403);
    expect((await api("POST", "/repos/harbour/web/pulls", narrow.token, { title: "x", head: "main", base: "main" })).body).toMatchObject({ message: "Resource not accessible by integration" });
    expect((await app("POST", "/app/installations/31/access_tokens", { repositories: ["web"], permissions: { administration: "write" } })).status).toBe(422);
    expect((await api("GET", "/repos/harbour/web/commits/main/check-runs", token)).status).toBe(200);
    // An owner changes the installation's grant by the same act.
    gh.state.addInstallation({ id: 31, owner: "harbour", permissions: { ...grants, checks: "none" } });
    expect(((await (await app("GET", "/app/installations/31")).json()) as { permissions: Record<string, string> }).permissions.checks).toBe("none");
  });
});
