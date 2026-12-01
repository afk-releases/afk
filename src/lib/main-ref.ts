import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { CHILD_OUTPUT_BYTES } from "./child-output";

/**
 * Which branch is a repo's main: the one decider (rule 2.8, AFK-2617).
 *
 * Main is what afk's remote's bare repo names as its HEAD, which the lander
 * lands onto. `prepareBare` (git-remote.ts) sets it from the branch the
 * workspace checkout is on only while the bare repo keeps no main of its own
 * (`keptMain`, AFK-9926). Most repos call it `main`, and some
 * `master`, so nothing names it by hand: every read of main goes through
 * here, and a site that can't read it refuses in words (`MAIN_UNREAD`)
 * rather than fall back to `main`. `main-ref-sites.test.ts` fails on server
 * code that names it any other way.
 *
 * Guardrail code, listed in `.afk/guardrails.yaml`: the Verify gate reads
 * main here for the base a pass's patch-id is taken from (verify-gate.ts).
 *
 * A leaf (AFK-10022): it imports only Node's own modules and
 * `child-output.ts`, never the delivery executor. e2e's specs load it
 * through `git-remote.ts` and `git-hosts.ts` under Playwright, which
 * compiles afk to CommonJS, and the executor reaches `delivery/eks-aws.mjs`,
 * whose `import.meta` stops every spec from loading.
 */

const exec = promisify(execFile);

/** git is AFK_GIT where set, as `tool` in exec.ts reads it, read here since main-ref.ts stays a leaf (AFK-10022). */
const gitBin = () => process.env.AFK_GIT ?? "git";

/**
 * How long one read of HEAD may take: the bound `git-remote.ts`'s own `git()`
 * reads of the same bare repos take. It keeps a hung git from holding a
 * landing's or a Verify's gate for good; a read past it is null, as any
 * failed read is, so the reader refuses with `MAIN_UNREAD`.
 */
const READ_MS = 60_000;

/**
 * Main's ref in a git directory, read as the lander reads it: what its HEAD
 * names, such as `refs/heads/main`. Null where HEAD names no branch, which
 * every reader refuses on rather than guess, since nothing lands there either.
 */
export async function mainRefOf(git: string): Promise<string | null> {
  const ref = await exec(gitBin(), ["symbolic-ref", "--quiet", "HEAD"], { cwd: git, timeout: READ_MS, maxBuffer: CHILD_OUTPUT_BYTES }).then(
    (r) => r.stdout.trim(),
    () => "",
  );
  return ref || null;
}

/**
 * The main a bare repo keeps, whatever branch the workspace checkout has
 * checked out (AFK-9926): the branch its HEAD names, where the bare repo
 * holds that branch at a commit (`tip`). Null where HEAD names no branch, or
 * one the bare repo doesn't hold, as on a fresh `git init --bare`: only then
 * may `prepareBare` point HEAD at the checkout's branch. So a checkout left
 * on another branch never makes that branch main; a repo's main changes only
 * by an act of its own.
 */
export function keptMain(head: string | null, tip: string | null): string | null {
  return head?.startsWith("refs/heads/") && tip ? head : null;
}

/** Main's short name in a git directory, such as `main` or `master`, for a word handed to another host or job; null as `mainRefOf`. */
export async function mainNameOf(git: string): Promise<string | null> {
  const ref = await mainRefOf(git);
  return ref?.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null;
}

/** The word a tool argument or a job's ref takes for main, which every reader resolves through `mainRefOf`, never hands git as it is. */
export const MAIN_WORD = "main";

/** Why main can't be read where its ref can't. */
export const MAIN_UNREAD = "main's name could not be read: the repo's HEAD on afk's remote names no branch";
