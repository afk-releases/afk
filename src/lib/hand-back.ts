import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { CheckHandBack } from "./cells/types";
import { pathMatcher } from "./path-match";

/**
 * What a check hands back to land (AFK-2564): the files it regenerated, as
 * its `hands_back:` in `.afk/checks.yaml` owns them. The place gives the
 * check's own container an empty directory at {@link HANDS_BACK_DIR}, named
 * by `$AFK_HANDS_BACK`; the check writes each file it regenerates under
 * `files/`, at its path in the repo, and each file it removes on a line of
 * `removed`. The check decides what goes, as the eval generator does with
 * its orphans: a file it left out is left as it is, never taken as removed,
 * so a hand-back cut short can't delete what it owns.
 *
 * Nothing it hands back lands outside what it owns: one stray path refuses
 * the landing, and only plain files are taken, never a link out of the
 * directory. The lander lands the rest as a commit of its own on top of the
 * change, recorded on the landing, where the secret scan and a public repo's
 * guard read it again (lander.ts). Guardrail code, listed in
 * `.afk/guardrails.yaml`: it decides what reaches main without a branch.
 */

/** Where a check's container finds the directory it hands files back in. */
export const HANDS_BACK_DIR = "/handback";

/** The variable that names it, and is set only where the place takes files back. */
export const HANDS_BACK_ENV = "AFK_HANDS_BACK";

/** Whether a repo path is one a check's `hands_back:` owns: one of its globs matches it, and none of its `!` ones. */
export function ownedBy(globs: string[]): (p: string) => boolean {
  const take = pathMatcher(globs.filter((g) => !g.startsWith("!")));
  const leave = globs.filter((g) => g.startsWith("!")).map((g) => g.slice(1).trim());
  const left = leave.length > 0 ? pathMatcher(leave) : () => false;
  return (p) => take(p) && !left(p);
}

/** What one check handed back, read from its directory: the files it wrote and the paths it removed. */
export interface HandedBack {
  check: string;
  written: string[];
  removed: string[];
}

const inRepo = (p: string) => !!p && !p.startsWith("/") && !p.split("/").some((s) => s === ".." || s === "." || s === "") && p !== ".git" && !p.startsWith(".git/");

/**
 * Read what `check` handed back in `dir`, or why it can't land: a path it
 * doesn't own, outside the repo, or anything but a plain file.
 */
export function readHandBack(dir: string, check: string, globs: string[]): HandedBack | { error: string } {
  const files = path.join(/*turbopackIgnore: true*/ dir, "files");
  const written: string[] = [];
  const odd: string[] = [];
  const walk = (at: string, rel: string) => {
    for (const entry of readdirSync(/*turbopackIgnore: true*/ at, { withFileTypes: true })) {
      const p = rel ? `${rel}/${entry.name}` : entry.name;
      const full = path.join(/*turbopackIgnore: true*/ at, entry.name);
      if (entry.isDirectory()) walk(full, p);
      else if (entry.isFile() && lstatSync(/*turbopackIgnore: true*/ full).isFile()) written.push(p);
      else odd.push(p);
    }
  };
  if (existsSync(/*turbopackIgnore: true*/ files)) walk(files, "");
  const listed = path.join(/*turbopackIgnore: true*/ dir, "removed");
  const removed = existsSync(/*turbopackIgnore: true*/ listed)
    ? readFileSync(/*turbopackIgnore: true*/ listed, "utf8")
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
    : [];
  return judged(check, globs, written, removed, odd);
}

/** What was handed back, or why none of it lands: anything not a plain file, or a path its hands_back: doesn't own. */
function judged(check: string, globs: string[], written: string[], removed: string[], odd: string[]): HandedBack | { error: string } {
  const owned = ownedBy(globs);
  const stray = [...written, ...removed].filter((p) => !inRepo(p) || !owned(p));
  if (odd.length > 0) return { error: `the check ${check} handed back ${odd.slice(0, 5).join(", ")}, which ${odd.length === 1 ? "is" : "are"} not a plain file, so nothing it handed back lands` };
  if (stray.length > 0) {
    return { error: `the check ${check} handed back ${stray.slice(0, 5).join(", ")}${stray.length > 5 ? ` and ${stray.length - 5} more` : ""}, outside what its hands_back: owns (${globs.join(", ")}), so nothing landed` };
  }
  return { check, written: [...written].sort(), removed: [...new Set(removed)].sort() };
}

/**
 * Write what a cell's check pod handed back (AFK-2585) into `dir`, in the
 * layout a place hands the lander, so the lander reads and judges it as it
 * does Colima's: a path its hands_back: doesn't own refuses the landing
 * there. What can't be written as that layout at all, anything but a plain
 * file or a path out of the repo, refuses the lot here, by the same words,
 * and nothing of it is written, so no path out of the directory is.
 */
export function writeHandBack(dir: string, check: string, globs: string[], back: CheckHandBack): { error: string } | null {
  const written = back.files.map((f) => f.path);
  if (back.odd.length > 0 || [...written, ...back.removed].some((p) => !inRepo(p))) {
    const refused = judged(check, globs, written, back.removed, back.odd);
    if ("error" in refused) return refused;
  }
  for (const f of back.files) {
    const target = path.join(/*turbopackIgnore: true*/ dir, "files", f.path);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, Buffer.from(f.content, "base64"));
  }
  if (back.removed.length > 0) writeFileSync(path.join(/*turbopackIgnore: true*/ dir, "removed"), `${back.removed.join("\n")}\n`);
  return null;
}

/**
 * The first part of `p` that is a link in `tree`, or null. The branch beneath
 * a hand-back writes the tree, so it may have committed a link where a check
 * hands a file back: writing through it would reach outside the checkout
 * (AFK-2585, the security lead's point). A link at the path itself counts too,
 * since a copy onto it writes its target.
 */
function linkIn(tree: string, p: string): string | null {
  const parts = p.split("/");
  for (let i = 1; i <= parts.length; i++) {
    const at = parts.slice(0, i).join("/");
    try {
      if (lstatSync(path.join(/*turbopackIgnore: true*/ tree, at)).isSymbolicLink()) return at;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Write what was handed back into a checkout's tree: each file over its own,
 * and each removed one gone. Refused, with nothing written, where any path
 * runs through a link in the tree.
 */
export function applyHandBack(dir: string, tree: string, back: HandedBack): { error: string } | null {
  const linked = [...back.written, ...back.removed].flatMap((p) => {
    const at = linkIn(tree, p);
    return at ? [`${p} (through ${at})`] : [];
  });
  if (linked.length > 0) {
    return { error: `the check ${back.check} handed back ${linked.slice(0, 5).join(", ")}${linked.length > 5 ? ` and ${linked.length - 5} more` : ""}, which ${linked.length === 1 ? "runs" : "run"} through a link in the change, so nothing it handed back lands` };
  }
  for (const p of back.written) {
    const target = path.join(/*turbopackIgnore: true*/ tree, p);
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(path.join(/*turbopackIgnore: true*/ dir, "files", p), target);
  }
  for (const p of back.removed) rmSync(path.join(/*turbopackIgnore: true*/ tree, p), { force: true });
  return null;
}
