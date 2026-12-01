import { createHash } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { gitDirs } from "./git-head";

/**
 * Whether a checkout's refs may have moved, told without a fork (AFK-2349).
 *
 * A look that asks git about a checkout on every nudge forks a process each
 * time, though the answer only changes when a ref, HEAD or the config does
 * (rule 2.14). Git writes every one of those by writing a lock file and
 * renaming it over the old, so each write gives the file a new inode: an
 * `lstat` of each says whether anything git would answer from has moved, in
 * syscalls and no process. What it reads is what `git log --all` and `@{u}`
 * read: HEAD, `config`, `packed-refs`, `shallow`, every loose ref and each
 * linked worktree's HEAD. The stamp is a digest of those, and an answer read
 * under one stamp stands until the stamp changes.
 *
 * It can only be cautious, never wrong the other way: a stamp moves for a
 * write that changed nothing (a `git gc` packing refs), which costs one read
 * again; it never stands still over a ref that moved.
 *
 * null where the checkout's git directory can't be read, which a caller
 * takes as "ask git": it forks, as it did before this module.
 */
export async function refStamp(checkout: string): Promise<string | null> {
  try {
    const dirs = await gitDirs(checkout);
    if (!dirs) return null;
    const lines: string[] = [];
    for (const [name, at] of [
      ["HEAD", path.join(/*turbopackIgnore: true*/ dirs.dir, "HEAD")],
      ["config", path.join(/*turbopackIgnore: true*/ dirs.common, "config")],
      ["config.worktree", path.join(/*turbopackIgnore: true*/ dirs.dir, "config.worktree")],
      ["packed-refs", path.join(/*turbopackIgnore: true*/ dirs.common, "packed-refs")],
      ["shallow", path.join(/*turbopackIgnore: true*/ dirs.common, "shallow")],
    ] as const) {
      lines.push(`${name} ${await fileStamp(at)}`);
    }
    // reftable keeps its refs in a directory of its own, swapped the same way.
    for (const dir of ["refs", "reftable"]) {
      await walk(path.join(/*turbopackIgnore: true*/ dirs.common, dir), dir, lines);
    }
    // `--all` walks every linked worktree's HEAD too.
    for (const tree of await names(path.join(/*turbopackIgnore: true*/ dirs.common, "worktrees"))) {
      lines.push(`worktrees/${tree}/HEAD ${await fileStamp(path.join(/*turbopackIgnore: true*/ dirs.common, "worktrees", tree, "HEAD"))}`);
    }
    return createHash("sha1").update(lines.join("\n")).digest("hex");
  } catch {
    return null;
  }
}

/** Inode, size and mtime in ns, or "-" for a file that isn't there. */
async function fileStamp(at: string): Promise<string> {
  try {
    const s = await lstat(/*turbopackIgnore: true*/ at, { bigint: true });
    return `${s.ino}:${s.size}:${s.mtimeNs}`;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "-";
    throw e;
  }
}

/** A directory's entries, sorted so the stamp is the same however readdir orders them; none where it isn't there. */
async function entriesOf(dir: string) {
  try {
    const entries = await readdir(/*turbopackIgnore: true*/ dir, { withFileTypes: true });
    return entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
}

async function names(dir: string): Promise<string[]> {
  return (await entriesOf(dir)).filter((e) => e.isDirectory()).map((e) => e.name);
}

/** Every file under a refs directory, by name. */
async function walk(dir: string, name: string, lines: string[]): Promise<void> {
  for (const entry of await entriesOf(dir)) {
    // A lock is a write in flight: the rename that ends it moves the stamp.
    if (entry.name.endsWith(".lock")) continue;
    const at = path.join(/*turbopackIgnore: true*/ dir, entry.name);
    const label = `${name}/${entry.name}`;
    if (entry.isDirectory()) await walk(at, label, lines);
    else lines.push(`${label} ${await fileStamp(at)}`);
  }
}

/**
 * Whether git ran and answered with a refusal (a numeric exit code: no
 * upstream, no HEAD yet), which is an answer the stamp keys, as against a git
 * that never answered (a spawn error, a kill, a timeout), which stands only
 * `FAILED_MS`.
 */
export function refusedByGit(e: unknown): boolean {
  const err = e as { code?: unknown; killed?: boolean; signal?: unknown };
  return typeof err?.code === "number" && !err.killed && !err.signal;
}

/** How long a read that threw stands before a look asks again. */
export const FAILED_MS = 60_000;

interface Kept {
  stamp: string;
  key: string;
  value: Promise<unknown>;
  /** When the read threw, as epoch ms; null while it hasn't. */
  failedAt: number | null;
}

const g = globalThis as unknown as { __afkKeptByRefs?: Map<string, Kept> };
/** `kind` and checkout → the answer read under a stamp; one slot each, so it holds no more than the repos. */
const kept = (g.__afkKeptByRefs ??= new Map<string, Kept>());

/**
 * A git answer about one checkout, kept until its refs move (AFK-2349).
 *
 * `kind` names the question and `key` whatever else the answer turns on, such
 * as the range asked. The stamp is read before `read` runs, and the answer
 * kept under it, so a ref that moves while git reads is read again at the
 * next look. Looks that arrive while it is read share the one read. A read
 * that throws is answered as it threw for `FAILED_MS`, then asked again, or
 * sooner where the stamp moves; a read that answers its failure as a value
 * (`refusedByGit`) is kept like any other. Where no stamp can be had, every
 * look reads.
 */
export async function keptByRefs<T>(
  kind: string,
  checkout: string,
  key: string,
  read: () => Promise<T>,
): Promise<T> {
  const stamp = await refStamp(checkout);
  if (stamp === null) return read();
  const slot = `${kind}\0${checkout}`;
  const was = kept.get(slot);
  if (
    was &&
    was.stamp === stamp &&
    was.key === key &&
    (was.failedAt === null || Date.now() - was.failedAt < FAILED_MS)
  ) {
    return was.value as Promise<T>;
  }
  const value = read();
  const entry: Kept = { stamp, key, value, failedAt: null };
  kept.set(slot, entry);
  value.catch(() => {
    entry.failedAt = Date.now();
  });
  return value;
}
