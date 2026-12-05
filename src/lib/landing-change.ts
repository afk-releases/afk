import { execFile } from "node:child_process";
import { CHILD_OUTPUT_BYTES, rethrowNamed } from "./child-output";
import { promisify } from "node:util";

/**
 * A landing's change, read once (AFK-2557): what `head` changes against
 * `base`, as every gate and finding the lander runs reads it. Before this,
 * the lander read the change about eight times with five sets of flags, and
 * only the reads with rename detection on listed a renamed file by its new
 * path alone, so renaming a guarded file out of a guarded place skipped the
 * guardrail hold, the chart rule and the workflow rule.
 *
 * - **Paths** come from the raw records and numstat, read with `-z --no-renames`:
 *   a rename is a deletion of its old path and an addition of its new one, so
 *   both sides are in it, and no path is misread for its characters.
 * - **The patch** is one default-context diff, read by its structure
 *   (`sectionsOf`, as AFK-2410 read additions): each path's section of it,
 *   with the lines it adds and removes, so no line's text is ever taken for
 *   a header.
 *
 * Built from git's output by `changeOf`, so gates and findings are tested on
 * a value, with no git world.
 */

const exec = promisify(execFile);

/** One line a patch adds or removes: its number in the file's new side or old side, and its text. */
export interface PatchLine {
  line: number;
  text: string;
}

/** One file's section of a patch, from its `diff --git` line up to the next. */
export interface PatchSection {
  /** The path its `diff --git` line names; null where it can't be read. */
  path: string | null;
  /** Its `+++ b/` path: null for a deleted file, or one with no hunks (binary, a mode change). */
  newPath: string | null;
  /** Its text, exactly as git printed it, newline-terminated. */
  text: string;
  added: PatchLine[];
  removed: PatchLine[];
}

/** One path the change touches. */
export interface ChangedPath {
  path: string;
  /** Added, deleted, or modified (a mode or type change included). */
  status: "A" | "M" | "D";
  /** Lines added and deleted, by numstat; null for a binary. */
  added: number | null;
  deleted: number | null;
  /** Its part of the patch: the lines it adds and removes, and the text. */
  patch: { text: string; added: PatchLine[]; removed: PatchLine[] };
}

export interface LandingChange {
  base: string;
  head: string;
  /** Every path, in git's order: a rename is its old path deleted and its new one added. */
  files: ChangedPath[];
}

/** Every path the change touches, both sides of a rename. */
export function pathsOf(change: LandingChange): string[] {
  return change.files.map((f) => f.path);
}

/**
 * The patch of these paths, as `git diff --no-renames base head -- <paths>`
 * prints it: the guardrail hold's digest is over this text, so it stays
 * exactly what the hold read before (AFK-1004).
 */
export function patchOf(change: LandingChange, paths: readonly string[]): string {
  const wanted = new Set(paths);
  return change.files
    .filter((f) => wanted.has(f.path))
    .map((f) => f.patch.text)
    .join("");
}

