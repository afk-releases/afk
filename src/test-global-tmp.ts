import { chmodSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

/**
 * A run's own directory is `<tmpdir>/afk-vt-<pid>-XXXXXX`, its pid that of the vitest that made it: short,
 * since tests listen on sockets under tmpdir() and macOS caps a socket's path at 104 bytes, and `afk-`, since
 * the sweep removes directories by name in a tmpdir other tools share.
 */
const RUN_DIR = /^afk-vt-(\d+)-[A-Za-z0-9]{6}$/;

/** Whether a process with this pid is running. EPERM means it is, as another user's. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Remove each run directory in `dir` whose vitest is no longer running: a run killed before its teardown. */
export function sweepRunDirs(dir: string, isAlive: (pid: number) => boolean = alive): string[] {
  const removed: string[] = [];
  for (const name of readdirSync(dir)) {
    const m = RUN_DIR.exec(name);
    if (!m || Number(m[1]) === process.pid || isAlive(Number(m[1]))) continue;
    rmSync(join(dir, name), { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

/**
 * The suite's first global setup (AFK-9069): a temp directory of the run's
 * own, as `TMPDIR`, removed once the suite ends. Every worker, and every
 * child a test spawns with the env it inherits, reads `tmpdir()` from it, so
 * what a test makes there and leaves goes with the run: its `mkdtemp`
 * fixtures, the shared roots `repo-path.ts` puts in `tmpdir()` under
 * vitest, and the PGlite pool that `test-global-pglite.ts`, set up after
 * this, makes. A run killed before its teardown leaves its directory, which
 * the next run's setup removes once its vitest is gone.
 */
export default function setup(): () => void {
  const before = process.env.TMPDIR;
  const base = tmpdir();
  // Each project that extends the root runs its global setup again, in the
  // same process: the first project's directory serves the run, and its
  // teardown, the last, removes it.
  if (RUN_DIR.exec(basename(base))?.[1] === String(process.pid)) return () => {};
  sweepRunDirs(base);
  const dir = mkdtempSync(join(base, `afk-vt-${process.pid}-`));
  // Open as a tmpdir is (sticky, every user's to write), not mkdtemp's 0700: a check pod runs the suite as
  // root, and a test that drops a child to nobody, as golden-layer.test.ts does, must reach its own dirs here.
  chmodSync(dir, 0o1777);
  process.env.TMPDIR = dir;
  return () => {
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
    rmSync(dir, { recursive: true, force: true });
  };
}
