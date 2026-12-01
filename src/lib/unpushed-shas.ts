import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Product, ProductRepo } from "./domain/products";
import { originRefFromFiles } from "./git-head";
import { keptByRefs, refusedByGit } from "./ref-stamp";

const execFileAsync = promisify(execFile);

/**
 * The range a held repo's unpushed commits are read over: what HEAD holds
 * past the checkout's upstream, or past `origin/<push branch>` where the repo
 * pushes to a branch of its own (AFK-10294), since a push there never moves
 * the upstream. Until afk has pushed that branch, the upstream's, so Push
 * shows and makes it. Read from the files, with no fork.
 */
export async function unpushedRange(repo: Pick<ProductRepo, "localPath" | "pushBranch">): Promise<string> {
  if (repo.pushBranch && (await originRefFromFiles(repo.localPath, repo.pushBranch))) return `refs/remotes/origin/${repo.pushBranch}..HEAD`;
  return "@{u}..HEAD";
}

/**
 * The same range as `unpushedByRepo` (`product-workspace.ts`, {@link unpushedRange}), as full shas rather than a count —
 * what Activity's Done column needs to say *this todo's* unpushed commits
 * rather than the repo's.
 *
 * A count answers "is this checkout holding anything"; a Done card answers
 * "is the work behind AFK-85 pushed", and the only way to tell those apart is
 * to match shas against the ones the product's reference index attributed to
 * the ref. Same repos as the count (holding, cloned) and the
 * same no-fetch reading, for the same reasons.
 *
 * A repo whose upstream does not resolve contributes an empty list rather than
 * an absent one: there is nothing the platform could push there, so it holds
 * nothing (ADR 0004).
 *
 * Kept by the checkout's refs as the count is (AFK-2349), so Activity's
 * recomputes fork nothing while no ref moves.
 */
export async function unpushedShasByRepo(product: Product): Promise<Record<string, Set<string>>> {
  const entries = await Promise.all(
    product.repos
      .filter((repo) => !repo.autoPush && repo.cloned)
      .map(async (repo) => {
        const range = await unpushedRange(repo);
        const shas = await keptByRefs("unpushed-shas", repo.localPath, range, async () => {
          try {
            const { stdout } = await execFileAsync("git", ["rev-list", range], {
              cwd: repo.localPath,
            });
            return new Set(stdout.split("\n").filter(Boolean));
          } catch (e) {
            // No upstream configured, or no HEAD yet — nothing is being held.
            if (refusedByGit(e)) return new Set<string>();
            throw e;
          }
        }).catch(() => new Set<string>());
        return [repo.name, shas] as const;
      }),
  );
  return Object.fromEntries(entries);
}
