import { execFile } from "node:child_process";
import { CHILD_OUTPUT_BYTES, rethrowNamed } from "./child-output";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { parseRepoUrl } from "./repo-path";
import { normalizeRef, refPattern } from "./refs";
import { type Product } from "./domain/products";
import { PR_SCAN_LIMIT, type ReferenceGap } from "./domain/references";
import { nudge } from "./live";
import { behindRequest } from "./request-note";
import { FAILED_MS, refStamp } from "./ref-stamp";

const execFileAsync = promisify(execFile);

/**
 * A product's repos, read once and turned into `ref → commits` and
 * `ref → pull requests`.
 *
 * The index belongs to the *product*, not to a todo: one `git log` answers
 * for all 42 of this board's todos, and the scan that produced it is the same
 * scan whichever todo you opened. Per todo would be N todos × repos
 * subprocesses to answer one question each.
 *
 * Derived and never stored, the same doctrine as `running` and `cloned`, and
 * it lives on `globalThis` so a dev-server recompile does not orphan it. The
 * price is that it does not survive a platform restart, and the first todo
 * opened afterwards pays the scan behind the "Checking…" row. That is the
 * design's own first state, not a regression.
 *
 * This module knows about products, repos, git and gh, and nothing about
 * todos: it maps refs to things, and what a ref *is* is somebody else's
 * question.
 */

/** Both subprocesses. Long enough for a real history, short enough to notice. */
const SUBPROCESS_TIMEOUT_MS = 10_000;

/** How long a `gh` answer stands before a refresh asks again. */
const PULLS_TTL_MS = 60_000;

export interface IndexedCommit {
  repo: string;
  /** Full sha; the row shows the first 7. */
  sha: string;
  subject: string;
  /** Committer date, ISO. */
  at: string;
  /** null when the repo has no remote — the row is muted and unlinked. */
  href: string | null;
}

export interface IndexedPull {
  repo: string;
  number: number;
  title: string;
  /** draft outranks open: a draft PR reads as draft, not as open. */
  state: "merged" | "open" | "closed" | "draft";
  /** Where it sits in the trail: mergedAt when it merged, else createdAt. */
  at: string;
  url: string;
}

export interface ReferenceIndex {
  /** Uppercased ref → commits naming it, newest first. */
  commits: Map<string, IndexedCommit[]>;
  /** Uppercased ref → pull requests naming it, newest first. */
  pulls: Map<string, IndexedPull[]>;
  gaps: ReferenceGap[];
}

/** One repo's slice of the index, and everything that makes it stale. */
interface RepoEntry {
  /** The checkout's ref stamp (`ref-stamp.ts`), or sha1 of `git for-each-ref` where none can be had — changes when any ref moves. */
  digest: string;
  /** The prefixes the commits were parsed under; a change is staleness. */
  prefixKey: string;
  commits: Map<string, IndexedCommit[]>;
  /** null when `gh` has never answered for this repo. */
  pulls: Map<string, IndexedPull[]> | null;
  /** When `gh` last answered, as epoch ms; null when it never has. */
  pullsFetchedAt: number | null;
  /** Whether that answer reached the scan's limit, so its gap shows until the next answer. */
  pullsTruncated: boolean;
  /** When the commits' scan last threw, as epoch ms; null since it last answered. */
  commitsFailedAt: number | null;
  /** When `gh` last failed, as epoch ms; null since it last answered. */
  pullsFailedAt: number | null;
  gaps: ReferenceGap[];
}

const g = globalThis as unknown as {
  __afkReferenceIndex?: Map<string, Map<string, RepoEntry>>;
  __afkReferenceScans?: Map<string, Promise<void>>;
};

/** productId → repo name → entry. */
const snapshots = (g.__afkReferenceIndex ??= new Map<string, Map<string, RepoEntry>>());
/** productId → the one refresh in flight, so three tabs start one scan. */
const scans = (g.__afkReferenceScans ??= new Map<string, Promise<void>>());

