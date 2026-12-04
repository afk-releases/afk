/**
 * The doc anchors check (AFK-9568): whether a branch left a doc comment
 * above a declaration it doesn't describe, the fault ten Verify rounds sent
 * back under rule 2.11 in the week to 23 Nov 2026.
 *
 *   npx tsx scripts/doc-anchors.mts [--base origin/main] [--head HEAD] [--repo .] [--json]
 *
 * It reads each file the diff from where `--head` leaves `--base` (their
 * merge base) to `--head` changes, renames followed, a renamed file read
 * against its path at the base, and parses both sides with TypeScript's
 * parser. Every node TypeScript attaches a `/** … *\/` block to is a
 * declaration here, members of classes, interfaces, type literals and
 * object literals included, keyed by its path of names (`RoleWakes.tell`).
 * Blocks are matched across the two sides by their text, two with the same
 * text in one file in order. It lists:
 * - **moved**: a block that sat above one declaration at the base and sits
 *   above another at the head, where the first still exists at the head (a
 *   declaration put between them), or where it is gone and the one now
 *   under the block existed at the base (a delete that leaves its comment on
 *   the next). Where the one now under it is new at the head, it is a
 *   rename, and not listed.
 * - **stacked**: a declaration two blocks sit directly above at the head,
 *   where the same declaration at the base had one or none: one stacked at
 *   the base is main's, however the branch rewords its blocks. In a file the
 *   branch adds, its first doc block, below its imports or above them,
 *   stacked on a declaration's own is the module's comment; in any file, so
 *   is a block a blank line parts from what follows it. Neither counts for
 *   either list.
 *
 * Each by file and line at the head. It exits 1 where it lists one, 2 on
 * bad arguments, and 0 otherwise. It reads git alone, so it needs no
 * checkout of either commit. It is a script a session runs, never a check in
 * `.afk/checks.yaml`, since a check gets a tree with no history, as
 * `scripts/move-check.mts` is, whose git it reads through. The reading
 * itself, from each side's text, is `src/lib/doc-anchors/read.ts` and
 * `report.ts`, which a
 * change Verify's ask runs too, refusing the round where it lists one
 * (AFK-12957).
 */
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { anchorFindings } from "../src/lib/doc-anchors/read.ts";
import { changedOf, report, type DocAnchors, type Finding } from "../src/lib/doc-anchors/report.ts";
import { git, show } from "./move-check.mts";

export { anchorFindings, readAnchors, type Anchor, type Read } from "../src/lib/doc-anchors/read.ts";
export { report, type DocAnchors, type Finding } from "../src/lib/doc-anchors/report.ts";

/** Each changed file the check reads, with its path at the base where it had one. */
export function changedFiles(repo: string, mergeBase: string, head: string): { base: string | null; head: string }[] {
  return changedOf(git(repo, ["diff", "--name-status", "-M", "--no-ext-diff", mergeBase, head]));
}

export function docAnchors(input: { repo: string; base: string; head: string }): DocAnchors {
  const head = git(input.repo, ["rev-parse", input.head]).trim();
  const mergeBase = git(input.repo, ["merge-base", input.base, head]).trim();
  const files = changedFiles(input.repo, mergeBase, head);
  const findings: Finding[] = [];
  for (const f of files) {
    const after = show(input.repo, head, f.head);
    if (after === null) continue;
    const before = f.base === null ? null : show(input.repo, mergeBase, f.base);
    findings.push(...anchorFindings(before, after, f.head, f.base ?? f.head));
  }
  return { mergeBase, head, files: files.map((f) => f.head), findings, ok: findings.length === 0 };
}

const HELP = "usage: doc-anchors [--base <rev>, origin/main by default] [--head <rev>] [--repo <dir>] [--json]";

/**
 * The command, as its exit code: 0 clean, 1 where it lists a comment, 2 on a
 * bad argument or a revision git can't read. `say` and `warn` take what it
 * prints to stdout and stderr.
 */
export function main(argv: string[], say: (line: string) => void = console.log, warn: (line: string) => void = console.error): number {
  let values: { base?: string; head?: string; repo?: string; json?: boolean; help?: boolean };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        base: { type: "string", default: "origin/main" },
        head: { type: "string", default: "HEAD" },
        repo: { type: "string", default: "." },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    }));
  } catch (e) {
    warn(`doc-anchors: ${(e as Error).message}`);
    warn(HELP);
    return 2;
  }
  if (values.help) {
    warn(HELP);
    return 0;
  }
  let r: DocAnchors;
  try {
    r = docAnchors({ repo: values.repo!, base: values.base!, head: values.head! });
  } catch (e) {
    warn(`doc-anchors: ${(e as Error).message}`);
    return 2;
  }
  say(values.json ? JSON.stringify(r, null, 2) : report(r));
  return r.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exit(main(process.argv.slice(2)));
}
