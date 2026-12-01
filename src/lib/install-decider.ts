import { execFile } from "node:child_process";
import { CHILD_OUTPUT_BYTES } from "./child-output";
import { prepareBare } from "./git-remote";
import { mainRefOf } from "./main-ref";

/**
 * Whether an install wait's commit is on afk's main (AFK-11130): the one
 * decider `wait_for`'s `install`, `checkedAwait` (add_todo, update_todo),
 * the park sweep and the await sweep share, read as `deliveryWaitFor` and
 * `deliveryGone` read a delivery's commit. An install runs a commit of
 * afk's main, so a sha that only resolves, as a pushed `s/<ref>/` head
 * does, is no more carried than one afk never held: the lander lands a
 * branch rebased, under another sha.
 *
 * It fails open. A sha is off main only where main resolves and the sha
 * doesn't resolve as a commit, or `merge-base --is-ancestor` answers 1. A
 * copy that can't be prepared, a main that doesn't resolve, a git error, a
 * read past its bound and a short sha two commits share all answer null,
 * which refuses and marks nothing, and nothing negative is kept.
 *
 * It reads git alone, never the store, so its test runs on git alone; the
 * copies it reads and the words a "no" turns into are `install-commit.ts`'s.
 */

/** How long one git read may take, as `git()` in git-remote.ts and `READ_MS` in main-ref.ts bound theirs. */
export const DECIDER_MS = 60_000;

/** A copy of one of afk's repos: the bare copy on afk's remote, and the checkout `prepareBare` brings its main up from. */
export interface RepoCopy {
  bare: string;
  checkout: string;
}

/** afk's main as read once: the bare copy and the commit its main names. */
export interface AfkMain {
  bare: string;
  tip: string;
}

/** On main, by its full sha; off it, saying whether the sha resolved as a commit at all; or null where git can't say for sure. */
export type MainAnswer = { on: true; sha: string } | { on: false; resolved: boolean } | null;

/** git is AFK_GIT where set, as `tool` in exec.ts and `mainRefOf` read it. */
const gitBin = () => process.env.AFK_GIT ?? "git";

/** One git read in `cwd`: its exit code and output, or null where git didn't run or ran past `boundMs`. */
function git(cwd: string, args: string[], boundMs: number, input?: string): Promise<{ code: number; out: string } | null> {
  return new Promise((resolve) => {
    const child = execFile(/*turbopackIgnore: true*/ gitBin(), args, { cwd, timeout: boundMs, maxBuffer: CHILD_OUTPUT_BYTES, encoding: "utf8" }, (e, stdout) => {
      if (!e) return resolve({ code: 0, out: stdout.trim() });
      const { code, killed } = e as { code?: unknown; killed?: boolean };
      resolve(typeof code === "number" && !killed ? { code, out: stdout.trim() } : null);
    });
    // A git that exits before reading its input, or a spawn that failed, closes the pipe: that is git's answer, not a throw.
    child.stdin?.on("error", () => {});
    if (input === undefined) child.stdin?.end();
    else child.stdin?.end(input);
  });
}

/**
 * afk's main, read once for every sha a reader judges: the bare copy
 * brought up to the checkout's main first, as `bareOf` brings it, so a
 * commit `land` returned seconds ago is on it. Null where the copy can't be
 * prepared or its main doesn't resolve.
 */
export async function readAfkMain(copy: RepoCopy, boundMs = DECIDER_MS): Promise<AfkMain | null> {
  try {
    await prepareBare(copy.bare, copy.checkout);
  } catch {
    return null;
  }
  const ref = await mainRefOf(copy.bare);
  if (!ref) return null;
  const tip = await git(copy.bare, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], boundMs);
  return tip?.code === 0 && tip.out ? { bare: copy.bare, tip: tip.out } : null;
}

/** Whether `sha` is on `main`, as {@link MainAnswer} says. */
export async function onAfkMain(main: AfkMain, sha: string, boundMs = DECIDER_MS): Promise<MainAnswer> {
  const hex = sha.trim().toLowerCase();
  const rev = await git(main.bare, ["rev-parse", "--verify", "--quiet", `${hex}^{commit}`], boundMs);
  if (!rev) return null;
  if (rev.code === 0) {
    const ancestry = await git(main.bare, ["merge-base", "--is-ancestor", rev.out, main.tip], boundMs);
    if (ancestry?.code === 0) return { on: true, sha: rev.out };
    return ancestry?.code === 1 ? { on: false, resolved: true } : null;
  }
  if (rev.code !== 1) return null;
  // rev-parse exits 1 for a sha two commits share as for one none has, so the commits under the prefix are counted.
  const commits = await commitsNamed(main.bare, hex, boundMs);
  return commits === null || commits > 1 ? null : { on: false, resolved: false };
}

/** How many commits a copy holds whose sha starts with `hex`, or null where git can't say. */
async function commitsNamed(bare: string, hex: string, boundMs: number): Promise<number | null> {
  const named = await git(bare, ["rev-parse", `--disambiguate=${hex}`], boundMs);
  if (named?.code !== 0) return null;
  if (!named.out) return 0;
  const types = await git(bare, ["cat-file", "--batch-check=%(objecttype)"], boundMs, `${named.out}\n`);
  return types?.code === 0 ? types.out.split("\n").filter((t) => t === "commit").length : null;
}

/** Whether a copy holds `sha` as a commit, brought up to main first: afk-deploy's, to tell its commit from a typo. Null where git can't say. */
export async function holdsCommit(copy: RepoCopy, sha: string, boundMs = DECIDER_MS): Promise<boolean | null> {
  try {
    await prepareBare(copy.bare, copy.checkout);
  } catch {
    return null;
  }
  const rev = await git(copy.bare, ["rev-parse", "--verify", "--quiet", `${sha.trim().toLowerCase()}^{commit}`], boundMs);
  return rev?.code === 0 ? true : rev?.code === 1 ? false : null;
}
