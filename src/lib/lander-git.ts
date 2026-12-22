/**
 * The lander's reads of git that need no process of their own, or one for
 * many (AFK-14743): a landing attempt started about 75 git processes, and
 * every landing's time, and every lander test file's, was mostly those.
 *
 * - An answer about full commits (a merge-base, a range, a file at a
 *   commit) is kept by `keptGit` (AFK-10005), so the preview, the confirming
 *   call and the turn that ask it of afk's copy ask git once.
 * - HEAD and a branch's tip are read from git's files where they say, as
 *   afk's remote reads them (`headRef`, `refTip`, AFK-4701), and asked of
 *   git where they don't, as in a reftable repo.
 * - Many files at commits are read in one `git cat-file --batch`
 *   (`filesAt` in `landing-findings.ts`).
 */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { allFull, keptGit } from "./delivery/git-kept";
import { headRef, refTip } from "./git-remote";
import { run, type RunResult } from "./run-command";

/** `git <args>` in `gitDir`, kept where every revision in `revs` is a full commit, trimmed as `run` trims it. */
export async function heldGit(gitDir: string, args: string[], revs: (string | null | undefined)[]): Promise<RunResult> {
  if (!allFull(...revs)) return await run("git", args, gitDir);
  const r = await keptGit(gitDir, args);
  return { ok: r.ok, stdout: r.stdout.trim(), stderr: r.ok ? "" : r.out };
}

/** `run`'s shape for a reader that takes one, kept as {@link heldGit} keeps it about `revs`. */
export function heldRun(revs: (string | null | undefined)[]): (cmd: string, args: string[], cwd?: string) => Promise<RunResult> {
  return (cmd, args, cwd) => (cmd === "git" && cwd ? heldGit(cwd, args, revs) : run(cmd, args, cwd));
}

/** Each branch under `prefix` in a `packed-refs` file's text, with its commit. */
function packedUnder(packed: string, prefix: string): [string, string][] {
  return packed
    .split("\n")
    .map((line) => line.split(" "))
    .filter(([sha, name]) => /^[0-9a-f]{40,64}$/.test(sha) && name?.startsWith(prefix))
    .map(([sha, name]) => [name, sha]);
}

/** The branch HEAD's file names, or null where it names none or says nothing: a reftable repo's names `refs/heads/.invalid`. */
async function namedHead(gitDir: string): Promise<string | null> {
  const named = await headRef(gitDir);
  return named === "refs/heads/.invalid" ? null : named;
}

/** A commit in a range, as {@link commitsIn} reads it. */
export interface CommitRead {
  sha: string;
  parents: string[];
  /** As git's `%B` gives it, which `git log -1 --format=%B` ends with one more newline. */
  message: string;
}

/**
 * Each commit in `base..head`, newest first as `git log` lists them, with
 * its parents and its message: one read, kept where both are full commits,
 * which the code-health reading and the secrets scan's additions both take
 * (AFK-14743). Null where git couldn't read the range.
 */
export async function commitsIn(gitDir: string, base: string, head: string): Promise<CommitRead[] | null> {
  const r = await heldGit(gitDir, ["log", "-z", "--format=%H%x00%P%x00%B", `${base}..${head}`], [base, head]);
  if (!r.ok) return null;
  const fields = r.stdout.split("\0");
  const out: CommitRead[] = [];
  for (let i = 0; i + 2 < fields.length; i += 3) out.push({ sha: fields[i], parents: fields[i + 1].split(" ").filter(Boolean), message: fields[i + 2] });
  return out;
}

/** The branch HEAD names in the repo at `cwd`, as `git symbolic-ref --quiet HEAD` says it, read from its git directory `gitDir`. */
export async function headOf(cwd: string, gitDir = cwd): Promise<RunResult> {
  const named = await namedHead(gitDir);
  return named ? { ok: true, stdout: named, stderr: "" } : await run("git", ["symbolic-ref", "--quiet", "HEAD"], cwd);
}

/** A branch's commit in the repo at `cwd`, as `git rev-parse --verify --quiet <ref>` says it, read from its git directory `gitDir`. */
export async function tipOf(cwd: string, ref: string, gitDir = cwd): Promise<RunResult> {
  const tip = ref.startsWith("refs/") ? await refTip(gitDir, ref) : null;
  return tip ? { ok: true, stdout: tip, stderr: "" } : await run("git", ["rev-parse", "--verify", "--quiet", ref], cwd);
}

/** The commit HEAD is at in the git directory `gitDir`, where its files say, else null: for a read that can then be kept. */
export async function headCommitOf(gitDir: string): Promise<string | null> {
  const named = await namedHead(gitDir);
  return named ? await refTip(gitDir, named) : null;
}

/**
 * A checkout's own git directory and the one it shares refs and objects
 * with: `<checkout>/.git` for both in a clone, and for a linked worktree the
 * directory its `.git` file names and that one's `commondir`. Null where the
 * files don't say.
 */
