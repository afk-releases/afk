import { run, tool } from "./exec";
import { allFull, keptGit } from "./git-kept";
import { valueAt } from "./values";
import { MAIN_UNREAD, mainRefOf } from "../main-ref";

/**
 * The image repo's commit each image is built at, as the version's values
 * name it (AFK-1080): read from `<file>#<path>` in a tree of the pointer
 * repo, here a checkout. An empty value is an image the version doesn't
 * run, and is skipped; a value naming no commit on the image repo's main is
 * refused, as a pointer naming one off main is. A full value's resolution is
 * kept for good, and a commit's being on main once git said it is, since
 * main only moves forward; one off main is asked again, as it may land
 * (AFK-10005). Main's ref is asked once a call.
 */
export async function imageCommits(
  read: (file: string) => string | null | Promise<string | null>,
  from: Record<string, string>,
  imageGit: string,
  imageRepo: string,
): Promise<Record<string, string>> {
  const commits: Record<string, string> = {};
  let main: string | null | undefined;
  for (const [image, at] of Object.entries(from)) {
    const [file, dotted] = at.split("#");
    const text = await read(file);
    if (text === null) throw new Error(`${file} isn't in the version, and ${image}'s commit is read from it`);
    const value = valueAt(text, dotted);
    if (value === null) throw new Error(`${at} names nothing in the version, and ${image}'s commit is read from it`);
    if (!value) continue;
    if (!/^[0-9a-f]{7,40}$/.test(value)) throw new Error(`${at} is ${value}, which isn't a commit of ${imageRepo}`);
    const parse = ["rev-parse", "--verify", "--quiet", `${value}^{commit}`];
    const r = allFull(value) ? await keptGit(imageGit, parse) : await run(tool("git"), parse, { cwd: imageGit });
    if (!r.ok || !r.stdout.trim()) throw new Error(`${at} names ${value}, which isn't a commit of ${imageRepo}`);
    const sha = r.stdout.trim();
    if (main === undefined) main = await mainRefOf(imageGit);
    if (!main) throw new Error(`${imageRepo}: ${MAIN_UNREAD}`);
    const onMain = await keptGit(imageGit, ["merge-base", "--is-ancestor", sha, main]);
    if (!onMain.ok) throw new Error(`${at} names ${sha.slice(0, 7)}, which isn't on ${imageRepo}'s main, and an image is delivered only from main`);
    commits[image] = sha;
  }
  return commits;
}
