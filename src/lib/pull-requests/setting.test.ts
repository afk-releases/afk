import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { HostRoute } from "../git-hosts";
import type { Product, ProductRepo } from "../domain/products";
import { githubStandIn, type GitHubStandIn } from "../../../scripts/github-stand-in/server";

/**
 * Whether a repo may land through pull requests (AFK-10411): each refusal in
 * the words of AFK-10372's plan, the route read through a stand-in, and the
 * repo's API read on the GitHub stand-in (AFK-10410).
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-pr-setting-"));
  for (const name of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]) delete process.env[name];
});

const { CHECKS_BY_REBASE, pullRequestsRefusal, besidePullRequestsWords, modeWords, autoMergeOffWords, methodOffWords, rulesetMethodWords, appPullLacks, appLacksWords } = await import("./setting");
const { appPullHost, forgetConditionalReads, mainRules, pullHostOf } = await import("./github");
const { pushBranchRefusal } = await import("../releases");

let gh: GitHubStandIn;
let token: string;
beforeAll(async () => {
  gh = await githubStandIn();
  await gh.state.addRepo({ repo: "acme/app" });
  token = gh.state.addToken({ login: "afk-bot" });
});
afterAll(() => gh.close());

const product = (slug = "shop") => ({ id: "p", slug, name: "Shop", clientId: "c" }) as unknown as Product;
const repo = (over: Partial<ProductRepo> = {}) =>
  ({ name: "app", productId: "p", localPath: "/nowhere", remoteUrl: gh.gitUrl("acme/app"), lander: true, autoPush: true, pushBranch: null, releaseBranch: null, pullRequests: null, ...over }) as ProductRepo;
const route = (over: Partial<HostRoute> = {}): HostRoute => ({
  id: "h",
  connectionId: "k",
  clientId: "c",
  clientName: "Acme",
  name: "stand-in",
  purpose: "land",
  productId: null,
  host: "127.0.0.1",
  repos: ["acme/app"],
  kind: "token",
  credentialRef: "unused",
  credential: { kind: "token", user: null, token },
  pin: null,
  fixture: true,
  ...over,
});
const reads = (o: { route?: "host" | "app-main" | "own"; routes?: HostRoute[]; ahead?: number } = {}) => ({
  route: async () => o.route ?? ("host" as const),
  routes: async () => o.routes ?? [route()],
  ahead: async () => o.ahead ?? 0,
});

describe("the pull_requests setting's refusals (AFK-10411)", () => {
  it("lets a lander repo on a token connection whose API answers take checks by rebase", async () => {
    forgetConditionalReads();
    expect(await pullRequestsRefusal(product(), repo(), CHECKS_BY_REBASE, reads())).toBeNull();
    expect(modeWords(CHECKS_BY_REBASE)).toBe("merge by rebase once the repo's rules and every check on it pass");
    expect(modeWords({ merge: "rules", method: "rebase" })).toBe("merge by rebase as soon as the repo's rules allow, whatever checks they don't require");
    expect(modeWords({ merge: "auto", method: "rebase" })).toBe("merge through GitHub's auto-merge, by rebase, once the repo's rules allow");
  });

  it("refuses afk's own product, a repo off the lander, and one that holds its push", async () => {
    expect(await pullRequestsRefusal(product("afk"), repo(), CHECKS_BY_REBASE, reads())).toBe("afk's own repos land straight onto main, never through pull requests.");
    expect(await pullRequestsRefusal(product(), repo({ lander: false }), CHECKS_BY_REBASE, reads())).toMatch(/^app isn't on afk's lander/);
    expect(await pullRequestsRefusal(product(), repo({ autoPush: false }), CHECKS_BY_REBASE, reads())).toMatch(/^app holds its push/);
  });

  it("refuses beside a push branch or a release branch, and each of those beside it", async () => {
    expect(await pullRequestsRefusal(product(), repo({ pushBranch: "afk/line" }), CHECKS_BY_REBASE, reads())).toBe(
      "app pushes to afk/line instead of main. Clear that first: a repo lands through pull requests or pushes a branch of its own, never both.",
    );
    expect(await pullRequestsRefusal(product(), repo({ releaseBranch: "afk/release" }), CHECKS_BY_REBASE, reads())).toMatch(/^app pushes to afk\/release instead of main\. Clear that first/);
    expect(await pushBranchRefusal(repo({ pullRequests: CHECKS_BY_REBASE }), "afk/line")).toBe(besidePullRequestsWords("app"));
  });

  it("refuses while afk's main holds commits main on GitHub lacks, naming how many and where", async () => {
    expect(await pullRequestsRefusal(product(), repo(), CHECKS_BY_REBASE, reads({ ahead: 3 }))).toBe(
      "afk's main has 3 commits that main on GitHub lacks, on afk's main. Once they are merged into main there, app can land through pull requests.",
    );
    expect(await pullRequestsRefusal(product(), repo({ pushBranch: "afk/line" }), CHECKS_BY_REBASE, reads({ ahead: 1 }))).toBe(
      "afk's main has 1 commit that main on GitHub lacks, on afk/line. Once they are merged into main there, app can land through pull requests.",
    );
  });

  it("refuses a route that isn't a token connection on GitHub, and a host whose API doesn't answer for the repo", async () => {
    expect(await pullRequestsRefusal(product(), repo(), CHECKS_BY_REBASE, reads({ route: "own" }))).toMatch(/^app reaches its git of record through its own remote.*only through afk.s GitHub App or a token connection on github\.com or a GitHub Enterprise host$/);
    expect(await pullRequestsRefusal(product(), repo(), CHECKS_BY_REBASE, reads({ routes: [route({ kind: "deploy-key", credential: { kind: "deploy-key", privateKey: "k" } })] }))).toMatch(/a deploy key, which can't open a pull request/);
    forgetConditionalReads();
    const wrong = await pullRequestsRefusal(product(), repo(), CHECKS_BY_REBASE, reads({ routes: [route({ credential: { kind: "token", user: null, token: "ghp_wrong" } })] }));
    expect(wrong).toMatch(/^127\.0\.0\.1 didn't answer for acme\/app as GitHub does at .*\/api\/v3, so afk can't open pull requests there: .*401: Bad credentials$/);
    expect(wrong).not.toContain("ghp_wrong");
  });

  it("takes checks, rules and auto, by rebase, squash or a merge commit (AFK-10416)", async () => {
    expect(await pullRequestsRefusal(product(), repo(), { merge: "rules", method: "rebase" }, reads())).toBeNull();
    expect(await pullRequestsRefusal(product(), repo(), { merge: "soon" } as never, reads())).toMatch(/^afk merges a pull request by its checks \(merge: checks\), by GitHub's rules alone \(rules\) or through GitHub's auto-merge \(auto\), not soon$/);
    expect(await pullRequestsRefusal(product(), repo(), { merge: "checks", method: "squash" }, reads())).toBeNull();
    expect(await pullRequestsRefusal(product(), repo(), { merge: "checks", method: "merge" }, reads())).toBeNull();
    expect(await pullRequestsRefusal(product(), repo(), { merge: "checks", method: "octopus" } as never, reads())).toBe("afk merges a pull request by rebase (method: rebase), squash (squash) or a merge commit (merge), not octopus");
    expect(modeWords({ merge: "checks", method: "squash" })).toBe("merge by squash once the repo's rules and every check on it pass");
    expect(modeWords({ merge: "checks", method: "merge" })).toBe("merge by merge commit once the repo's rules and every check on it pass");
  });

  it("refuses a method GitHub says the repo doesn't allow, in GitHub's words (AFK-10416)", async () => {
    await gh.state.setRules({ repo: "acme/app", methods: { squash: false, merge: false } });
    try {
      expect(await pullRequestsRefusal(product(), repo(), { merge: "checks", method: "squash" }, reads())).toBe(methodOffWords("app", "squash"));
      expect(methodOffWords("app", "squash")).toBe("GitHub says of app: Squash merges are not allowed on this repository. Allow it in the repo's settings there, or choose another method");
      expect(await pullRequestsRefusal(product(), repo(), { merge: "checks", method: "merge" }, reads())).toMatch(/^GitHub says of app: Merge commits are not allowed on this repository\./);
      expect(await pullRequestsRefusal(product(), repo(), CHECKS_BY_REBASE, reads())).toBeNull();
      // Where GitHub doesn't say, nothing is refused on that ground.
      expect(await pullRequestsRefusal(product(), repo(), { merge: "checks", method: "squash" }, { ...reads(), rules: async () => ({ autoMerge: false, methods: {}, queue: null, required: [], approvals: 0 }) })).toBeNull();
      // The act those words name clears it: the methods allowed again on GitHub.
      await gh.state.setRules({ repo: "acme/app", methods: { squash: true, merge: true } });
      expect(await pullRequestsRefusal(product(), repo(), { merge: "checks", method: "squash" }, reads())).toBeNull();
      expect(await pullRequestsRefusal(product(), repo(), { merge: "checks", method: "merge" }, reads())).toBeNull();
    } finally {
      await gh.state.setRules({ repo: "acme/app", methods: { squash: true, merge: true } });
    }
  });

  it("refuses auto where the repo doesn't allow auto-merge, and a method unlike main's merge queue's (AFK-10417)", async () => {
    const auto = { merge: "auto", method: "rebase" } as const;
    await gh.state.setRules({ repo: "acme/app", autoMerge: false, mergeQueue: false });
    expect(await pullRequestsRefusal(product(), repo(), auto, reads())).toBe(autoMergeOffWords("app"));
    await gh.state.setRules({ repo: "acme/app", autoMerge: true });
    expect(await pullRequestsRefusal(product(), repo(), auto, reads())).toBeNull();
    // A queue merges by its own method, GitHub's default a merge commit: only the queue's method is taken.
    await gh.state.setRules({ repo: "acme/app", autoMerge: false, mergeQueue: true, queueMethod: "merge" });
    expect(await pullRequestsRefusal(product(), repo(), CHECKS_BY_REBASE, reads())).toBe(
      "main on GitHub needs a merge queue for app, and the queue merges by merge commit, not rebase: a queue merges by its own method, so set main's merge queue on GitHub to merge by rebase, or choose method: merge",
    );
    // The queue's own method is taken (AFK-10416).
    expect(await pullRequestsRefusal(product(), repo(), { merge: "checks", method: "merge" }, reads())).toBeNull();
    // The act those words name clears it (AFK-10417's Verify, F3).
    await gh.state.setRules({ repo: "acme/app", queueMethod: "rebase" });
    expect(await pullRequestsRefusal(product(), repo(), CHECKS_BY_REBASE, reads())).toBeNull();
    // Under a queue afk enqueues rather than turning auto-merge on, so auto needs no auto-merge there.
    expect(await pullRequestsRefusal(product(), repo(), auto, reads())).toBeNull();
    await gh.state.setRules({ repo: "acme/app", mergeQueue: false });
  });
});

describe("main's rules from rulesets beside classic protection (AFK-12366)", () => {
  /** A ruleset as GitHub keeps one on main: a `pull_request` rule and a `required_status_checks` rule. */
  const ruleset = (id: number, name: string, o: { approvals?: number; methods?: ("merge" | "squash" | "rebase")[]; checks?: string[] } = {}) => ({
    id,
    name,
    pullRequest: { approvals: o.approvals ?? 0, dismissStale: false, methods: o.methods ?? ["merge", "squash", "rebase"] },
    checks: o.checks ? { contexts: o.checks, strict: false } : null,
  });
  const host = () => pullHostOf(repo(), [route()]);
  const clear = { requiredApprovals: 0, requiredChecks: [], rulesets: [], rulesetsRefused: null };

  it("reads a ruleset alone: 1 approval and the check `check`, which refUpdateRule never shows", async () => {
    await gh.state.setRules({ repo: "acme/app", ...clear, rulesets: [ruleset(41, "main", { approvals: 1, checks: ["check"] })] });
    try {
      forgetConditionalReads();
      expect(await mainRules(host(), "main")).toMatchObject({ approvals: 1, required: ["check"], methods: { merge: true, squash: true, rebase: true } });
      // A branch no ruleset applies to reads none.
      expect(await mainRules(host(), "dev")).toMatchObject({ approvals: 0, required: [] });
    } finally {
      await gh.state.setRules({ repo: "acme/app", ...clear });
    }
  });

  it("takes the higher approval count and the union of required checks where classic protection and rulesets both apply", async () => {
    await gh.state.setRules({ repo: "acme/app", ...clear, requiredApprovals: 2, requiredChecks: ["ci", "check"], rulesets: [ruleset(41, "main", { approvals: 1, checks: ["check", "lint"] }), ruleset(42, "review", { approvals: 3 })] });
    try {
      forgetConditionalReads();
      const rules = await mainRules(host(), "main");
      expect(rules.approvals).toBe(3);
      expect([...rules.required].sort()).toEqual(["check", "ci", "lint"]);
      await gh.state.setRules({ repo: "acme/app", requiredApprovals: 4 });
      expect((await mainRules(host(), "main")).approvals).toBe(4);
    } finally {
      await gh.state.setRules({ repo: "acme/app", ...clear });
    }
  });

  it("reads a method a ruleset leaves out as not allowed, and the setting refuses it naming the ruleset", async () => {
    await gh.state.setRules({ repo: "acme/app", ...clear, rulesets: [ruleset(43, "linear main", { methods: ["merge", "squash"] })] });
    try {
      forgetConditionalReads();
      expect(await mainRules(host(), "main")).toMatchObject({ methods: { merge: true, squash: true, rebase: false }, limitedBy: { rebase: { id: 43, source: "acme/app" } } });
      expect(await pullRequestsRefusal(product(), repo(), CHECKS_BY_REBASE, reads())).toBe(`GitHub's ruleset "linear main" on acme/app doesn't allow merging app's main by rebase: allow rebase in that ruleset on GitHub, or choose another method`);
      expect(await pullRequestsRefusal(product(), repo(), { merge: "checks", method: "squash" }, reads())).toBeNull();
      // By its id where GitHub gives no name.
      expect(rulesetMethodWords("app", "merge", { id: 43, source: "acme", name: null })).toBe("GitHub's ruleset 43 on acme doesn't allow merging app's main by merge commit: allow merge commit in that ruleset on GitHub, or choose another method");
      // The repo's own refusal comes first, in GitHub's words.
      await gh.state.setRules({ repo: "acme/app", methods: { rebase: false } });
      expect(await pullRequestsRefusal(product(), repo(), CHECKS_BY_REBASE, reads())).toBe(methodOffWords("app", "rebase"));
    } finally {
      await gh.state.setRules({ repo: "acme/app", ...clear, methods: { rebase: true } });
    }
  });

  it("reads classic protection alone where GitHub answers the rulesets read 403 or 404, and asks again only after an hour", async () => {
    for (const refused of [403, 404] as const) {
      await gh.state.setRules({ repo: "acme/app", ...clear, requiredApprovals: 1, requiredChecks: ["ci"], rulesets: [ruleset(41, "main", { approvals: 2, checks: ["check"] })], rulesetsRefused: refused });
      forgetConditionalReads();
      expect(await mainRules(host(), "main")).toMatchObject({ approvals: 1, required: ["ci"] });
      const seen = gh.seen.length;
      expect(await mainRules(host(), "main")).toMatchObject({ approvals: 1, required: ["ci"] });
      expect(gh.seen.slice(seen).filter((l) => l.includes("/rules/branches/"))).toEqual([]);
    }
    // Past the hour, with the rulesets now served, the next read asks again and takes them.
    await gh.state.setRules({ repo: "acme/app", rulesetsRefused: null });
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 60 * 60_000 + 1);
    try {
      const seen = gh.seen.length;
      expect(await mainRules(host(), "main")).toMatchObject({ approvals: 2, required: ["ci", "check"] });
      expect(gh.seen.slice(seen).filter((l) => l.includes("/rules/branches/"))).toHaveLength(1);
    } finally {
      vi.restoreAllMocks();
      await gh.state.setRules({ repo: "acme/app", ...clear });
    }
  });

  it("fails the read on any other refusal of the rulesets read, so a blip never drops a required check", async () => {
    await gh.state.setRules({ repo: "acme/app", ...clear, rulesets: [ruleset(41, "main", { checks: ["check"] })] });
    try {
      forgetConditionalReads();
      gh.state.fault({ repo: "acme/app", on: "rest", status: 502, path: "/rules/branches/main" });
      await expect(mainRules(host(), "main")).rejects.toThrow(/502/);
      gh.state.fault({ repo: "acme/app", on: "rest", status: 403, said: "API rate limit exceeded for user ID 1.", path: "/rules/branches/main" });
      await expect(mainRules(host(), "main")).rejects.toThrow(/403: API rate limit exceeded/);
      expect(await mainRules(host(), "main")).toMatchObject({ required: ["check"] });
    } finally {
      await gh.state.setRules({ repo: "acme/app", ...clear });
    }
  });

  it("reads unchanged rulesets conditionally: the stand-in answers 304, leaving its rate-limit remaining count as it was", async () => {
    await gh.state.setRules({ repo: "acme/app", ...clear, rulesets: [ruleset(41, "main", { approvals: 1, checks: ["check"] })] });
    try {
      forgetConditionalReads();
      await mainRules(host(), "main");
      const left = gh.remaining(token);
      const seen = gh.seen.length;
      expect(await mainRules(host(), "main")).toMatchObject({ approvals: 1, required: ["check"] });
      expect(gh.seen.slice(seen)).toContain("GET /api/v3/repos/acme/app/rules/branches/main?per_page=100 304");
      expect(gh.remaining(token)).toBe(left);
    } finally {
      await gh.state.setRules({ repo: "acme/app", ...clear });
    }
  });
});

