import { execFile } from "node:child_process";
import type { PullRequestMethod } from "../domain/products";

/**
 * What a merge on GitHub put on main, against what afk checked (AFK-10411,
 * AFK-10372's plan, Verify rounds 1 and 2, F3 and F4). Worked out from the
 * pull request's side, never from a tip of main read before the merge,
 * since that is what can't be seen in a race: the commit the merge answered
 * with, and the commits on main's first-parent line ending at it, as many
 * as the head afk checked holds, matched one by one with the checked
 * commits by `git patch-id --verbatim`, as the Verify gate matches
 * (`verify-gate.ts`), since the default and `--stable` ignore whitespace.
 *
 * A **checked landing** is one where every commit matches, the newest one's
 * tree is the checked head's, and the parent of the earliest is the base
 * afk's gates last ran on. Anything else is unchecked, whoever merged it: a
 * push to main between afk's last read and its merge (`sha` pins only the
 * head), or a person's commit on the pull request merged in.
 *
 * Main's merge queue (AFK-10417, AFK-10372's answer) merges a pull request
 * onto the entries ahead of it, so its parent can lie past the checked base.
 * That is a checked landing too where every commit between the checked base
 * and that parent is one a checked landing of the repo recorded, the commits
 * still match by patch-id, and the merged tree is the checked commits
 * replayed onto that parent: afk's gates ran on each change, the queue's
 * required checks on the combination.
 *
 * A squash or a merge commit (AFK-10416) is one commit on main's
 * first-parent line, so nothing is matched by patch-id: it is a checked
 * landing where its first parent is the checked base, or one past it only
 * through recorded landings as above, and its tree is the checked head's
 * (replayed onto that parent, past it). A merge commit's second parent must
 * be the checked head itself, so no commit afk didn't check, even an empty
 * one, rides in among the commits it brings; it records itself and those
 * commits, a squash itself alone.
 */

export type MergeJudgement =
  | { checked: true; commits: string[]; parent: string }
  | { checked: false; why: string; parent: string | null; commits: string[]; cause: UncheckedCause };

/**
 * Why a merge wasn't afk's checked landing, as the Do hears it: main moved
 * under it just before the merge, or a commit afk didn't check came in with
 * it, by `who`, its author on main.
 */
export type UncheckedCause = { kind: "moved" } | { kind: "commit"; who: string };

function git(dir: string, args: string[], input?: string): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    const child = execFile("git", args, { cwd: dir, maxBuffer: 256 * 1024 * 1024, timeout: 120_000 }, (e, stdout) => resolve({ ok: !e, out: String(stdout).trim() }));
    if (input !== undefined) child.stdin?.end(input);
  });
}

/** A commit's patch-id, verbatim, or null where it has none (a merge, or an empty commit). */
async function patchIdOf(dir: string, sha: string): Promise<string | null> {
  const diff = await git(dir, ["show", "--format=", "--binary", "--no-color", sha]);
  if (!diff.ok || !diff.out) return null;
  const id = await git(dir, ["patch-id", "--verbatim"], `${diff.out}\n`);
  return id.ok ? id.out.split(/\s+/)[0] || null : null;
}

/**
 * Judge `merged`, the commit GitHub's merge answered with, in `dir`, which
 * holds it, `checked` (the commits afk checked, oldest first) and `base`.
 * `recorded` holds the commits the repo's checked landings put on main,
 * which a queue merge's parent may lie past the base through.
 */
