import { run, tool, type Ran } from "./exec";

/**
 * Git's answers between full commits, kept for good (AFK-10005): a file at
 * a full commit, a range between two, a commit's trailers or files never
 * change, so a gate that asks one again, as Releases' judgement does each
 * minute a gate counts time and after each landing, forks nothing (rule 2.14
 * of the Verification standard). As `isAncestor` keeps its answers
 * (`verdicts.ts`, AFK-1672), on `globalThis`, since every bundle that judges
 * a move shares one (rule 2.15).
 *
 * A caller asks through here only where every revision its arguments name is
 * a full commit (`allFull`), and says which exits are answers: by default a
 * clean exit alone, since git words a full commit its copy lacks as it words
 * a file the commit hasn't. What isn't kept is asked again next time, so a
 * commit that arrives later is read then. Bounded by the bytes its keys
 * and answers hold (`MAX_BYTES`), the least recently read dropped first.
 */

const FULL_SHA = /^[0-9a-f]{40}$/;

/** Whether every commit named is a full one, so an answer about them can be kept. */
export function allFull(...shas: (string | null | undefined)[]): boolean {
  return shas.every((s) => !!s && FULL_SHA.test(s));
}

interface Keep {
  answers: Map<string, Ran>;
  bytes: number;
}

const g = globalThis as unknown as { __afkGitKeptV1?: Keep };
const kept: Keep = (g.__afkGitKeptV1 ??= { answers: new Map(), bytes: 0 });

/**
 * What the kept answers take at most, their keys and their output together,
 * which bounds the heap they hold, the least recently read dropped first.
 * Releases read whole at afk's size and judged again after a move of three
 * places kept 34 answers in about 97 KB (24 Nov 2026), about 10 answers and
 * 30 KB a moved version; afk-deploy moves its places a few dozen times a
 * day, so 32 MiB holds about a thousand moves, weeks of them. Too low a cap
 * brings back the forks, so it is set well above what a day asks.
 */
const MAX_BYTES = 32 * 1024 * 1024;

/** Forget every kept answer, and what the gates keep of them by full commits (`buildPlaces`, `declarationsAt`): for a test that reads a cold board. */
export function forgetGitKept(): void {
  kept.answers.clear();
  kept.bytes = 0;
  const others = globalThis as unknown as { __afkBuildPlacesV1?: Map<string, unknown>; __afkDeclarationsAtV1?: Map<string, unknown> };
  others.__afkBuildPlacesV1?.clear();
  others.__afkDeclarationsAtV1?.clear();
}

const sizeOf = (key: string, r: Ran) => key.length + r.out.length + r.stdout.length;

/**
 * `git <args>` in `cwd`, through `tool("git")` so a test's `AFK_GIT`
 * stand-in counts it, answered from what's kept where it was asked before
 * and answered. `keeps` says which of its ends are answers; a timeout, a
 * kill or a spawn error never is.
 */
export async function keptGit(cwd: string, args: string[], opts: { timeout?: number; keeps?: (r: Ran) => boolean } = {}): Promise<Ran> {
  const key = `${cwd}\0${args.join("\0")}`;
  const had = kept.answers.get(key);
  if (had) {
    kept.answers.delete(key);
    kept.answers.set(key, had);
    return had;
  }
  const r = await run(tool("git"), args, { cwd, ...(opts.timeout ? { timeout: opts.timeout } : {}) });
  if (r.code !== null && (opts.keeps ?? ((x: Ran) => x.ok))(r) && !kept.answers.has(key)) {
    kept.answers.set(key, r);
    kept.bytes += sizeOf(key, r);
    while (kept.bytes > MAX_BYTES) {
      const [oldest, was] = kept.answers.entries().next().value!;
      kept.answers.delete(oldest);
      kept.bytes -= sizeOf(oldest, was);
    }
  }
  return r;
}