describe("the setting on a repo afk's GitHub App lands (AFK-10418)", () => {
  // The App and its installation on the GitHub stand-in, which a tier's stand-in world points the App at.
  const GRANTS = { contents: "write", metadata: "read", pull_requests: "write", checks: "read", statuses: "read" };
  const INSTALLATION = 7101;
  beforeAll(() => {
    gh.state.addApp({ slug: "afk-fixture", name: "afk fixture" });
    gh.state.addInstallation({ id: INSTALLATION, owner: "acme", repos: ["app"], permissions: GRANTS });
    process.env.AFK_TIER = "1";
    writeFileSync(path.join(process.env.AFK_HOME!, "github-stub.json"), JSON.stringify({ app: { appId: 9, slug: "afk-fixture", name: "afk fixture", owner: null }, installations: [], standIn: gh.origin }));
  });
  afterAll(() => {
    delete process.env.AFK_TIER;
    rmSync(path.join(process.env.AFK_HOME!, "github-stub.json"), { force: true });
  });
  const appReads = (permissions: Record<string, string> | undefined) => ({
    ...reads({ route: "app-main" }),
    app: async () => ({ host: appPullHost({ owner: "acme", repo: "app", installationId: INSTALLATION }, "afk fixture"), permissions }),
  });

  it("takes it where the installation grants Pull requests (write), Checks (read) and Commit statuses (read), reading the repo as the App", async () => {
    forgetConditionalReads();
    const seen = gh.seen.length;
    expect(await pullRequestsRefusal(product(), repo(), CHECKS_BY_REBASE, appReads(GRANTS))).toBeNull();
    // The App minted a token for the installation and read the repo with it, on the stand-in.
    expect(gh.seen.slice(seen)).toEqual(expect.arrayContaining([`POST /api/v3/app/installations/${INSTALLATION}/access_tokens 201`, "GET /api/v3/repos/acme/app 200"]));
    // Writes grant reads, and an admin grant writes.
    expect(appPullLacks({ ...GRANTS, checks: "write", statuses: "write", pull_requests: "admin" })).toEqual([]);
  });

  it("refuses it while the installation lacks a permission, naming each", async () => {
    expect(await pullRequestsRefusal(product(), repo(), CHECKS_BY_REBASE, appReads({ ...GRANTS, pull_requests: "read" }))).toBe(
      "afk's GitHub App on acme lacks Pull requests (write), where it holds Pull requests (read). app lands through pull requests as the App only where its installation grants Pull requests (write), Checks (read) and Commit statuses (read): acme's owner grants them on the App's installation in GitHub first",
    );
    const { checks: _c, statuses: _s, ...none } = GRANTS;
    expect(await pullRequestsRefusal(product(), repo(), CHECKS_BY_REBASE, appReads(none))).toBe(
      appLacksWords("app", "acme", [
        { name: "Checks", needs: "read", holds: null },
        { name: "Commit statuses", needs: "read", holds: null },
      ]),
    );
    expect(appLacksWords("app", "acme", appPullLacks(none))).toMatch(/^afk's GitHub App on acme lacks Checks \(read\), where it holds none; and Commit statuses \(read\), where it holds none\. /);
  });
});
