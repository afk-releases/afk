import { execFile, spawn } from "node:child_process";
import { CHILD_OUTPUT_BYTES, rethrowNamed } from "./child-output";
import { rmSync } from "node:fs";
import { appendFile, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import type { Product, ProductRepo } from "./domain/products";
import type { Todo } from "./domain/todos";
import { pushEnv, pushPrefix, putHook, writePushHook, type PushGrant } from "./push-hook";
import { GIT_ROOT, repoDirName } from "./repo-path";
import { clamped } from "./work-class";
import { HOLDER } from "./leader-holder";
import { leadership } from "./leader-gate";
import { log } from "./log";
import { streamOf } from "./quiet-stream";
import { gitChildEnded, gitChildStarted } from "./git-children";
import { UPLOAD_PACKS_AT_ONCE, uploadPacksAtOnce, type RepackHeld, type RepackState } from "./git-remote-types";
import { readCgroupMemory } from "./cgroup-memory";
import { keptMain } from "./main-ref";
import { exists } from "./exists";

export { UPLOAD_PACKS_AT_ONCE, uploadPacksAtOnce };
export type { RepackHeld, RepackState } from "./git-remote-types";

/**
 * afk's own git remote (AFK-650, part P14 of AFK-634's plan; ADR 0056).
 *
 * Every product repo has a bare repo under {@link GIT_ROOT}, served over
 * git's smart HTTP by `git http-backend` at `<afk>/git/<product slug>/<repo>.git`,
 * behind the sign-in gate (ADR 0055). Sessions clone from it, which is local
 * and fast, and push their branches back under their own namespace:
 *
 * - **Anyone the gate lets in may clone or fetch,** but a request carrying a
 *   session's token reaches only the repos that session's reach covers
 *   (AFK-993, ADR 0074): its own product's, its client's others unless they
 *   are kept apart, and a granted product's.
 * - **A push needs a session's token** (the runner's, AFK-659) and lands only
 *   under `refs/heads/s/<ref>/`, where `<ref>` is the session's todo's ref, or
 *   the session's own ref, or failing both its id — and only into its own
 *   product's repos. Main is written by nothing over HTTP: until the lander
 *   (AFK-648) owns it, main here mirrors the workspace checkout's branch,
 *   fetched in before every request, and the checkout is still where a
 *   landing fast-forwards.
 *
 * The ref rule is a `pre-receive` hook written into each bare repo, reading
 * the namespace from the environment the route gives `http-backend`. The
 * hook, its write and that environment are `push-hook.ts`'s, and which
 * session pushes where is `push-scope.ts`'s: both listed guardrail files
 * (AFK-2257), so this module only serves and mirrors. The mirror writes with
 * `fetch`, which runs no receive hooks.
 */

/** Where a repo's bare copy lives: `<GIT_ROOT>/<slug>/<repo>.git`. */
export function bareRepoPath(slug: string, repoName: string): string {
  return path.join(/*turbopackIgnore: true*/ GIT_ROOT, slug, `${repoDirName(repoName)}.git`);
}

/** A repo's address on afk's remote, given afk's origin. */
export function afkRemoteUrl(origin: string, slug: string, repoName: string): string {
  return `${origin.replace(/\/+$/, "")}/git/${slug}/${repoDirName(repoName)}.git`;
}

/**
 * The namespaces on a bare repo whose todo is closed (AFK-935), as push
 * prefixes. Their branches wait out the sweep's grace for a revived Do, but
 * are not in flight, so overlap leaves them out. `listing`, where the caller
 * has already listed `refs/heads/s/` a line a branch, each line's refname
 * first, saves listing them again (AFK-13130).
 */
export async function closedNamespaces(
  bare: string,
  todoOf: (ref: string) => Promise<Pick<Todo, "state"> | null>,
  listing?: string,
): Promise<string[]> {
  listing ??= await git(["for-each-ref", "--format=%(refname)", "refs/heads/s/"], bare).catch(() => "");
  const refs = new Set(listing.split("\n").map((r) => r.split("/")[3]).filter(Boolean));
  const out: string[] = [];
  for (const ref of refs) {
    if (!/^[A-Za-z][A-Za-z0-9]*-\d+$/.test(ref)) continue;
    if ((await todoOf(ref))?.state === "closed") out.push(pushPrefix(ref));
  }
  return out;
}

/** The repo a `/git/<slug>/<repo>.git/...` path names, and what follows it. */
export function parseGitPath(segments: string[]): { slug: string; repo: string; rest: string } | null {
  if (segments.length < 3) return null;
  const [slug, repoGit, ...rest] = segments;
  const m = /^(.+)\.git$/.exec(repoGit);
  if (!m || repoDirName(slug) !== slug || repoDirName(m[1]) !== m[1]) return null;
  return { slug, repo: m[1], rest: rest.join("/") };
}

/** The live repo of a product its slug and directory name address, or null. */
export function findRepo(products: Product[], slug: string, repo: string): { product: Product; repo: ProductRepo } | null {
  const product = products.find((p) => p.slug === slug);
  const found = product?.repos.find((r) => repoDirName(r.name) === repo);
  return product && found ? { product, repo: found } : null;
}

/**
 * Git config, in the environment, that includes the file holding this
 * session's token for afk's remote (`writeGitTokenConfig`, AFK-771), so the
 * environment names a path and never carries the token, which `ps -E` would
 * print to any session. Appended to any `GIT_CONFIG_COUNT` the environment
 * already carries.
 */
export function gitIncludeEnv(
  file: string,
  env: Record<string, string | undefined>,
): Record<string, string> {
  const count = Number(env.GIT_CONFIG_COUNT);
  const n = Number.isInteger(count) && count > 0 ? count : 0;
  return {
    GIT_CONFIG_COUNT: String(n + 1),
    [`GIT_CONFIG_KEY_${n}`]: "include.path",
    [`GIT_CONFIG_VALUE_${n}`]: file,
  };
}

/**
 * The hook that warns a pusher of overlap (AFK-648, ADR 0059): for each
 * branch it pushes under `s/`, the other sessions' branches still in flight
 * that change any of the same files, printed as `remote:` lines. A branch
 * main already carries changes nothing, so it drops out by itself; so does
 * a file whose copy on the other branch is main's already (a pre-rebase copy
 * of a landed commit), and every branch under a namespace the route names in
 * `AFK_CLOSED_PREFIXES`, a closed todo's (AFK-935). `land` says the same
 * again, so the first of two overlapping branches hears it before it lands,
 * and the second as it pushes.
 */
export const POST_RECEIVE_HOOK = `#!/bin/sh
# afk's remote (AFK-648, ADR 0059): written by afk, and put back at the next
# request wherever it differs. Warns a push of the other branches in flight that change the same
# files; it never refuses anything.
main=$(git symbolic-ref -q HEAD) || exit 0
tmp=$(mktemp -d 2>/dev/null) || exit 0
trap 'rm -rf "$tmp"' EXIT
while read -r old new ref; do
  case "$ref" in refs/heads/s/*) ;; *) continue ;; esac
  case "$new" in *[!0]*) ;; *) continue ;; esac
  base=$(git merge-base "$main" "$new" 2>/dev/null) || continue
  [ "$base" = "$new" ] && continue
  git diff --name-only "$base" "$new" > "$tmp/mine"
  [ -s "$tmp/mine" ] || continue
  git for-each-ref --format='%(refname) %(objectname)' refs/heads/s/ > "$tmp/refs"
  while read -r other sha; do
    case "$other" in "$AFK_PUSH_PREFIX"*) continue ;; esac
    ns=$(echo "$other" | cut -d/ -f1-4)/
    case " $AFK_CLOSED_PREFIXES " in *" $ns "*) continue ;; esac
    obase=$(git merge-base "$main" "$sha" 2>/dev/null) || continue
    [ "$obase" = "$sha" ] && continue
    git diff --name-only "$obase" "$sha" > "$tmp/theirs"
    git diff --name-only "$main" "$sha" > "$tmp/unlanded"
    common=$(grep -Fxf "$tmp/mine" "$tmp/theirs" | grep -Fxf "$tmp/unlanded" | head -5 | tr '\\n' ' ')
    [ -n "$common" ] && echo "afk: overlap: \${other#refs/heads/} is in flight and also changes $common- land says whether your changes meet, and so whether you owe that session a message." >&2
  done < "$tmp/refs"
done
exit 0
`;

const exec = promisify(execFile);

async function git(args: string[], cwd?: string): Promise<string> {
  const { stdout } = await exec("git", args, { cwd, timeout: 60_000, maxBuffer: CHILD_OUTPUT_BYTES }).catch(rethrowNamed);
  return stdout.trim();
}

// One request at a time per repo prepares it, so two clones never race the
// mirror's ref lock. On globalThis so a dev hot reload keeps the chain.
const g = globalThis as unknown as { __afkGitPrep?: Map<string, Promise<void>> };
const prep = (g.__afkGitPrep ??= new Map());

// The bare repos whose checkout was last seen off the main they keep, so
// the hub's log says each departure once (AFK-9926). On globalThis, since
// the git route and the lander each load this module in a bundle of their own.
const offMain = ((globalThis as unknown as { __afkGitOffMain?: Set<string> }).__afkGitOffMain ??= new Set());

// The bare repos `moveBare` is moving now, which `prepareBare` refuses
// rather than make again behind the move (AFK-14252).
const moving = ((globalThis as unknown as { __afkGitMoving?: Set<string> }).__afkGitMoving ??= new Set());

/**
 * Make the bare repo exist, carry the hook, and hold main as the checkout
 * has it now. Where the bare repo keeps a main (`keptMain`, AFK-9926), that
 * branch is mirrored from the checkout's ref of the same name, whatever the
 * checkout has checked out, and HEAD never moves: a checkout left on another
 * branch is said once in the log, and a checkout without the branch leaves
 * the mirror as it was. Where it keeps none, as on a fresh `git init --bare`,
 * the checkout's current branch is mirrored and made the bare repo's HEAD,
 * so a clone checks it out. A checkout on no branch, or none at all, leaves
 * the mirror as it was. Every file it reads or writes goes through
 * `node:fs/promises`: on a hub the bare repos and the checkouts sit on the
 * replicas' shared volume, where a new leader's first calls wait seconds
 * (AFK-14252).
 */
export function prepareBare(bare: string, checkout: string): Promise<void> {
  if (moving.has(bare)) return Promise.reject(new Error(`afk's remote is moving ${bare} to another address`));
  const before = prep.get(bare) ?? Promise.resolve();
  const next = before.catch(() => {}).then(async () => {
    if (!(await exists(path.join(/*turbopackIgnore: true*/ bare, "HEAD")))) {
      await mkdir(bare, { recursive: true });
      await git(["init", "--quiet", "--bare", bare], bare);
    }
    await boundConfig(bare);
    await pinAttributes(bare);
    await mkdir(path.join(/*turbopackIgnore: true*/ bare, "hooks"), { recursive: true });
    await writePushHook(bare);
    await putHook(bare, "post-receive", POST_RECEIVE_HOOK);
    if (!(await exists(path.join(/*turbopackIgnore: true*/ checkout, ".git")))) return;
    // The branches and their tips are read from git's files where they say,
    // and asked of git only where they don't (AFK-4701): each spawn can stall
    // several-fold on a loaded host. A reftable repo's files say nothing.
    const dir = path.join(/*turbopackIgnore: true*/ checkout, ".git");
    const at = (await headRef(dir)) ?? (await git(["symbolic-ref", "--quiet", "HEAD"], checkout).catch(() => null));
    const main = await mainKept(bare);
    if (main) {
      if (at === main) offMain.delete(bare);
      else if (!offMain.has(bare)) {
        offMain.add(bare);
        const name = (ref: string) => ref.replace(/^refs\/heads\//, "");
        log.warn("git-remote", `${checkout}: the workspace checkout is on ${at ? name(at) : "no branch"}, not ${name(main)}, so ${name(main)} stays main on afk's remote, mirrored from the checkout's own ${name(main)}`);
      }
      if (await mirrored(bare, dir, main)) return;
      const has = (await refTip(dir, main)) !== null || (await git(["rev-parse", "--verify", "--quiet", main], checkout).then(() => true, () => false));
      if (has) await git(["fetch", "--quiet", "--no-tags", checkout, `+${main}:${main}`], bare);
      return;
    }
    const branch = at;
    if (!branch) return;
    // An unborn branch has nothing to mirror yet (AFK-1208): fetching it
    // would throw, and the remote would answer 500 to every request.
    const born = (await refTip(dir, branch)) !== null || (await git(["rev-parse", "--verify", "--quiet", branch], checkout).then(() => true, () => false));
    if (born) await git(["fetch", "--quiet", "--no-tags", checkout, `+${branch}:${branch}`], bare);
    if ((await headRef(bare)) !== branch) await git(["symbolic-ref", "HEAD", branch], bare);
  });
  prep.set(bare, next);
  // Whatever the request brings, a pack or a push after it, the repo is
  // repacked once enough packs pile up: never on the request's own time.
  void next.then(() => keepCompact(bare), () => {});
  return next;
}

/**
 * Move a bare repo to another address, as a repo's rename or move does with
 * its checkout (AFK-4000), so main and every `s/` branch answer at the new
 * address and nothing at the old. It waits for any `prepareBare` already
 * running on the old bare, which would otherwise make it again behind the
 * move, and while it moves the bare, through `node:fs/promises` (AFK-14252),
 * a `prepareBare` asked of the old address is refused. It refuses where
 * something already stands at the new address. Returns false where there
 * was no bare to move.
 */
export async function moveBare(from: string, to: string): Promise<boolean> {
  // A request that found the repo before its row moved may chain another.
  let tail = prep.get(from);
  while (tail) {
    await tail.catch(() => {});
    const next = prep.get(from);
    tail = next === tail ? undefined : next;
  }
  // No await between the last look at the chain and this.
  moving.add(from);
  try {
    if (!(await exists(from))) return false;
    if (await exists(to)) throw new Error(`afk's remote already holds a bare repo at ${to} — move or remove it first`);
    await mkdir(path.dirname(to), { recursive: true });
    await rename(from, to);
    prep.delete(from);
    packsKept.delete(from);
    return true;
  } finally {
    moving.delete(from);
  }
}

/** The delta window every pack afk's remote writes may hold, a clone's as a repack's: inside the 256 MiB a repack of afk fits (AFK-4407). */
const PACK_WINDOW = "256m";

/**
 * What every git that touches a bare repo reads from its config (AFK-4244),
 * so a clone's memory stays bounded whichever process serves it:
 *
 * - **No git of its own repacks.** `gc --auto`, which a fetch and a push run
 *   when packs or loose objects pile up, repacks with a thread a core and no
 *   bound on its window, inside the server's container. `keepCompact` is
 *   the only repack.
 * - **Every fetch and push keeps what it brings as a pack,** never loose
 *   objects, so the number of packs is the one measure `keepCompact` reads.
 * - **`pack-objects` runs one thread with a bounded window,** whether it
 *   serves a clone or repacks.
 *
 * Measured on 1 Nov 2026 at the hub image's git (2.39.5): a clone of afk from
 * a repo left in about 50 packs takes ~117 MiB, so 20 at once ~2.3 GiB; from
 * one pack with a bitmap, 20 take 190 MiB together.
 */
export const BARE_CONFIG: readonly [string, string][] = [
  ["gc.auto", "0"],
  ["maintenance.auto", "false"],
  ["receive.autogc", "false"],
  ["transfer.unpackLimit", "1"],
  ["pack.threads", "1"],
  ["pack.windowMemory", PACK_WINDOW],
  ["repack.writeBitmaps", "true"],
];

/**
 * What every merge afk runs on a branch reads before the branch's own
 * `.gitattributes` (AFK-6753): `info/attributes` outranks every attributes
 * file in a tree. A committed `conflict-marker-size` past what git sums in
 * 32 bits overflows the heap in its three-way merge (CVE-2026-105437), and
 * `land` runs `merge-tree` in the bare, and the lander rebases in its clone,
 * on what any session pushed. Pinned at git's default, 7, until the hub's git
 * carries the fix.
 */
export const PINNED_ATTRIBUTES = "* conflict-marker-size=7";

/** Write PINNED_ATTRIBUTES into `gitDir`'s `info/attributes`, once: a read of the file where it is already there. A clone's worktrees share it. */
export async function pinAttributes(gitDir: string): Promise<void> {
  const file = path.join(/*turbopackIgnore: true*/ gitDir, "info", "attributes");
  const text = await readText(file);
  if (text?.split("\n").includes(PINNED_ATTRIBUTES)) return;
  await mkdir(path.dirname(file), { recursive: true });
  await appendFile(file, `${text && !text.endsWith("\n") ? "\n" : ""}${PINNED_ATTRIBUTES}\n`);
}

/** The line `boundConfig` leaves at the end of a bare repo's config once it has written BARE_CONFIG; a change to BARE_CONFIG changes it, so it is written again. */
const BOUND_MARK = `# afk: bounded (AFK-4244) ${BARE_CONFIG.map(([k, v]) => `${k}=${v}`).join(" ")}`;

/**
 * Write BARE_CONFIG into a bare repo's config, once: a read of the file where
 * it is already there. A config holding none of its keys, as one is after
 * `git init --bare`, takes them in one write rather than a `git config` a
 * key (AFK-4701), since a spawn can stall several-fold in a check pod. One
 * that holds any of them keeps the `git config` calls: a key written twice
 * reads its last value, but a later `git config <key> <value>` on it exits 5.
 */
export async function boundConfig(bare: string): Promise<void> {
  const file = path.join(/*turbopackIgnore: true*/ bare, "config");
  const text = await readText(file);
  if (text?.includes(BOUND_MARK)) return;
  if (text !== null && !BARE_CONFIG.some(([key]) => configHolds(text, key))) {
    const sections = new Map<string, string[]>();
    for (const [key, value] of BARE_CONFIG) {
      const dot = key.lastIndexOf(".");
      const section = key.slice(0, dot);
      sections.set(section, [...(sections.get(section) ?? []), `\t${key.slice(dot + 1)} = ${value}`]);
    }
    const lines = [...sections].flatMap(([section, keys]) => [`[${section}]`, ...keys]);
    await appendFile(file, `${text.endsWith("\n") || !text ? "" : "\n"}${lines.join("\n")}\n${BOUND_MARK}\n`);
    return;
  }
  for (const [key, value] of BARE_CONFIG) await git(["config", key, value], bare);
  await appendFile(file, `${BOUND_MARK}\n`);
}

/** Whether a git config's text sets `key` (`section.name`, no subsection), read as git reads names: in either case. */
function configHolds(text: string, key: string): boolean {
  const dot = key.lastIndexOf(".");
  const section = key.slice(0, dot).toLowerCase();
  const name = key.slice(dot + 1).toLowerCase();
  let current: string | null = null;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    const header = /^\[([^\]]*)\](.*)$/.exec(line);
    // A subsection (`[remote "origin"]`) is never one of BARE_CONFIG's.
    if (header) current = /["\s]/.test(header[1].trim()) ? null : header[1].trim().toLowerCase();
    const rest = header ? header[2].trim() : line;
    if (current === section && /^[A-Za-z][\w-]*/.exec(rest)?.[0].toLowerCase() === name) return true;
  }
  return false;
}

/**
 * How many packs a bare repo may hold before `keepCompact` repacks it. A
 * repo repacked at 8 serves from one pack and its bitmap most of the time,
 * and a repack of afk takes about 5 s, so it costs little to keep it there.
 */
export const MOST_PACKS = 8;

/** How old a repack lock may be before it is read as a dead server's: a repack of afk takes seconds. */
export const REPACK_LOCK_STALE_MS = 30 * 60_000;

/**
 * The repack, and the prune before it (AFK-4453). Unreachable objects go
 * into a cruft pack, copied from the packs they are in, with a grace, as
 * `git gc --cruft` does: a push's pack sits in the store before its ref
 * moves, so nothing under two weeks old goes. `-A` wrote each one out as a
 * loose object instead, reading it whole, so one unreachable object bigger
 * than REPACK_MEMORY_KB (a 2.4 GiB core pushed and force-pushed out) failed
 * every repack. A loose object is still read whole, but only a repo from
 * before BARE_CONFIG holds any, so the prune goes first and takes those
 * past the grace before the repack reads them.
 */
export const REPACK = ["repack", "--cruft", "-d", "-b", "-q", "--cruft-expiration=2.weeks.ago"];
export const PRUNE = ["prune", "--expire=2.weeks.ago"];

/**
 * The memory a repack, and the prune before it, may take (AFK-4407), set
 * as the child's `ulimit -d` on Linux. Over it git's own allocation fails
 * and git exits, so a repack that outgrows it costs the repack and never
 * the server: on 2 Nov 2026 one ran ~2.5 GiB past the server's RSS and took
 * the hub's leader past its 4Gi limit, three times in 90 minutes. A repack
 * of afk fits in 256 MiB, even recomputing every delta. It bounds the heap
 * and git's other writable maps, never the files git maps to read: under
 * `ulimit -v`, the address space, a prune maps a loose object's file whole
 * and fails on one bigger than the bound however old (`mmap failed`), most
 * likely what held afk.git from 5 Nov 2026 (AFK-7670). Those maps are page
 * cache the kernel takes back, and core.packedGitLimit bounds the packs'.
 *
 * It is worked out from the server's own limit (AFK-8998), as its cgroup
 * reads it at each repack (`repackMemoryKb`): a quarter of it, which leaves
 * the server its own working set (about 1.1 GB booted) and the clones its
 * upload-pack slots hold beside it (`UPLOAD_PACKS_AT_ONCE`, about 700 MiB
 * without a bitmap), and never under the 256 MiB a repack of afk was
 * measured to need. This is that figure at the 4Gi the hub ran at on
 * 2 Nov 2026, and the bound where no limit reads, as on a Mac.
 */
export const REPACK_MEMORY_KB = 1024 * 1024;
/** The least a repack is given, what one of afk was measured to fit (AFK-4407). */
export const REPACK_FLOOR_KB = 256 * 1024;

/** A repack's bound in KiB from the server's memory limit in bytes, or REPACK_MEMORY_KB where it has none (AFK-8998). */
export function repackMemoryKb(limitBytes: number | null): number {
  if (!limitBytes) return REPACK_MEMORY_KB;
  return Math.max(REPACK_FLOOR_KB, Math.floor(limitBytes / 4 / 1024));
}

/** git's own bounds for that repack, so it works inside REPACK_MEMORY_KB rather than failing at it: one thread, a bounded window, caches and pack maps, and big blobs stored whole rather than read in for a delta. */
export const REPACK_BOUND: readonly string[] = [
  "pack.threads=1",
  `pack.windowMemory=${PACK_WINDOW}`,
  "pack.deltaCacheSize=64m",
  "core.deltaBaseCacheLimit=64m",
  "core.packedGitLimit=256m",
  "core.packedGitWindowSize=32m",
  "core.bigFileThreshold=64m",
];

/**
 * What a held repack is held under: a repack is tried again only once this
 * changes, the bound or the commands themselves. A new memory limit on the
 * server changes the bound, so it tries a held repo again, once.
 */
export const repackBoundKey = (kb: number) => `ulimit -d ${kb} ${REPACK_BOUND.join(" ")} ${PRUNE.join(" ")} ${REPACK.join(" ")}`;
export const REPACK_BOUND_KEY = repackBoundKey(REPACK_MEMORY_KB);

/**
 * Run git with REPACK_BOUND, inside `kb` KiB of data (REPACK_MEMORY_KB) on Linux.
 * Elsewhere (a Mac's dev server, with no container limit to keep) it runs
 * unbounded. An exit of 125 is a limit the shell couldn't set.
 */
export function boundedGit(args: string[], cwd: string, kb = REPACK_MEMORY_KB): Promise<{ stdout: string }> {
  const limit = process.platform === "linux" ? `ulimit -d ${kb} || exit 125; ` : "";
  const config = REPACK_BOUND.flatMap((kv) => ["-c", kv]);
  return exec("/bin/sh", ["-c", `${limit}exec git "$@"`, "git", ...config, ...args], { cwd, timeout: 10 * 60_000 });
}

/**
 * The file a repack that didn't finish leaves in its repo (AFK-4407): one
 * whose server ended mid-repack, found as its lock gone stale, or one that
 * failed. The repo is left unrepacked while it stands under the same
 * bound key (`repackBoundKey`), and the `hub_server` alert source reads it bad, so a
 * repack that kills its server is never retried on a clock. A change to the
 * bound is the one thing that tries it again, once.
 */
export const REPACK_HELD = "afk-repack.held";

/** The lock a running repack holds in its repo, naming its holder. */
export const REPACK_LOCK = "afk-repack.lock";

/** A repo's REPACK_HELD, or null where it has none or can't be read. */
export async function repackHeld(bare: string): Promise<RepackHeld | null> {
  return heldOf(await readText(path.join(/*turbopackIgnore: true*/ bare, REPACK_HELD)));
}

function heldOf(text: string | null): RepackHeld | null {
  if (!text) return null;
  try {
    const v = JSON.parse(text) as RepackHeld;
    return typeof v.bound === "string" && typeof v.why === "string" ? v : null;
  } catch {
    return null;
  }
}

async function holdRepack(bare: string, held: Omit<RepackHeld, "at" | "bound">, kb: number): Promise<void> {
  const record: RepackHeld = { ...held, at: new Date().toISOString(), bound: repackBoundKey(kb) };
  await writeFile(path.join(/*turbopackIgnore: true*/ bare, REPACK_HELD), `${JSON.stringify(record)}\n`);
  log.warn("git-remote", `${bare} is left unrepacked: its last repack ${held.why} (${held.holder}, since ${held.since}); it is tried again only under another bound`);
}

const repacking = ((globalThis as unknown as { __afkRepacking?: { queue: Promise<void>; due: Set<string>; locks: Set<string> } }).__afkRepacking ??= {
  queue: Promise.resolve(),
  due: new Set(),
  locks: new Set(),
});
repacking.locks ??= new Set();
// A server that exits, by SIGTERM or a lost lease, gives up the locks it
// holds, so a lock left behind is only ever a killed or crashed server's.
if (!(globalThis as unknown as { __afkRepackExit?: boolean }).__afkRepackExit) {
  (globalThis as unknown as { __afkRepackExit?: boolean }).__afkRepackExit = true;
  process.once("exit", () => {
    for (const lock of repacking.locks) rmSync(lock, { force: true });
  });
}

/**
 * Repack a bare repo into one pack with a bitmap, and a cruft pack of what
 * no ref reaches (AFK-4453), once it holds more than
 * MOST_PACKS (AFK-4244), on the leader only (AFK-1066: a standby serves
 * nothing, but both reach the same disk), one repo at a time, under a lock
 * file of its own in the repo, so a failover mid-repack never starts a
 * second. A running repack holds one of the upload-pack slots, so its
 * memory counts inside the same bound as the clones, and runs inside
 * its bound (`repackMemoryKb`, AFK-4407, AFK-8998). A lock gone stale is a server that ended
 * mid-repack: the repo is held (REPACK_HELD), never repacked again by the
 * next server, and so is one whose repack failed. Resolves once the repack
 * it started, if any, is done; it never throws. Every file it reads or
 * writes goes through `node:fs/promises` (AFK-14252), so the repo is marked
 * due before the pack count's read, and a second call while that read is
 * out queues nothing.
 */
export function keepCompact(bare: string, slots: Slots = uploadPacks(), bound?: number): Promise<void> {
  if (!(leadership()?.leading() ?? true)) return Promise.resolve();
  if (repacking.due.has(bare)) return Promise.resolve();
  repacking.due.add(bare);
  const undue = () => void repacking.due.delete(bare);
  return keptPackCount(bare).then((count) => {
    if (count <= MOST_PACKS) return undue();
    const run = repacking.queue.then(() => repack(bare, slots, bound));
    repacking.queue = run.catch(() => {}).finally(undue);
    return repacking.queue;
  }, undue);
}

/** keepCompact's repack of one repo, in its turn on the queue. */
async function repack(bare: string, slots: Slots, bound: number | undefined): Promise<void> {
  const kb = bound ?? repackMemoryKb((await readCgroupMemory())?.max ?? null);
  const held = await repackHeld(bare);
  if (held?.bound === repackBoundKey(kb)) return;
  const lock = path.join(/*turbopackIgnore: true*/ bare, REPACK_LOCK);
  const taken = await takeLock(lock);
  if (taken !== true) {
    if (!taken) return;
    // The hold now says what the lock did, so the lock goes.
    await holdRepack(bare, { why: "killed", ...taken }, kb);
    await rm(lock, { force: true });
    return;
  }
  repacking.locks.add(lock);
  const free = await slots.take(Number.POSITIVE_INFINITY);
  const since = new Date().toISOString();
  let step = "prune";
  try {
    if ((await packCount(bare)) <= MOST_PACKS) return;
    if (held) await rm(path.join(/*turbopackIgnore: true*/ bare, REPACK_HELD), { force: true });
    const started = Date.now();
    // The hold names which of the two failed.
    await boundedGit(PRUNE, bare, kb);
    step = "repack";
    await boundedGit(REPACK, bare, kb);
    // What it took and wrote (AFK-4453): nothing else reads afk-home's disk.
    log.info("git-remote", `${bare} repacked in ${Date.now() - started} ms: ${await packSizes(bare)}`);
  } catch (e) {
    const why = e instanceof Error ? e.message.split("\n").filter(Boolean).slice(-1)[0] ?? e.message : String(e);
    await holdRepack(bare, { why: `failed: ${step}: ${why.slice(0, 300)}`, holder: HOLDER, since }, kb);
  } finally {
    free?.();
    await rm(lock, { force: true });
    repacking.locks.delete(lock);
  }
}

/** How long `keptPackCount` answers from a count whose pack directory's stat hasn't moved. */
export const PACKS_KEPT_MS = 60_000;

const packsKept = ((globalThis as unknown as { __afkPacksKept?: Map<string, { stamp: string; at: number; count: number }> }).__afkPacksKept ??= new Map());

/**
 * `packCount` as `keepCompact`'s gate reads it on every `prepareBare`
 * (AFK-6447): the directory is read at most once a minute per bare, and
 * sooner only where its stat (inode and mtime in ns) has moved since, as a
 * pack a fetch, a push or a repack adds or drops moves it. The stat is taken
 * before the readdir and keys the count, so a pack added during the read
 * moves it again. A directory's mtime moves in kernel ticks (1 ms on a cell
 * pod's ext4), so a pack added in the tick of the stat waits out the minute.
 * The repack's own re-check and everything else read the directory itself.
 */
export async function keptPackCount(bare: string): Promise<number> {
  const now = Date.now();
  const st = await stat(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ bare, "objects", "pack"), { bigint: true }).catch(() => null);
  const stamp = st ? `${st.ino}:${st.mtimeNs}` : "none";
  const kept = packsKept.get(bare);
  if (kept && kept.stamp === stamp && now - kept.at < PACKS_KEPT_MS) return kept.count;
  const count = await packCount(bare);
  packsKept.set(bare, { stamp, at: now, count });
  return count;
}

