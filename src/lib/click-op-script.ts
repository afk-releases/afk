import { existsSync } from "node:fs";
import { RUN_SCRIPT_BYTES } from "./click-op-device";
import type { ClickOpRunScript } from "./domain/click-ops";
import { bareRepoPath } from "./git-remote";
import { mainRefOf } from "./main-ref";
import { git } from "./run-command";

/**
 * The script a device-code click op's run executes (AFK-10223, criterion 8):
 * a file of one of its product's repos at a commit on that repo's main, read
 * from afk's own copy of the repo, which the run's pod mounts read-only.
 * `file_ask` refuses a click op whose script this refuses, and a run's start
 * reads it again, so what runs is what the click op named.
 */

/** Why a run names no script afk would read, judged before any git: a repo not the product's, a commit not a whole hash, a path out of the repo. */
function namingRefusal(repos: readonly string[], run: ClickOpRunScript): string | null {
  if (!repos.includes(run.repo)) return `${run.repo} is not one of this product's repos`;
  if (!/^[0-9a-f]{40}$/.test(run.commit)) return `${run.commit} is not a commit, by its whole hash`;
  if (run.path.startsWith("/") || run.path.split("/").includes("..")) return `${run.path} is not a path in the repo`;
  return null;
}

/** Why the commit isn't one a run may execute: afk holds no copy of the repo, it has no main, or the commit isn't on it. */
async function landedRefusal(gitDir: string, run: ClickOpRunScript): Promise<string | null> {
  const main = existsSync(/*turbopackIgnore: true*/ gitDir) ? await mainRefOf(gitDir) : null;
  if (!main) return `afk holds no main of ${run.repo}`;
  const onMain = await git(["merge-base", "--is-ancestor", run.commit, main], gitDir).then(
    () => true,
    () => false,
  );
  return onMain ? null : `${run.commit.slice(0, 7)} is not on ${run.repo}'s main: a run executes only landed code`;
}

/** The script at a commit on its repo's main, or why not: no such repo, a commit off main, no such file, or one too long. */
export async function scriptAt(productSlug: string, repos: readonly string[], run: ClickOpRunScript): Promise<{ text: string } | { refused: string }> {
  const gitDir = bareRepoPath(productSlug, run.repo);
  const refused = namingRefusal(repos, run) ?? (await landedRefusal(gitDir, run));
  if (refused) return { refused };
  const size = Number(await git(["cat-file", "-s", `${run.commit}:${run.path}`], gitDir).catch(() => "NaN"));
  if (!Number.isFinite(size)) return { refused: `${run.repo} has no ${run.path} at ${run.commit.slice(0, 7)}` };
  if (size > RUN_SCRIPT_BYTES) return { refused: `${run.path} is ${size} bytes: a run's script is ${RUN_SCRIPT_BYTES} at most` };
  return { text: `${await git(["show", `${run.commit}:${run.path}`], gitDir)}\n` };
}