/**
 * This product's index as it stands right now, plus whether it has one yet.
 *
 * Never awaits. An empty index with scan "running" is an answer the pane is
 * built to render, and a settled index is served while its refresh runs
 * behind — which is what keeps a hung `gh` from holding up rows already in
 * hand. `scan` says whether the *first* answer is complete, never whether a
 * refresh is happening, or the "Checking…" row would flash on every poll.
 *
 * `prefixes` are the chosen todo prefixes: the parse cannot find a ref under
 * a prefix it has not heard of, so a prefix added since the index was built
 * counts as staleness.
 */
export function indexFor(
  product: Product,
  prefixes: readonly string[],
): { index: ReferenceIndex; scan: "running" | "settled" } {
  const entries = snapshots.get(product.id);
  if (!scans.has(product.id)) {
    // Behind the look that began it (AFK-2349): what it forks is counted as
    // the route's `behind`, never as the look's own, since nothing awaits it.
    const running = behindRequest(() => refreshProduct(product, prefixes)).finally(() => {
      scans.delete(product.id);
    });
    scans.set(product.id, running);
    // Nothing awaits this, so an unhandled rejection would take the process
    // down. Every real failure is already recorded as a gap; this catches
    // only what refreshProduct itself could not.
    running.catch(() => {});
  }
  return { index: merge(entries), scan: entries ? "settled" : "running" };
}

/** The refresh in flight for a product, if any: what a test awaits to read what a look began. */
export function refreshing(productId: string): Promise<void> | undefined {
  return scans.get(productId);
}

/** Every repo's slice folded into the two maps and one gap list, newest first. */
function merge(entries: Map<string, RepoEntry> | undefined): ReferenceIndex {
  const index: ReferenceIndex = { commits: new Map(), pulls: new Map(), gaps: [] };
  if (!entries) return index;
  for (const entry of entries.values()) {
    absorb(index.commits, entry.commits);
    if (entry.pulls) absorb(index.pulls, entry.pulls);
    index.gaps.push(...entry.gaps);
  }
  for (const list of index.commits.values()) list.sort(newestFirst);
  for (const list of index.pulls.values()) list.sort(newestFirst);
  return index;
}

function absorb<T>(into: Map<string, T[]>, from: Map<string, T[]>): void {
  for (const [ref, items] of from) {
    const list = into.get(ref);
    if (list) list.push(...items);
    else into.set(ref, [...items]);
  }
}

function newestFirst(a: { at: string }, b: { at: string }): number {
  return b.at.localeCompare(a.at);
}

/**
 * Every repo of this product, refreshed. One repo failing never stops
 * another: each returns an entry, gaps and all.
 *
 * An archived repo that still has a checkout is read too (AFK-147): archiving
 * keeps a repo's history, and the commits that name a todo are the part of it
 * a todo shows. One without a checkout is left out rather than reported as a
 * gap on every todo — nobody is going to clone a retired repo to fill it.
 */
async function refreshProduct(
  product: Product,
  prefixes: readonly string[],
): Promise<void> {
  const previous = snapshots.get(product.id);
  const prefixKey = [...prefixes].sort().join(",");
  const entries = new Map<string, RepoEntry>();
  const readable = [...product.repos, ...product.archivedRepos.filter((repo) => repo.cloned)];
  await Promise.all(
    readable.map(async (repo) => {
      entries.set(
        repo.name,
        await refreshRepo(repo, prefixKey, prefixes, previous?.get(repo.name)),
      );
    }),
  );
  snapshots.set(product.id, entries);
  // The index is in no table, so a refresh that moved it says so by hand
  // (ADR 0032): an open pane hears of it, and a memoised read that showed
  // the old index is recomputed (ADR 0062).
  if (moved(previous, entries)) nudge();
}