/** A path as `git diff` prints it, C-quoted where it holds odd characters: octal escapes are its UTF-8 bytes. */
export function unquote(p: string): string {
  if (p.length < 2 || !p.startsWith('"') || !p.endsWith('"')) return p;
  const escapes: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };
  const chars = [...p.slice(1, -1)];
  const bytes: number[] = [];
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] !== "\\") {
      bytes.push(...Buffer.from(chars[i]));
      continue;
    }
    const octal = /^[0-7]{3}/.exec(chars.slice(i + 1, i + 4).join(""));
    if (octal) {
      bytes.push(parseInt(octal[0], 8));
      i += 3;
    } else {
      i++;
      bytes.push(escapes[chars[i]] ?? chars[i]?.charCodeAt(0) ?? 92);
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

/**
 * The path a `diff --git` line names, read with renames off, where both
 * sides name the same path and so are the same length: `a/<p> b/<p>`, each
 * side C-quoted alike where it holds odd characters.
 */
function headerPath(rest: string): string | null {
  if ((rest.length - 1) % 2 !== 0) return null;
  const half = (rest.length - 1) / 2;
  const a = unquote(rest.slice(0, half));
  const b = unquote(rest.slice(half + 1));
  if (rest[half] !== " " || !a.startsWith("a/") || !b.startsWith("b/") || a.slice(2) !== b.slice(2)) return null;
  return b.slice(2);
}

/**
 * A patch, from `git diff` or `git show --format=` run with
 * `--src-prefix=a/ --dst-prefix=b/`, split into one section per file and
 * read by its structure, never by a line's prefix alone (AFK-2410): a file's
 * `+++ ` header is read only between its `diff --git` line and its first
 * `@@`, and each hunk's lines are counted off its `-a,b +c,d`, so an added
 * line whose text is `++ b/x` (printed `+++ b/x`) is an addition like any
 * other, never a header. A line the structure has no place for throws rather
 * than being skipped, so nothing a gate should read goes unread.
 */
export function sectionsOf(patch: string): PatchSection[] {
  const out: PatchSection[] = [];
  const lines = patch.split("\n");
  if (lines.at(-1) === "") lines.pop();
  let state: "start" | "header" | "hunks" = "start";
  let cur: PatchSection | null = null;
  let start = 0;
  let oldLeft = 0;
  let newLeft = 0;
  let oldAt = 0;
  let at = 0;
  const malformed = (i: number) => new Error(`the diff's line ${i + 1} isn't where its structure has a place for it, so it can't be read safely`);
  const close = (end: number) => {
    if (cur) cur.text = lines.slice(start, end).join("\n") + "\n";
  };
  for (const [i, l] of lines.entries()) {
    if (oldLeft > 0 || newLeft > 0) {
      if (l.startsWith("+") && newLeft > 0) {
        cur!.added.push({ line: at, text: l.slice(1) });
        at++;
        newLeft--;
      } else if (l.startsWith("-") && oldLeft > 0) {
        cur!.removed.push({ line: oldAt, text: l.slice(1) });
        oldAt++;
        oldLeft--;
      } else if (l.startsWith(" ") && oldLeft > 0 && newLeft > 0) {
        at++;
        oldAt++;
        oldLeft--;
        newLeft--;
      } else if (!l.startsWith("\\")) throw malformed(i);
      continue;
    }
    if (l.startsWith("diff --git ")) {
      close(i);
      start = i;
      cur = { path: headerPath(l.slice("diff --git ".length)), newPath: null, text: "", added: [], removed: [] };
      out.push(cur);
      state = "header";
      continue;
    }
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(l);
    if (hunk) {
      if (state === "start") throw malformed(i);
      state = "hunks";
      oldAt = Number(hunk[1]);
      oldLeft = hunk[2] === undefined ? 1 : Number(hunk[2]);
      at = Number(hunk[3]);
      newLeft = hunk[4] === undefined ? 1 : Number(hunk[4]);
      continue;
    }
    if (state === "header") {
      if (l.startsWith("+++ ") && l !== "+++ /dev/null") {
        // git ends an unquoted name holding a space with a tab; a name that really ends in one is quoted.
        const p = unquote(l.slice(4).replace(/\t$/, ""));
        if (!p.startsWith("b/")) throw malformed(i);
        cur!.newPath = p.slice(2);
      }
      continue;
    }
    // Between hunks only a file's next hunk, the next file, or git's "\ No newline" note can come.
    if (l.startsWith("\\") || (state === "start" && l === "")) continue;
    throw malformed(i);
  }
  if (oldLeft > 0 || newLeft > 0) throw malformed(lines.length);
  close(lines.length);
  return out;
}

/**
 * The change from git's three outputs over `base..head`: `--name-status -z
 * --no-renames`, `--numstat -z --no-renames`, and the patch (`readChange`
 * says how it is read). Each path's sections are matched by the path their
 * `diff --git` line names, so a type change, which git prints as two
 * sections, keeps both. A path with no section, or a section with no path,
 * throws: the change couldn't be read whole.
 */
export function changeOf(base: string, head: string, nameStatus: string, numstat: string, patch: string): LandingChange {
  const parts = nameStatus.split("\0").filter(Boolean);
  const counts = new Map<string, { added: number | null; deleted: number | null }>();
  for (const rec of numstat.split("\0").filter(Boolean)) {
    const [added, deleted, ...rest] = rec.replace(/^\n+/, "").split("\t");
    counts.set(rest.join("\t"), added === "-" ? { added: null, deleted: null } : { added: Number(added), deleted: Number(deleted) });
  }
  const sections = new Map<string, PatchSection[]>();
  for (const s of sectionsOf(patch)) {
    if (s.path === null) throw new Error(`the change's patch names a file it can't be read for: ${s.text.split("\n")[0]}`);
    (sections.get(s.path) ?? sections.set(s.path, []).get(s.path)!).push(s);
  }
  const files: ChangedPath[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const path = parts[i + 1];
    const own = sections.get(path);
    if (!own) throw new Error(`the change's patch has no part for ${path}, so it couldn't be read whole`);
    sections.delete(path);
    const n = counts.get(path) ?? { added: null, deleted: null };
    files.push({
      path,
      status: (parts[i][0] === "A" || parts[i][0] === "D" ? parts[i][0] : "M") as ChangedPath["status"],
      added: n.added,
      deleted: n.deleted,
      patch: { text: own.map((s) => s.text).join(""), added: own.flatMap((s) => s.added), removed: own.flatMap((s) => s.removed) },
    });
  }
  const stray = [...sections.keys()];
  if (stray.length > 0) throw new Error(`the change's patch has parts for ${stray.join(", ")}, which its paths don't list`);
  return { base, head, files };
}

async function git(args: string[], cwd: string, env?: Record<string, string>): Promise<string> {
  return (await exec("git", args, { cwd, maxBuffer: CHILD_OUTPUT_BYTES, ...(env ? { env: { ...process.env, ...env } } : {}) }).catch(rethrowNamed)).stdout;
}

/**
 * What `head` changes against `base`, read once in `gitDir`, a clone or a
 * bare repo. `head` may be a tree, and `env` an object directory of its own
 * that holds it (AFK-4588's trial rebase).
 *
 * One git process prints all three of `changeOf`'s outputs (AFK-13130):
 * `--raw --numstat -p -z` prints each path's raw record (`:<modes> <shas>
 * <status>` and its path, as name-status would with the modes and shas
 * before), then each numstat record, then one empty record, then the patch
 * as a plain `git diff` prints it, since `-z` changes only the records.
 */
export async function readChange(gitDir: string, base: string, head: string, env?: Record<string, string>): Promise<LandingChange> {
  const out = await git(["diff", "--raw", "--numstat", "-p", "-z", "--no-renames", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", base, head], gitDir, env);
  return changeOf(base, head, ...splitCombined(out));
}

/**
 * The name-status, numstat and patch that `git diff --raw --numstat -p -z`
 * prints in one: nothing at all for an empty change. A record is never
 * empty, so the first empty one is the separator before the patch; the
 * patch holds no NUL, since git prints a file holding one as binary.
 */
export function splitCombined(out: string): [nameStatus: string, numstat: string, patch: string] {
  if (out === "") return ["", "", ""];
  const end = out.indexOf("\0\0");
  const records = (end === -1 ? out : out.slice(0, end)).split("\0");
  const patch = end === -1 ? "" : out.slice(end + 2);
  const nameStatus: string[] = [];
  const numstat: string[] = [];
  for (let i = 0; i < records.length; i++) {
    if (records[i].startsWith(":")) {
      // `:<old mode> <new mode> <old sha> <new sha> <status>`, then the path as its own record.
      nameStatus.push(records[i].slice(records[i].lastIndexOf(" ") + 1), records[++i]);
    } else numstat.push(records[i]);
  }
  return [nameStatus.map((r) => `${r}\0`).join(""), numstat.map((r) => `${r}\0`).join(""), patch];
}
