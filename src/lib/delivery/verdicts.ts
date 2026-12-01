import type { CommitVerdict } from "../domain/delivery-chains";
import type { Product } from "../domain/products";
import { bareRepoPath, prepareBare } from "../git-remote";
import { run, tool } from "./exec";
import { allFull, keptGit } from "./git-kept";
import { AFK_TODO_FORMAT, todoOfTrailer } from "../commit-todo";

/**
 * Commits and the roles' past verdicts on them. From AFK-1002 until AFK-1751
 * the tech lead and the Security lead recorded a pass, a fail or a hold on
 * every commit a `verdicts` gate read, in a fresh session of their own. That
 * retired once every change gets a Verify before it lands (AFK-1746) and a
 * release Verify reads each delivered range as a whole (AFK-1749): nothing
 * records a verdict any more, and the `verified` gate reads those already
 * recorded as history (`verified.ts`).
 *
 * What stays here is what that reading and the ranges need: a commit's
 * ancestry, a range's commits, a product's bare repo, afk's own release
 * range, and whether a recorded pass holds in a range. A pass that replaced
 * a fail names the commit that fixed it, in the same repo or another of the
 * product's (AFK-1639), and counts only where the range for that repo holds
 * the fix (AFK-1627).
 */

export interface RangeCommit {
  sha: string;
  /** When it landed on main: its committer date, which the lander's rebase sets. */
  at: string;
  subject: string;
  /** The todo its `Afk-Todo` trailer names, the first where it names several; null where it has none (AFK-2220). */
  todo?: string | null;
}

const FULL_SHA = /^[0-9a-f]{40}$/;

/**
 * What git has answered about full commits, kept (AFK-1672): one commit's
 * ancestry of another never changes, so neither does a tip's history. On
 * `globalThis`, as `git-remote.ts`'s preparations are, so every bundle shares
 * one. Releases reads the same ranges on every look, and a gate that asked
 * git once per pass with a fix spawned hundreds of processes per chain.
 */
const kept = globalThis as unknown as { __afkAncestry?: { answers: Map<string, boolean>; histories: Map<string, Promise<Set<string> | null>> } };
const ancestry = (kept.__afkAncestry ??= { answers: new Map(), histories: new Map() });
const MAX_ANSWERS = 20_000;
const MAX_HISTORIES = 16;

/** Whether `a` is `b` or an ancestor of it, in a bare repo. */
export async function isAncestor(git: string, a: string, b: string): Promise<boolean> {
  if (a === b) return true;
  const both = FULL_SHA.test(a) && FULL_SHA.test(b);
  const key = `${git}\n${a}\n${b}`;
  const known = both ? ancestry.answers.get(key) : undefined;
  if (known !== undefined) return known;
  const r = await run(tool("git"), ["merge-base", "--is-ancestor", a, b], { cwd: git });
  // 0 is an ancestor and 1 isn't; anything else is a commit this copy doesn't have yet, so not kept.
  if (both && (r.code === 0 || r.code === 1)) {
    if (ancestry.answers.size >= MAX_ANSWERS) ancestry.answers.delete(ancestry.answers.keys().next().value!);
    ancestry.answers.set(key, r.ok);
  }
  return r.ok;
}

/** What the lander's export of the store changes (AFK-1463), and no image or chart of afk's takes (AFK-6172). */
export const DOCS_STORE = "docs/store/";

/**
 * Whether `commit` descends from `base` by changes under {@link DOCS_STORE}
 * alone (AFK-6172): `base` is a strict ancestor of it, and the two differ
 * in at least one path, every one under that directory. A release built at `base` runs
 * exactly what one built at `commit` would, so the train builds nothing for
 * it and the release carries it. Kept as `isAncestor`'s answers are, by two
 * full commits, and only where git answered.
 */
export async function docsOnlyPast(git: string, base: string, commit: string): Promise<boolean> {
  if (base === commit) return false;
  const both = FULL_SHA.test(base) && FULL_SHA.test(commit);
  const key = `docs\n${git}\n${base}\n${commit}`;
  const known = both ? ancestry.answers.get(key) : undefined;
  if (known !== undefined) return known;
  const keep = (answer: boolean) => {
    if (!both) return answer;
    if (ancestry.answers.size >= MAX_ANSWERS) ancestry.answers.delete(ancestry.answers.keys().next().value!);
    ancestry.answers.set(key, answer);
    return answer;
  };
  const a = await run(tool("git"), ["merge-base", "--is-ancestor", base, commit], { cwd: git });
  if (a.code === 1) return keep(false);
  if (!a.ok) return false;
  const d = await run(tool("git"), ["diff", "--name-only", "--no-renames", base, commit], { cwd: git });
  if (!d.ok) return false;
  const paths = d.stdout.split("\n").filter(Boolean);
  return keep(paths.length > 0 && paths.every((p) => p.startsWith(DOCS_STORE)));
}

