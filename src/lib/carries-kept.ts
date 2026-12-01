import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Product } from "./domain/products";
import type { DeliveryTarget, ReleasesPayload } from "./domain/releases";
import { run, tool, type Ran } from "./delivery/exec";
import { keptGit } from "./delivery/git-kept";
import { targetSource } from "./delivery/source";
import { valueAt } from "./delivery/values";
import { DOCS_STORE } from "./delivery/verdicts";
import { targetRepo } from "./delivery/target-repo";
import { bareRepoPath } from "./git-remote";
import { nudge } from "./live";
import { log } from "./log";
import { docsCarried, imagesOf, rowPlace, type Place } from "./place-carries";
import { KEPT_FAILED_MS, KEPT_WAIT_MS } from "./releases-kept";
import { outsideRequest, sharedRead } from "./request-note";

/* ---------------------------------------------------------------------------
 * What each place's version carries, kept off the look (AFK-10005): the
 * reading a landed todo's Released step answers from, so its look forks
 * nothing (rule 2.14 of the Verification standard).
 *
 * `placeCarries` asks git whether one version carries one commit, so each
 * todo's first look after a version moved forked for that todo's commit.
 * This keeps what a version carries whatever the commit asked of it:
 *
 * - **its runs**, the full commits of a repo the version runs at a place,
 *   read as `placeCarries` reads them: its own repo's version, the commit
 *   its pin names, every image commit its values name. Keyed as
 *   `placeCarries` keys them, by the target's source and images beside the
 *   version. A version the bare copy can't resolve runs nothing: git's
 *   answer, so the look reads the place as not reached, and the next warm
 *   from Releases' reading asks it again;
 * - **each run's history**, every commit it holds (one `git rev-list`),
 *   kept for good by its full commit, as ids into one table of the repo's
 *   commits, sorted, so a history of afk's 6,188 commits takes 25 KB;
 * - **for afk's own repo, main's recent commits** (`DOCS_COMMITS`), each
 *   with its first parent and whether it changes only `docs/store/`, read
 *   again when main moves, so a commit that only the store's export put
 *   past a version is carried by it (AFK-6172), as `docsOnlyPast` reads it.
 *   A commit outside the list is not carried that way, and flags per commit
 *   read a range whose net diff alone is docs as not carried: the safe side.
 *
 * The warm reads them outside any request, one process at a time a
 * product, under a note of its own (`place carries`), so `thread-share`
 * names its thread. Releases' kept reading starts it each time it reads
 * (`warmReleases`), which a delivery moving a version, main moving or a
 * boot makes it do, and so does a look that finds a version not yet read
 * (`carriesReady`), which waits on it `KEPT_WAIT_MS` at most and then
 * answers that it is still being read; the warm nudges once done only where
 * a look answered so meanwhile. A warm that fails (a spawn error, a kill, a
 * timeout) stands a minute (`KEPT_FAILED_MS`): a look answers it as unread
 * with when it is read again, and nothing starts it before.
 *
 * On `globalThis`, since Releases' read and the journey's route load this
 * module in different bundles (rule 2.15).
 * ------------------------------------------------------------------------- */

/** One version a look asks of a place, for one repo. */
export interface CarriesAsk {
  place: Place;
  repo: string;
  version: string;
}

interface Version {
  /** The full commits of the repo the version runs: none where it names none, or git can't resolve it. */
  runs: string[];
  /** Git couldn't resolve it, so the next warm from Releases' reading asks again. */
  unresolved: boolean;
}

interface Docs {
  /** Main's commit when the list was read. */
  head: string;
  /** Main's recent commits: each one's first parent, and whether it changes only `docs/store/`. */
  commits: Map<string, { parent: string | null; docsOnly: boolean }>;
}

interface Keep {
  /** Each version read, by `askKey`. */
  versions: Map<string, Version>;
  /** Each bare copy's commits a history holds, by its path: each commit's id. */
  ids: Map<string, Map<string, number>>;
  /** Each full commit's history, by bare copy and commit, as its commits' ids sorted: least recently read first. */
  histories: Map<string, Uint32Array>;
  /** A docs-carried repo's main, by its bare copy's path. */
  docs: Map<string, Docs>;
  /** Each product's warm in flight: the asks it has still to read, and the docs-carried repos whose main it reads at its end. */
  flights: Map<string, Flight>;
  /** When each product's last warm failed, as epoch ms. */
  failed: Map<string, number>;
  /** Products a look answered unread while their warm ran: it nudges once done. */
  waiting: Set<string>;
}