/** How many packs a bare repo holds, from its directory: no git spawned. A killed repack's `.tmp-*` pack is not one. */
export async function packCount(bare: string): Promise<number> {
  return (await packFiles(bare)).filter((f) => !f.startsWith(".tmp-")).length;
}

/** Each pack's size, the cruft pack's marked, for the repack's log line. */
async function packSizes(bare: string): Promise<string> {
  const dir = path.join(/*turbopackIgnore: true*/ bare, "objects", "pack");
  const sizes: string[] = [];
  for (const f of (await packFiles(bare)).filter((f) => !f.startsWith(".tmp-"))) {
    const cruft = await exists(path.join(/*turbopackIgnore: true*/ dir, f.replace(/\.pack$/, ".mtimes")));
    const bytes = (await stat(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ dir, f)).catch(() => null))?.size ?? 0;
    sizes.push(`${cruft ? "cruft " : ""}${bytes} bytes`);
  }
  return sizes.join(", ");
}

async function packFiles(bare: string): Promise<string[]> {
  return (await readdir(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ bare, "objects", "pack")).catch(() => [] as string[])).filter((f) => f.endsWith(".pack"));
}

/**
 * Create the lock file: true where it is now ours, null where another
 * process holds it, and where it is older than REPACK_LOCK_STALE_MS, the
 * dead holder it names and when it took it.
 */
