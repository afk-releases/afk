import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Product } from "./domain/products";
import type { DeliveryTarget, ReleaseRowPlace } from "./domain/releases";
import { targetRepo } from "./delivery/target-repo";
import { run, tool } from "./delivery/exec";
import { pinAt, targetSource } from "./delivery/source";
import { valueAt } from "./delivery/values";
import { bareOf, docsOnlyPast, isAncestor } from "./delivery/verdicts";
import { bareRepoPath } from "./git-remote";
import { isPlatformProduct } from "./history/reach";

const execFileAsync = promisify(execFile);

/* ---------------------------------------------------------------------------
 * Whether a place carries a commit (AFK-2012): the one read the delivery
 * waits, the tier waits, Releases' move sheet and a todo's journey ask.
 *
 * A place is one of:
 * - a delivery target, read by what it records it runs: its own repo is its
 *   version; its `source` (AFK-1049) the commit the pin file names at that
 *   version; its `images.repo` (AFK-1080) every image commit the version's
 *   values name, so all of them must carry it. A helm target's images
 *   (AFK-1912) are read beside its pin where both are one repo's, since a
 *   hub delivery can move `afk.commit` and leave the images it runs behind;
 * - a commit of one repo: an environment, a health URL, afk's board or hub;
 * - one that follows the place before by itself, as afk's cells do, whose
 *   version is no commit: its reading is the place before's, which only a
 *   row's whole reading has, so it carries nothing here;
 * - nothing readable: an App Store build on sale, a chart.
 *
 * A commit of afk's own repo that changes only `docs/store/` past what a
 * place runs is carried by it too (AFK-6172): the release train builds
 * nothing for such a commit, so the release built before it carries it.
 *
 * Ancestry is `isAncestor`'s, kept for good by its two full commits, a short
 * version is resolved once, and what a full version runs on a target is
 * kept by it too, so a look forks git for a commit once (rule 2.14 of the
 * Verification standard, AFK-2270).
 * ------------------------------------------------------------------------- */

export type Place =
  | { by: "target"; target: DeliveryTarget }
  | { by: "commit"; repo: string }
  | { by: "follows" }
  | { by: "none" };

/** A place as a Releases row has it, with its target read from the product's: none where the target is gone. */
export function rowPlace(place: ReleaseRowPlace | undefined, targets: DeliveryTarget[]): Place {
  const c = place?.carries;
  if (!c) return { by: "none" };
  if (c.by !== "target") return c;
  const target = targets.find((t) => t.name === c.target);
  return target ? { by: "target", target } : { by: "none" };
}

/**
 * Whether `version`, at `place`, carries `repo` at `commit`. `prepare:
 * false` asks the bare copies as they stand, for a look that forks nothing
 * it can keep; a wait brings them up to their checkouts' main first.
 */
export async function placeCarries(product: Product, place: Place, repo: string, commit: string, version: string, opts: { prepare?: boolean } = {}): Promise<boolean> {
  if (place.by === "follows" || place.by === "none") return false;
  const prepare = opts.prepare ?? true;
  const carried = place.by === "target" ? await commitsRun(product, place.target, repo, version, prepare) : place.repo === repo ? [version] : [];
  if (carried.length === 0) return false;
  const git = bare(product, repo, prepare);
  // A short commit or version is resolved first, so the ancestry answer is kept by two full commits (AFK-3924).
  let ancestor: string | null = null;
  for (const sha of carried) {
    if (same(sha, commit)) continue;
    const full = await fullCommit(git, sha);
    if (!full) return false;
    // A commit the copy can't resolve isn't carried, with no ancestry asked and nothing kept.
    ancestor ??= await fullCommit(git, commit);
    if (!ancestor) return false;
    const at = await git.ready();
    if (await isAncestor(at, ancestor, full)) continue;
    if (!docsCarried(product, repo) || !(await docsOnlyPast(at, full, ancestor))) return false;
  }
  return true;
}

/** Whether a commit of `repo` changing only `docs/store/` past a place's is carried by it: afk's own repo, whose releases take nothing from there (AFK-6172). */
export function docsCarried(product: Pick<Product, "slug">, repo: string): boolean {
  return isPlatformProduct(product) && repo === "afk";
}

/**
 * A repo's bare copy on afk's remote: its path, and the copy git is asked
 * in. A wait brings it up to its checkout's main first (`bareOf`); a look
 * (`prepare: false`) asks it as it stands, as AFK-2270's journey did, so a
 * look whose answers are all kept forks nothing.
 */
interface Bare {
  path: string;
  ready: () => Promise<string>;
}