interface Flight {
  done: Promise<void>;
  /** By `askKey`; `again` reads it even where kept, as one git couldn't resolve. */
  pending: Map<string, { ask: CarriesAsk; again: boolean }>;
  docs: Set<string>;
}

const g = globalThis as unknown as { __afkCarriesKeptV1?: Keep };
const keep: Keep = (g.__afkCarriesKeptV1 ??= { versions: new Map(), ids: new Map(), histories: new Map(), docs: new Map(), flights: new Map(), failed: new Map(), waiting: new Set() });

/** Forget everything kept: for a test. */
export function forgetCarriesKept(): void {
  keep.versions.clear();
  keep.ids.clear();
  keep.histories.clear();
  keep.docs.clear();
  keep.flights.clear();
  keep.failed.clear();
  keep.waiting.clear();
}

/**
 * Histories kept across the board, the least recently read dropped first,
 * which bounds the heap they take. The board's Releases rows run about 144
 * distinct commits at most (24 Nov 2026): a workshop commit for each of the
 * 57 live repos, the 3 environments', and the cells and moves of the 21
 * delivery targets, up to 84 runs of a target's own repo, its pin and its
 * images. Twice that, so a warm never drops a history a look still asks;
 * a dropped one is read again at the next warm. At afk's size (6,188
 * commits) 256 histories take about 8 MiB.
 */
const MAX_HISTORIES = 256;
/**
 * Versions kept, each a few commits: about ten times the 150 or so the
 * board's rows ask at once, so the versions a day of landings moves past
 * stay read; past it the oldest is read again if asked.
 */
const MAX_VERSIONS = 2_000;
/**
 * How many of main's newest commits the docs list holds, bounding what one
 * `git log` reads: afk's own repo landed at most 215 commits a day in the
 * week to 24 Nov 2026, so this is over two busy days. A commit docs-only
 * past a version sits in the run of exports just after it, so a walk that
 * leaves the list reads not carried, the safe side.
 */
const DOCS_COMMITS = 500;
/** Each git the warm runs is stopped past this: a minute, well under `run`'s fifteen. */
const WARM_GIT_MS = 60_000;

const FULL_SHA = /^[0-9a-f]{40}$/;

/** Whether two commits, either abbreviated, are one. */
const same = (a: string, b: string) => a.startsWith(b) || b.startsWith(a);

/** A bare copy's path, for a repo the product has; null for one it hasn't. */
function barePath(product: Product, repo: string): string | null {
  return product.repos.some((r) => r.name === repo) ? bareRepoPath(product.slug, repo) : null;
}

/** An ask's key, as `placeCarries` keys what a version runs: null where the place carries nothing, or the product hasn't the repo. */
function askKey(product: Product, ask: CarriesAsk): string | null {
  const { place, repo, version } = ask;
  if (place.by === "follows" || place.by === "none") return null;
  if (!barePath(product, repo)) return null;
  if (place.by === "commit") return place.repo === repo ? `${barePath(product, repo)}\n\n${repo}\n${version}` : null;
  const own = barePath(product, targetRepo(place.target));
  return own ? `${own}\n${JSON.stringify([targetSource(place.target), imagesOf(place.target)])}\n${repo}\n${version}` : null;
}

const historyKey = (bare: string, full: string) => `${bare}\n${full}`;

/** A history, marked as read now. */
function historyOf(bare: string, full: string): Uint32Array | undefined {
  const key = historyKey(bare, full);
  const h = keep.histories.get(key);
  if (h) {
    keep.histories.delete(key);
    keep.histories.set(key, h);
  }
  return h;
}

/** Whether a kept history holds `commit`, full or abbreviated. */
function holds(bare: string, history: Uint32Array, commit: string): boolean {
  const ids = keep.ids.get(bare);
  if (!ids) return false;
  if (FULL_SHA.test(commit)) {
    const id = ids.get(commit);
    return id !== undefined && search(history, id);
  }
  for (const [sha, id] of ids) if (sha.startsWith(commit) && search(history, id)) return true;
  return false;
}

function search(sorted: Uint32Array, id: number): boolean {
  let lo = 0;
  let hi = sorted.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] === id) return true;
    if (sorted[mid] < id) lo = mid + 1;
    else hi = mid - 1;
  }
  return false;
}

/** Whether `commit` descends from `base` by commits that each change only `docs/store/`, on the kept list of main. */
function docsPast(bare: string, base: string, commit: string): boolean {
  const list = keep.docs.get(bare);
  if (!list) return false;
  let at: string | null = commit;
  for (let steps = 0; at && steps <= DOCS_COMMITS; steps++) {
    if (at === base) return steps > 0;
    const c: { parent: string | null; docsOnly: boolean } | undefined = list.commits.get(at);
    if (!c?.docsOnly) return false;
    at = c.parent;
  }
  return false;
}