async function takeLock(lock: string): Promise<true | null | { holder: string; since: string }> {
  const age = await stat(/*turbopackIgnore: true*/ lock).catch(() => null);
  if (age && Date.now() - age.mtimeMs > REPACK_LOCK_STALE_MS) {
    return { holder: ((await readText(lock)) ?? "").trim() || "unknown", since: age.mtime.toISOString() };
  }
  try {
    const fd = await open(/*turbopackIgnore: true*/ lock, "wx");
    try {
      await fd.writeFile(`${HOLDER}\n`);
    } finally {
      await fd.close();
    }
    return true;
  } catch {
    return null;
  }
}

/**
 * Every bare repo under `root` with anything for the repack to say: more
 * than MOST_PACKS, a `.tmp-*` pack, a lock or a hold. Read from the
 * directories one at a time, off the server's thread and with no git
 * spawned, for the `hub_server` alert source.
 */
export async function repackStates(root = GIT_ROOT): Promise<RepackState[]> {
  const out: RepackState[] = [];
  const dirs = async (dir: string) => {
    try {
      return (await readdir(/*turbopackIgnore: true*/ dir, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {
      return [];
    }
  };
  const text = (file: string) => readFile(/*turbopackIgnore: true*/ file, "utf8").catch(() => null);
  for (const slug of await dirs(root)) {
    for (const name of (await dirs(path.join(/*turbopackIgnore: true*/ root, slug))).filter((n) => n.endsWith(".git"))) {
      const bare = path.join(/*turbopackIgnore: true*/ root, slug, name);
      const files = (await readdir(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ bare, "objects", "pack")).catch(() => [] as string[])).filter((f) => f.endsWith(".pack"));
      const tmpPacks = files.filter((f) => f.startsWith(".tmp-")).length;
      const lockFile = path.join(/*turbopackIgnore: true*/ bare, REPACK_LOCK);
      const at = await stat(/*turbopackIgnore: true*/ lockFile).catch(() => null);
      const lock = at ? { holder: ((await text(lockFile)) ?? "").trim() || "unknown", since: at.mtime.toISOString() } : null;
      const held = heldOf(await text(path.join(/*turbopackIgnore: true*/ bare, REPACK_HELD)));
      const packs = files.length - tmpPacks;
      if (packs > MOST_PACKS || tmpPacks || lock || held) out.push({ repo: `${slug}/${name}`, packs, tmpPacks, lock, held });
    }
  }
  return out;
}

/**
 * How long an upload-pack waits for a slot before it is answered 503
 * (AFK-8989): what is left of the shortest cut on a whole git command on
 * the path, Claude Code's Bash tool at 2 minutes on a session's foreground
 * clone (a Mac's fetch is cut at 10, the door at 10 on a machine's git
 * request, deploy/hub/chart/templates/door.yaml, AFK-4287), less the
 * slowest clone of afk read, 48 s on 3 Nov 2026 while clients held the
 * slots (AFK-4557), shared between the two requests of a protocol v2 fetch,
 * whose ref listing is a POST to git-upload-pack too and takes a slot.
 * Waiting longer would only outlast the client, which cuts the command
 * whether or not a slot then frees.
 */
export const UPLOAD_PACK_WAIT_MS = (120_000 - 48_000) / 2;

/**
 * A fixed number of slots, handed out in the order they were asked for. A
 * slot is given back by calling what `take` resolved to, at most once.
 */
export class Slots {
  private busy = 0;
  private readonly waiting: (() => void)[] = [];
  /** When each slot now held was taken, oldest first. */
  private readonly taken: number[] = [];

  constructor(
    readonly size: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** A slot's release, once one is free; null where none frees within `waitMs`. */
  take(waitMs: number): Promise<(() => void) | null> {
    return new Promise((resolve) => {
      const grant = () => {
        this.busy++;
        const at = this.now();
        this.taken.push(at);
        let given = false;
        resolve(() => {
          if (given) return;
          given = true;
          this.busy--;
          this.taken.splice(this.taken.indexOf(at), 1);
          this.waiting.shift()?.();
        });
      };
      if (this.busy < this.size) return grant();
      const timer = Number.isFinite(waitMs)
        ? setTimeout(() => {
            const at = this.waiting.indexOf(wait);
            if (at >= 0) this.waiting.splice(at, 1);
            resolve(null);
          }, waitMs)
        : null;
      const wait = () => {
        if (timer) clearTimeout(timer);
        grant();
      };
      this.waiting.push(wait);
    });
  }

  /** Slots in use, and requests waiting for one. */
  load(): { busy: number; waiting: number } {
    return { busy: this.busy, waiting: this.waiting.length };
  }

  /** When the newest of the slots now held was taken, or null where none is held (AFK-4557). */
  newestTaken(): number | null {
    return this.taken.length ? Math.max(...this.taken) : null;
  }
}

const g2 = globalThis as unknown as { __afkUploadPacks?: Slots };

/** The server's one set of upload-pack slots. */
export function uploadPacks(): Slots {
  return (g2.__afkUploadPacks ??= new Slots(uploadPacksAtOnce()));
}

/**
 * Whether the bare repo already mirrors the checkout's main (AFK-3419): it
 * holds the main it keeps at the checkout's tip of that branch, whatever the
 * checkout has checked out (AFK-9926), read from
 * the files git keeps rather than by spawning git, which every lander
 * request would otherwise pay four times over. Anything it can't read that
 * way (a worktree's `.git` file, a reftable repo, an unborn branch)
 * answers false, and `prepareBare` asks git, so a misread
 * never freezes the mirror.
 */
async function mirrored(bare: string, dir: string, main: string): Promise<boolean> {
  if (!(await stat(/*turbopackIgnore: true*/ dir).catch(() => null))?.isDirectory()) return false;
  const tip = await refTip(dir, main);
  return tip !== null && (await refTip(bare, main)) === tip;
}

/**
 * The main a bare repo keeps (`keptMain`), read from its files where they
 * say, and asked of git where they don't, so a reftable repo's HEAD file,
 * which names `refs/heads/.invalid`, is never read as a repo keeping none.
 */
async function mainKept(bare: string): Promise<string | null> {
  const head = await headRef(bare);
  const tip = head ? await refTip(bare, head) : null;
  if (head && tip) return keptMain(head, tip);
  const asked = await git(["symbolic-ref", "--quiet", "HEAD"], bare).catch(() => null);
  const asks = asked ? await git(["rev-parse", "--verify", "--quiet", `${asked}^{commit}`], bare).catch(() => null) : null;
  return keptMain(asked, asks);
}

/** The branch a git directory's HEAD names, or null where it names none. */
export async function headRef(gitDir: string): Promise<string | null> {
  const head = await readText(path.join(/*turbopackIgnore: true*/ gitDir, "HEAD"));
  const m = head && /^ref: (refs\/heads\/\S+)\s*$/.exec(head);
  return m ? m[1] : null;
}

/** A branch's commit, from its loose ref or else `packed-refs`, or null. */
export async function refTip(gitDir: string, ref: string): Promise<string | null> {
  const loose = await readText(path.join(/*turbopackIgnore: true*/ gitDir, ref));
  if (loose !== null) return /^[0-9a-f]{40,64}$/.test(loose.trim()) ? loose.trim() : null;
  const packed = await readText(path.join(/*turbopackIgnore: true*/ gitDir, "packed-refs"));
  for (const line of packed?.split("\n") ?? []) {
    const [sha, name] = line.split(" ");
    if (name === ref && /^[0-9a-f]{40,64}$/.test(sha)) return sha;
  }
  return null;
}

/** A file's text, read through `node:fs/promises` (AFK-14252), or null where it can't be read. */
function readText(file: string): Promise<string | null> {
  return readFile(/*turbopackIgnore: true*/ file, "utf8").catch(() => null);
}

/** Headers and body of a CGI reply, split at the first blank line. */
export function splitCgi(head: string): { status: number; headers: [string, string][] } {
  let status = 200;
  const headers: [string, string][] = [];
  for (const line of head.split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i <= 0) continue;
    const name = line.slice(0, i).trim();
    const value = line.slice(i + 1).trim();
    if (name.toLowerCase() === "status") status = Number.parseInt(value, 10) || 200;
    else headers.push([name, value]);
  }
  return { status, headers };
}

/** What serves a request: `git http-backend`, clamped below the board's class (work-class.ts), since a clone's pack-objects takes every core. */
export function httpBackendCommand(platform: NodeJS.Platform = process.platform): [string, string[]] {
  return clamped("git", ["http-backend"], platform);
}

/** How much of http-backend's answer the server holds for a client before it pauses git. */
export const BODY_BUFFER_BYTES = 1 << 20;

/**
 * Hand one request to `git http-backend` and stream its answer back. `push`
 * names the namespace a receive-pack may write; null serves reads only,
 * which `http-backend` enforces itself by refusing receive-pack to a request
 * with no `REMOTE_USER`.
 */
export async function httpBackend(
  req: Request,
  pathInfo: string,
  push: (PushGrant & { closed?: string[] }) | null,
  slots: Slots = uploadPacks(),
): Promise<Response> {
  const url = new URL(req.url);
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: process.env.HOME ?? "",
    GIT_PROJECT_ROOT: GIT_ROOT,
    GIT_HTTP_EXPORT_ALL: "1",
    PATH_INFO: pathInfo,
    REQUEST_METHOD: req.method,
    QUERY_STRING: url.search.replace(/^\?/, ""),
    CONTENT_TYPE: req.headers.get("content-type") ?? "",
    REMOTE_ADDR: "127.0.0.1",
  };
  const encoding = req.headers.get("content-encoding");
  if (encoding) env.HTTP_CONTENT_ENCODING = encoding;
  const protocol = req.headers.get("git-protocol");
  if (protocol) env.GIT_PROTOCOL = protocol;
  if (push) {
    Object.assign(env, pushEnv(push));
    if (push.closed?.length) env.AFK_CLOSED_PREFIXES = push.closed.join(" ");
  }

  // A clone or fetch waits its turn (AFK-4244), and so does a protocol v2
  // ref listing, which is a POST to git-upload-pack too; a push and a v0
  // listing (a GET of info/refs) never do, so a session's push and the
  // lander's are never held behind clones.
  let free: (() => void) | null = null;
  if (req.method === "POST" && pathInfo.endsWith("/git-upload-pack")) {
    free = await slots.take(UPLOAD_PACK_WAIT_MS);
    if (!free) {
      const { busy, waiting } = slots.load();
      log.warn("git-remote", `turned a fetch of ${pathInfo} away: ${busy} upload-packs running, ${waiting} waiting`);
      return new Response(`afk's git remote is busy serving other clones: try again in a minute.\n`, {
        status: 503,
        headers: { "content-type": "text/plain; charset=utf-8", "retry-after": "30" },
      });
    }
  }

  // It starts outside afk's own checkout, which it never reads (AFK-12661): GIT_PROJECT_ROOT names the repos.
  const child = spawn(...httpBackendCommand(), { cwd: tmpdir(), env: env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "pipe"] });
  // Counted for the hub's server readings: its children's memory is the container's, never the server's RSS (AFK-3957).
  gitChildStarted();
  // The slot and the count go back once, on the first of the child's ends
  // (AFK-4557): `close` waits for stdout too, and a stdout nobody reads to
  // its end never closes.
  let ended = false;
  const end = () => {
    if (ended) return;
    ended = true;
    free?.();
    gitChildEnded();
  };
  child.once("exit", end);
  child.once("close", end);
  child.on("error", end);
  let stderr = "";
  child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
  child.on("close", (code) => {
    if (code && stderr.trim()) log.warn("git-remote", `git http-backend ${pathInfo}: ${stderr.trim()}`);
  });
  // A killed child's stdin breaks under a request body still arriving.
  child.stdin.on("error", () => {});
  if (req.body) Readable.fromWeb(req.body as never).on("error", () => child.stdin.destroy()).pipe(child.stdin);
  else child.stdin.end();

  // Read up to the end of the CGI headers, then stream the rest as the body.
  const out = child.stdout;
  let buffered = Buffer.alloc(0);
  const head = await new Promise<{ head: string; rest: Buffer } | null>((resolve) => {
    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      const at = buffered.indexOf("\r\n\r\n");
      const atLf = at < 0 ? buffered.indexOf("\n\n") : -1;
      const end = at >= 0 ? at + 4 : atLf >= 0 ? atLf + 2 : -1;
      if (end < 0) return;
      out.off("data", onData);
      out.off("end", onEnd);
      out.pause();
      resolve({ head: buffered.subarray(0, end).toString(), rest: buffered.subarray(end) });
    };
    const onEnd = () => resolve(null);
    out.on("data", onData);
    out.once("end", onEnd);
  });
  if (!head) return new Response(`git http-backend gave no answer: ${stderr.trim()}`, { status: 502 });
  const { status, headers } = splitCgi(head.head);
  // Read only as fast as the client takes it (AFK-4244): past the queue's
  // mark http-backend is paused, so a slow clone's pack waits in git's pipe
  // rather than in the server's memory. A client gone mid-answer kills git,
  // and nothing more is read from it (AFK-4557).
  const body = streamOf(out, { first: new Uint8Array(head.rest), highWaterMark: BODY_BUFFER_BYTES, cancel: () => child.kill() });
  return new Response(body, { status, headers });
}
