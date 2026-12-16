import { execFile } from "node:child_process";
import { CHILD_OUTPUT_BYTES, rethrowNamed } from "./child-output";
import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { Product } from "./domain/products";
import { bareRepoPath, prepareBare } from "./git-remote";
import { MAIN_UNREAD, mainRefOf } from "./main-ref";
import { pushPrefix } from "./push-hook";

/**
 * A Do closes done only with its work on main (AFK-1557, epic AFK-355).
 *
 * afk never sees a Do's own checkout (on a hub it is in a pod), so what it
 * judges is what reached afk's remote under the todo's namespace, in each of
 * the product's repos:
 *
 * - **A branch left under `s/<ref>/` whose tip main lacks.** The lander
 *   deletes a branch once it lands it, and a branch landed by hand is
 *   fast-forwarded into main, so one still standing off main is unlanded work.
 * - **A push the pre-receive hook refused** (to main, say), noted in the bare
 *   repo's `afk-refused`. TODO-4's Do on a hub pushed main, was refused,
 *   deleted the one branch it had pushed under its namespace and closed done
 *   with main at its root commit. A refusal stands until main carries the
 *   commit it pushed, or a landing from the namespace lands in that repo
 *   after it.
 */
export interface OffMain {
  repo: string;
  /** A branch under the namespace, without `refs/heads/`, that main lacks. */
  branch?: string;
  /** That branch's tip. */
  head?: string;
  /** A push the hook refused: the ref it tried, and when. */
  refused?: { ref: string; at: string };
  /** Main's name couldn't be read there, so nothing on the namespace can be judged against it. */
  unread?: true;
}

const exec = promisify(execFile);

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await exec("git", args, { cwd, timeout: 60_000, maxBuffer: CHILD_OUTPUT_BYTES }).catch(rethrowNamed);
  return stdout.trim();
}

const onMain = (bare: string, sha: string, main: string): Promise<boolean> =>
  git(["merge-base", "--is-ancestor", sha, main], bare).then(() => true, () => false);

/** The pushes the hook refused from a namespace, oldest first. */
export async function refusedPushes(bare: string, prefix: string): Promise<{ at: Date; ref: string; sha: string }[]> {
  const file = path.join(/*turbopackIgnore: true*/ bare, "afk-refused");
  const text = await readFile(/*turbopackIgnore: true*/ file, "utf8").catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return null;
    throw e;
  });
  if (text === null) return [];
  const out: { at: Date; ref: string; sha: string }[] = [];
  for (const line of text.split("\n")) {
    const [secs, from, ref, sha] = line.trim().split(" ");
    if (from !== prefix || !ref || !sha || !/^\d+$/.test(secs)) continue;
    out.push({ at: new Date(Number(secs) * 1000), ref, sha });
  }
  return out;
}

/** What of a todo's namespace is off main, across its product's repos. */
export async function workOffMain(
  product: Pick<Product, "slug" | "repos">,
  ref: string,
  lastLanded: (repoName: string) => Promise<string | null>,
): Promise<OffMain[]> {
  const prefix = pushPrefix(ref);
  const out: OffMain[] = [];
  for (const repo of product.repos) {
    const bare = bareRepoPath(product.slug, repo.name);
    if (!(await access(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ bare, "HEAD")).then(() => true, () => false))) continue;
    // Main here mirrors the checkout's, fetched in at every request: a branch
    // landed by hand a moment ago is on it only once mirrored.
    await prepareBare(bare, repo.localPath).catch(() => {});
    const main = await mainRefOf(bare);
    if (!main) {
      out.push({ repo: repo.name, unread: true });
      continue;
    }
    const listing = await git(["for-each-ref", "--format=%(refname) %(objectname)", prefix], bare).catch(() => "");
    for (const row of listing.split("\n").filter(Boolean)) {
      const [name, sha] = row.split(" ");
      if (!(await onMain(bare, sha, main))) out.push({ repo: repo.name, branch: name.replace(/^refs\/heads\//, ""), head: sha });
    }
    const refused = await refusedPushes(bare, prefix);
    if (refused.length === 0) continue;
    const landed = await lastLanded(repo.name);
    const since = landed ? new Date(landed).getTime() : -Infinity;
    for (const r of refused.reverse()) {
      if (r.at.getTime() <= since) break;
      if (await onMain(bare, r.sha, main)) continue;
      out.push({ repo: repo.name, refused: { ref: r.ref.replace(/^refs\/heads\//, ""), at: r.at.toISOString() } });
      break;
    }
  }
  return out;
}

/** The refusal close_todo gives a Do whose work is off main. */
export function sayOffMain(todoRef: string, off: OffMain[]): string {
  const lines = off.map((o) =>
    o.unread
      ? `- ${o.repo}: ${MAIN_UNREAD}, so whether your work is on main can't be told.`
      : o.branch
      ? `- ${o.repo}: ${o.branch} is on afk's remote and main doesn't carry it.`
      : `- ${o.repo}: afk's remote refused your push to ${o.refused!.ref} at ${o.refused!.at}, and nothing from s/${todoRef}/ has landed there since.`,
  );
  return [
    `${todoRef} can't close done: work it pushed is not on main.`,
    ...lines,
    `Land it (push your branch under s/${todoRef}/ and call land, or by the repo's own landing route), delete a branch you abandoned (git push origin :s/${todoRef}/<branch>), park until it can land, or close it wont_do and say why in the body.`,
  ].join("\n");
}
