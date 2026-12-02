import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AFK_HOME, repoDirName } from "../repo-path";
import { removeTree } from "../remove-tree";
import { clamped } from "../work-class";

/**
 * The shallow cuts a terminal's first checkout is sent (AFK-10830). A cut is
 * a git bundle of main from a shallow clone of the hub's bare at a depth
 * that reaches back to the product's pins, and its `shallow` list, where the
 * history stops. Every person's first checkout of a repo needs the same cut
 * until main or a pin moves, and making it packs every object afresh, about
 * 2 s for afk. So the hub keeps the newest cut of each repo on its disk,
 * `<slug>/<repo>/<branch>-<tip>-<depth>/`, made at the first checkout that
 * wants it and again by the shell pod sweep once main or a pin moves
 * (`freshenCuts` in `shells.ts`), and sends the one kept.
 *
 * A cut's content is fixed by its branch, tip and depth, so a cut kept under
 * that name is the cut any open would make; the depth already counts the git
 * of record's head where a held repo reaches back to it. An older cut of the
 * repo goes once nobody is sending it, and a repo's cuts all go once no
 * checkout has wanted one for `UNWANTED_MS`, so the disk holds at most one
 * cut per repo a person has opened that week, beside one being sent.
 */
export const CUTS_ROOT = process.env.VITEST
  ? path.join(/*turbopackIgnore: true*/ os.tmpdir(), `afk-test-shell-cuts-${process.pid}`)
  : path.join(/*turbopackIgnore: true*/ AFK_HOME, "shell-cuts");

/** How long a repo's cuts are kept with no checkout wanting one. */
export const UNWANTED_MS = 7 * 24 * 60 * 60_000;

/** The cut one checkout wants: its product, repo, the bare it is cut from, main's branch and tip, and the depth. */
export interface CutAsk {
  slug: string;
  repo: string;
  bare: string;
  branch: string;
  tip: string;
  depth: number;
}

/** What a checkout sends: the bundle's file and its shallow list, whether it was kept before this ask, and `done` once it is sent. */
export interface Cut {
  file: string;
  shallow: string[];
  kept: boolean;
  done: () => void;
}

/** What a repo's checkout last wanted, so the sweep can make its next cut ahead of the open. */
export interface Wanted {
  repo: string;
  pinning: string[];
  /** The git of record's head the depth reached back to, where it did. */
  recorded: string | null;
}

/**
 * The priority a cut's git runs at off macOS (rule 2.20): it packs every
 * object of the repo, about 2 s of a core for afk, so below the server's
 * thread, whether an open or the sweep started it.
 */
export const CUT_NICE = 10;

/** The command a cut runs as git, and how it lowers its priority; a test stands either in. */
export const cutDeps: { git: string; setPriority: (pid: number, priority: number) => void } = {
  git: "git",
  setPriority: (pid, priority) => os.setPriority(pid, priority),
};

/** The first gap before the sweep tries a repo's cut again after one failed, doubled after each failure in a row, up to `RETRY_CAP_MS`. */
export const RETRY_FIRST_MS = 60_000;
export const RETRY_CAP_MS = 60 * 60_000;

/**
 * Cuts being made, how many sends hold each, and each repo's failures in a
 * row with when the sweep may try it again, across every bundle's copy of
 * this module (rule 2.15).
 */
const g = globalThis as unknown as {
  __afkShellCuts?: { making: Map<string, Promise<void>>; users: Map<string, number>; failed: Map<string, { count: number; nextAt: number }> };
};
const cuts = (g.__afkShellCuts ??= { making: new Map(), users: new Map(), failed: new Map() });

/** A repo's directory of cuts. */
export function repoCuts(slug: string, repo: string, root: string = CUTS_ROOT): string {
  return path.join(/*turbopackIgnore: true*/ root, slug, repoDirName(repo));
}

function cutDir(ask: CutAsk, root: string): string {
  return path.join(/*turbopackIgnore: true*/ repoCuts(ask.slug, ask.repo, root), `${encodeURIComponent(ask.branch)}-${ask.tip}-${ask.depth}`);
}

/**
 * The cut `ask` names: the kept one where there is one, else made now, while
 * any other ask for it waits for the same making. The caller calls `done`
 * once it has sent it, and until every caller has, no prune removes it.
 */
export async function cutOf(ask: CutAsk, root: string = CUTS_ROOT): Promise<Cut> {
  const dir = cutDir(ask, root);
  cuts.users.set(dir, (cuts.users.get(dir) ?? 0) + 1);
  let released = false;
  const done = () => {
    if (released) return;
    released = true;
    cuts.users.set(dir, (cuts.users.get(dir) ?? 1) - 1);
    if (cuts.users.get(dir)! <= 0) cuts.users.delete(dir);
  };
  try {
    const kept = await isKept(dir);
    if (!kept) await making(dir, ask);
    const shallow = (await readFile(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ dir, "shallow"), "utf8")).split("\n").filter(Boolean);
    return { file: path.join(/*turbopackIgnore: true*/ dir, "main.bundle"), shallow, kept, done };
  } catch (e) {
    done();
    throw e;
  }
}

async function isKept(dir: string): Promise<boolean> {
  return await stat(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ dir, "shallow")).then(() => true, () => false);
}

/** The one making of `dir` in flight, started where none is; the repo's other cuts are pruned once it is made. */
function making(dir: string, ask: CutAsk): Promise<void> {
  let made = cuts.making.get(dir);
  if (!made) {
    made = make(dir, ask)
      .then(() => pruneRepo(path.dirname(dir), dir))
      .finally(() => cuts.making.delete(dir));
    cuts.making.set(dir, made);
  }
  return made;
}

