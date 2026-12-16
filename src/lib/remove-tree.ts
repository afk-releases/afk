import { execFile } from "node:child_process";
import { readdir, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { clamped } from "./work-class.ts";

/**
 * Deleting a tree without holding the server's thread (rule 2.20 of the
 * Verification standard, AFK-2293).
 *
 * The server does its work on one thread, so `rmSync` with `recursive` holds
 * every page, tool call and landing until the disk has unlinked the last file:
 * the session scratch sweep held it 14 to 20 s a clone. `rm` from
 * `node:fs/promises` frees the thread but queues every unlink at once on
 * libuv's four-thread pool, where Next gzips its answers and fs calls and
 * `dns.lookup` wait: on the M5 a stat beside it waited up to 895 ms. A child
 * `rm -rf` holds neither, so every tree delete in server code is one, here.
 * `thread-hold.guard.ts` refuses any other.
 */

const exec = promisify(execFile);

/** What a tree's delete runs: `rm -rf`, clamped below the board's class (work-class.ts), since a big tree's delete runs for minutes. */
export function removeCommand(dir: string, platform: NodeJS.Platform = process.platform): [string, string[]] {
  return clamped("rm", ["-rf", "--", dir], platform);
}

/**
 * Delete `dir` and everything under it with an awaited child `rm -rf`, never
 * through a shell. A path that isn't absolute is refused. A failure is logged
 * and resolves: a `finally` that throws replaces what its `try` returned.
 */
export async function removeTree(dir: string): Promise<void> {
  if (!path.isAbsolute(dir)) {
    console.error(`[afk] remove tree: ${dir} isn't an absolute path, so it is left alone`);
    return;
  }
  try {
    // `rm -rf` prints only its failures, which Node's own 1 MiB default bounds (AFK-8990): an overrun ends it as any failure does, logged below.
    // It starts in the system's temporary directory, which always exists, never in afk's checkout (AFK-12661).
    await exec(...removeCommand(dir), { cwd: tmpdir(), timeout: 30 * 60_000 });
  } catch (e) {
    console.error(`[afk] remove tree: ${dir} could not be deleted:`, e instanceof Error ? e.message : e);
  }
}

/** What a path moved aside to be deleted is named, under its own parent: the scans skip a name starting with a dot. */
const ASIDE = ".removing-";

/**
 * Move `dir` aside with one rename, then delete it. For a path a session's
 * launch makes again (its scratch, its simulator set, its secrets): a session
 * revived mid-delete then gets a fresh directory rather than one being emptied
 * under it. Nothing to do where `dir` is gone already. The rename is awaited,
 * off the server's thread, since the roots are on a hub's shared volume
 * (AFK-14253): every caller awaits this, so the path is free once the rename
 * settles, before the delete starts.
 */
export async function removeAside(dir: string): Promise<void> {
  const aside = path.join(/*turbopackIgnore: true*/ path.dirname(dir), `${ASIDE}${path.basename(dir)}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`);
  try {
    await rename(dir, aside);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    throw e;
  }
  await removeTree(aside);
}

/** Delete what {@link removeAside} left under `root` when it was cut short, as an Install now does mid-delete. */
export async function removeLeftAside(root: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(/*turbopackIgnore: true*/ root);
  } catch {
    return;
  }
  for (const name of names) if (name.startsWith(ASIDE)) await removeTree(path.join(/*turbopackIgnore: true*/ root, name));
}

/** Whether a name under a root is a session's own, rather than something moved aside or hidden. */
export function isSessionEntry(name: string): boolean {
  return !name.startsWith(".");
}