export async function judgeMerge(dir: string, merged: string, checked: readonly string[], base: string, recorded: ReadonlySet<string> = new Set(), method: PullRequestMethod = "rebase"): Promise<MergeJudgement> {
  if (method !== "rebase") return judgeOne(dir, merged, checked, base, recorded, method);
  const n = checked.length;
  const line = await git(dir, ["rev-list", "--first-parent", `--max-count=${n}`, merged]);
  const put = line.ok ? line.out.split("\n").filter(Boolean).reverse() : [];
  const parentOf = async (sha: string | undefined) => (sha ? (await git(dir, ["rev-parse", "--verify", "--quiet", `${sha}^1`])).out || null : null);
  const parent = await parentOf(put[0]);
  const unchecked = (why: string, cause: UncheckedCause = { kind: "moved" }) => ({ checked: false as const, why, parent, commits: put, cause });
  const commitBy = async (sha: string): Promise<UncheckedCause> => ({ kind: "commit", who: (await git(dir, ["log", "-1", "--format=%an", sha])).out || "someone" });
  if (n === 0 || put.length < n) return unchecked(`main on GitHub holds fewer than the ${n} commits afk checked below ${merged.slice(0, 7)}`);
  for (let i = 0; i < n; i++) {
    const parents = await git(dir, ["rev-list", "--parents", "-n", "1", put[i]]);
    if (parents.out.split(/\s+/).length > 2) return unchecked(`${put[i].slice(0, 7)} on main is a merge commit, which afk didn't check`, await commitBy(put[i]));
    const [theirs, ours] = await Promise.all([patchIdOf(dir, put[i]), patchIdOf(dir, checked[i])]);
    if (!theirs || theirs !== ours) return unchecked(`${put[i].slice(0, 7)} on main isn't the change afk checked as ${checked[i].slice(0, 7)}`, await commitBy(put[i]));
  }
  if (parent !== base && !(parent && (await onlyRecordedBetween(dir, base, parent, recorded)))) {
    return unchecked(`the merge went onto ${parent?.slice(0, 7) ?? "nothing"}, not onto ${base.slice(0, 7)}, the main afk's gates last ran on`);
  }
  if (!(await treeIsChecked(dir, put[n - 1], parent!, base, checked[n - 1]))) return unchecked(`main on GitHub at ${merged.slice(0, 7)} isn't the tree afk checked at ${checked[n - 1].slice(0, 7)}`, await commitBy(put[n - 1]));
  return { checked: true, commits: put, parent: parent! };
}

/** Whether `sha`'s tree is what afk checked: onto the checked base, the checked head's own tree; past it, that head replayed onto `parent`. */
async function treeIsChecked(dir: string, sha: string, parent: string, base: string, head: string): Promise<boolean> {
  const want = parent === base ? git(dir, ["rev-parse", `${head}^{tree}`]) : git(dir, ["merge-tree", "--write-tree", `--merge-base=${base}`, parent, head]);
  const [tree, checkedTree] = await Promise.all([git(dir, ["rev-parse", `${sha}^{tree}`]), want]);
  return tree.ok && checkedTree.ok && tree.out === checkedTree.out;
}

/** A squash or a merge commit (AFK-10416): one commit on main's first-parent line, judged by its parents and tree. */
async function judgeOne(dir: string, merged: string, checked: readonly string[], base: string, recorded: ReadonlySet<string>, method: "squash" | "merge"): Promise<MergeJudgement> {
  const head = checked.at(-1);
  const parents = (await git(dir, ["rev-list", "--parents", "-n", "1", merged])).out.split(/\s+/).filter(Boolean).slice(1);
  const parent = parents[0] ?? null;
  const unchecked = async (why: string, cause?: UncheckedCause) => ({ checked: false as const, why, parent, commits: [merged], cause: cause ?? { kind: "commit" as const, who: (await git(dir, ["log", "-1", "--format=%an", merged])).out || "someone" } });
  if (!head || !parent) return unchecked(`main on GitHub at ${merged.slice(0, 7)} isn't a commit afk can judge against what it checked`, { kind: "moved" });
  const kind = method === "squash" ? "a squash" : "a merge commit";
  if (method === "squash" && parents.length !== 1) return unchecked(`${merged.slice(0, 7)} on main has ${parents.length} parents, so it isn't ${kind} of what afk checked`);
  if (method === "merge" && (parents.length !== 2 || parents[1] !== head)) {
    return unchecked(parents.length === 2 ? `${merged.slice(0, 7)} on main merged ${parents[1].slice(0, 7)}, not ${head.slice(0, 7)}, the head afk checked` : `${merged.slice(0, 7)} on main isn't a merge commit of the head afk checked`);
  }
  if (parent !== base && !(await onlyRecordedBetween(dir, base, parent, recorded))) {
    return unchecked(`the merge went onto ${parent.slice(0, 7)}, not onto ${base.slice(0, 7)}, the main afk's gates last ran on`, { kind: "moved" });
  }
  if (!(await treeIsChecked(dir, merged, parent, base, head))) return unchecked(`main on GitHub at ${merged.slice(0, 7)} isn't the tree afk checked at ${head.slice(0, 7)}`);
  // A merge commit brings the checked commits themselves, its second parent their head.
  return { checked: true, commits: method === "merge" ? [...checked, merged] : [merged], parent };
}

/** Whether `parent` holds `base` and every commit between them is one a checked landing recorded. */
async function onlyRecordedBetween(dir: string, base: string, parent: string, recorded: ReadonlySet<string>): Promise<boolean> {
  if (recorded.size === 0 || !(await git(dir, ["merge-base", "--is-ancestor", base, parent])).ok) return false;
  const between = await git(dir, ["rev-list", `${base}..${parent}`]);
  const shas = between.ok ? between.out.split("\n").filter(Boolean) : [];
  return shas.length > 0 && shas.every((sha) => recorded.has(sha));
}