/**
 * Make a cut beside where it goes and move it there whole, so a reader never
 * sees half a cut: a shallow clone of the bare, so git itself works out where
 * the history stops, its bundle, and its shallow list.
 */
async function make(dir: string, ask: CutAsk): Promise<void> {
  const tmp = `${dir}.making-${randomBytes(4).toString("hex")}`;
  await mkdir(/*turbopackIgnore: true*/ tmp, { recursive: true });
  try {
    const clone = path.join(/*turbopackIgnore: true*/ tmp, "cut.git");
    await lowGit(["clone", "-q", "--bare", "--single-branch", "-b", ask.branch, `--depth=${ask.depth}`, `file://${ask.bare}`, clone]);
    await lowGit(["-C", clone, "bundle", "create", "-q", path.join(/*turbopackIgnore: true*/ tmp, "main.bundle"), ask.branch]);
    const shallow = await readFile(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ clone, "shallow"), "utf8").catch(() => "");
    await writeFile(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ tmp, "shallow"), shallow);
    await removeTree(clone);
    await rename(/*turbopackIgnore: true*/ tmp, /*turbopackIgnore: true*/ dir).catch(async (e: unknown) => {
      if (!(await isKept(dir))) throw e;
    });
  } finally {
    await removeTree(tmp);
  }
}

/**
 * Run git clamped and, off macOS, at `CUT_NICE` from just after the spawn,
 * which the pack it starts inherits; its stderr's tail names a failure.
 */
function lowGit(args: string[]): Promise<void> {
  const [command, argv] = clamped(cutDeps.git, args);
  const child = spawn(command, argv, { cwd: os.tmpdir(), stdio: ["ignore", "ignore", "pipe"] });
  if (child.pid && process.platform !== "darwin") {
    try {
      cutDeps.setPriority(child.pid, CUT_NICE);
    } catch {
      // A priority it can't lower leaves git at the server's: still off its thread.
    }
  }
  let err = "";
  child.stderr.setEncoding("utf8").on("data", (c: string) => (err = (err + c).slice(-2000)));
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`git ${args[0] === "-C" ? args[2] : args[0]} exited ${code}: ${err.trim()}`))));
  });
}

/**
 * Whether the sweep may try `key`'s cut at `now`: not until the gap after
 * its last failure has passed.
 */
export function cutDue(key: string, now: number): boolean {
  return (cuts.failed.get(key)?.nextAt ?? 0) <= now;
}

/** Note how the sweep's try at `key`'s cut went: a failure doubles the gap before the next, up to the cap, and a cut that came up clears it. */
export function cutTried(key: string, now: number, ok: boolean): void {
  if (ok) {
    cuts.failed.delete(key);
    return;
  }
  const count = (cuts.failed.get(key)?.count ?? 0) + 1;
  cuts.failed.set(key, { count, nextAt: now + Math.min(RETRY_FIRST_MS * 2 ** (count - 1), RETRY_CAP_MS) });
}

/** Remove every cut of a repo but `keep`, one being made and one being sent. */
async function pruneRepo(repoDir: string, keep: string | null): Promise<void> {
  const names = await readdir(/*turbopackIgnore: true*/ repoDir).catch(() => [] as string[]);
  const dirs = names.filter((name) => name !== "wanted.json").map((name) => path.join(/*turbopackIgnore: true*/ repoDir, name));
  for (const dir of dirs.filter((d) => d !== keep)) if (!busy(dir)) await removeTree(dir);
}

function busy(dir: string): boolean {
  const made = dir.replace(/\.making-[0-9a-f]+$/, "");
  return cuts.making.has(made) || cuts.users.has(dir);
}

/**
 * Note what a repo's checkout wanted, for the sweep's next cut of it, and
 * that it was wanted `at`, by the server's clock rather than the file's
 * mtime, so the week is read on one clock.
 */
export async function noteWanted(slug: string, wanted: Wanted, root: string = CUTS_ROOT, at: number = Date.now()): Promise<void> {
  const dir = repoCuts(slug, wanted.repo, root);
  await mkdir(/*turbopackIgnore: true*/ dir, { recursive: true });
  await writeFile(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ dir, "wanted.json"), JSON.stringify({ ...wanted, at }));
}

/**
 * Every repo whose cuts are kept, with what its checkout last wanted; a repo
 * no checkout has wanted for `UNWANTED_MS`, or that says nothing of what it
 * wanted, loses its cuts here.
 */
export async function wantedRepos(now: number, root: string = CUTS_ROOT): Promise<{ slug: string; wanted: Wanted }[]> {
  const found: { slug: string; wanted: Wanted }[] = [];
  for (const slug of await readdir(/*turbopackIgnore: true*/ root).catch(() => [] as string[])) {
    for (const name of await readdir(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ root, slug)).catch(() => [] as string[])) {
      const dir = path.join(/*turbopackIgnore: true*/ root, slug, name);
      const wanted = await readWanted(dir, now);
      if (wanted) found.push({ slug, wanted });
      else await dropRepo(dir);
    }
  }
  return found;
}

/** Remove a repo's cuts, and its directory once none is being made or sent. */
async function dropRepo(dir: string): Promise<void> {
  await pruneRepo(dir, null);
  if ([...cuts.making.keys(), ...cuts.users.keys()].some((held) => held.startsWith(`${dir}${path.sep}`))) return;
  await removeTree(dir);
}

async function readWanted(dir: string, now: number): Promise<Wanted | null> {
  try {
    const { at, ...wanted } = JSON.parse(await readFile(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ dir, "wanted.json"), "utf8")) as Wanted & { at?: unknown };
    return typeof at === "number" && now - at <= UNWANTED_MS ? wanted : null;
  } catch {
    return null;
  }
}
