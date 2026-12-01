import { execFile } from "node:child_process";
import { HostUnresolved } from "../connections/types";
import { isAppCallFailed } from "../git-of-record";
import { FetchFailed, gitOnHost, scrubGit, type PullHost } from "./github";
import type { TheirCommit } from "./record";

/**
 * A head on afk's pull request that afk didn't push (AFK-10412, Decided 9 of
 * AFK-10372's plan). afk never pushes over a commit it hasn't taken in, so
 * it reads what the head brings that neither afk's head nor main on GitHub
 * holds:
 *
 * - **GitHub's *Update branch*.** A merge commit whose other parent is on
 *   main on GitHub and whose tree is the clean merge of its two parents. It
 *   changes nothing of the Do's, so afk replaces it with its own rebase, and
 *   no Verify is asked; where a person's commit came with it, only the
 *   person's commit is the Do's to take in.
 * - **A person's commit**, anything else. afk keeps the head on its remote
 *   as `s/<ref>/pull-<n>` and wakes the Do, which takes each commit in; the
 *   next push must carry every one by `git patch-id --verbatim`, a merge's
 *   change read against its first parent, as `cherry-pick -m 1` takes it.
 */

export type ForeignHead = { kind: "update"; head: string } | { kind: "theirs"; head: string; commits: TheirCommit[] };

function git(dir: string, args: string[], input?: string): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    const child = execFile("git", args, { cwd: dir, maxBuffer: 256 * 1024 * 1024, timeout: 120_000 }, (e, stdout) => resolve({ ok: !e, out: String(stdout).trim() }));
    if (input !== undefined) child.stdin?.end(input);
  });
}

/** The patch-id of a diff, verbatim, or null where it is empty. */
async function patchIdOfDiff(dir: string, diff: { ok: boolean; out: string }): Promise<string | null> {
  if (!diff.ok || !diff.out) return null;
  const id = await git(dir, ["patch-id", "--verbatim"], `${diff.out}\n`);
  return id.ok ? id.out.split(/\s+/)[0] || null : null;
}

/** A commit's change as a patch-id: a plain commit's own, a merge's against its first parent. */
export async function changeIdOf(dir: string, sha: string): Promise<string | null> {
  const parents = (await git(dir, ["rev-list", "--parents", "-n", "1", sha])).out.split(/\s+/).slice(1);
  const diff = parents.length > 1 ? await git(dir, ["diff", "--binary", "--no-color", parents[0], sha]) : await git(dir, ["show", "--format=", "--binary", "--no-color", sha]);
  return patchIdOfDiff(dir, diff);
}

/**
 * Fetch the pull request's head from GitHub into afk's remote at `branch`
 * (`s/<ref>/pull-<n>`), and main there alongside, so both can be read in
 * `bare`. Answers the head as fetched.
 */
export async function fetchPullHead(host: PullHost, bare: string, from: string, base: string, branch: string): Promise<string> {
  try {
    await gitOnHost(host, ["fetch", "--quiet", "--no-tags", host.url, `+refs/heads/${from}:refs/heads/${branch}`, `refs/heads/${base}`], bare);
  } catch (e) {
    const err = e as { stderr?: string; message?: string };
    const said = scrubGit(host, err.stderr || err.message || "");
    throw new FetchFailed(`${host.hostName} refused the fetch of ${host.path} ${from}: ${said}`, said, e instanceof HostUnresolved || isAppCallFailed(e) ? e : undefined);
  }
  return (await git(bare, ["rev-parse", `refs/heads/${branch}`])).out;
}

/**
 * Whether `sha` is GitHub's *Update branch*: a merge whose other parent is
 * on main on GitHub and whose tree is the clean merge of its two parents,
 * so it brings nothing but main's own changes.
 */
async function isUpdate(dir: string, sha: string, main: string): Promise<boolean> {
  const parents = (await git(dir, ["rev-list", "--parents", "-n", "1", sha])).out.split(/\s+/).slice(1);
  if (parents.length !== 2 || !(await git(dir, ["merge-base", "--is-ancestor", parents[1], main])).ok) return false;
  const [clean, tree] = await Promise.all([git(dir, ["merge-tree", "--write-tree", parents[0], parents[1]]), git(dir, ["rev-parse", `${sha}^{tree}`])]);
  return clean.ok && clean.out.split("\n")[0] === tree.out;
}

