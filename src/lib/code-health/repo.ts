import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { checkShell, placeFor } from "../check-place";
import { CHILD_OUTPUT_BYTES } from "../child-output";
import type { Product, ProductRepo } from "../domain/products";
import { bareRepoPath, prepareBare } from "../git-remote";
import { removeTree } from "../remove-tree";
import { LANDER_ROOT, repoDirName } from "../repo-path";
import { readCodeHealth, type Reading } from "./reading";

/**
 * afk's code-health reading of one of a product's repos (AFK-10364): at
 * main whole, or a branch on afk's remote against its merge base with main,
 * in a clone of its own borrowing the bare's objects, as the accessibility
 * read's is, and at the product's check place, never in this process. No
 * landing writes the clone, so a reading waits on no queue.
 */

const exec = promisify(execFile);

/** How long a reading a role asks for waits for room in its cell before it ends unread. */
export const CODE_HEALTH_ROOM_MS = 5 * 60_000;

async function git(cwd: string, args: string[]): Promise<{ ok: boolean; out: string }> {
  return exec("git", args, { cwd, timeout: 60_000, maxBuffer: CHILD_OUTPUT_BYTES }).then(
    (r) => ({ ok: true, out: r.stdout.trim() }),
    () => ({ ok: false, out: "" }),
  );
}

/** The clones this server's readings hold now. */
const live = new Set<string>();

/** How old a reading's clone no reading here holds must be before the next reading of its repo removes it: a server that ended mid-reading left it. */
export const LEFT_CLONE_MS = 6 * 3_600_000;

async function removeLeft(trees: string, prefix: string, now = Date.now()): Promise<void> {
  for (const name of await readdir(trees).catch(() => [] as string[])) {
    const dir = path.join(/*turbopackIgnore: true*/ trees, name);
    if (!name.startsWith(prefix) || live.has(dir)) continue;
    const at = (await stat(dir).catch(() => null))?.mtimeMs;
    if (at !== undefined && now - at >= LEFT_CLONE_MS) await removeTree(dir);
  }
}

export async function codeHealthOf(product: Product, repo: ProductRepo, branch: string | null): Promise<Reading> {
  const bare = bareRepoPath(product.slug, repo.name);
  await prepareBare(bare, repo.localPath);
  const trees = path.join(/*turbopackIgnore: true*/ LANDER_ROOT, product.slug, ".trees");
  await mkdir(trees, { recursive: true });
  const prefix = `health-${repoDirName(repo.name)}-`;
  await removeLeft(trees, prefix);
  const clone = await mkdtemp(path.join(/*turbopackIgnore: true*/ trees, prefix));
  live.add(clone);
  try {
    if (!(await git(trees, ["clone", "--quiet", "--shared", "--no-checkout", bare, clone])).ok) return { failed: `afk couldn't clone ${repo.name} to read it` };
    const main = (await git(bare, ["symbolic-ref", "--quiet", "HEAD"])).out.replace(/^refs\/heads\//, "");
    const sha = (await git(clone, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${main}^{commit}`])).out;
    if (!sha) return { failed: `${repo.name} has no main to read` };
    const ctx = { product, repo, clone, bare, mainSha: sha, landingId: null, sessionId: null, trigger: "schedule" as const, shell: await checkShell() };
    const opts = { roomMs: CODE_HEALTH_ROOM_MS };
    if (branch === null) return await readCodeHealth(placeFor(product), ctx, sha, null, opts);
    const named = await git(clone, ["check-ref-format", "--branch", branch]);
    const head = named.ok ? (await git(clone, ["rev-parse", "--verify", "--quiet", "--end-of-options", `refs/remotes/origin/${branch}^{commit}`])).out : "";
    if (!head) return { failed: `${repo.name} has no branch ${JSON.stringify(branch)} on afk's remote` };
    const base = (await git(clone, ["merge-base", sha, head])).out;
    if (!base) return { failed: `${branch} shares no history with ${repo.name}'s main, so it has no merge base to read it against` };
    return await readCodeHealth(placeFor(product), ctx, head, base, opts);
  } finally {
    live.delete(clone);
    await removeTree(clone);
  }
}