export async function gitDirsOf(checkout: string): Promise<{ gitDir: string; commonDir: string } | null> {
  const dot = path.join(/*turbopackIgnore: true*/ checkout, ".git");
  const linked = /^gitdir: (.+)$/m.exec((await readFile(/*turbopackIgnore: true*/ dot, "utf8").catch(() => null)) ?? "");
  if (!linked) return (await readFile(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ dot, "HEAD"), "utf8").catch(() => null)) === null ? null : { gitDir: dot, commonDir: dot };
  const gitDir = path.resolve(/*turbopackIgnore: true*/ checkout, linked[1].trim());
  const common = (await readFile(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ gitDir, "commondir"), "utf8").catch(() => null))?.trim();
  return common ? { gitDir, commonDir: path.resolve(/*turbopackIgnore: true*/ gitDir, common) } : null;
}

/** The commit a checkout's HEAD is at, as `git rev-parse HEAD` says it, read from its git directories where they say. */
export async function headCommitIn(checkout: string): Promise<RunResult> {
  const dirs = await gitDirsOf(checkout);
  const named = dirs ? await namedHead(dirs.gitDir) : null;
  const tip = dirs && named ? await refTip(dirs.commonDir, named) : null;
  return tip ? { ok: true, stdout: tip, stderr: "" } : await run("git", ["rev-parse", "HEAD"], checkout);
}

/**
 * Each branch under `prefix` with its commit, a line each, sorted by name,
 * as `git for-each-ref --format='%(refname) %(objectname)' <prefix>` prints
 * them in a bare repo: read from its loose refs, then `packed-refs` for
 * those it lacks. A repo whose files can't say plainly (a reftable repo, a
 * ref that is no commit's id) is asked of git.
 */
export async function branchesUnder(bare: string, prefix: string): Promise<RunResult> {
  const asked = () => run("git", ["for-each-ref", "--format=%(refname) %(objectname)", prefix], bare);
  if (!(await namedHead(bare))) return await asked();
  const tips = new Map<string, string>();
  const walk = async (rel: string): Promise<boolean> => {
    const entries = await readdir(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ bare, rel), { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? [] : null));
    if (entries === null) return false;
    for (const e of entries) {
      const ref = `${rel}/${e.name}`;
      if (e.isDirectory()) {
        if (!(await walk(ref))) return false;
      } else if (!e.name.endsWith(".lock")) {
        const sha = (await readFile(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ bare, ref), "utf8").catch(() => ""))?.trim();
        if (!/^[0-9a-f]{40,64}$/.test(sha)) return false;
        tips.set(ref, sha);
      }
    }
    return true;
  };
  if (!(await walk(prefix.replace(/\/$/, "")))) return await asked();
  const packed = await readFile(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ bare, "packed-refs"), "utf8").catch(() => "");
  // A packed ref counts where no loose one stands over it.
  for (const [name, sha] of packedUnder(packed, prefix)) if (!tips.has(name)) tips.set(name, sha);
  const lines = [...tips].sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b))).map(([ref, sha]) => `${ref} ${sha}`);
  return { ok: true, stdout: lines.join("\n"), stderr: "" };
}

/**
 * What a landing's ask read of a branch against main (its preview and its
 * trial rebase), kept by afk's copy and the two commits for its confirming
 * call, which asks the same within seconds (AFK-14743). Bounded by the bytes
 * the entries hold, which bounds the heap: a trial's change carries the
 * patch, AFK-14643's 35 files about 0.2 MB, so 16 MiB holds the asks of
 * dozens of landings in flight, the least recently read dropped first.
 */
const MAX_ASK_BYTES = 16 * 1024 * 1024;

interface Asks {
  entries: Map<string, { value: unknown; bytes: number }>;
  bytes: number;
}

const asks: Asks = ((globalThis as unknown as { __afkLanderAsksV1?: Asks }).__afkLanderAsksV1 ??= { entries: new Map(), bytes: 0 });

/** The ask read kept under `key`, read now, or undefined. */
export function keptAsk<T>(key: string): T | undefined {
  const had = asks.entries.get(key);
  if (!had) return undefined;
  asks.entries.delete(key);
  asks.entries.set(key, had);
  return had.value as T;
}

/** Keep what an ask read under `key`, said to hold `bytes`. */
export function keepAsk<T>(key: string, value: T, bytes: number): void {
  const was = asks.entries.get(key);
  if (was) asks.bytes -= was.bytes;
  asks.entries.delete(key);
  if (bytes > MAX_ASK_BYTES) return;
  asks.entries.set(key, { value, bytes });
  asks.bytes += bytes;
  while (asks.bytes > MAX_ASK_BYTES) {
    const [oldest, entry] = asks.entries.entries().next().value!;
    asks.entries.delete(oldest);
    asks.bytes -= entry.bytes;
  }
}
