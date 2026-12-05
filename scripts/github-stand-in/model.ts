import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { branchSha, commitFiles, contains, deleteBranch, initBare, mergeCommit, mergedTree, moveBranch, pullCommits, subjects, testMerge, updateBranch, type Who } from "./git";
import { enqueueRefusal, inForce, mergeability, mergeRefusal, methodRefusal, OPEN_RULES, PASSING, WORDS, withRules, type CheckState, type MergeMethod, type PullFacts, type Rules, type RulesPatch } from "./rules";

/**
 * What the GitHub stand-in holds (AFK-10410): its people and tokens, each
 * repo's rules, pull requests, reviews, comments, check runs and commit
 * statuses, and the acts a person or another app makes there. The git
 * itself lives in a bare repo per repo, and a pull request's head is read
 * from its branch, so a push over git and a push an act makes are seen the
 * same way. `server.ts` serves it as GitHub Enterprise Server does.
 */

export type Person = { login: string; id: number; type: "User" | "Bot" };
export type Token = { login: string; write: boolean; /** The installation of the App it was minted for, the repos it may read, by name, and its permissions (AFK-10418). */ installation?: number; repos?: string[]; permissions?: Record<string, string> };
/** afk's GitHub App as the stand-in holds it (AFK-10418): its slug, whose bot login is `<slug>[bot]`, and its name. */
export type App = { slug: string; name: string };
/** One installation of the App: on an owner, over every repo there or those it names, granting `permissions` as GitHub lists them. */
export type Installation = { id: number; owner: string; selection: "all" | "selected"; repos: string[]; permissions: Record<string, string> };
export type ReviewState = "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED";
export type Review = { id: number; user: Person; body: string; state: ReviewState; commitId: string; submittedAt: string };
export type ReviewComment = { id: number; reviewId: number; user: Person; body: string; path: string; line: number; commitId: string; createdAt: string; inReplyTo?: number };
export type IssueComment = { id: number; user: Person; body: string; createdAt: string };
export type CheckRun = {
  id: number;
  name: string;
  headSha: string;
  status: "queued" | "in_progress" | "completed";
  conclusion: string | null;
  title: string | null;
  summary: string | null;
  app: string;
  startedAt: string;
  completedAt: string | null;
};
export type CommitStatus = { id: number; context: string; state: "pending" | "success" | "failure" | "error"; description: string | null; sha: string; creator: Person; createdAt: string };
export type Pull = {
  number: number;
  id: number;
  title: string;
  body: string;
  user: Person;
  head: string;
  base: string;
  headSha: string;
  /** Pushes to the head since it opened, the first push counted as 1. */
  pushes: number;
  state: "open" | "closed";
  merged: boolean;
  mergedAt: string | null;
  mergedBy: Person | null;
  mergeCommitSha: string | null;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  /** Who closed it, where a person or the API did; null where its branch went (AFK-10411). */
  closedBy?: Person | null;
  reviews: Review[];
  reviewComments: ReviewComment[];
  comments: IssueComment[];
  /** Reads left that say GitHub is still working out mergeability. */
  computing: number;
  /** GitHub's auto-merge, where someone turned it on (AFK-10417): it merges by `method` as soon as the rules allow, with the headline and body given (AFK-10416). */
  autoMerge?: { method: MergeMethod; by: Person; at: string; title?: string; message?: string } | null;
  /** Each time main's merge queue removed it, newest last (AFK-10417). */
  removals?: Removal[];
};
/**
 * GitHub's own fault, armed for the next `times` requests that match
 * (AFK-10615): a REST call (`rest`, its route under the repo starting with
 * `path`, by `method` where named), a push over git (`push`) or a fetch over
 * git (`fetch`, AFK-10701) answered with `status`, or its connection dropped
 * before any answer where `drop`. A REST call's answer says `said` where
 * given, as GitHub's refusal of a merge it had said it would take does
 * (AFK-10415), else GitHub's "Server Error". A call as the App itself (`app`,
 * AFK-10980), minting an installation's token or listing the installations,
 * names no repo: `path` is its route from `/app/`.
 */
export type Fault = { repo: string; on: "rest" | "push" | "fetch" | "app"; method: string | null; path: string | null; status: number; drop: boolean; left: number; said?: string };
/**
 * One pull request in main's merge queue (AFK-10417): the queue's own branch
 * holds its head merged onto main and every entry ahead, by the queue's
 * method, and the required checks report there.
 */
export type QueueEntry = { pull: number; head: string; base: string; group: string; branch: string; at: string; by: Person };
/** The queue removing a pull request, with GitHub's reason. */
export type Removal = { reason: string; at: string; group: string };
/** A push to main armed to land as the next merge arrives (`race`). */
export type Race = { files: Record<string, string | null>; message: string; as: string };
export type Repo = { owner: string; name: string; id: number; dir: string; rules: Rules; pulls: Map<number, Pull>; nextNumber: number; checkRuns: CheckRun[]; statuses: CommitStatus[]; race: Race | null; queue: QueueEntry[]; busy?: boolean };

