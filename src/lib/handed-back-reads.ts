import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";

/**
 * What a test outside `copies` reads of the files a check hands back
 * (AFK-8151). A check that declares `hands_back:` regenerates those files on
 * a landing and lands them after every other check has run on the stale
 * copy, so no other check may read them (Verification standard 1.1.2). The
 * suite's setup watches the reads of each file's own process: every node:fs
 * call that reads a file or copies a tree, sync, callback and promise alike, and `syncBuiltinESMExports` carries the wrapped calls to the named
 * imports of `node:fs` and `node:fs/promises`. A listing is no read: the
 * guards that walk the whole tree list every directory, and judge paths, not
 * what the files hold. A child process's reads are out of its sight.
 *
 * The env variable carries every check's `hands_back:` globs, as
 * vitest.config.mts reads them from `.afk/checks.yaml`; the `copies`
 * project, whose check regenerates the files before it tests them, sets it
 * empty.
 */
export const HANDED_BACK_ENV = "AFK_HANDED_BACK_GLOBS";

/** The literal directories before each `hands_back:` glob's first wildcard: a read outside all of them is never owned. */
export function ownedRoots(globs: string[]): string[] {
  return globs
    .filter((g) => !g.startsWith("!"))
    .map((g) => {
      const literal = g.replace(/^\.\//, "").split(/[*?]/)[0]!;
      return /[*?]/.test(g) ? literal.slice(0, literal.lastIndexOf("/") + 1).replace(/\/$/, "") : literal.replace(/\/+$/, "");
    });
}

/** A read's repo path where it falls under one of `roots`, else null. */
export function underRoots(root: string, roots: string[], target: unknown): string | null {
  const p = typeof target === "string" ? target : target instanceof URL ? (target.protocol === "file:" ? target.pathname : null) : Buffer.isBuffer(target) ? target.toString() : null;
  if (p === null) return null;
  const rel = path.relative(root, path.resolve(p)).split(path.sep).join("/");
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return roots.some((r) => r === "" || rel === r || rel.startsWith(`${r}/`)) ? rel : null;
}

/** Whether an `open` flag reads: absent, `r`, `r+`, `rs+`, or a number with no write bits. */
function opensToRead(flags: unknown): boolean {
  if (flags === undefined || flags === null) return true;
  if (typeof flags === "string") return flags.startsWith("r");
  if (typeof flags === "number") return (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR)) !== fs.constants.O_WRONLY;
  return true;
}

/** The calls that read a file, and those that copy what a directory holds. */
const FILES = ["readFileSync", "readFile", "copyFileSync", "copyFile", "createReadStream", "readlinkSync", "readlink"] as const;
const TREES = ["cpSync", "cp"] as const;
const PROMISE_FILES = ["readFile", "copyFile", "readlink"] as const;
const PROMISE_TREES = ["cp"] as const;

/**
 * The path a read is judged by: a file's own, and for a copy of a directory,
 * a path inside it, so `!…/graders/**` leaves a copy of graders alone while
 * a copy of a generated directory counts.
 */
export function judgedPath(rel: string, tree: boolean): string {
  return tree ? `${rel === "" ? "" : `${rel}/`}_` : rel;
}

/**
 * Wrap node:fs's reads so each that falls under `roots` is passed to `seen`
 * as the repo path it is judged by ({@link judgedPath}), then made as before. Returns the call that puts them back.
 */
export function watchReads(root: string, roots: string[], seen: (rel: string) => void): () => void {
  const undo: (() => void)[] = [];
  const wrap = (on: Record<string, unknown>, name: string, tree: boolean, reads: (args: unknown[]) => boolean = () => true) => {
    const was = on[name] as ((...a: unknown[]) => unknown) | undefined;
    if (typeof was !== "function") return;
    const watched = function (this: unknown, ...args: unknown[]) {
      if (reads(args)) {
        const rel = underRoots(root, roots, args[0]);
        if (rel !== null) seen(judgedPath(rel, tree));
      }
      return was.apply(this, args);
    };
    on[name] = watched;
    undo.push(() => (on[name] = was));
  };
  const loose = fs as unknown as Record<string, unknown>;
  const promises = fs.promises as unknown as Record<string, unknown>;
  for (const name of FILES) wrap(loose, name, false);
  for (const name of TREES) wrap(loose, name, true);
  for (const name of PROMISE_FILES) wrap(promises, name, false);
  for (const name of PROMISE_TREES) wrap(promises, name, true);
  wrap(loose, "openSync", false, (a) => opensToRead(a[1]));
  wrap(loose, "open", false, (a) => opensToRead(typeof a[1] === "function" ? undefined : a[1]));
  wrap(promises, "open", false, (a) => opensToRead(a[1]));
  syncBuiltinESMExports();
  return () => {
    for (const u of undo.reverse()) u();
    syncBuiltinESMExports();
  };
}

/** The line a file fails on, naming each handed-back path it read. */
export function readsRefusal(judged: string[]): string {
  const paths = judged.map((p) => (p === "_" ? "." : p.endsWith("/_") ? p.slice(0, -2) : p));
  return `read ${paths.length === 1 ? "a file" : `${paths.length} files`} a check hands back (\`hands_back:\` in .afk/checks.yaml), which only the \`copies\` project may read, since every other check runs on the copy before it is regenerated (AFK-8151): ${paths.join(", ")}`;
}