/**
 * Whether `version`, at `place`, carries `repo` at `commit`, from the keep
 * alone: undefined where what it needs isn't read yet. Forks nothing.
 */
export function carriedKept(product: Product, place: Place, repo: string, commit: string, version: string): boolean | undefined {
  const key = askKey(product, { place, repo, version });
  if (key === null) return false;
  const v = keep.versions.get(key);
  if (!v) return undefined;
  if (v.runs.length === 0) return false;
  const bare = barePath(product, repo);
  if (!bare) return false;
  for (const run of v.runs) {
    if (same(run, commit)) continue;
    const history = historyOf(bare, run);
    if (!history) return undefined;
    if (holds(bare, history, commit)) continue;
    if (docsCarried(product, repo) && docsPast(bare, run, commit)) continue;
    return false;
  }
  return true;
}

/** Whether a look can answer an ask from the keep: its version, each run's history, and main's list where the repo's docs are carried. */
function held(product: Product, ask: CarriesAsk): boolean {
  const key = askKey(product, ask);
  if (key === null) return true;
  const v = keep.versions.get(key);
  if (!v) return false;
  const bare = barePath(product, ask.repo);
  if (!bare) return true;
  if (v.runs.some((r) => !keep.histories.has(historyKey(bare, r)))) return false;
  return !docsCarried(product, ask.repo) || keep.docs.has(bare);
}

/** Whether a look waits on nothing for these asks, else whether it's read again later (a failed warm's minute) or now. */
export type CarriesReady = { ready: true } | { ready: false; retryAt: string | null };

/** When a product's failed warm is read again, while its minute stands; null where none failed lately. */
export function carriesUnreadAt(productId: string): string | null {
  const at = keep.failed.get(productId);
  if (at === undefined) return null;
  if (Date.now() - at >= KEPT_FAILED_MS) {
    keep.failed.delete(productId);
    return null;
  }
  return new Date(at + KEPT_FAILED_MS).toISOString();
}

/**
 * Whether a look can answer these asks from the keep: where it can't, the
 * warm starts off the look, unless a failed one's minute stands, and the
 * look waits on it `waitMs` at most. Past that it answers unread, and the
 * warm nudges once it is in.
 */
export async function carriesReady(product: Product, asks: CarriesAsk[], waitMs = KEPT_WAIT_MS): Promise<CarriesReady> {
  if (asks.every((a) => held(product, a))) return { ready: true };
  const retryAt = carriesUnreadAt(product.id);
  if (retryAt) return { ready: false, retryAt };
  const done = warm(product, asks.filter((a) => !held(product, a)), new Set());
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([done, new Promise<void>((r) => (timer = setTimeout(r, waitMs)))]);
  clearTimeout(timer);
  if (asks.every((a) => held(product, a))) return { ready: true };
  const failed = carriesUnreadAt(product.id);
  if (!failed && keep.flights.has(product.id)) keep.waiting.add(product.id);
  return { ready: false, retryAt: failed };
}

/**
 * Every version Releases' rows ask of each place, for each repo a row
 * takes: each cell's version, and each move's as the place it moves onto
 * reads it, as a todo's Released step asks them (`journeyThing`).
 */
export function releasesAsks(payload: Pick<ReleasesPayload, "groups">, targets: DeliveryTarget[], repos?: Set<string>): CarriesAsk[] {
  const out: CarriesAsk[] = [];
  for (const group of payload.groups) {
    for (const row of group.rows) {
      for (const repo of row.takes) {
        if (repos && !repos.has(repo)) continue;
        for (const [i, p] of row.places.entries()) {
          const place = rowPlace(p, targets);
          const cell = row.cells[i];
          if (cell?.commit && cell.version) out.push({ place, repo, version: cell.version });
          const move = i > 0 ? row.moves[i - 1] : undefined;
          if (move?.commit && move.version) out.push({ place, repo, version: move.version });
        }
      }
    }
  }
  return out;
}

/**
 * Read off the look what Releases' rows ask, as its kept reading reads them
 * (AFK-10005): each version not yet read, and each git couldn't resolve
 * last time, since a bare copy that lacked a commit may hold it now. A
 * failed warm's minute holds it too.
 */