/** Every commit a full tip's history holds, read once with `rev-list`; null where it can't be read. */
function historyOf(git: string, tip: string): Promise<Set<string> | null> {
  const key = `${git}\n${tip}`;
  let h = ancestry.histories.get(key);
  if (!h) {
    h = run(tool("git"), ["rev-list", tip], { cwd: git }).then((r) => (r.ok ? new Set(r.stdout.split("\n").filter(Boolean)) : null));
    void h.then((set: Set<string> | null) => {
      if (!set) ancestry.histories.delete(key);
    });
    if (ancestry.histories.size >= MAX_HISTORIES) ancestry.histories.delete(ancestry.histories.keys().next().value!);
    ancestry.histories.set(key, h);
  }
  return h;
}

/**
 * The commits after `from` up to and including `to`, newest first, at most
 * `max` of them (null: every one); with no `from`, `to` alone. Kept for good
 * between full commits (`keptGit`, AFK-10005).
 */
export async function commitsBetween(git: string, from: string | null, to: string, max: number | null): Promise<RangeCommit[]> {
  const count = from ? max : 1;
  const args = ["log", ...(count === null ? [] : [`--max-count=${count}`]), `--format=%H%x09%cI%x09${AFK_TODO_FORMAT}%x09%s`, from ? `${from}..${to}` : to];
  const r = allFull(to) && (from === null || allFull(from)) ? await keptGit(git, args) : await run(tool("git"), args, { cwd: git });
  if (!r.ok) throw new Error(`reading ${from ? `${from.slice(0, 7)}..` : ""}${to.slice(0, 7)} failed: ${r.out.slice(-300)}`);
  return r.stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha, at, todos, ...subject] = line.split("\t");
      return { sha, at, subject: subject.join("\t"), todo: todoOfTrailer(todos) };
    });
}

/** A repo of the product's bare copy on afk's remote, brought up to its checkout's main. */
export async function bareOf(product: Product, repoName: string): Promise<string> {
  const repo = product.repos.find((r) => r.name === repoName);
  if (!repo) throw new Error(`${product.name} has no repo ${repoName}`);
  const git = bareRepoPath(product.slug, repo.name);
  await prepareBare(git, repo.localPath);
  return git;
}

/**
 * afk's own release (AFK-1143, decision 9: "for afk itself, Install now is
 * the user's sign-off, with the same evidence shown"): the product whose
 * `afk` repo this server was built from, and the commit it runs, which is
 * where the range Install now would install starts. Null on a server that
 * isn't a release (a dev server, a tier's or a scratch server's build).
 */
export function releaseReviewRange(): { slug: string; repo: string; from: string } | null {
  const running = process.env.NEXT_PUBLIC_AFK_VERSION?.trim() ?? "";
  if (!/^[0-9a-f]{7,40}$/.test(running)) return null;
  const slug = /^([a-z0-9][a-z0-9-]*)\//.exec(process.env.AFK_RELEASE_TARGET?.trim() ?? "")?.[1] ?? "afk";
  return { slug, repo: "afk", from: running };
}

/** The fix a pass names: a bare sha is in the failed commit's own repo, `<repo>@<sha>` in another of the product's repos (AFK-1639). */
export function fixOfPass(repo: string, fixedBy: string): { repo: string; sha: string } {
  const at = fixedBy.lastIndexOf("@");
  return at < 0 ? { repo, sha: fixedBy } : { repo: fixedBy.slice(0, at), sha: fixedBy.slice(at + 1) };
}

/** A fix as a reader sees it: its short sha, named with its repo where that is another. */
export function fixLabel(repo: string, fixedBy: string): string {
  const fix = fixOfPass(repo, fixedBy);
  return fix.repo === repo ? fix.sha.slice(0, 7) : `${fix.repo}@${fix.sha.slice(0, 7)}`;
}

/** What a gate reads of each repo it reads: the repo's bare copy and the newest commit its range runs. */
export type RangeTips = Map<string, { git: string; tip: string }>;

/**
 * Whether a standing verdict counts as a pass in a gate that reads `tips`: a
 * pass that replaced a fail counts only where the gate's range for the fix's
 * repo holds the commit that fixed it (AFK-1627), whichever of the product's
 * repos that is (AFK-1639). Elsewhere, and where the gate reads no range of
 * that repo, a gate reads the fail it replaced.
 */
export async function passHolds(v: Pick<CommitVerdict, "repo" | "verdict" | "fixedBy">, tips: RangeTips): Promise<boolean> {
  if (v.verdict !== "pass") return false;
  if (!v.fixedBy) return true;
  const fix = fixOfPass(v.repo, v.fixedBy);
  const range = tips.get(fix.repo);
  if (!range) return false;
  // A full fix in a full tip's history: one rev-list per tip, not a merge-base per pass.
  const history = FULL_SHA.test(fix.sha) && FULL_SHA.test(range.tip) ? await historyOf(range.git, range.tip) : null;
  return history ? history.has(fix.sha) : await isAncestor(range.git, fix.sha, range.tip);
}