function bare(product: Product, repo: string, prepare: boolean): Bare {
  if (!product.repos.some((r) => r.name === repo)) throw new Error(`${product.name} has no repo ${repo}`);
  const path = bareRepoPath(product.slug, repo);
  let ready: Promise<string> | null = null;
  return { path, ready: () => (ready ??= prepare ? bareOf(product, repo) : Promise.resolve(path)) };
}

/**
 * A short commit resolved to its full one in a bare copy (AFK-2270), kept
 * only where git answered: commits never change, so `isAncestor` keeps what
 * it is asked of them. One the copy lacks yet is asked again next time.
 */
const resolved = ((globalThis as unknown as { __afkJourneyCommits?: Map<string, string> }).__afkJourneyCommits ??= new Map());
const MAX_RESOLVED = 2_000;

async function fullCommit(git: Bare, sha: string): Promise<string | null> {
  if (FULL_SHA.test(sha)) return sha;
  const key = `${git.path}\n${sha}`;
  const known = resolved.get(key);
  if (known) return known;
  const rev = await run(tool("git"), ["rev-parse", "--verify", "--quiet", `${sha}^{commit}`], { cwd: await git.ready() });
  const full = rev.ok ? rev.stdout.trim() : "";
  if (!FULL_SHA.test(full)) return null;
  if (resolved.size >= MAX_RESOLVED) resolved.delete(resolved.keys().next().value!);
  resolved.set(key, full);
  return full;
}

/** Whether two commits, either abbreviated, are one. */
function same(a: string, b: string): boolean {
  return a.startsWith(b) || b.startsWith(a);
}

/** The repos whose commits a target takes: its own, and the one it runs code or images from. */
export function reposTaken(target: DeliveryTarget): string[] {
  const out = [targetRepo(target)];
  const source = targetSource(target);
  if (source) out.push(source.repo);
  const images = imagesOf(target);
  if (images) out.push(images.repo);
  return [...new Set(out)];
}

/** Where a target's version names the commits its images are built at: a Kubernetes target's (AFK-1080) or a helm target's (AFK-1912). */
export function imagesOf(target: DeliveryTarget): { repo: string; from: Record<string, string> } | null {
  return target.spec.kind === "kubernetes" || target.spec.kind === "helm" ? (target.spec.images ?? null) : null;
}

const FULL_SHA = /^[0-9a-f]{40}$/;

/**
 * What a full version runs, kept (AFK-1912): the files a commit names never
 * change, so neither do the commits its pin and images name, once each is
 * resolved to a full sha (which `isAncestor` keeps the answers of). Keyed by
 * the declaration's source and images too, since `set_target` can change
 * them. On `globalThis`, as `verdicts.ts`'s ancestry is, so Releases and the
 * journey, which read this for every waiting todo and every row on every
 * look, fork git for a version only once.
 */
const kept = globalThis as unknown as { __afkCommitsRun?: Map<string, string[]> };
const keptRuns = (kept.__afkCommitsRun ??= new Map());
const MAX_RUNS = 5_000;

/** The commits of `repo` a delivered version runs on this target: one, or one per image. Empty where it names none. */
async function commitsRun(product: Product, target: DeliveryTarget, repo: string, version: string, prepare: boolean): Promise<string[]> {
  const own = targetRepo(target);
  if (repo === own) return [version];
  const ownBare = bare(product, own, prepare);
  const key = FULL_SHA.test(version) ? `${ownBare.path}\n${JSON.stringify([targetSource(target), imagesOf(target)])}\n${repo}\n${version}` : null;
  const known = key ? keptRuns.get(key) : undefined;
  if (known) return known;
  const git = await ownBare.ready();
  const out: string[] = [];
  const source = targetSource(target);
  if (source?.repo === repo) {
    const pin = await pinAt(git, source, version);
    // No pin is nothing run, whatever the images name.
    if (!pin) return [];
    out.push(pin);
  }
  // Only what git answered is kept: a failed read could be passing.
  let whole = true;
  const images = imagesOf(target);
  if (images?.repo === repo) {
    for (const at of Object.values(images.from)) {
      const [file, dotted] = at.split("#");
      const shown = await run(tool("git"), ["show", `${version}:${file}`], { cwd: git });
      if (!shown.ok && !/does not exist|exists on disk, but not in/.test(shown.out)) whole = false;
      const value = shown.ok ? valueAt(shown.stdout, dotted) : null;
      // An empty value is an image the version doesn't run (as `imageCommits` reads it).
      if (value) out.push(value);
    }
  }
  // A short commit (an image tag) is resolved in its own repo, so the answer about it can be kept.
  for (const [i, sha] of out.entries()) {
    if (FULL_SHA.test(sha)) continue;
    const rev = await run(tool("git"), ["rev-parse", "--verify", "--quiet", `${sha}^{commit}`], { cwd: await bare(product, repo, prepare).ready() });
    const full = rev.ok ? rev.stdout.trim() : "";
    if (FULL_SHA.test(full)) out[i] = full;
    else whole = false;
  }
  if (key && whole) {
    if (keptRuns.size >= MAX_RUNS) keptRuns.delete(keptRuns.keys().next().value!);
    keptRuns.set(key, out);
  }
  return out;
}