/** Whether a refresh changed what the index answers. */
function moved(previous: Map<string, RepoEntry> | undefined, next: Map<string, RepoEntry>): boolean {
  if (!previous || previous.size !== next.size) return true;
  for (const [name, entry] of next) {
    const was = previous.get(name);
    // Commits are rescanned only when a ref moved, so the digest says it;
    // a repo with no checkout makes fresh empty maps every time, which is
    // why identity is no guide.
    if (!was || was.digest !== entry.digest || was.prefixKey !== entry.prefixKey) return true;
    if (was.pullsFetchedAt !== entry.pullsFetchedAt && JSON.stringify([...(was.pulls ?? [])]) !== JSON.stringify([...(entry.pulls ?? [])])) return true;
    if (JSON.stringify(was.gaps) !== JSON.stringify(entry.gaps)) return true;
  }
  return false;
}

/**
 * One repo. The whole of the freshness rule lives here: commits are rescanned
 * only when a ref actually moved (or the prefixes changed), pull requests on
 * a TTL of their own.
 *
 * Two clocks rather than one, deliberately. A single TTL would either run a
 * full `git log` on a timer or leave a commit made a second ago invisible for
 * the rest of the window. Whether a ref moved is asked every time, and asked
 * without a fork (`refStamp`, AFK-2349), so a look with no ref moved starts
 * no process; `gh` is a network call with no such test, so it keeps its TTL.
 *
 * Every failure is a gap and the previous answer stands: a `git log` that
 * throws keeps the commits it had, and the stamp they were read under, a
 * `gh` that throws keeps the pull requests it had. A failure stands
 * `FAILED_MS`, its gap shown all that time, and is then asked again, so a
 * missing `gh`, as on a hub, forks once a minute rather than on every look
 * (AFK-2349). Nothing here rejects.
 */
async function refreshRepo(
  repo: Product["repos"][number],
  prefixKey: string,
  prefixes: readonly string[],
  previous: RepoEntry | undefined,
): Promise<RepoEntry> {
  const empty: RepoEntry = {
    digest: "",
    prefixKey,
    commits: new Map(),
    pulls: null,
    pullsFetchedAt: null,
    pullsTruncated: false,
    commitsFailedAt: null,
    pullsFailedAt: null,
    gaps: [],
  };
  if (!repo.cloned) {
    return {
      ...empty,
      gaps: [
        { repo: repo.name, what: "commits", why: "no_checkout" },
        { repo: repo.name, what: "pull_requests", why: "no_checkout" },
      ],
    };
  }

  const now = Date.now();
  const gaps: ReferenceGap[] = [];
  // What the commits were read under, which a failed scan leaves as it was.
  let digest = previous?.digest ?? "";
  let scannedKey = previous?.prefixKey ?? prefixKey;
  let commits = previous?.commits ?? new Map<string, IndexedCommit[]>();
  let commitsFailedAt = previous?.commitsFailedAt ?? null;
  if (commitsFailedAt !== null && now - commitsFailedAt < FAILED_MS) {
    gaps.push({ repo: repo.name, what: "commits", why: "scan_failed" });
  } else {
    try {
      // The stamp before the scan it keys: a ref that moves during the scan moves it again.
      const stamp = await refDigest(repo.localPath);
      if (stamp !== digest || prefixKey !== scannedKey || commitsFailedAt !== null) {
        commits = await scanCommits(repo.localPath, repo.name, repo.remoteUrl, prefixes);
      }
      digest = stamp;
      scannedKey = prefixKey;
      commitsFailedAt = null;
    } catch {
      // An empty repo (no refs yet) lands here too, which is why the previous
      // commits stand rather than being cleared.
      commitsFailedAt = now;
      gaps.push({ repo: repo.name, what: "commits", why: "scan_failed" });
    }
  }

  if (!repo.remoteUrl) {
    // A checkout with no remote still has commits — those rows render, muted
    // and unlinked. Only the pull requests genuinely could not be looked at.
    return {
      digest,
      prefixKey: scannedKey,
      commits,
      pulls: null,
      pullsFetchedAt: null,
      pullsTruncated: false,
      commitsFailedAt,
      pullsFailedAt: null,
      gaps: [...gaps, { repo: repo.name, what: "pull_requests", why: "no_remote" }],
    };
  }

  let pulls = previous?.pulls ?? null;
  let pullsFetchedAt = previous?.pullsFetchedAt ?? null;
  let pullsTruncated = previous?.pullsTruncated ?? false;
  let pullsFailedAt = previous?.pullsFailedAt ?? null;
  const due = pullsFailedAt !== null
    ? now - pullsFailedAt >= FAILED_MS
    : pullsFetchedAt === null || now - pullsFetchedAt > PULLS_TTL_MS;
  if (due) {
    try {
      const scanned = await scanPulls(repo.localPath, repo.name, prefixes);
      pulls = scanned.byRef;
      pullsFetchedAt = Date.now();
      pullsFailedAt = null;
      // Exactly the limit means the oldest were almost certainly dropped.
      // A cap that says so beats a cap that reads as a complete answer.
      pullsTruncated = scanned.count === PR_SCAN_LIMIT;
    } catch {
      pullsFailedAt = Date.now();
    }
  }
  if (pullsFailedAt !== null) gaps.push({ repo: repo.name, what: "pull_requests", why: "forge_unavailable" });
  else if (pullsTruncated) gaps.push({ repo: repo.name, what: "pull_requests", why: "truncated" });

  return { digest, prefixKey: scannedKey, commits, pulls, pullsFetchedAt, pullsTruncated, commitsFailedAt, pullsFailedAt, gaps };
}