/** A refusal GitHub answers with: the status and its words, and for a 422 the errors it lists. */
export class GitHubError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly errors?: object[],
  ) {
    super(message);
  }
}

/** A time as GitHub writes one, to the second. */
const stampOf = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
/** A person's commit identity on the stand-in. */
export const whoOf = (login: string): Who => ({ name: login, email: `${login}@users.noreply.stand-in` });

export type MergeResult = { sha: string; merged: true; message: string };
export type CheckInput = { repo: string; name: string; sha?: string; pull?: number; queue?: number; status?: CheckRun["status"]; conclusion?: string; title?: string; summary?: string; app?: string };

export class StandIn {
  readonly people = new Map<string, Person>();
  readonly tokens = new Map<string, Token>();
  readonly repos = new Map<string, Repo>();
  readonly faults: Fault[] = [];
  /** afk's GitHub App and its installations (AFK-10418), where a case or a demo gives them. */
  app: App | null = null;
  readonly installations = new Map<number, Installation>();
  private ids = 1000;
  private queueClock = 0;
  private chain: Promise<unknown> = Promise.resolve();
  /**
   * The stand-in's one clock, which every time it writes reads (AFK-13118):
   * a case moves it to stamp what GitHub says as of a moment of its choosing
   * rather than waiting for one, and puts it back.
   */
  now: () => number = Date.now;

  constructor(readonly root: string) {}

  /** Now on the stand-in's clock, as GitHub writes a time. */
  stamp(): string {
    return stampOf(this.now());
  }

