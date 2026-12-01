import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { MergeMethod } from "./rules";

/**
 * The git the GitHub stand-in does on its bare repos (AFK-10410), all of it
 * plumbing, so no worktree is checked out: a person's commit written from
 * files, the test merge, and the three merge methods as GitHub makes them.
 * A rebase or squash is written by GitHub as committer, keeping each
 * commit's author and message, as GitHub's own merges do.
 */

export type Who = { name: string; email: string };

/** GitHub's committer on the commits its merges write. */
export const GITHUB: Who = { name: "GitHub", email: "noreply@github.com" };

type Run = { out: string; code: number; err: string };

/** git in `dir`, with `input` on stdin and `env` beside a clean config: never throws, so a conflict reads as its exit code. */
export function git(dir: string, args: string[], opts: { input?: string; env?: Record<string, string> } = {}): Promise<Run> {
  return new Promise((resolve) => {
    const child = execFile(
      "git",
      args,
      { cwd: dir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", ...opts.env } },
      (e, out, err) => resolve({ out: String(out), err: String(err), code: e ? (typeof (e as { code?: unknown }).code === "number" ? ((e as { code: number }).code) : 1) : 0 }),
    );
    if (opts.input !== undefined) child.stdin?.end(opts.input);
  });
}

/** git's output, trimmed, or a throw naming what it said. */
async function ok(dir: string, args: string[], opts?: { input?: string; env?: Record<string, string> }): Promise<string> {
  const r = await git(dir, args, opts);
  if (r.code !== 0) throw new Error(`git ${args[0]}: ${r.err.trim() || r.out.trim()}`);
  return r.out.trim();
}

/** The commit a branch points at, or null where there is no such branch. */
export async function branchSha(dir: string, branch: string): Promise<string | null> {
  const r = await git(dir, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`]);
  return r.code === 0 ? r.out.trim() : null;
}

/** Every branch and the commit it points at. */
export async function branches(dir: string): Promise<Map<string, string>> {
  const out = await ok(dir, ["for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads"]);
  return new Map(out ? out.split("\n").map((l) => l.split(" ") as [string, string]) : []);
}

/** Moves `branch` to `sha`, only where it still points at `from` (null: only where it doesn't exist yet). */
export async function moveBranch(dir: string, branch: string, sha: string, from: string | null): Promise<boolean> {
  const r = await git(dir, ["update-ref", `refs/heads/${branch}`, sha, from ?? "0".repeat(40)]);
  return r.code === 0;
}

export async function deleteBranch(dir: string, branch: string): Promise<void> {
  await ok(dir, ["update-ref", "-d", `refs/heads/${branch}`]);
}

const dated = (who: Who, role: "AUTHOR" | "COMMITTER", date?: string): Record<string, string> => ({
  [`GIT_${role}_NAME`]: who.name,
  [`GIT_${role}_EMAIL`]: who.email,
  ...(date ? { [`GIT_${role}_DATE`]: date } : {}),
});

/** Writes a commit on `branch` changing `files` (a null content deletes the path; none, an empty commit), by `who`, and moves the branch to it. */
export async function commitFiles(dir: string, branch: string, files: Record<string, string | null>, message: string, who: Who): Promise<string> {
  const tip = await branchSha(dir, branch);
  const scratch = await mkdtemp(path.join(tmpdir(), "gh-stand-in-"));
  try {
    const env = { GIT_INDEX_FILE: path.join(scratch, "index") };
    if (tip) await ok(dir, ["read-tree", tip], { env });
    const written = Object.entries(files).filter((e): e is [string, string] => e[1] !== null);
    const blobs: string[] = [];
    if (written.length) {
      const paths = await Promise.all(written.map(async ([, content], i) => {
        const p = path.join(scratch, `blob-${i}`);
        await writeFile(p, content);
        return p;
      }));
      blobs.push(...(await ok(dir, ["hash-object", "-w", "--stdin-paths"], { input: paths.join("\n") + "\n" })).split("\n"));
    }
    const lines = [
      ...Object.entries(files).filter(([, c]) => c === null).map(([p]) => `0 ${"0".repeat(40)}\t${p}`),
      ...written.map(([p], i) => `100644 ${blobs[i]}\t${p}`),
    ];
    // No files is an empty commit, as a person's `git commit --allow-empty` makes (AFK-10416).
    if (lines.length) await ok(dir, ["update-index", "--index-info"], { input: lines.join("\n") + "\n", env });
    const tree = await ok(dir, ["write-tree"], { env });
    const sha = await ok(dir, ["commit-tree", tree, ...(tip ? ["-p", tip] : []), "-F", "-"], { input: message, env: { ...dated(who, "AUTHOR"), ...dated(who, "COMMITTER") } });
    if (!(await moveBranch(dir, branch, sha, tip))) throw new Error(`${branch} moved while a commit was written on it`);
    return sha;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** The tree merging `theirs` into `ours` makes, or null where they conflict. */
export async function mergedTree(dir: string, ours: string, theirs: string, base?: string): Promise<string | null> {
  const r = await git(dir, ["merge-tree", "--write-tree", ...(base ? [`--merge-base=${base}`] : []), ours, theirs]);
  return r.code === 0 ? r.out.trim().split("\n")[0] : null;
}

/** Whether `ancestor` is in `of`'s history. */
export async function contains(dir: string, of: string, ancestor: string): Promise<boolean> {
  return (await git(dir, ["merge-base", "--is-ancestor", ancestor, of])).code === 0;
}

/** The commits a pull request brings: those of `head` not in `base`, oldest first, merges left out as a rebase leaves them. */
export async function pullCommits(dir: string, base: string, head: string): Promise<string[]> {
  const out = await ok(dir, ["rev-list", "--reverse", "--topo-order", "--no-merges", `${base}..${head}`]);
  return out ? out.split("\n") : [];
}

/** A commit's author, author date and whole message, as they were written. */
async function readCommit(dir: string, sha: string): Promise<{ author: Who; date: string; message: string; parent: string | null }> {
  const raw = await git(dir, ["cat-file", "commit", sha]);
  if (raw.code !== 0) throw new Error(`git cat-file: ${raw.err.trim()}`);
  const split = raw.out.indexOf("\n\n");
  const head = raw.out.slice(0, split).split("\n");
  const author = /^author (.*) <(.*)> (\d+ [+-]\d{4})$/.exec(head.find((l) => l.startsWith("author ")) ?? "");
  const parent = head.find((l) => l.startsWith("parent "))?.slice(7) ?? null;
  if (!author) throw new Error(`commit ${sha} names no author`);
  return { author: { name: author[1], email: author[2] }, date: `@${author[3]}`, message: raw.out.slice(split + 2), parent };
}

/**
 * The test merge GitHub keeps for an open pull request, `merge_commit_sha`:
 * the head merged into the base, dated at `date` so an unchanged pair reads
 * the same commit every time. Null where they conflict.
 */
export async function testMerge(dir: string, base: string, head: string, date: string): Promise<string | null> {
  const tree = await mergedTree(dir, base, head);
  if (!tree) return null;
  return ok(dir, ["commit-tree", tree, "-p", base, "-p", head, "-m", `Merge ${head} into ${base}`], { env: { ...dated(GITHUB, "AUTHOR", date), ...dated(GITHUB, "COMMITTER", date) } });
}

export type MergeInput = { method: MergeMethod; base: string; head: string; title: string; message: string; author: Who; committedAt?: string };

/**
 * The commit a merge makes onto `base`, as GitHub writes it, or null where it
 * can't: a rebase replays each of the pull request's commits onto the base,
 * keeping its author and message, with GitHub as committer; a squash writes
 * one commit of the merged tree by the pull request's author; a merge commit
 * has the base and the head as parents.
 */
export async function mergeCommit(dir: string, m: MergeInput): Promise<string | null> {
  const committer = dated(GITHUB, "COMMITTER", m.committedAt);
  if (m.method === "rebase") {
    let onto = m.base;
    for (const sha of await pullCommits(dir, m.base, m.head)) {
      const c = await readCommit(dir, sha);
      const tree = await mergedTree(dir, onto, sha, c.parent ?? undefined);
      if (!tree) return null;
      onto = await ok(dir, ["commit-tree", tree, "-p", onto, "-F", "-"], { input: c.message, env: { ...dated(c.author, "AUTHOR", c.date), ...committer } });
    }
    return onto;
  }
  const tree = await mergedTree(dir, m.base, m.head);
  if (!tree) return null;
  const parents = m.method === "merge" ? ["-p", m.base, "-p", m.head] : ["-p", m.base];
  const message = m.message ? `${m.title}\n\n${m.message}\n` : `${m.title}\n`;
  return ok(dir, ["commit-tree", tree, ...parents, "-F", "-"], { input: message, env: { ...dated(m.author, "AUTHOR"), ...committer } });
}

/**
 * GitHub's *Update branch*: a merge commit of `base` into `head`'s branch,
 * the head its first parent, by `who`, and the branch moved to it. Null
 * where they conflict, as GitHub then offers no button.
 */
export async function updateBranch(dir: string, head: string, base: string, who: Who): Promise<string | null> {
  const [ours, theirs] = await Promise.all([branchSha(dir, head), branchSha(dir, base)]);
  if (!ours || !theirs) return null;
  const tree = await mergedTree(dir, ours, theirs);
  if (!tree) return null;
  const sha = await ok(dir, ["commit-tree", tree, "-p", ours, "-p", theirs, "-F", "-"], { input: `Merge branch '${base}' into ${head}\n`, env: { ...dated(who, "AUTHOR"), ...dated(who, "COMMITTER") } });
  if (!(await moveBranch(dir, head, sha, ours))) throw new Error(`${head} moved while it was brought up to date`);
  return sha;
}

/** Each commit's subject, oldest first, as a squash's message lists them. */
export async function subjects(dir: string, shas: string[]): Promise<string[]> {
  if (!shas.length) return [];
  return (await ok(dir, ["log", "--no-walk=unsorted", "--format=%s", ...shas])).split("\n");
}

/** A new bare repo with main as its default branch. */
export async function initBare(dir: string): Promise<void> {
  await ok(path.dirname(dir), ["init", "-q", "--bare", "-b", "main", dir]);
  await ok(dir, ["config", "http.receivepack", "true"]);
}