export function warmReleases(product: Product, payload: Pick<ReleasesPayload, "groups">, targets: DeliveryTarget[]): void {
  if (carriesUnreadAt(product.id)) return;
  const asks = releasesAsks(payload, targets).filter((a) => askKey(product, a) !== null);
  const docs = new Set(asks.filter((a) => docsCarried(product, a.repo)).map((a) => a.repo));
  const reading = asks.filter((a) => !held(product, a) || keep.versions.get(askKey(product, a)!)!.unresolved);
  // A docs-carried repo's main is read again only where it moved, which its files say without a fork.
  if (reading.length || docs.size) void warm(product, reading, docs, true);
}

/** Start reading the asks off the look, joining a warm in flight; settles once the product's warm ends. */
function warm(product: Product, asks: CarriesAsk[], docs: Set<string>, again = false): Promise<void> {
  const flying = keep.flights.get(product.id);
  const flight: Flight = flying ?? { done: Promise.resolve(), pending: new Map(), docs: new Set() };
  for (const ask of asks) flight.pending.set(askKey(product, ask)!, { ask, again });
  for (const repo of docs) flight.docs.add(repo);
  if (flying) return flying.done;
  flight.done = outsideRequest(() => sharedRead(() => drain(product, flight), "place carries").done).finally(() => {
    keep.flights.delete(product.id);
    if (keep.waiting.delete(product.id)) nudge();
  });
  keep.flights.set(product.id, flight);
  return flight.done;
}

/** A git that never answered: a spawn error, a kill, a timeout. */
class Unanswered extends Error {}

/** git in a bare copy, each call stopped past a minute; `kept` where its revisions are full commits, sharing what Releases' judgements read of them (`keptGit`). */
async function git(args: string[], cwd: string, kept = false): Promise<Ran> {
  const r = kept ? await keptGit(cwd, args, { timeout: WARM_GIT_MS }) : await run(tool("git"), args, { cwd, timeout: WARM_GIT_MS });
  if (r.code === null) throw new Unanswered(`git ${args[0]} in ${path.basename(cwd)}: ${r.out.slice(-300)}`);
  return r;
}

/** Read each pending ask one at a time, then main's list for each docs-carried repo asked; a failure stands its minute. */
async function drain(product: Product, flight: Flight): Promise<void> {
  try {
    // An ask that joins while main's list is read is read before the flight ends, never dropped.
    while (flight.pending.size || flight.docs.size) {
      while (flight.pending.size) {
        const [key, { ask, again }] = flight.pending.entries().next().value!;
        flight.pending.delete(key);
        if (docsCarried(product, ask.repo)) flight.docs.add(ask.repo);
        if (held(product, ask) && !(again && keep.versions.get(key)!.unresolved)) continue;
        await readVersion(product, key, ask);
      }
      const docs = [...flight.docs];
      flight.docs.clear();
      for (const repo of docs) {
        const bare = barePath(product, repo);
        if (bare) await readDocs(bare);
      }
    }
  } catch (e) {
    keep.failed.set(product.id, Date.now());
    flight.pending.clear();
    flight.docs.clear();
    log.warn("place-carries", `reading what ${product.slug}'s places carry failed, read again in a minute: ${(e as Error).message}`);
  }
}

/** Read one version: what it runs, resolved to full commits, and each one's history. */
async function readVersion(product: Product, key: string, ask: CarriesAsk): Promise<void> {
  const bare = barePath(product, ask.repo);
  let runs: string[] = [];
  let unresolved = false;
  if (bare) {
    const named = await runsNamed(product, ask);
    unresolved = named === null;
    for (const sha of named ?? []) {
      const full = FULL_SHA.test(sha) ? sha : await resolve(bare, sha);
      // A full commit the copy lacks is no history either: what git answers for `rev-list`.
      const history = full ? (historyOf(bare, full) ?? (await readHistory(bare, full))) : undefined;
      if (!full || !history) {
        unresolved = true;
        runs = [];
        break;
      }
      runs.push(full);
    }
  }
  if (keep.versions.size >= MAX_VERSIONS && !keep.versions.has(key)) keep.versions.delete(keep.versions.keys().next().value!);
  keep.versions.set(key, { runs, unresolved });
}

/**
 * The commits of `repo`, as named, that a version runs at its place, as
 * `placeCarries`'s `commitsRun` reads them; null where the version's own
 * repo can't show its files, as a version the copy lacks.
 */
