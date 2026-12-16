import { execFile } from "node:child_process";
import { CHILD_OUTPUT_BYTES, rethrowNamed } from "./child-output";
import { rmSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { Product } from "./domain/products";
import { listConnections } from "./store/bound/connections";
import { createProductRepo, getProduct } from "./store/bound/products";
import { adapterFor } from "./connections/check";
import { readConnectionCredential } from "./connections/credential";
import { placeRepos } from "./connections/github-binding";
import { refusedCredential } from "./connections/git-https";
import { HostKeyRefused } from "./git-hosts";
import type { CodeHostPort, ConnectionContext, RepoRead } from "./connections/types";
import { bareRepoPath, boundConfig, keepCompact, REPACK_BOUND } from "./git-remote";
import { gitUpstream as runUpstream } from "./git-upstream";
import { GIT_ROOT, repoDirName } from "./repo-path";
import { log } from "./log";
import { removeTree } from "./remove-tree";
import { gibWords } from "./size-words";
import { exists } from "./exists";

/**
 * An unmanaged product's repos, mirrored read-only (AFK-2651, U4 of
 * AFK-2418's plan). afk reads a product another team runs and never lands
 * into it, so each repo its code connection names is a product repo with no
 * checkout, and a bare repo on afk's remote that afk fetches from the code
 * host with the credential the connection holds: on a sweep, and before the git
 * route serves a read of one gone stale. A session clones it as it clones
 * any repo, within its reach, and the shape reading and the Security lead's
 * scanner read it as they read any. Nothing pushes into it: push-scope.ts
 * refuses every push, and its config refuses receive-pack besides.
 *
 * Every branch and tag is fetched, pruned, and HEAD follows the code host's
 * default branch. A mirror is held to {@link mirrorBoundBytes}: past it afk
 * stops fetching it, drops what it fetched, and the Connections card says
 * so. One fetch per mirror runs at a time, and the code host's header goes
 * in a mode-600 git config the environment includes by path, never argv.
 * A deploy key's mirror fetches over SSH (AFK-10066): the key and the
 * pinned host key go the same way, as mode-600 files, and a host whose key
 * isn't the pinned one is fetched no more until a client's Admin confirms
 * the new key, the mirror's line saying so.
 *
 * What a mirror holds is the team's text, untrusted: the briefings that
 * name one say so (`context.ts`).
 *
 * Its state, its mark and its bare repo sit under {@link GIT_ROOT}, on a hub
 * the replicas' shared volume, where a new leader's first calls wait
 * seconds, so every file here is read and written through
 * `node:fs/promises` (AFK-14252), but for the marks a process gives up as it
 * exits, which can't wait.
 */

/** One repo a code connection names, and the product repo that mirrors it. */
export interface MirrorSpec {
  /** The product repo's name: the repo's own, or `owner-repo` where two would share it. */
  name: string;
  /** As the connection's place names it: `owner/repo`, or a Git over HTTPS connection's URL (AFK-9786). */
  upstream: string;
}

/** What the last look at a mirror found, kept beside its bare repo. */
export interface MirrorState {
  upstream: string;
  /** When a fetch last went through. */
  fetchedAt: string | null;
  triedAt: string;
  /** How big the mirror is, or what the code host said it is, in bytes. */
  bytes: number | null;
  /** Past the bound: afk stopped fetching it. */
  over: boolean;
  /** Why the last fetch failed, or null. */
  error: string | null;
  /** The last fetch failed because the host refused a Git over HTTPS connection's token (AFK-9786), or a deploy key. */
  refused?: boolean;
  /** The last fetch stopped because the host's key isn't the one pinned, or none is pinned yet (AFK-10066): `error` says which, in the host-key states' words. */
  hostKey?: boolean;
  /** Fetches failed in a row since the last that went through, which spaces the next try out ({@link mirrorRetryGapMs}). */
  failures?: number;
  /**
   * The fetch bound ({@link mirrorFetchBoundKey}) under which a fetch ended
   * with its server mid-way, found by the mark it left. The mirror is
   * fetched no more while that bound stands, so a fetch that kills its
   * server is never run again on a timer (AFK-4407).
   */
  held?: string;
}

/** A mirror as the Connections card shows it. */
export interface MirrorView extends MirrorState {
  name: string;
  bound: number;
}

const GIB = 1024 * 1024 * 1024;

/** How big a mirror may grow (AFK_MIRROR_BOUND_BYTES, else 2 GiB): afk-home filled on 3 Nov 2026 (AFK-4764). */
export function mirrorBoundBytes(): number {
  const set = Number(process.env.AFK_MIRROR_BOUND_BYTES);
  return Number.isFinite(set) && set > 0 ? set : 2 * GIB;
}

/** How long after a fetch was tried a read takes the mirror as it stands, so a burst of clones fetches once. */
export const MIRROR_FRESH_MS = 60_000;

/** How long a read waits on a fetch before it serves what the mirror holds. */
export const MIRROR_READ_WAIT_MS = 30_000;

/**
 * The address space each git of a fetch runs in, in KiB, on Linux
 * (AFK_MIRROR_FETCH_MEMORY_KB, else 1 GiB), with git's own bounds
 * (`REPACK_BOUND`): another team's repo can outgrow anything measured, so a
 * fetch that outgrows this fails inside it, and never takes the hub's
 * server past its container's limit.
 */
export function mirrorFetchMemoryKb(): number {
  const set = Number(process.env.AFK_MIRROR_FETCH_MEMORY_KB);
  return Number.isInteger(set) && set > 0 ? set : 1024 * 1024;
}

/** What a held mirror is held under: it is fetched again only once this changes. */
export function mirrorFetchBoundKey(): string {
  return `ulimit -v ${mirrorFetchMemoryKb()} ${REPACK_BOUND.join(" ")}`;
}

/** How long one fetch may run. */
export const MIRROR_FETCH_TIMEOUT_MS = 10 * 60_000;

/**
 * How long after a failed fetch the next is tried: five minutes, doubling
 * with each failure in a row, up to six hours, so a code host that refuses
 * afk is asked a few times a day rather than on every sweep and clone.
 */
export function mirrorRetryGapMs(failures: number): number {
  return failures <= 0 ? 0 : Math.min(5 * 60_000 * 2 ** (failures - 1), 6 * 3600_000);
}

/** A repo's path on its host: `owner/repo` as it stands, a URL's path without its scheme, host or `.git`. */
function upstreamPath(upstream: string): string {
  return upstream.replace(/^[a-z]+:\/\/[^/]+\//i, "").replace(/\.git$/i, "");
}

/** The product repos a code connection's place names, each named once. */
export function mirrorSpecs(place: string): MirrorSpec[] {
  const upstreams = [...new Set(placeRepos(place))];
  const last = (u: string) => repoDirName(upstreamPath(u).split("/").pop() ?? u);
  const counts = new Map<string, number>();
  for (const u of upstreams) counts.set(last(u), (counts.get(last(u)) ?? 0) + 1);
  return upstreams.map((upstream) => ({
    name: counts.get(last(upstream))! > 1 ? repoDirName(upstreamPath(upstream).replace(/\//g, "-")) : last(upstream),
    upstream,
  }));
}

function statePath(slug: string, name: string): string {
  return path.join(/*turbopackIgnore: true*/ GIT_ROOT, slug, `${repoDirName(name)}.mirror.json`);
}

export async function readMirrorState(slug: string, name: string): Promise<MirrorState | null> {
  try {
    return JSON.parse(await readFile(statePath(slug, name), "utf8")) as MirrorState;
  } catch {
    return null;
  }
}

/** The mark a fetch leaves while it runs: who runs it, so one its server's death cut short is told from one under way elsewhere. */
function markPath(slug: string, name: string): string {
  return path.join(/*turbopackIgnore: true*/ GIT_ROOT, slug, `${repoDirName(name)}.mirror.fetching`);
}

interface FetchMark {
  host: string;
  pid: number;
  at: string;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * What a mark left at a mirror says, read before a fetch: none; one under
 * way on another server (another pod's, younger than a fetch may run); or
 * one cut short, whose server ended mid-fetch. This process's own fetches
 * never reach here, since {@link fetchMirror} joins them.
 */
async function markLeft(slug: string, name: string, now = Date.now()): Promise<"none" | "elsewhere" | "killed"> {
  let mark: FetchMark;
  try {
    mark = JSON.parse(await readFile(markPath(slug, name), "utf8")) as FetchMark;
  } catch {
    return (await exists(markPath(slug, name))) ? "killed" : "none";
  }
  if (now - Date.parse(mark.at) > MIRROR_FETCH_TIMEOUT_MS + 60_000) return "killed";
  if (mark.host !== hostname()) return "elsewhere";
  return mark.pid !== process.pid && pidAlive(mark.pid) ? "elsewhere" : "killed";
}

async function writeMirrorState(slug: string, name: string, state: MirrorState): Promise<void> {
  const file = statePath(slug, name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(state));
}

/** Git against the code host, bounded where the fetch is: see `git-upstream.ts`. */
function gitUpstream(args: string[], cwd: string, read: RepoRead, bounded = false): Promise<string> {
  return runUpstream(args, cwd, read, MIRROR_FETCH_TIMEOUT_MS, bounded ? { memoryKb: mirrorFetchMemoryKb(), config: REPACK_BOUND } : null);
}

const exec = promisify(execFile);

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await exec("git", args, { cwd, timeout: 60_000, maxBuffer: CHILD_OUTPUT_BYTES }).catch(rethrowNamed);
  return stdout.trim();
}

/** A mirror's bare repo, made where it isn't, bounded as every bare repo is, and refusing receive-pack. */
async function prepareMirror(bare: string): Promise<void> {
  if (!(await exists(path.join(/*turbopackIgnore: true*/ bare, "HEAD")))) {
    await mkdir(bare, { recursive: true });
    await git(["init", "--quiet", "--bare", bare], bare);
  }
  await boundConfig(bare);
  await git(["config", "http.receivepack", "false"], bare);
}

/** What a mirror's objects take on disk, in bytes. */
async function sizeOn(bare: string): Promise<number> {
  const out = await git(["count-objects", "-v"], bare);
  const kib = (key: string) => Number(new RegExp(`^${key}: (\\d+)$`, "m").exec(out)?.[1] ?? 0);
  return (kib("size") + kib("size-pack") + kib("size-garbage")) * 1024;
}

/** The code host's default branch, from its HEAD, or null where it won't say. */
async function upstreamHead(bare: string, read: RepoRead): Promise<string | null> {
  const out = await gitUpstream(["ls-remote", "--symref", read.url, "HEAD"], bare, read).catch(() => "");
  return /^ref: (refs\/heads\/\S+)\s+HEAD$/m.exec(out)?.[1] ?? null;
}

/** A failed call's own words: git's last line on stderr, else the error's first. */
function whyFailed(e: unknown): string {
  const err = e as { signal?: unknown; code?: unknown; stderr?: unknown };
  // ulimit's refusal kills git with a signal, or it exits saying it can't allocate, often with nothing on stderr.
  if (err?.signal || /out of memory|cannot allocate/i.test(String(err?.stderr ?? ""))) return "git ran out of the fetch's memory bound";
  const stderr = String((e as { stderr?: unknown })?.stderr ?? "").trim().split("\n").pop()?.trim();
  return (stderr || (e instanceof Error ? e.message : String(e)).split("\n")[0]).slice(0, 300);
}

// One fetch per mirror at a time: a second asks for the one under way. On globalThis so a hot reload keeps it.
const g = globalThis as unknown as { __afkMirrorFetches?: Map<string, Promise<MirrorState>> };
const fetching = (g.__afkMirrorFetches ??= new Map());

// The marks of the fetches under way here. A server that exits, by SIGTERM or
// a lost lease, gives them up, as keepCompact gives up its locks, so a mark
// left behind is only ever a killed or crashed server's.
const marks = ((globalThis as unknown as { __afkMirrorMarks?: Set<string> }).__afkMirrorMarks ??= new Set());

/** Give up every mark this process holds: what its exit does. */
export function giveUpMirrorMarks(): void {
  for (const mark of marks) rmSync(mark, { force: true });
  marks.clear();
}

if (!(globalThis as unknown as { __afkMirrorExit?: boolean }).__afkMirrorExit) {
  (globalThis as unknown as { __afkMirrorExit?: boolean }).__afkMirrorExit = true;
  process.once("exit", giveUpMirrorMarks);
}

/** Where a mirror's code comes from: the connection's context and its code-host port. */
export interface MirrorSource {
  ctx: ConnectionContext;
  code: CodeHostPort;
}

/**
 * Fetch one mirror, or join the fetch under way. A mirror past the bound
 * is left alone; one the code host says is past it is never fetched; one
 * that grows past it on a fetch is dropped.
 */
export function fetchMirror(product: Pick<Product, "slug">, spec: MirrorSpec, source: MirrorSource): Promise<MirrorState> {
  const bare = bareRepoPath(product.slug, spec.name);
  const under = fetching.get(bare);
  if (under) return under;
  const run = (async (): Promise<MirrorState> => {
    const before = await readMirrorState(product.slug, spec.name);
    const bound = mirrorBoundBytes();
    const triedAt = new Date().toISOString();
    const keep = { upstream: spec.upstream, fetchedAt: before?.upstream === spec.upstream ? before.fetchedAt : null, triedAt };
    const save = async (s: MirrorState) => (await writeMirrorState(product.slug, spec.name, s), s);
    if (before?.over && before.upstream === spec.upstream && (before.bytes ?? 0) > bound) return before;
    const failures = before?.upstream === spec.upstream ? (before.failures ?? 0) : 0;
    if (before && failures > 0 && Date.parse(triedAt) - Date.parse(before.triedAt) < mirrorRetryGapMs(failures)) return before;
    const boundKey = mirrorFetchBoundKey();
    if (before?.held === boundKey) return before;
    const left = await markLeft(product.slug, spec.name);
    if (left === "elsewhere") return before ?? { ...keep, bytes: null, over: false, error: null };
    if (left === "killed") {
      log.error("mirror", `${product.slug}/${spec.name}: a fetch ended with its server mid-way, so afk holds the mirror until its fetch bound changes`);
      await rm(markPath(product.slug, spec.name), { force: true });
      return await save({ ...keep, bytes: before?.bytes ?? null, over: false, error: null, held: boundKey });
    }
    const mark = markPath(product.slug, spec.name);
    // Given up at exit from before its write, so an exit while the write is out leaves no mark the next server reads as killed.
    marks.add(mark);
    await mkdir(path.dirname(mark), { recursive: true });
    await writeFile(mark, JSON.stringify({ host: hostname(), pid: process.pid, at: triedAt } satisfies FetchMark));
    try {
      const said = source.code.sizeOf ? await source.code.sizeOf(source.ctx, spec.upstream) : null;
      if (said !== null && said > bound) return await save({ ...keep, bytes: said, over: true, error: null });
      const read = await source.code.readRepo(source.ctx, spec.upstream);
      await prepareMirror(bare);
      await gitUpstream(
        ["fetch", "--quiet", "--prune", "--force", read.url, "+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"],
        bare,
        read,
        true,
      );
      const head = await upstreamHead(bare, read);
      if (head) await git(["symbolic-ref", "HEAD", head], bare);
      const bytes = await sizeOn(bare);
      if (bytes > bound) {
        await removeTree(bare);
        log.warn("mirror", `${product.slug}/${spec.name} grew to ${bytes} bytes, past its bound of ${bound}: dropped, and fetched no more`);
        return await save({ ...keep, fetchedAt: null, bytes, over: true, error: null });
      }
      void keepCompact(bare).catch(() => {});
      return await save({ ...keep, fetchedAt: new Date().toISOString(), bytes, over: false, error: null });
    } catch (e) {
      const error = whyFailed(e);
      log.warn("mirror", `fetching ${spec.upstream} into ${product.slug}/${spec.name} failed: ${error}`);
      // A host key that changed, or none pinned yet, waits on an Admin's confirm rather than a retry, and says so (AFK-10066).
      if (e instanceof HostKeyRefused) return await save({ ...keep, bytes: before?.bytes ?? null, over: false, error: e.message, failures: failures + 1, hostKey: true });
      const refused = source.ctx.tool === "git" && refusedCredential(error);
      return await save({ ...keep, bytes: before?.bytes ?? null, over: false, error, failures: failures + 1, ...(refused ? { refused } : {}) });
    } finally {
      await rm(mark, { force: true });
      marks.delete(mark);
    }
  })().finally(() => fetching.delete(bare));
  fetching.set(bare, run);
  return run;
}

/** The product's code connection, as a source and the mirrors it names, or null where it has none afk can read. */
async function codeSource(product: Product): Promise<{ source: MirrorSource; specs: MirrorSpec[] } | null> {
  if (product.managed !== false) return null;
  const conn = (await listConnections(product.id)).find((c) => c.kind === "code");
  if (!conn) return null;
  const adapter = adapterFor(conn.tool);
  if (!adapter?.code) {
    log.warn("mirror", `${product.slug}: afk has no adapter that reads ${conn.tool} here, so nothing is mirrored`);
    return null;
  }
  const credential = await readConnectionCredential(conn.credentialRef);
  return {
    // A deploy key's read holds its host to the pinned key, and only a fixture's may be this machine (AFK-10066).
    source: { ctx: { tool: conn.tool, place: conn.place, reach: conn.reach, credential, clientId: product.clientId, hostKey: conn.hostKey, fixtures: conn.fixture }, code: adapter.code },
    specs: mirrorSpecs(conn.place),
  };
}

/**
 * Give each repo the connection names a product repo, where it has none.
 * A repo the connection stops naming keeps its row and its last fetch, and
 * is fetched no more.
 */
async function ensureRows(product: Product, specs: MirrorSpec[]): Promise<void> {
  const now = (await getProduct(product.id)) ?? product;
  const named = new Set([...now.repos, ...now.archivedRepos].map((r) => r.name));
  for (const spec of specs) {
    if (named.has(spec.name)) continue;
    await createProductRepo(product.id, spec.name, { autoPush: false }).catch((e) =>
      log.warn("mirror", `${product.slug}: no repo row for ${spec.upstream}: ${(e as Error).message}`),
    );
  }
}

/** Mirror every repo an unmanaged product's code connection names: the sweep's work for one product. */
export async function mirrorProduct(product: Product): Promise<MirrorState[]> {
  const found = await codeSource(product);
  if (!found) return [];
  await ensureRows(product, found.specs);
  const out: MirrorState[] = [];
  for (const spec of found.specs) out.push(await fetchMirror(product, spec, found.source));
  return out;
}

/**
 * Ready one mirror for a read through the git route: fetched first where no
 * fetch was tried within {@link MIRROR_FRESH_MS}, waiting at most {@link MIRROR_READ_WAIT_MS}, then
 * served as it stands. Null when there is something to serve; otherwise
 * why there isn't, for the route to answer with.
 */
export async function mirrorForRead(product: Product, repoName: string, waitMs = MIRROR_READ_WAIT_MS): Promise<string | null> {
  const there = () => mirrorFetched(product, repoName);
  const state = await readMirrorState(product.slug, repoName);
  // Tried within the minute, it is read as it stands, fetched or not: a code host that fails holds no clone up twice.
  const tried = state?.triedAt && Date.now() - Date.parse(state.triedAt) < MIRROR_FRESH_MS;
  if (!tried) {
    const found = await codeSource(product).catch(() => null);
    const spec = found?.specs.find((s) => s.name === repoName);
    if (found && spec) {
      const fetched = fetchMirror(product, spec, found.source);
      await Promise.race([fetched, new Promise((resolve) => setTimeout(resolve, waitMs).unref?.())]);
    }
  }
  if (await there()) return null;
  const now = await readMirrorState(product.slug, repoName);
  if (now?.held) return `afk stopped fetching ${product.slug}/${repoName}: a fetch ended with afk's server mid-way, so afk holds it until the fetch's memory bound changes.`;
  if (now?.over) return `afk stopped mirroring ${product.slug}/${repoName}: it is past afk's ${gibWords(mirrorBoundBytes())} bound for a mirror.`;
  if (now?.error) return `afk couldn't mirror ${product.slug}/${repoName} yet: ${now.error}`;
  return `afk hasn't mirrored ${product.slug}/${repoName} yet: try again in a minute.`;
}

/** Whether a mirror holds a fetch to read: what a reader with no checkout to go by asks. */
export async function mirrorFetched(product: Pick<Product, "slug">, repoName: string): Promise<boolean> {
  return !!(await readMirrorState(product.slug, repoName))?.fetchedAt && (await exists(path.join(/*turbopackIgnore: true*/ bareRepoPath(product.slug, repoName), "HEAD")));
}

/** The mirrors of an unmanaged product's code connection, as the Connections card shows them. */
export async function mirrorViews(product: Pick<Product, "slug">, place: string): Promise<MirrorView[]> {
  const bound = mirrorBoundBytes();
  return await Promise.all(mirrorSpecs(place).map(async (spec) => {
    const state = await readMirrorState(product.slug, spec.name);
    return {
      name: spec.name,
      bound,
      upstream: spec.upstream,
      fetchedAt: state?.upstream === spec.upstream ? state.fetchedAt : null,
      triedAt: state?.triedAt ?? "",
      bytes: state?.bytes ?? null,
      over: state?.over ?? false,
      error: state?.error ?? null,
      ...(state?.held ? { held: state.held } : {}),
      ...(state?.refused && state.error ? { refused: true } : {}),
      ...(state?.hostKey && state.error ? { hostKey: true } : {}),
    };
  }));
}