/**
 * Read `head` against `ours`, the head afk pushed, `main`, main on GitHub,
 * and `read`, heads afk already read on GitHub (an Update branch it took
 * as one), all held in `dir`. What the head brings past them is GitHub's
 * Update branch where every new commit is one; otherwise the people's
 * commits are the rest, each Update branch merge among them left out, since
 * it carries only main's changes, which afk's rebase brings.
 */
export async function readForeignHead(dir: string, ours: string, head: string, main: string, read: readonly string[] = []): Promise<ForeignHead> {
  const shas = (await git(dir, ["rev-list", "--reverse", "--topo-order", head, `^${ours}`, `^${main}`, ...read.map((r) => `^${r}`)])).out.split("\n").filter(Boolean);
  const commits: TheirCommit[] = [];
  for (const sha of shas) {
    if (await isUpdate(dir, sha, main)) continue;
    const [line, parents] = await Promise.all([git(dir, ["log", "-1", "--format=%an%x00%ae%x00%aI%x00%s", sha]), git(dir, ["rev-list", "--parents", "-n", "1", sha])]);
    const [who, email, date, subject] = line.out.split("\0");
    commits.push({ sha, who: who || "someone", ...(email ? { email } : {}), ...(date ? { date } : {}), subject: subject ?? "", patchId: await changeIdOf(dir, sha), merge: parents.out.split(/\s+/).length > 2 });
  }
  return commits.length === 0 ? { kind: "update", head } : { kind: "theirs", head, commits };
}

/** The people's commits `shas` (a push's, in `dir`) don't carry by patch-id; merges among `shas` carry nothing, since a rebase leaves them out. */
export async function lackingTheirs(dir: string, shas: readonly string[], theirs: readonly TheirCommit[]): Promise<TheirCommit[]> {
  if (theirs.length === 0) return [];
  const carried = new Set<string>();
  for (const sha of shas) {
    const parents = (await git(dir, ["rev-list", "--parents", "-n", "1", sha])).out.split(/\s+/).slice(1);
    if (parents.length > 1) continue;
    const id = await changeIdOf(dir, sha);
    if (id) carried.add(id);
  }
  // A commit with no change of its own (an empty one) has nothing to carry.
  return theirs.filter((t) => t.patchId !== null && !carried.has(t.patchId));
}

/** Why a push lacking a person's commit is refused (AFK-10412). */
export function lackingWords(lacking: readonly TheirCommit[], pull: number, branch: string): string {
  const which = lacking.map((t) => `${t.who}'s commit ${t.sha.slice(0, 7)} (${t.subject})`).join(", ");
  const how = lacking.map((t) => `git cherry-pick ${t.merge ? "-m 1 " : ""}${t.sha}`).join(" && ");
  return `your branch lacks ${which} on pull request #${pull}, and afk never pushes over a person's commit it hasn't taken in: fetch ${branch} from afk's remote, take it into your branch (${how}), push and call land again. Your Verify asks a new round, since the patch changed`;
}

/** A person a commit lands authored by, as GitHub had them (AFK-10667). */
export interface TheirAuthor {
  name: string;
  email: string;
  date: string;
}

/**
 * The commits of `upstream..head` in `dir` that carry a person's commit on
 * afk's pull request by patch-id, each with that person as GitHub had them
 * (AFK-10667): the lander's rebase lands each authored by them. A person's
 * commit read before afk kept their address has none to land under, and
 * neither has a merge, which a rebase leaves out.
 */
export async function theirAuthors(dir: string, upstream: string, head: string, theirs: readonly TheirCommit[]): Promise<Map<string, TheirAuthor>> {
  const out = new Map<string, TheirAuthor>();
  const byPatch = new Map(theirs.filter((t) => t.patchId && t.email && t.date).map((t) => [t.patchId!, { name: t.who, email: t.email!, date: t.date! }]));
  if (byPatch.size === 0) return out;
  const shas = (await git(dir, ["rev-list", "--no-merges", head, `^${upstream}`])).out.split("\n").filter(Boolean);
  for (const sha of shas) {
    const id = await changeIdOf(dir, sha);
    const who = id ? byPatch.get(id) : undefined;
    if (who) out.set(sha, who);
  }
  return out;
}