async function runsNamed(product: Product, ask: CarriesAsk): Promise<string[] | null> {
  const { place, repo, version } = ask;
  if (place.by !== "target") return place.by === "commit" && place.repo === repo ? [version] : [];
  const target = place.target;
  const own = targetRepo(target);
  if (repo === own) return [version];
  const ownBare = barePath(product, own);
  if (!ownBare) return [];
  const out: string[] = [];
  const source = targetSource(target);
  if (source?.repo === repo) {
    const shown = await git(["show", `${version}:${source.pin}`], ownBare, FULL_SHA.test(version));
    if (!shown.ok && !(await missing(ownBare, version, shown))) return null;
    const pin = shown.ok ? shown.stdout.trim() : "";
    // No pin is nothing run, whatever the images name.
    if (!FULL_SHA.test(pin)) return [];
    out.push(pin);
  }
  const images = imagesOf(target);
  if (images?.repo === repo) {
    for (const at of Object.values(images.from)) {
      const [file, dotted] = at.split("#");
      const shown = await git(["show", `${version}:${file}`], ownBare, FULL_SHA.test(version));
      if (!shown.ok && !(await missing(ownBare, version, shown))) return null;
      const value = shown.ok ? valueAt(shown.stdout, dotted) : null;
      // An empty value is an image the version doesn't run (as `imageCommits` reads it).
      if (value) out.push(value);
    }
  }
  return out;
}

/**
 * Whether a failed `show` of a file at `version` says the version hasn't
 * the file: an answer, where a version the copy lacks isn't one, though git
 * words a full commit it lacks the same way, so the commit is asked after.
 */
async function missing(bare: string, version: string, shown: Ran): Promise<boolean> {
  if (!/does not exist|exists on disk, but not in/.test(shown.out)) return false;
  return (await resolve(bare, version)) !== null;
}

/** A short commit resolved in a bare copy; null where git can't. */
async function resolve(bare: string, sha: string): Promise<string | null> {
  const r = await git(["rev-parse", "--verify", "--quiet", `${sha}^{commit}`], bare);
  const full = r.ok ? r.stdout.trim() : "";
  return FULL_SHA.test(full) ? full : null;
}

/** A full commit's history, read and kept; undefined where the copy lacks it. */
async function readHistory(bare: string, full: string): Promise<Uint32Array | undefined> {
  const r = await git(["rev-list", full], bare);
  if (!r.ok) return undefined;
  const ids = keep.ids.get(bare) ?? new Map<string, number>();
  keep.ids.set(bare, ids);
  const shas = r.stdout.split("\n").filter(Boolean);
  const history = new Uint32Array(shas.length);
  for (const [i, sha] of shas.entries()) {
    let id = ids.get(sha);
    if (id === undefined) ids.set(sha, (id = ids.size));
    history[i] = id;
  }
  history.sort();
  if (keep.histories.size >= MAX_HISTORIES) keep.histories.delete(keep.histories.keys().next().value!);
  keep.histories.set(historyKey(bare, full), history);
  return history;
}

/** Main's commit in a bare copy, read from its files: null where they don't say. */
async function headOf(bare: string): Promise<string | null> {
  const head = (await readFile(path.join(/*turbopackIgnore: true*/ bare, "HEAD"), "utf8").catch(() => "")).trim();
  if (FULL_SHA.test(head)) return head;
  const ref = /^ref:\s*(\S+)$/.exec(head)?.[1];
  if (!ref) return null;
  const loose = (await readFile(path.join(/*turbopackIgnore: true*/ bare, ref), "utf8").catch(() => "")).trim();
  if (FULL_SHA.test(loose)) return loose;
  const packed = await readFile(path.join(/*turbopackIgnore: true*/ bare, "packed-refs"), "utf8").catch(() => "");
  for (const line of packed.split("\n")) {
    const [sha, name] = line.trim().split(" ");
    if (name === ref && FULL_SHA.test(sha)) return sha;
  }
  return null;
}

/** Main's newest commits in a docs-carried repo, read again only where main has moved since. */
async function readDocs(bare: string): Promise<void> {
  const head = await headOf(bare);
  if (!head || keep.docs.get(bare)?.head === head) return;
  const r = await git(["log", "--first-parent", "--no-renames", `--max-count=${DOCS_COMMITS}`, "--format=%x00%H %P", "--name-only", head], bare);
  if (!r.ok) return;
  const commits = new Map<string, { parent: string | null; docsOnly: boolean }>();
  for (const entry of r.stdout.split("\0").filter((e) => e.trim())) {
    const [line, ...files] = entry.split("\n");
    const [sha, parent] = line.trim().split(" ");
    if (!FULL_SHA.test(sha)) continue;
    const paths = files.map((f) => f.trim()).filter(Boolean);
    commits.set(sha, { parent: parent ?? null, docsOnly: paths.length > 0 && paths.every((p) => p.startsWith(DOCS_STORE)) });
  }
  keep.docs.set(bare, { head, commits });
}
