import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

/* ---------------------------------------------------------------------------
 * The commit a checkout's HEAD is at, read from its files (AFK-2270): the
 * one reader Releases' workshop and the environments' views call, on every
 * look, so a look forks nothing to learn what main is. It reads `.git` (a
 * worktree's `.git` file names its gitdir), then HEAD: a detached HEAD is
 * the commit itself, a symbolic one is its loose ref, else its line in
 * `packed-refs`, which `git gc` writes. Where none of those answers, it
 * asks `git rev-parse HEAD`, as before.
 * ------------------------------------------------------------------------- */

const SHA = /^[0-9a-f]{40}$/;

/** The checkout's git directory and the one its refs live in: a linked worktree's are apart. */
export async function gitDirs(cwd: string): Promise<{ dir: string; common: string } | null> {
  const dotGit = path.join(/*turbopackIgnore: true*/ cwd, ".git");
  let dir = dotGit;
  const file = await readFile(/*turbopackIgnore: true*/ dotGit, "utf8").catch((e: NodeJS.ErrnoException) => (e.code === "EISDIR" ? null : undefined));
  if (file === undefined) return null;
  if (file !== null) {
    const m = /^gitdir:\s*(.+)$/m.exec(file);
    if (!m) return null;
    dir = path.resolve(/*turbopackIgnore: true*/ cwd, m[1].trim());
  }
  const common = await readFile(path.join(/*turbopackIgnore: true*/ dir, "commondir"), "utf8").then(
    (c) => path.resolve(/*turbopackIgnore: true*/ dir, c.trim()),
    () => dir,
  );
  return { dir, common };
}

/** A ref's commit, loose then packed; null where neither holds it. */
async function refOf(dirs: { dir: string; common: string }, ref: string): Promise<string | null> {
  for (const d of new Set([dirs.dir, dirs.common])) {
    const loose = (await readFile(path.join(/*turbopackIgnore: true*/ d, ref), "utf8").catch(() => "")).trim();
    if (SHA.test(loose)) return loose;
  }
  const packed = await readFile(path.join(/*turbopackIgnore: true*/ dirs.common, "packed-refs"), "utf8").catch(() => "");
  for (const line of packed.split("\n")) {
    const [sha, name] = line.trim().split(" ");
    if (name === ref && SHA.test(sha)) return sha;
  }
  return null;
}

/** From the files alone: null where they don't say. */
export async function headFromFiles(cwd: string): Promise<string | null> {
  const dirs = await gitDirs(cwd);
  if (!dirs) return null;
  const head = (await readFile(path.join(/*turbopackIgnore: true*/ dirs.dir, "HEAD"), "utf8").catch(() => "")).trim();
  if (SHA.test(head)) return head;
  const m = /^ref:\s*(\S+)$/.exec(head);
  return m ? refOf(dirs, m[1]) : null;
}

/** The commit `cwd`'s HEAD is at, or null where it isn't a checkout git can read. */
export async function checkoutHead(cwd: string): Promise<string | null> {
  const read = await headFromFiles(cwd).catch(() => null);
  if (read) return read;
  try {
    return (await exec("git", ["rev-parse", "HEAD"], { cwd, timeout: 5000 })).stdout.trim() || null;
  } catch {
    return null;
  }
}

/**
 * The commit HEAD's upstream is at, read from the files alone (AFK-2962):
 * the branch HEAD names, its `remote` and `merge` in `config`, then that
 * remote-tracking ref. Null where any of those doesn't say, so a caller
 * keying a reading by it can tell an upstream that moved from one it can't
 * read, and never forks to find out.
 */
export async function upstreamFromFiles(cwd: string): Promise<string | null> {
  const dirs = await gitDirs(cwd).catch(() => null);
  if (!dirs) return null;
  const head = (await readFile(path.join(/*turbopackIgnore: true*/ dirs.dir, "HEAD"), "utf8").catch(() => "")).trim();
  const branch = /^ref:\s*refs\/heads\/(\S+)$/.exec(head)?.[1];
  if (!branch) return null;
  const config = await readFile(path.join(/*turbopackIgnore: true*/ dirs.common, "config"), "utf8").catch(() => "");
  let inBranch = false;
  let remote: string | null = null;
  let merge: string | null = null;
  for (const raw of config.split("\n")) {
    const line = raw.trim();
    const section = /^\[(\S+)(?:\s+"([^"]*)")?\]$/.exec(line);
    if (section) {
      inBranch = section[1].toLowerCase() === "branch" && section[2] === branch;
      continue;
    }
    if (!inBranch) continue;
    const kv = /^(\w+)\s*=\s*(.*)$/.exec(line);
    if (kv?.[1].toLowerCase() === "remote") remote = kv[2].trim();
    if (kv?.[1].toLowerCase() === "merge") merge = kv[2].trim();
  }
  if (!remote || !merge?.startsWith("refs/heads/")) return null;
  return refOf(dirs, `refs/remotes/${remote}/${merge.slice("refs/heads/".length)}`);
}

/** The checkout's `origin/<branch>`, read from files as {@link upstreamFromFiles} reads the upstream: null where it isn't there. */
export async function originRefFromFiles(cwd: string, branch: string): Promise<string | null> {
  const dirs = await gitDirs(cwd).catch(() => null);
  return dirs ? refOf(dirs, `refs/remotes/origin/${branch}`) : null;
}