/**
 * Freshness: the ref stamp, read with no fork. Only where the checkout's git
 * directory can't be read does it ask git, sorted by refname by default so
 * the output is deterministic.
 */
async function refDigest(cwd: string): Promise<string> {
  const stamp = await refStamp(cwd);
  if (stamp !== null) return stamp;
  const { stdout } = await execFileAsync(
    "git",
    ["for-each-ref", "--format=%(objectname)"],
    { cwd, timeout: SUBPROCESS_TIMEOUT_MS },
  );
  return createHash("sha1").update(stdout).digest("hex");
}

/**
 * `--all`, because a commit counts when it is made, not when it lands: work
 * on a session's own branch is part of this todo's trail before it merges.
 *
 * 0x1f between fields and 0x1e between records, because a commit body has
 * newlines in it and any line-oriented format would split one record into
 * several.
 */
async function scanCommits(
  cwd: string,
  repo: string,
  remoteUrl: string | null,
  prefixes: readonly string[],
): Promise<Map<string, IndexedCommit[]>> {
  const { stdout } = await execFileAsync(
    "git",
    ["log", "--all", "--format=%H%x1f%s%x1f%b%x1f%cI%x1e"],
    { cwd, timeout: SUBPROCESS_TIMEOUT_MS, maxBuffer: CHILD_OUTPUT_BYTES },
  ).catch(rethrowNamed);
  return parseCommitLog(stdout, repo, remoteUrl, prefixes).byRef;
}

/**
 * `cwd` is the checkout, so `gh` resolves owner/repo from the remote itself —
 * afk never builds a GitHub URL for this and never holds a token.
 */
async function scanPulls(
  cwd: string,
  repo: string,
  prefixes: readonly string[],
): Promise<{ byRef: Map<string, IndexedPull[]>; count: number }> {
  const { stdout } = await execFileAsync(
    "gh",
    [
      "pr", "list",
      "--state", "all",
      "--limit", String(PR_SCAN_LIMIT),
      "--json", "number,title,body,state,isDraft,url,createdAt,mergedAt",
    ],
    { cwd, timeout: SUBPROCESS_TIMEOUT_MS, maxBuffer: CHILD_OUTPUT_BYTES },
  ).catch(rethrowNamed);
  const { pulls, byRef } = parsePullList(stdout, repo, prefixes);
  return { byRef, count: pulls.length };
}

/* ---------- the parsers ---------- */

/*
 * Both are pure and both are exported, because they are the whole of what is
 * worth testing here and neither needs a subprocess to run. Both find refs
 * with `refPattern` — the same factory remarkRefs uses, so what auto-links in
 * prose and what indexes from a commit message are one rule.
 */