/**
 * Whether a tier running `deployed` carries `awaited`, where the tier's repo
 * isn't known (a health URL a wait names): the same commit by either prefix,
 * or a descendant of it in one of the product's checkouts, fetching first
 * only where the checkout does not yet know them. False where none knows
 * both. A checkout fetches once a round however many asks it lacks a commit
 * for (`FETCH_STANDS_MS`). With `docs`, a tier running afk also carries a commit that changes
 * only `docs/store/` past it (AFK-6172), as `placeCarries` reads afk's own
 * repo: for an install's wait, whose commit is always afk's.
 */
export async function carriesCommit(deployed: string, awaited: string, checkouts: string[], opts: { docs?: boolean } = {}): Promise<boolean> {
  const d = deployed.trim();
  const a = awaited.trim();
  if (same(d, a)) return true;
  for (const cwd of checkouts) {
    const verdict = await checkoutAncestry(cwd, a, d);
    if (verdict === null) continue;
    return verdict || (!!opts.docs && (await docsOnlyPast(cwd, d, a)));
  }
  return false;
}

/** `is-ancestor`'s answer in one checkout, or null where it does not know both commits even after a fetch. */
async function checkoutAncestry(cwd: string, ancestor: string, descendant: string): Promise<boolean | null> {
  const ask = async (): Promise<boolean | null> => {
    try {
      await execFileAsync("git", ["merge-base", "--is-ancestor", ancestor, descendant], { cwd });
      return true;
    } catch (e) {
      // 1 is "not an ancestor"; anything else is a commit it does not have.
      return (e as { code?: number }).code === 1 ? false : null;
    }
  };
  const first = await ask();
  if (first !== null) return first;
  if (!(await fetched(cwd))) return null;
  return ask();
}

/**
 * How long a checkout's fetch stands for every ask after it (AFK-8873): one
 * fetch per checkout a park-sweep round, so 29 waits on commits the
 * checkout lacks cost one fetch a minute, not 29. Half the park sweep's
 * minute (`PARK_SWEEP_MS`, not imported, since park-sweep.ts imports this
 * module), so the next round fetches again and a
 * commit landed since is found a round later at most.
 */
export const FETCH_STANDS_MS = 30_000;

/**
 * Each checkout's last fetch, by its path: in flight it is shared whatever
 * its age, so a checkout never runs two; settled, it stands for
 * `FETCH_STANDS_MS` from when it settled. Its promise says whether the
 * fetch ran clean, and never rejects; a failed one counts as the round's
 * fetch too. It writes no FETCH_HEAD, which the lander's fast-forward reads
 * in a workspace checkout (AFK-8923). On `globalThis`, as `resolved` is, since wait_for's route and
 * the park sweep's clock load this module in different bundles.
 */
const fetches = ((globalThis as unknown as { __afkCheckoutFetches?: Map<string, { settledAt: number | null; clean: Promise<boolean> }> }).__afkCheckoutFetches ??= new Map());

/** Whether the fetch standing for `cwd`'s origin ran clean, fetching only where none stands. */
function fetched(cwd: string): Promise<boolean> {
  const now = Date.now();
  for (const [path, f] of fetches) if (f.settledAt !== null && now - f.settledAt >= FETCH_STANDS_MS) fetches.delete(path);
  const standing = fetches.get(cwd);
  if (standing) return standing.clean;
  const entry: { settledAt: number | null; clean: Promise<boolean> } = { settledAt: null, clean: Promise.resolve(false) };
  entry.clean = execFileAsync("git", ["fetch", "--quiet", "--no-write-fetch-head", "origin"], { cwd, timeout: 60_000 }).then(
    () => true,
    () => false,
  ).then((clean) => {
    entry.settledAt = Date.now();
    return clean;
  });
  fetches.set(cwd, entry);
  return entry.clean;
}