  /** One change or read at a time, as GitHub answers each request whole. */
  serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.chain.then(fn);
    this.chain = p.catch(() => {});
    return p;
  }

  nextId(): number {
    return ++this.ids;
  }

  person(login: string): Person {
    let p = this.people.get(login);
    if (!p) this.people.set(login, (p = { login, id: this.nextId(), type: login.endsWith("[bot]") ? "Bot" : "User" }));
    return p;
  }

  repo(full: string): Repo {
    const r = this.repos.get(full.toLowerCase());
    if (!r) throw new GitHubError(404, "Not Found");
    return r;
  }

  pull(repo: Repo, n: number): Pull {
    const p = repo.pulls.get(Number(n));
    if (!p) throw new GitHubError(404, "Not Found");
    return p;
  }

  // ---- acts, each its own step in the line ----

  /** A repo with one commit on main, holding `files` (a README where none are named), under `rules`. */
  addRepo(a: { repo: string; rules?: RulesPatch; files?: Record<string, string> }): Promise<Repo> {
    return this.serial(async () => {
      const [owner, name] = a.repo.split("/");
      if (!owner || !name) throw new GitHubError(422, `${a.repo} isn't owner/name`);
      if (this.repos.has(a.repo.toLowerCase())) throw new GitHubError(422, "name already exists on this account");
      const dir = path.join(this.root, owner, `${name}.git`);
      await mkdir(path.dirname(dir), { recursive: true });
      await initBare(dir);
      await commitFiles(dir, "main", a.files ?? { "README.md": `# ${name}\n` }, "First commit\n", whoOf(owner));
      const repo: Repo = { owner, name, id: this.nextId(), dir, rules: withRules(OPEN_RULES, a.rules ?? {}), pulls: new Map(), nextNumber: 1, checkRuns: [], statuses: [], race: null, queue: [] };
      this.repos.set(a.repo.toLowerCase(), repo);
      return repo;
    });
  }

  /** A token for `login`: one that writes unless `write` is false. */
  addToken(a: { login: string; write?: boolean; token?: string }): string {
    this.person(a.login);
    const token = a.token ?? `ghp_standin${this.nextId()}${Math.random().toString(36).slice(2, 12)}`;
    this.tokens.set(token, { login: a.login, write: a.write !== false });
    return token;
  }

  /** afk's GitHub App: what its installations' tokens push and open pull requests as, `<slug>[bot]`. */
  addApp(a: App): App {
    this.app = { slug: a.slug, name: a.name };
    this.person(`${a.slug}[bot]`);
    return this.app;
  }

  /**
   * An installation of the App on `owner` (AFK-10418), granting
   * `permissions` (contents and metadata alone where none are named, as
   * afk's App asks for itself), or changing one already there.
   */
  addInstallation(a: { id?: number; owner: string; repos?: string[]; selection?: "all" | "selected"; permissions?: Record<string, string> }): Installation {
    if (!this.app) throw new GitHubError(422, "no App: add the App first");
    const id = a.id ?? this.nextId();
    const was = this.installations.get(id);
    const inst: Installation = {
      id,
      owner: a.owner,
      selection: a.selection ?? was?.selection ?? (a.repos ? "selected" : "all"),
      repos: a.repos ?? was?.repos ?? [],
      permissions: a.permissions ?? was?.permissions ?? { contents: "write", metadata: "read" },
    };
    this.installations.set(id, inst);
    return inst;
  }

  /** The repos an installation reaches, by name: those it names, or every repo on its owner. */
  installationRepos(inst: Installation): string[] {
    if (inst.selection === "selected") return inst.repos;
    return [...this.repos.values()].filter((r) => r.owner.toLowerCase() === inst.owner.toLowerCase()).map((r) => r.name);
  }

  /** The repos a token may read, by name, lowercased: those it was minted for, else all its installation reaches now; undefined for a person's. */
  tokenRepos(t: Token): string[] | undefined {
    if (t.repos) return t.repos;
    const inst = t.installation === undefined ? undefined : this.installations.get(t.installation);
    return inst ? this.installationRepos(inst).map((r) => r.toLowerCase()) : t.installation === undefined ? undefined : [];
  }

  /** Whether a token may read `owner/name`: a person's reads any, an installation's only a repo it reaches on its installation's owner. */
  tokenReaches(t: Token, owner: string, name: string): boolean {
    const reach = this.tokenRepos(t);
    if (!reach) return true;
    return reach.includes(name.toLowerCase()) && this.installations.get(t.installation!)?.owner.toLowerCase() === owner.toLowerCase();
  }

  /** A token minted for an installation, as the App's bot, over `repos` where named (else every repo it reaches); it writes where the installation grants Contents (write). */
  mintInstallationToken(id: number, repos?: string[], asked?: Record<string, string>): { token: string; expires_at: string; permissions: Record<string, string> } {
    const inst = this.installations.get(id);
    if (!inst || !this.app) throw new GitHubError(404, "Not Found");
    // Permissions asked for are the token's alone, refused where they ask more than the installation grants, as GitHub's are.
    const level = (l: string | undefined) => (l === "admin" ? 3 : l === "write" ? 2 : l === "read" ? 1 : 0);
    if (asked && Object.entries(asked).some(([k, l]) => level(l) > level(inst.permissions[k]))) throw new GitHubError(422, "The permissions requested are not granted to this installation.");
    const permissions = asked ?? inst.permissions;
    const reach = this.installationRepos(inst).map((r) => r.toLowerCase());
    const names = repos?.map((r) => r.toLowerCase()) ?? reach;
    if (names.some((r) => !reach.includes(r))) throw new GitHubError(422, "There is at least one repository that does not exist or is not accessible to the parent installation.");
    const token = `ghs_standin${this.nextId()}${Math.random().toString(36).slice(2, 12)}`;
    // One minted for no repo in particular reaches what the installation reaches as each call reads it, a repo added since included, as GitHub's does (AFK-10980).
    this.tokens.set(token, { login: `${this.app.slug}[bot]`, write: permissions.contents === "write", installation: id, ...(repos ? { repos: names } : {}), permissions });
    return { token, expires_at: stampOf(this.now() + 3_600_000), permissions };
  }

  /** The rules change: anything the patch leaves out stays. */
  setRules(a: { repo: string } & RulesPatch): Promise<Rules> {
    return this.serial(async () => {
      const { repo: full, ...patch } = a;
      const repo = this.repo(full);
      repo.rules = withRules(repo.rules, patch);
      return repo.rules;
    });
  }

  /** A check reports at a commit, or at a pull request's head: completed with `conclusion` unless `status` says otherwise. */
  check(a: CheckInput): Promise<CheckRun> {
    return this.serial(async () => {
      const repo = this.repo(a.repo);
      const headSha = await this.shaFor(repo, a);
      const status = a.status ?? (a.conclusion ? "completed" : "in_progress");
      const run: CheckRun = {
        id: this.nextId(),
        name: a.name,
        headSha,
        status,
        conclusion: status === "completed" ? (a.conclusion ?? "success") : null,
        title: a.title ?? null,
        summary: a.summary ?? null,
        app: a.app ?? "stand-in-ci",
        startedAt: this.stamp(),
        completedAt: status === "completed" ? this.stamp() : null,
      };
      repo.checkRuns.push(run);
      await this.sync(repo);
      return run;
    });
  }

  /** A commit status reports at a commit, or at a pull request's head. */
  status(a: { repo: string; context: string; state: CommitStatus["state"]; description?: string; sha?: string; pull?: number; queue?: number; as?: string }): Promise<CommitStatus> {
    return this.serial(async () => {
      const repo = this.repo(a.repo);
      const s: CommitStatus = { id: this.nextId(), context: a.context, state: a.state, description: a.description ?? null, sha: await this.shaFor(repo, a), creator: this.person(a.as ?? "stand-in-ci[bot]"), createdAt: this.stamp() };
      repo.statuses.push(s);
      await this.sync(repo);
      return s;
    });
  }

  /** A person reviews a pull request at its head: approves, asks for changes, or comments. */
  review(a: { repo: string; pull: number; as: string; state: Exclude<ReviewState, "DISMISSED">; body?: string }): Promise<Review> {
    return this.serial(async () => {
      const repo = this.repo(a.repo);
      const pull = await this.synced(repo, a.pull);
      if (pull.state !== "open") throw new GitHubError(422, "Can not review a closed pull request");
      if (a.as === pull.user.login && a.state !== "COMMENTED") {
        throw new GitHubError(422, `Can not ${a.state === "APPROVED" ? "approve" : "request changes on"} your own pull request`);
      }
      if (a.state !== "APPROVED" && !a.body) throw new GitHubError(422, "Body is required for this review");
      const review: Review = { id: this.nextId(), user: this.person(a.as), body: a.body ?? "", state: a.state, commitId: pull.headSha, submittedAt: this.stamp() };
      pull.reviews.push(review);
      pull.updatedAt = review.submittedAt;
      await this.sync(repo);
      return review;
    });
  }

  /** A person comments on the pull request's conversation. */
  comment(a: { repo: string; pull: number; as: string; body: string }): Promise<IssueComment> {
    return this.serial(async () => {
      const pull = this.pull(this.repo(a.repo), a.pull);
      const c: IssueComment = { id: this.nextId(), user: this.person(a.as), body: a.body, createdAt: this.stamp() };
      pull.comments.push(c);
      pull.updatedAt = c.createdAt;
      return c;
    });
  }

  /** A person comments on a line of the pull request's head, which GitHub keeps as a review of its own that comments. */
  lineComment(a: { repo: string; pull: number; as: string; path: string; line: number; body: string; inReplyTo?: number }): Promise<ReviewComment> {
    return this.serial(async () => {
      const pull = await this.synced(this.repo(a.repo), a.pull);
      const at = this.stamp();
      const review: Review = { id: this.nextId(), user: this.person(a.as), body: "", state: "COMMENTED", commitId: pull.headSha, submittedAt: at };
      const c: ReviewComment = { id: this.nextId(), reviewId: review.id, user: review.user, body: a.body, path: a.path, line: a.line, commitId: pull.headSha, createdAt: at, ...(a.inReplyTo ? { inReplyTo: a.inReplyTo } : {}) };
      pull.reviews.push(review);
      pull.reviewComments.push(c);
      pull.updatedAt = at;
      return c;
    });
  }

  /**
   * A reply in the thread of a comment on a line (AFK-10414), as GitHub's
   * `POST /pulls/{n}/comments/{id}/replies` makes one: a review of its own
   * that comments, on the thread's path and line. GitHub takes only a thread's
   * first comment, so naming a reply is refused, and a comment on another
   * pull request isn't found. Called inside the stand-in's line, as a REST
   * answer is.
   */
  async reply(repo: Repo, number: number, as: Person, to: number, body: string): Promise<ReviewComment> {
    const pull = await this.synced(repo, number);
    const root = pull.reviewComments.find((c) => c.id === to);
    if (!root) throw new GitHubError(404, "Not Found");
    if (root.inReplyTo) throw new GitHubError(422, "Validation Failed", [{ resource: "PullRequestReviewComment", code: "invalid", field: "in_reply_to", message: "replies to replies are not supported" }]);
    const at = this.stamp();
    const review: Review = { id: this.nextId(), user: as, body: "", state: "COMMENTED", commitId: pull.headSha, submittedAt: at };
    const c: ReviewComment = { id: this.nextId(), reviewId: review.id, user: as, body, path: root.path, line: root.line, commitId: pull.headSha, createdAt: at, inReplyTo: root.id };
    pull.reviews.push(review);
    pull.reviewComments.push(c);
    pull.updatedAt = at;
    return c;
  }

  /** A person pushes a commit changing `files` to a branch: main, a pull request's, or a new one. */
  push(a: { repo: string; branch: string; files: Record<string, string | null>; message?: string; as: string }): Promise<string> {
    return this.serial(async () => {
      const repo = this.repo(a.repo);
      const sha = await commitFiles(repo.dir, a.branch, a.files, a.message ?? `${a.as}'s change\n`, whoOf(a.as));
      await this.sync(repo);
      return sha;
    });
  }

  /** A person presses *Update branch* on a pull request: main merged into its head (AFK-10412). */
  updateBranch(a: { repo: string; pull: number; as: string }): Promise<string> {
    return this.serial(async () => {
      const repo = this.repo(a.repo);
      const pull = await this.synced(repo, a.pull);
      const sha = await updateBranch(repo.dir, pull.head, pull.base, whoOf(a.as));
      if (!sha) throw new GitHubError(422, "merge conflict between base and head");
      await this.sync(repo);
      return sha;
    });
  }

  /** A person merges a pull request with a method, under the rules as GitHub holds anyone with write access to them. */
  mergeAs(a: { repo: string; pull: number; as: string; method?: MergeMethod; sha?: string }): Promise<MergeResult> {
    return this.serial(() => this.merge(this.repo(a.repo), a.pull, this.person(a.as), { merge_method: a.method ?? "merge", sha: a.sha }));
  }

  /** A person closes a pull request without merging it. */
  close(a: { repo: string; pull: number; as: string }): Promise<Pull> {
    return this.serial(async () => this.closePull(this.pull(this.repo(a.repo), a.pull), this.person(a.as)));
  }

  /**
   * Arms the race: the next merge of a pull request on this repo meets main
   * moved by a person's push of `files`, landed after the client's last read
   * of main and before GitHub takes the merge, so the merge goes onto a main
   * the client didn't read. One merge only.
   */
  race(a: { repo: string; files?: Record<string, string | null>; message?: string; as?: string }): Promise<Race> {
    return this.serial(async () => {
      const repo = this.repo(a.repo);
      repo.race = { files: a.files ?? { [`race-${this.nextId()}.txt`]: "pushed between the read and the merge\n" }, message: a.message ?? "A push to main during the merge\n", as: a.as ?? "racer" };
      return repo.race;
    });
  }

  /** A repo's `owner/name`, lowercased, as a fault names it. */
  private repoKey(name?: string): string {
    const repo = this.repo(name ?? "");
    return `${repo.owner}/${repo.name}`.toLowerCase();
  }

  /** Arm a fault of GitHub's own (`Fault`) on a repo: 502 once, unless said otherwise. */
  fault(a: { repo?: string; on: Fault["on"]; method?: string; path?: string; status?: number; drop?: boolean; times?: number; said?: string }): Fault {
    const f: Fault = { repo: a.on === "app" ? "" : this.repoKey(a.repo), on: a.on, method: a.method?.toUpperCase() ?? null, path: a.path ?? null, status: a.status ?? 502, drop: a.drop ?? false, left: a.times ?? 1, ...(a.said ? { said: a.said } : {}) };
    this.faults.push(f);
    return f;
  }

  /** The armed fault a request meets, taken once, or null: `route` is its path under the repo. */
  faultFor(on: Fault["on"], repo: string, method: string, route: string): Fault | null {
    const f = this.faults.find((x) => x.left > 0 && x.on === on && x.repo === repo.toLowerCase() && (!x.method || x.method === method) && (!x.path || route.startsWith(x.path)));
    if (!f) return null;
    f.left--;
    return f;
  }

  /**
   * Refuse every push to the repo with `words`, as a protected branch's rule
   * or GitHub's refusal of a workflow file a token can't write does: git
   * shows them as the remote's and the push as declined. Null takes the
   * refusal away.
   */
  async refusePushes(a: { repo: string; words: string | null }): Promise<void> {
    const hook = path.join(this.repo(a.repo).dir, "hooks", "pre-receive");
    if (a.words === null) return void (await rm(hook, { force: true }));
    await mkdir(path.dirname(hook), { recursive: true });
    await writeFile(hook, `#!/bin/sh\ncat >/dev/null\ncat >&2 <<'WORDS'\n${a.words}\nWORDS\nexit 1\n`);
    await chmod(hook, 0o755);
  }

  /** The next `reads` reads of the pull request say GitHub is still working out whether it merges. */
  computing(a: { repo: string; pull: number; reads?: number }): Promise<number> {
    return this.serial(async () => (this.pull(this.repo(a.repo), a.pull).computing = a.reads ?? 1));
  }

  // ---- what the REST API does, inside one serial step ----

  /** Opens a pull request from `head` into `base` as `user`. */
  async open(repo: Repo, user: Person, b: { title?: unknown; head?: unknown; base?: unknown; body?: unknown }): Promise<Pull> {
    const missing = ["title", "head", "base"].filter((f) => typeof (b as Record<string, unknown>)[f] !== "string" || !(b as Record<string, string>)[f]);
    if (missing.length) throw new GitHubError(422, "Validation Failed", missing.map((field) => ({ resource: "PullRequest", code: "missing_field", field })));
    const head = String(b.head).replace(new RegExp(`^${repo.owner}:`, "i"), "");
    const base = String(b.base);
    const headSha = await branchSha(repo.dir, head);
    const baseSha = await branchSha(repo.dir, base);
    if (!headSha) throw new GitHubError(422, "Validation Failed", [{ resource: "PullRequest", code: "invalid", field: "head" }]);
    if (!baseSha) throw new GitHubError(422, "Validation Failed", [{ resource: "PullRequest", code: "invalid", field: "base" }]);
    await this.sync(repo);
    if ([...repo.pulls.values()].some((p) => p.state === "open" && p.head === head && p.base === base)) {
      throw new GitHubError(422, "Validation Failed", [{ resource: "PullRequest", code: "custom", message: `A pull request already exists for ${repo.owner}:${head}.` }]);
    }
    if (!(await pullCommits(repo.dir, baseSha, headSha)).length) {
      throw new GitHubError(422, "Validation Failed", [{ resource: "PullRequest", code: "custom", message: `No commits between ${base} and ${head}` }]);
    }
    const at = this.stamp();
    const pull: Pull = {
      number: repo.nextNumber++,
      id: this.nextId(),
      title: String(b.title),
      body: typeof b.body === "string" ? b.body : "",
      user,
      head,
      base,
      headSha,
      pushes: 1,
      state: "open",
      merged: false,
      mergedAt: null,
      mergedBy: null,
      mergeCommitSha: null,
      createdAt: at,
      updatedAt: at,
      closedAt: null,
      reviews: [],
      reviewComments: [],
      comments: [],
      computing: 0,
    };
    repo.pulls.set(pull.number, pull);
    return pull;
  }

  /** Merges as `by`, or throws GitHub's refusal. */
  async merge(repo: Repo, n: number, by: Person, b: { merge_method?: unknown; sha?: unknown; commit_title?: unknown; commit_message?: unknown }): Promise<MergeResult> {
    const method = (b.merge_method ?? "merge") as MergeMethod;
    if (!["merge", "squash", "rebase"].includes(method)) throw new GitHubError(422, "Invalid request.\n\nNo subschema in \"anyOf\" matched.", [{ resource: "PullRequest", field: "merge_method", code: "invalid" }]);
    const pull = this.pull(repo, n);
    if (repo.race && pull.state === "open") {
      const race = repo.race;
      repo.race = null;
      await commitFiles(repo.dir, pull.base, race.files, race.message, whoOf(race.as));
    }
    await this.sync(repo);
    const facts = await this.facts(repo, pull);
    const refusal = mergeRefusal(repo.rules, facts, method, pull.headSha, typeof b.sha === "string" ? b.sha : undefined);
    if (refusal) throw new GitHubError(refusal.status, refusal.message);
    const base = (await branchSha(repo.dir, pull.base))!;
    const commits = await pullCommits(repo.dir, base, pull.headSha);
    const title = typeof b.commit_title === "string" && b.commit_title ? b.commit_title : method === "merge" ? `Merge pull request #${pull.number} from ${repo.owner}/${pull.head}` : `${pull.title} (#${pull.number})`;
    const message =
      typeof b.commit_message === "string" ? b.commit_message : method === "merge" ? pull.title : (await subjects(repo.dir, commits)).map((s) => `* ${s}`).join("\n\n");
    const sha = await mergeCommit(repo.dir, { method, base, head: pull.headSha, title, message, author: whoOf(pull.user.login) });
    if (!sha) throw new GitHubError(405, method === "rebase" ? WORDS.cantRebase : WORDS.notMergeable);
    if (!(await moveBranch(repo.dir, pull.base, sha, base))) throw new GitHubError(409, "Base branch was modified. Review and try the merge again.");
    const at = this.stamp();
    Object.assign(pull, { state: "closed", merged: true, mergedAt: at, closedAt: at, updatedAt: at, mergedBy: by, mergeCommitSha: sha });
    return { sha, merged: true, message: WORDS.merged };
  }

  closePull(pull: Pull, by: Person | null = null): Pull {
    if (pull.state === "open") Object.assign(pull, { state: "closed", closedAt: this.stamp(), updatedAt: this.stamp(), closedBy: by });
    return pull;
  }

  /** Deletes a branch; an open pull request whose head it was closes, as GitHub's do. */
  async deleteBranch(repo: Repo, branch: string): Promise<void> {
    if (!(await branchSha(repo.dir, branch))) throw new GitHubError(422, "Reference does not exist");
    await deleteBranch(repo.dir, branch);
    await this.sync(repo);
  }

  /**
   * Reads each open pull request's head from its branch: a new head is a
   * push, which dismisses the approvals before it where the rules say so; a
   * head branch gone closes the pull request.
   */
  async sync(repo: Repo): Promise<void> {
    for (const pull of repo.pulls.values()) {
      if (pull.state !== "open") continue;
      const sha = await branchSha(repo.dir, pull.head);
      if (!sha) {
        this.closePull(pull);
        continue;
      }
      if (sha === pull.headSha) continue;
      pull.headSha = sha;
      pull.pushes++;
      pull.updatedAt = this.stamp();
      if (inForce(repo.rules).dismissStaleApprovals) for (const r of pull.reviews) if (r.state === "APPROVED") r.state = "DISMISSED";
      const at = repo.queue.findIndex((e) => e.pull === pull.number);
      if (at >= 0) await this.dequeue(repo, at, QUEUE_REASONS.updated);
    }
    for (let at = repo.queue.length - 1; at >= 0; at--) if (this.pull(repo, repo.queue[at].pull).state !== "open") await this.dequeue(repo, at, QUEUE_REASONS.closed);
    await this.progress(repo);
  }

  // ---- auto-merge and the merge queue (AFK-10417) ----

  /** Turns on auto-merge by `method`, as GraphQL's enablePullRequestAutoMerge does, or throws GitHub's refusal. */
  async enableAutoMerge(repo: Repo, n: number, by: Person, method: MergeMethod, expectedHead?: string, commit: { title?: string; message?: string } = {}): Promise<Pull> {
    const pull = await this.synced(repo, n);
    if (!repo.rules.autoMerge) throw new GitHubError(422, WORDS.autoMergeOff);
    if (pull.state !== "open") throw new GitHubError(422, WORDS.closed);
    if (expectedHead && expectedHead !== pull.headSha) throw new GitHubError(422, WORDS.headExpected);
    const off = methodRefusal(repo.rules, method);
    if (off) throw new GitHubError(422, off);
    // GitHub turns auto-merge on only for a pull request that can't merge yet.
    if (mergeability(repo.rules, await this.facts(repo, pull)).mergeable_state === "clean" && !repo.rules.mergeQueue) throw new GitHubError(422, WORDS.cleanStatus);
    pull.autoMerge = { method, by, at: this.stamp(), ...commit };
    await this.progress(repo);
    return pull;
  }

  /** Adds a pull request to main's merge queue, as GraphQL's enqueuePullRequest does, or throws GitHub's refusal. */
  async enqueue(repo: Repo, n: number, by: Person, expectedHead?: string): Promise<QueueEntry> {
    const pull = await this.synced(repo, n);
    const queued = repo.queue.find((e) => e.pull === pull.number);
    if (queued) return queued;
    if (expectedHead && expectedHead !== pull.headSha && pull.state === "open") throw new GitHubError(422, WORDS.headExpected);
    const refused = enqueueRefusal(repo.rules, await this.facts(repo, pull));
    if (refused) throw new GitHubError(422, refused);
    const entry: QueueEntry = { pull: pull.number, head: pull.headSha, base: "", group: "", branch: "", at: this.stamp(), by };
    repo.queue.push(entry);
    if (!(await this.group(repo, repo.queue.length - 1))) throw new GitHubError(422, WORDS.notMergeable);
    await this.progress(repo);
    return entry;
  }

  /** The queue's position of a pull request, 1 for the front, or null where it isn't queued. */
  position(repo: Repo, n: number): number | null {
    const at = repo.queue.findIndex((e) => e.pull === n);
    return at < 0 ? null : at + 1;
  }

  /** The queue removes a pull request with `reason`, as GitHub's does when its required checks time out on the queue's branch. */
  queueRemove(a: { repo: string; pull: number; reason?: string }): Promise<Removal> {
    return this.serial(async () => {
      const repo = this.repo(a.repo);
      const at = repo.queue.findIndex((e) => e.pull === Number(a.pull));
      if (at < 0) throw new GitHubError(422, `pull request #${a.pull} isn't in the merge queue`);
      return this.dequeue(repo, at, a.reason ?? QUEUE_REASONS.timedOut);
    });
  }

  /** Builds entry `at`'s commit on the queue's branch, onto main or the entry ahead; one that can't merge leaves the queue. */
  private async group(repo: Repo, at: number): Promise<boolean> {
    const entry = repo.queue[at];
    const pull = this.pull(repo, entry.pull);
    const base = at === 0 ? (await branchSha(repo.dir, pull.base))! : repo.queue[at - 1].group;
    // Each build a commit of its own, as GitHub's are, so a check that reported on an earlier build never counts for this one.
    this.queueClock = Math.max(Math.floor(this.now() / 1000), this.queueClock + 1);
    const sha = await mergeCommit(repo.dir, { method: repo.rules.queueMethod, base, head: entry.head, title: `${pull.title} (#${pull.number})`, message: "", author: whoOf(pull.user.login), committedAt: `@${this.queueClock} +0000` });
    if (entry.branch) await deleteBranch(repo.dir, entry.branch);
    if (!sha) {
      repo.queue.splice(at, 1);
      this.removed(pull, QUEUE_REASONS.conflict, "");
      return false;
    }
    entry.base = base;
    entry.group = sha;
    entry.branch = `gh-readonly-queue/${pull.base}/pr-${pull.number}-${entry.head}`;
    await moveBranch(repo.dir, entry.branch, sha, null);
    return true;
  }

  /** Takes entry `at` out of the queue with `reason` and rebuilds the entries behind it. */
  private async dequeue(repo: Repo, at: number, reason: string): Promise<Removal> {
    const [entry] = repo.queue.splice(at, 1);
    if (entry.branch) await deleteBranch(repo.dir, entry.branch);
    const removal = this.removed(this.pull(repo, entry.pull), reason, entry.group);
    for (let i = at; i < repo.queue.length; i++) if (!(await this.group(repo, i))) i--;
    return removal;
  }

  private removed(pull: Pull, reason: string, group: string): Removal {
    const r: Removal = { reason, at: this.stamp(), group };
    (pull.removals ??= []).push(r);
    return r;
  }

  /**
   * What GitHub does between reads: the queue removes an entry a required
   * check failed for on the queue's branch and merges its front once every
   * required check passed there, and auto-merge merges a pull request as
   * soon as the rules allow.
   */
  private async progress(repo: Repo): Promise<void> {
    if (repo.busy) return;
    repo.busy = true;
    try {
      for (let moved = true; moved; ) {
        moved = false;
        for (let at = 0; at < repo.queue.length; at++) {
          const checks = checksAt(repo, repo.queue[at].group);
          if (inForce(repo.rules).requiredChecks.some((name) => checks.get(name) === "fail")) {
            await this.dequeue(repo, at, QUEUE_REASONS.failed);
            moved = true;
            break;
          }
        }
        const front = repo.queue[0];
        if (!moved && front && inForce(repo.rules).requiredChecks.every((name) => checksAt(repo, front.group).get(name) === "pass")) {
          const pull = this.pull(repo, front.pull);
          if (!(await moveBranch(repo.dir, pull.base, front.group, front.base))) {
            if (await this.group(repo, 0)) for (let i = 1; i < repo.queue.length; i++) if (!(await this.group(repo, i))) i--;
          } else {
            repo.queue.shift();
            await deleteBranch(repo.dir, front.branch);
            const at = this.stamp();
            Object.assign(pull, { state: "closed", merged: true, mergedAt: at, closedAt: at, updatedAt: at, mergedBy: this.person("github-merge-queue[bot]"), mergeCommitSha: front.group });
          }
          moved = true;
        }
        for (const pull of repo.pulls.values()) {
          if (pull.state !== "open" || !pull.autoMerge) continue;
          if (mergeRefusal(repo.rules, await this.facts(repo, pull), pull.autoMerge.method, pull.headSha)) continue;
          await this.merge(repo, pull.number, pull.autoMerge.by, { merge_method: pull.autoMerge.method, sha: pull.headSha, commit_title: pull.autoMerge.title, commit_message: pull.autoMerge.message });
          moved = true;
        }
      }
    } finally {
      repo.busy = false;
    }
  }

  async synced(repo: Repo, n: number): Promise<Pull> {
    await this.sync(repo);
    return this.pull(repo, n);
  }

  /** The pull request's facts as the rules read them now. */
  async facts(repo: Repo, pull: Pull): Promise<PullFacts> {
    const base = await branchSha(repo.dir, pull.base);
    const open = pull.state === "open" && !!base;
    const latest = new Map<string, Review>();
    for (const r of pull.reviews) if (r.state !== "COMMENTED" && r.user.login !== pull.user.login) latest.set(r.user.login, r);
    const reviews = [...latest.values()];
    return {
      open,
      computing: pull.computing > 0,
      conflicts: open ? (await mergedTree(repo.dir, base!, pull.headSha)) === null : false,
      behind: open ? !(await contains(repo.dir, pull.headSha, base!)) : false,
      approvals: reviews.filter((r) => r.state === "APPROVED").length,
      changesRequested: reviews.some((r) => r.state === "CHANGES_REQUESTED"),
      checks: checksAt(repo, pull.headSha),
    };
  }

  /** The pull request as a read sees it: mergeability, and the test merge while it is open. */
  async read(repo: Repo, pull: Pull) {
    const facts = await this.facts(repo, pull);
    if (pull.computing > 0) pull.computing--;
    const baseSha = await branchSha(repo.dir, pull.base);
    const testSha = facts.open && !facts.conflicts ? await testMerge(repo.dir, baseSha!, pull.headSha, `@${Math.floor(Date.parse(pull.createdAt) / 1000)} +0000`) : null;
    return { pull, baseSha, ...mergeability(repo.rules, facts), mergeCommitSha: pull.merged ? pull.mergeCommitSha : testSha };
  }

  private async shaFor(repo: Repo, a: { sha?: string; pull?: number; queue?: number }): Promise<string> {
    if (a.sha) return a.sha;
    if (a.queue !== undefined) {
      const entry = repo.queue.find((e) => e.pull === Number(a.queue));
      if (!entry) throw new GitHubError(422, `pull request #${a.queue} isn't in the merge queue`);
      return entry.group;
    }
    if (a.pull !== undefined) return (await this.synced(repo, a.pull)).headSha;
    throw new GitHubError(422, "name a sha or a pull request");
  }
}