/** Every distinct ref named anywhere in a piece of text, uppercased. */
function refsIn(text: string, prefixes: readonly string[]): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(refPattern(prefixes))) {
    found.add(normalizeRef(match[0]));
  }
  return [...found];
}

function index<T>(items: T[], refsOf: (item: T) => string[]): Map<string, T[]> {
  const byRef = new Map<string, T[]>();
  for (const item of items) {
    for (const ref of refsOf(item)) {
      const list = byRef.get(ref);
      if (list) list.push(item);
      else byRef.set(ref, [item]);
    }
  }
  return byRef;
}

/**
 * Split the record stream and pull every ref out of each subject and body.
 *
 * A commit reachable from several refs is one row — `--all` walks each ref
 * and git already dedupes by sha, but a malformed record never becomes one.
 * A commit naming two refs appears under both.
 */
export function parseCommitLog(
  stdout: string,
  repo: string,
  remoteUrl: string | null,
  prefixes: readonly string[],
): { commits: IndexedCommit[]; byRef: Map<string, IndexedCommit[]> } {
  const base = remoteUrl ? commitHrefBase(remoteUrl) : null;
  const seen = new Set<string>();
  const commits: IndexedCommit[] = [];
  const refsBySha = new Map<string, string[]>();
  for (const record of stdout.split("\x1e")) {
    const [sha, subject, body, at] = record.replace(/^\n/, "").split("\x1f");
    if (!sha || !at || seen.has(sha)) continue;
    seen.add(sha);
    const refs = refsIn(`${subject ?? ""} ${body ?? ""}`, prefixes);
    if (refs.length === 0) continue;
    refsBySha.set(sha, refs);
    commits.push({
      repo,
      sha,
      subject: subject ?? "",
      at,
      href: base ? `${base}/commit/${sha}` : null,
    });
  }
  return { commits, byRef: index(commits, (c) => refsBySha.get(c.sha) ?? []) };
}

/**
 * The same for `gh`'s JSON: refs come from title and body, and draft outranks
 * open — a draft pull request reads as draft, not as open.
 *
 * A PR sits in the trail where it merged, so `mergedAt` wins over `createdAt`
 * when it has one: that is what puts it between the commits it carried.
 */
export function parsePullList(
  json: string,
  repo: string,
  prefixes: readonly string[],
): { pulls: IndexedPull[]; byRef: Map<string, IndexedPull[]> } {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return { pulls: [], byRef: new Map() };
  }
  if (!Array.isArray(raw)) return { pulls: [], byRef: new Map() };
  const pulls: IndexedPull[] = [];
  const refsByNumber = new Map<number, string[]>();
  for (const item of raw as GhPull[]) {
    if (typeof item?.number !== "number") continue;
    const refs = refsIn(`${item.title ?? ""} ${item.body ?? ""}`, prefixes);
    if (refs.length === 0) continue;
    refsByNumber.set(item.number, refs);
    pulls.push({
      repo,
      number: item.number,
      title: item.title ?? "",
      state: pullState(item),
      at: item.mergedAt || item.createdAt || "",
      url: item.url ?? "",
    });
  }
  return { pulls, byRef: index(pulls, (p) => refsByNumber.get(p.number) ?? []) };
}

/** What `gh pr list --json` hands back, of the fields asked for. */
interface GhPull {
  number: number;
  title?: string;
  body?: string;
  state?: string;
  isDraft?: boolean;
  url?: string;
  createdAt?: string;
  mergedAt?: string | null;
}

function pullState(pull: GhPull): IndexedPull["state"] {
  // gh reports a draft as OPEN with isDraft set, and a merged PR as MERGED.
  if (pull.state === "MERGED") return "merged";
  if (pull.state === "CLOSED") return "closed";
  return pull.isDraft ? "draft" : "open";
}

/** `https://<host>/<owner>/<name>`, from whatever shape the remote is written in. */
function commitHrefBase(remoteUrl: string): string | null {
  const { host, owner, name } = parseRepoUrl(remoteUrl);
  return host ? `https://${host}/${owner}/${name}` : null;
}