/** The reasons the stand-in's queue gives for removing a pull request (AFK-10417). GitHub's own words are unconfirmed until AFK-10419 reads them. */
export const QUEUE_REASONS = {
  failed: "failed status checks",
  timedOut: "the required status checks timed out",
  conflict: "a merge conflict",
  updated: "the pull request was updated",
  closed: "the pull request was closed",
};

/** Each check at a commit by name, the latest check run and the latest status of each, the worse of the two where both report. */
export function checksAt(repo: Repo, sha: string): Map<string, CheckState> {
  const out = new Map<string, CheckState>();
  const worse = (name: string, s: CheckState) => {
    const was = out.get(name);
    out.set(name, was === "fail" || s === "fail" ? "fail" : was === "pending" || s === "pending" ? "pending" : "pass");
  };
  const runs = new Map<string, CheckRun>();
  for (const r of repo.checkRuns) if (r.headSha === sha) runs.set(r.name, r);
  for (const r of runs.values()) worse(r.name, r.status !== "completed" ? "pending" : PASSING.has(r.conclusion ?? "") ? "pass" : "fail");
  const statuses = new Map<string, CommitStatus>();
  for (const s of repo.statuses) if (s.sha === sha) statuses.set(s.context, s);
  for (const s of statuses.values()) worse(s.context, s.state === "success" ? "pass" : s.state === "pending" ? "pending" : "fail");
  return out;
}
