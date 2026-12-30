import { listAllDeliveryTargets, targetsStamp, versionDeliveriesOf, versionDeliveriesStamp } from "./store/bound/deliveries";
import { seenDeliveryVerdicts } from "./store/bound/delivery-verdicts";
import { deliveryCards, openQuestionsOf } from "./delivery-cards";
import { carriedStamp } from "./store/bound/journeys";
import { landedRefsIn, landedStamp } from "./store/bound/landings";
import { listAllProducts, productStamp, todosByRefs } from "./store/bound/products";
import { getReleaseBuild, releaseBuildLines, releaseBuildLinesStamp } from "./store/bound/release-builds";
import type { LandedRef } from "./domain/chrome-status";
import type { VersionDelivery } from "./domain/declared-tools";
import type { ReleaseBuildLine } from "./domain/delivery-chains";
import type { Product } from "./domain/products";
import {
  RELEASE_TODOS_LISTED,
  showsUnder,
  VERSIONS_PAGE,
  waitingOf,
  type DeliveryTarget,
  type HoldingItem,
  type NextBuild,
  type NextHold,
  type ReleaseWait,
  type OpenedRelease,
  type ReleasesWaiting,
  type ReleaseTodo,
  type ReleaseTodos,
  type VersionGroup,
  type VersionRow,
  type VersionsPayload,
  type VersionsShow,
} from "./domain/releases";
import { pinsAt, targetSource } from "./delivery/source";
import { run, tool } from "./delivery/exec";
import { bareOf } from "./delivery/verdicts";
import { targetRepo } from "./delivery/target-repo";
import { checkoutHead } from "./git-head";
import { onHub } from "./hub";
import { releaseTarget } from "./release-target";
import { keep, KEPT_MAX_MS, KEPT_WAIT_MS, keptUnread } from "./releases-kept";
import { adminAll, type Sight } from "./sight";
import { buildVersions, sameCommit, type OpenVerdict, versionKey, VERSIONS_AT_LEAST, VERSIONS_DAYS, type Carried, type Delivered, type TrainGroup, type VersionWorld } from "./versions";
import { mainRefOf } from "./main-ref";
import { listDeliveryChains } from "./store/bound/chains";
import { stagingBefore, stagingHold, type StagingHold } from "./delivery/candidates";
import { readReleaseHold } from "./release-hold";
import { opsFirstWoken } from "./store/bound/ops";
import { getDeferredQuestion } from "./store/bound/deferred-questions";
import type { DeferredQuestion } from "./domain/cards";
import { afkItemSubject } from "./afk-jobs";
import { cardDeliveryTarget } from "./stored-card";
import type { Hold } from "./target-holds-types";
import { releaseClusterOf } from "./release-cluster";

/* ---------------------------------------------------------------------------
 * Releases by version, as a look reads it (AFK-5513): what `versions.ts`
 * builds, from the product's targets, its recent deliveries and the
 * release train's builds, with the git it needs read behind the look.
 *
 * Git: the commit each pinned delivery carries (`pinAt`), and each repo's
 * main walked by its first parents for what each version carries. Every answer of git
 * here is keyed by commits, which never change (a main's walk also by the
 * day it reaches back to), and the reading itself is kept
 * (`releases-kept.ts`): it is read again when what it read of a table
 * moves, a day turning included, or a repo's main moves, so a look forks
 * nothing (rule 2.14).
 *
 * The release train's group is the installation's, as afk's release group
 * is on Releases' grid (AFK-1723), so only an Admin at All clients is sent
 * it (`versionsSeenBy`).
 * ------------------------------------------------------------------------- */

/**
 * What the read takes (AFK-8984): every delivery and build since the
 * window's first day, `VERSIONS_DAYS` back from the start of today, so no
 * version the list shows is missing one, and at least the newest of each
 * whatever their age, as many as the list's `VERSIONS_AT_LEAST` could
 * need on a quiet product: each version a build, or a delivery to each of a
 * few places. The first day is a day, so the cheap reads' stamps move once
 * a day with it, not with every look.
 */
const DELIVERIES_AT_LEAST = 100;
const BUILDS_AT_LEAST = 2 * VERSIONS_AT_LEAST;
/** How long a look that finds no reading waits for one (rule 2.14): one that finds a reading waits `KEPT_WAIT_MS`. */
export const VERSIONS_COLD_WAIT_MS = 3_000;

/** The first day the read takes, as a time: the start of the UTC day `VERSIONS_DAYS` before `now`'s. */
export function versionsSince(now: Date): string {
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  return new Date(day.getTime() - VERSIONS_DAYS * 24 * 3_600_000).toISOString();
}

/**
 * Answers of git keyed by commits, which never change, kept for good, a
 * bounded number; and each repo's newest walk of main (`fp:<git>`), which
 * the next walk replaces (AFK-15042), since every sha in a walk is a slice
 * that holds git's whole output, and a walk kept for each commit main
 * stood at held one more output each time main moved.
 */
const g = globalThis as unknown as { __afkVersionsGit?: Map<string, unknown> };
const gitKept = () => (g.__afkVersionsGit ??= new Map());
const GIT_KEPT_MAX = 5000;

async function byCommits<T>(key: string, read: () => Promise<T>): Promise<T> {
  const kept = gitKept();
  if (kept.has(key)) return kept.get(key) as T;
  const value = await read();
  if (kept.size >= GIT_KEPT_MAX) kept.delete(kept.keys().next().value!);
  kept.set(key, value);
  return value;
}

/** Forget git's kept answers: for tests. */
export function forgetVersionsGit(): void {
  gitKept().clear();
}

/** afk's own product on this board: the one its release target names, else `afk`. */
const afkSlug = () => releaseTarget()?.product ?? "afk";

/** The group the hub's release train promotes through, where this board is a hub and the product is afk. */
export function trainGroupOf(product: Product, targets: DeliveryTarget[]): TrainGroup | null {
  if (product.slug !== afkSlug() || !onHub()) return null;
  const name = releaseTarget()?.target ?? null;
  const target = targets.find((t) => t.name === name);
  const group = target?.spec.place?.group;
  if (!target || !group) return null;
  return { target: target.name, group, repo: targetSource(target)?.repo ?? product.repos[0]?.name ?? "afk" };
}

/** The world `buildVersions` reads, less what each version carries. */
interface Gathered {
  product: Product;
  world: VersionWorld;
  landings: LandedRef[];
  /** Each repo's main, newest first by first parents. */
  mains: Map<string, string[]>;
}

/**
 * Each repo's main walked by its first parents, newest first, back to the
 * commits made before `since` (AFK-8984), the day the oldest version's
 * landings are read from: one walk kept a repo, until main or that day
 * moves (AFK-15042).
 */
async function firstParents(git: string, repo: string, since: string): Promise<string[]> {
  const main = await mainRefOf(git);
  if (!main) return [];
  const head = await run(tool("git"), ["rev-parse", "--verify", "-q", main], { cwd: git });
  const at = head.ok ? head.stdout.trim() : "";
  if (!at) return [];
  const day = since.slice(0, 10);
  const kept = gitKept();
  const slot = `fp:${git}`;
  const had = kept.get(slot) as { at: string; day: string; walk: string[] } | undefined;
  if (had?.at === at && had.day === day) return had.walk;
  // A day before it too, so a commit a rebase dated just before its landing is walked.
  const r = await run(tool("git"), ["log", "--first-parent", "--format=%H", `--since=${new Date(Date.parse(day) - 24 * 3_600_000).toISOString()}`, at], { cwd: git });
  if (!r.ok) throw new Error(`walking ${repo}'s main failed: ${r.out.slice(-300)}`);
  const walk = r.stdout.split("\n").filter(Boolean);
  kept.set(slot, { at, day, walk });
  return walk;
}

/**
 * Where a target's version pins the code it carries: its own source, or for
 * a registry target the source of the hub whose release it copies, whose pin
 * the train writes with the release file's commit (AFK-12419).
 */
function pinnedSource(t: DeliveryTarget, byName: Map<string, DeliveryTarget>): ReturnType<typeof targetSource> {
  const hub = t.spec.kind === "registry" ? byName.get(t.spec.from) : undefined;
  return targetSource(hub ?? t);
}

/**
 * The commit each pinned delivery carries: kept by commits, and those not
 * yet kept read by one git for each repo, never one for each delivery
 * (AFK-6186), and each repo's bare copy readied once for the read.
 */
async function pinsOf(deliveries: VersionDelivery[], byName: Map<string, DeliveryTarget>, bare: (repo: string) => Promise<string>): Promise<Map<string, Carried>> {
  const asked: { id: string; repo: string; git: string; ask: { pin: string; commit: string }; key: string }[] = [];
  for (const d of deliveries) {
    const t = byName.get(d.target);
    const source = t ? pinnedSource(t, byName) : null;
    if (!t || !source) continue;
    const git = await bare(targetRepo(t));
    asked.push({ id: d.id, repo: source.repo, git, ask: { pin: source.pin, commit: d.version }, key: `pin:${git}:${source.pin}:${d.version}` });
  }
  const kept = gitKept();
  const lacking = new Map<string, typeof asked>();
  for (const a of asked) if (!kept.has(a.key)) lacking.set(a.git, [...(lacking.get(a.git) ?? []), a]);
  await Promise.all(
    [...lacking].map(async ([git, those]) => {
      const read = await pinsAt(git, those.map((a) => a.ask));
      for (const a of those) {
        const at = `${a.ask.commit}:${a.ask.pin}`;
        // One git couldn't answer is read again at the next read, never kept.
        if (read.has(at)) await byCommits(a.key, async () => read.get(at) ?? null);
      }
    }),
  );
  const carried = new Map<string, Carried>();
  for (const a of asked) {
    const sha = kept.get(a.key) as string | null | undefined;
    if (sha) carried.set(a.id, { repo: a.repo, sha });
  }
  return carried;
}

/**
 * The verdicts still open on a product's deliveries (AFK-9690): from the one
 * statement a page of them that Releases' gates read (`seenDeliveryVerdicts`),
 * the newest 40, so a version reads the wait its gates show.
 */
async function openVerdictsOf(productId: string): Promise<OpenVerdict[]> {
  return (await seenDeliveryVerdicts(productId, 40)).filter((v) => !v.outcome).map((v) => ({ deliveryId: v.deliveryId, judge: v.judge, widen: v.verdict === "widen" }));
}

async function gather(productId: string, now: Date): Promise<Gathered | null> {
  const product = (await listAllProducts()).find((p) => p.id === productId);
  if (!product) return null;
  const targets = (await listAllDeliveryTargets()).filter((t) => t.productId === productId);
  const placed = targets.filter((t) => t.spec.place);
  const train = trainGroupOf(product, targets);
  const [lean, builds, verdicts, cards] = await Promise.all([
    placed.length ? versionDeliveriesOf(productId, versionsSince(now), DELIVERIES_AT_LEAST) : Promise.resolve([] as VersionDelivery[]),
    train ? releaseBuildLines(productId, versionsSince(now), BUILDS_AT_LEAST) : Promise.resolve([] as ReleaseBuildLine[]),
    placed.length ? openVerdictsOf(productId) : Promise.resolve([] as OpenVerdict[]),
    placed.length ? openQuestionsOf(productId).then(deliveryCards) : Promise.resolve([]),
  ]);
  const deliveries = lean.map(({ changed: _, ...d }) => d);
  // Each repo's bare copy readied once for the whole read, not once a delivery (AFK-6186).
  const bares = new Map<string, Promise<string>>();
  const bare = (repo: string) => {
    let b = bares.get(repo);
    if (!b) bares.set(repo, (b = bareOf(product, repo)));
    return b;
  };
  const byName = new Map(placed.map((t) => [t.name, t]));
  // A target that runs another repo's code carries the commit its pin names.
  const carried = await pinsOf(lean, byName, bare);
  // Install now's prepared delivery is its build's, whatever its pin reads.
  if (train) for (const b of builds) if (b.deliveryId) carried.set(b.deliveryId, { repo: train.repo, sha: b.sha });

  const world: VersionWorld = { now, targets: placed, deliveries, builds, train, carried, carries: new Map(), landedAt: new Map(), verdicts, cards };
  const all = buildVersions(world, { cut: false });
  const repos = [...new Set(all.flatMap((g) => g.versions.map((v) => v.repo)))].filter((r) => product.repos.some((x) => x.name === r));
  const oldest = all.flatMap((g) => g.versions.map((v) => v.at)).sort()[0] ?? now.toISOString();
  const since = new Date(Date.parse(oldest) - 30 * 24 * 3_600_000).toISOString();
  const mains = new Map<string, string[]>();
  await Promise.all(repos.map(async (r) => mains.set(r, await bare(r).then((git) => firstParents(git, r, since)).catch(() => []))));
  const landings = repos.length ? await landedRefsIn(productId, since, new Date(now.getTime() + 60_000).toISOString()) : [];
  for (const l of landings) if (l.landedSha && l.endedAt) world.landedAt.set(versionKey(l.repoName, l.landedSha), l.endedAt);
  return { product, world, landings, mains };
}

/** Where each commit of a main sits, newest first: a whole sha by lookup, a short one by its prefix. */
function positionsOf(main: string[]): (sha: string) => number {
  const at = new Map(main.map((c, i) => [c, i] as const));
  return (sha) => {
    const whole = at.get(sha);
    if (whole !== undefined) return whole;
    return sha.length < 40 ? main.findIndex((c) => c.startsWith(sha)) : -1;
  };
}

/** A landing a release carries (AFK-12339): its todo, the commit it put on main, and when. */
export interface Carrying {
  ref: string;
  sha: string;
  at: string | null;
}

/** One repo's main, indexed once: where each commit sits, and its landings by where they sit, newest first. */
interface RepoIndex {
  pos: (sha: string) => number;
  landed: (Carrying & { pos: number })[];
}

/** Each repo's main indexed once, as asked for, so the work grows with the landings and the versions, never their product (rule 2.20). */
function indexRepos(landings: LandedRef[], mains: Map<string, string[]>): (repo: string) => RepoIndex {
  const repos = new Map<string, RepoIndex>();
  return (name) => {
    let r = repos.get(name);
    if (!r) {
      const pos = positionsOf(mains.get(name) ?? []);
      const landed = landings
        .filter((l) => l.repoName === name && l.landedSha)
        .map((l) => ({ pos: pos(l.landedSha!), ref: l.ref, sha: l.landedSha!, at: l.endedAt }))
        .filter((l) => l.pos >= 0)
        .sort((x, y) => x.pos - y.pos);
      repos.set(name, (r = { pos, landed }));
    }
    return r;
  };
}

/** The landings of `landed` from position `from` up to `before`, exclusive, newest first, each todo once. */
function landedBetween(landed: RepoIndex["landed"], from: number, before: number): Carrying[] {
  const seen = new Set<string>();
  const out: Carrying[] = [];
  for (let k = firstAt(landed, from); k < landed.length && landed[k].pos < before; k++) {
    const l = landed[k];
    if (!seen.has(l.ref)) out.push({ ref: l.ref, sha: l.sha, at: l.at });
    seen.add(l.ref);
  }
  return out;
}

/** The first landing at or past position `from`, by halving. */
function firstAt(landed: RepoIndex["landed"], from: number): number {
  let lo = 0;
  let hi = landed.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (landed[mid].pos < from) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * The landings each version carries: those on its repo's main from the
 * version before it, exclusive, up to it, newest first (AFK-12339). Null
 * where either end isn't on main as walked, or nothing is before it.
 */
function carriedOf(groups: { versions: Pick<VersionRow, "key" | "repo" | "sha">[] }[], index: (repo: string) => RepoIndex): Map<string, Carrying[] | null> {
  const out = new Map<string, Carrying[] | null>();
  for (const g of groups) {
    const placed = g.versions.map((v) => ({ v, at: index(v.repo).pos(v.sha) }));
    placed.forEach(({ v, at }, i) => {
      const before = at < 0 ? Infinity : olderOnMain(placed.slice(i + 1), v.repo, at);
      out.set(v.key, before === Infinity ? null : landedBetween(index(v.repo).landed, at, before));
    });
  }
  return out;
}

/** The version before one at `at` on `repo`, as main orders them: the nearest older position among `older`, Infinity where none is. */
function olderOnMain(older: { v: Pick<VersionRow, "repo">; at: number }[], repo: string, at: number): number {
  const ats = older.filter((o) => o.v.repo === repo).map((o) => o.at);
  return Math.min(Infinity, ...ats.filter((x) => x > at));
}

/**
 * The todos each version carries: the refs of the landings on its repo's
 * main from the version before it, exclusive, up to it. Null where either
 * end isn't on main as walked, or nothing is before it. Each main is
 * indexed once and each landing placed once, so the work grows with the
 * landings and the versions, never their product (rule 2.20).
 */
export function carriedRefs(groups: { versions: Pick<VersionRow, "key" | "repo" | "sha">[] }[], landings: LandedRef[], mains: Map<string, string[]>): Map<string, string[] | null> {
  const out = new Map<string, string[] | null>();
  for (const [key, c] of carriedOf(groups, indexRepos(landings, mains))) out.set(key, c && c.map((x) => x.ref));
  return out;
}

/** A todo's ref, as a landing names the todo it lands. */
const TODO_REF = /^[A-Z][A-Z0-9]*-\d+$/;

/** The key the todos parameter names a group's next release by. */
export const nextKey = (group: string) => `next:${group}`;

/**
 * What a group's next release carries (AFK-12339): the landings on main of
 * the repo its newest version is a commit of, since that version, newest
 * first. Null where the group has no version, or its newest isn't on main
 * as walked.
 */
function nextOf(versions: Pick<VersionRow, "repo" | "sha">[], index: (repo: string) => RepoIndex): Carrying[] | null {
  const newest = versions[0];
  if (!newest) return null;
  const r = index(newest.repo);
  const at = r.pos(newest.sha);
  return at < 0 ? null : landedBetween(r.landed, 0, at);
}

/** A delivered delivery to one target, with the commit it carries and the todos that commit carries since the target's delivery before it. */
export interface TargetCarries {
  id: string;
  deliveredAt: string;
  repo: string;
  sha: string;
  /** The landings' refs on `repo`'s main after the commit the target's delivery before it carried, up to this one; empty where that one carried the same commit; null where either end isn't on main as walked, or no delivery before it was read. */
  refs: string[] | null;
}

/**
 * What each delivered delivery to `target` carries (AFK-10938), newest
 * first, as `carriedRefs` reads a version's todos, with the target's
 * deliveries alone for its versions, so each is read against the target's
 * delivery before it rather than the group's version before it. It reads
 * what Releases by version reads (`gather`), so its window is the same:
 * every delivery since `since`, the first day it takes, and at least the
 * newest `DELIVERIES_AT_LEAST`. Null for a product this board doesn't have.
 */
export async function targetCarries(productId: string, target: string, now = new Date()): Promise<{ since: string; deliveries: TargetCarries[] } | null> {
  const got = await gather(productId, now);
  if (!got) return null;
  return { since: versionsSince(now), deliveries: carriesOfTarget(got.world, target, got.landings, got.mains) };
}

/** `targetCarries` once the world is read: the target's delivered deliveries, newest first, each read against the one before it. */
export function carriesOfTarget(world: Pick<VersionWorld, "targets" | "deliveries" | "carried">, target: string, landings: LandedRef[], mains: Map<string, string[]>): TargetCarries[] {
  const t = world.targets.find((x) => x.name === target);
  if (!t) return [];
  const at = (d: Delivered) => d.finishedAt ?? d.confirmedAt ?? d.createdAt;
  const delivered = world.deliveries.filter((d) => d.target === target && d.state === "delivered").sort((a, b) => Date.parse(at(b)) - Date.parse(at(a)));
  const versions = delivered.map((d) => {
    const c = world.carried.get(d.id) ?? { repo: targetRepo(t), sha: d.version };
    return { key: d.id, repo: c.repo, sha: c.sha };
  });
  const refs = carriedRefs([{ versions }], landings, mains);
  return delivered.map((d, i) => {
    const v = versions[i];
    const before = versions[i + 1];
    // A delivery of the commit the one before it carried carries nothing new.
    const again = before && before.repo === v.repo && sameCommit(before.sha, v.sha);
    return { id: d.id, deliveredAt: new Date(at(d)).toISOString(), repo: v.repo, sha: v.sha, refs: again ? [] : (refs.get(v.key) ?? null) };
  });
}

/**
 * What the newest read of a product's list found beside the list
 * (AFK-6186, AFK-12339): the landings each version and each next release
 * carries, by key, which keys are of the train's group, each group's
 * versions, the release each delivery carried and each repo's main, so the
 * todos parameter and `?v=` answer from it with no git.
 */
interface Held {
  carried: Map<string, Carrying[] | null>;
  train: Set<string>;
  groups: { name: string; versions: { key: string; repo: string; sha: string }[] }[];
  deliveries: { id: string; version: string; key: string }[];
  mains: Map<string, string[]>;
}
const gc = globalThis as unknown as { __afkVersionsCarried?: Map<string, Held> };
const heldKept = (): Map<string, Held> => (gc.__afkVersionsCarried ??= new Map());

/** The todos of `carried` that are on the board, in its order. */
async function todosOf(carried: Carrying[]): Promise<ReleaseTodo[]> {
  return todosFrom(carried, await todosByRefs(carried.map((c) => c.ref)));
}

/** The todos of `carried` among `todos`, in its order, each with the commit that carried it there. */
function todosFrom(carried: Carrying[], todos: Map<string, { ref: string; title: string; kind?: string | null }>): ReleaseTodo[] {
  return carried.flatMap((c) => {
    const t = todos.get(c.ref);
    return t ? [{ ref: t.ref, title: t.title, kind: t.kind ?? null, sha: c.sha, landedAt: c.at }] : [];
  });
}

const firstLineOf = (s: string | null | undefined) => (s ?? "").split("\n").map((l) => l.trim()).find(Boolean)?.slice(0, 160) ?? null;

/** The train's newest build, as its next release names it: why from its output where it failed or was interrupted. */
async function newestBuild(builds: ReleaseBuildLine[]): Promise<NextBuild | null> {
  const b = [...builds].sort((x, y) => y.createdAt.localeCompare(x.createdAt))[0];
  if (!b) return null;
  const ended = b.state === "failed" || b.state === "interrupted";
  const why = ended ? (firstLineOf((await getReleaseBuild(b.id))?.output) ?? (b.state === "interrupted" ? "interrupted" : null)) : null;
  return { sha: b.sha, state: b.state, at: b.state === "building" ? b.createdAt : (b.endedAt ?? b.createdAt), why };
}

/** Releases by version at product scope, read afresh. Null for a product this board doesn't have. */
export async function readVersions(productId: string, now = new Date()): Promise<VersionsPayload | null> {
  const got = await gather(productId, now);
  if (!got) return null;
  const { product, world, landings, mains } = got;
  // A release counts todos: the lander's own landings (the docs' export as `afk-docs`, a release commit as `release`) are none.
  const index = indexRepos(landings.filter((l) => TODO_REF.test(l.ref)), mains);
  const carried = carriedOf(buildVersions(world, { cut: false }), index);
  for (const [key, c] of carried) world.carries.set(key, c ? c.length : null);
  const groups = buildVersions(world);
  for (const g of groups) carried.set(nextKey(g.name), nextOf(g.versions, index));
  const train = new Set(groups.filter((g) => g.train).flatMap((g) => [nextKey(g.name), ...g.versions.map((v) => v.key)]));
  heldKept().set(productId, { carried, train, groups: groups.map((g) => ({ name: g.name, versions: g.versions.map((v) => ({ key: v.key, repo: v.repo, sha: v.sha })) })), deliveries: carriedReleases(world, groups), mains });
  // Each group's newest moving version, and the first of the todos it carries.
  const listed = groups.map((g) => {
    const moving = g.versions.find((v) => v.tone === "moving");
    return moving ? { key: moving.key, carried: (carried.get(moving.key) ?? []).slice(0, RELEASE_TODOS_LISTED) } : null;
  });
  // One read for every group's listed todos, each group's list then made from its own landings.
  const todos = await todosByRefs(listed.flatMap((l) => l?.carried.map((c) => c.ref) ?? []));
  const build = world.train ? await newestBuild(world.builds) : null;
  const withNext = groups.map((g, i) => {
    const next = carried.get(nextKey(g.name));
    const l = listed[i];
    return {
      ...g,
      next: { key: nextKey(g.name), carries: next ? next.length : null, build: g.train ? build : null },
      todos: l && { key: l.key, todos: todosFrom(l.carried, todos) },
    };
  });
  return { view: "versions", productId, productName: product.name, groups: withNext, placed: world.targets.length > 0 };
}

/** The version each delivery carried, by its id and its own version, for `?v=` to resolve a delivery's version to. */
function carriedReleases(world: VersionWorld, groups: VersionGroup[]): Held["deliveries"] {
  const byName = new Map(world.targets.map((t) => [t.name, t]));
  const versions = groups.flatMap((g) => g.versions);
  return world.deliveries.flatMap((d) => {
    const t = byName.get(d.target);
    const c = world.carried.get(d.id) ?? (t && { repo: targetRepo(t), sha: d.version });
    const v = c && versions.find((x) => x.repo === c.repo && sameCommit(x.sha, c.sha));
    return v ? [{ id: d.id, version: d.version, key: v.key }] : [];
  });
}

/** What a look holds of each repo's main, read from the checkouts' files: a move reads the versions again. */
async function heads(product: Product): Promise<string> {
  const pairs = await Promise.all(product.repos.filter((r) => r.cloned).map(async (r) => [r.name, await checkoutHead(r.localPath)] as const));
  return JSON.stringify(pairs);
}

/**
 * A cheap read for each table the list's read names, each scoped to the
 * product and moving exactly when what the read takes from that table does
 * (AFK-6186): so a write elsewhere on the board, or to what no version
 * shows, leaves the reading standing, where before any write to any of
 * them read it all again.
 */
export function versionsStamps(productId: string): Record<string, () => Promise<string>> {
  const product = () => productStamp(productId);
  return {
    products: product,
    product_repos: product,
    product_roles: product,
    delivery_targets: () => targetsStamp(productId),
    deliveries: () => versionDeliveriesStamp(productId, versionsSince(new Date()), DELIVERIES_AT_LEAST),
    release_builds: () => releaseBuildLinesStamp(productId, versionsSince(new Date()), BUILDS_AT_LEAST),
    landings: () => landedStamp(productId),
    // The todos the list carries (AFK-12339) are watched by its `still`, which reads them by the refs its reading holds.
    todos: async () => "",
    // What a waiting version names (AFK-9690): the open verdicts and the stored Deliveries, as `gather` reads them.
    delivery_verdicts: async () => JSON.stringify(await openVerdictsOf(productId)),
    deferred_questions: async () => JSON.stringify(deliveryCards(await openQuestionsOf(productId))),
  };
}

/** The kept reading of a product's versions (AFK-8806 asks whether its first read failed). */
const versionsKey = (productId: string) => `versions:${productId}`;

/** A look's waits (rule 2.14): on a held reading `waitMs`, on none `coldWaitMs`. */
interface Waits {
  waitMs?: number;
  coldWaitMs?: number;
}

/**
 * Releases by version as every look reads it: kept, read again when what
 * its read took from the store moves (`versionsStamps`) or a repo's main
 * moves. A look that finds a reading waits for a fresh one `waitMs` at
 * most, `KEPT_WAIT_MS` unless it says, then answers what it had, marked
 * refreshing; one that finds none waits `coldWaitMs`, then answers null,
 * and the server nudges once it is in.
 */
export async function keptVersions(productId: string, opts: Waits = {}): Promise<VersionsPayload | null> {
  const product = (await listAllProducts()).find((p) => p.id === productId);
  if (!product) return null;
  const waitMs = opts.waitMs ?? KEPT_WAIT_MS;
  const k = await keep(
    {
      key: versionsKey(productId),
      ttlMs: KEPT_MAX_MS,
      watchRead: true,
      stillFor: versionsStamps(productId),
      beside: await heads(product),
      tags: [`releases:${productId}`],
      read: () => readVersions(productId),
      // The todos of each group's newest moving version it carries (AFK-12339): a write to another todo leaves it standing.
      still: (v) => carriedStamp(productId, (v?.groups ?? []).flatMap((g) => g.todos?.todos.map((t) => t.ref) ?? [])),
    },
    waitMs,
    opts.coldWaitMs ?? waitMs,
  );
  if (!k?.value) return null;
  return k.refreshing ? { ...k.value, refreshing: { readAt: k.at } } : k.value;
}

/**
 * Releases by version, as a page's look waits for it: `KEPT_WAIT_MS` on a
 * held reading, up to 3 s for a cold one, and then answered as still being
 * read (AFK-5438). Null only for a product afk doesn't have.
 */
export async function versionsNow(productId: string): Promise<VersionsPayload | ReleasesWaiting | null> {
  const product = (await listAllProducts()).find((p) => p.id === productId);
  if (!product) return null;
  const list = await keptVersions(productId, { coldWaitMs: VERSIONS_COLD_WAIT_MS });
  return list ? await withHold(product, list) : waitingOf(product, keptUnread(versionsKey(productId)));
}

/* ---------- what keeps staging from the newest build (AFK-12339) ---------- */

/** How long what holds staging is kept: it reads the soak's readings and checks, which move every minute, so it is read on its own, not with the list. */
export const NEXT_HOLD_MS = 60_000;
const holdKey = (productId: string) => `versions-hold:${productId}`;

/**
 * What keeps staging from taking the train's newest build, read afresh:
 * staging's own hold first (`stagingHold`: a delivery to it under way, or a
 * release it holds that the next step hasn't taken), mapped from its data
 * and never its words, then the ops manager's release hold. Null where
 * nothing does, or the product has no train.
 */
export async function readNextHold(productId: string): Promise<NextHold | null> {
  const product = (await listAllProducts()).find((p) => p.id === productId);
  if (!product) return null;
  const targets = (await listAllDeliveryTargets()).filter((t) => t.productId === productId);
  const train = trainGroupOf(product, targets);
  if (!train) return null;
  const staging = await stagingHoldOf(product, targets, train);
  if (staging) return await withPromotionItems(product, train, staging);
  const reading = await readReleaseHold(productId);
  if (reading && !reading.lifted) return { kind: "release-hold", why: reading.hold.why };
  return await itemHoldOf(product, train);
}

/**
 * The Delivery items that alone hold afk's own prepare (AFK-14846), as that
 * prepare reads them (`itemsHoldingPrepare`), each with when afk's
 * promotion first found its delivery holding a build: longest first. Only
 * a delivery afk stamped counts, so an item holding no build it would take
 * says nothing. Null where none does.
 */
async function itemHoldOf(product: Product, train: TrainGroup): Promise<NextHold | null> {
  const { itemsHoldingPrepare } = await import("./proposed-deliveries-prepare");
  const held = await itemsHoldingPrepare(product, train.target);
  if (!held) return null;
  const items = await stampedItems(product.id, "prepare", held, (h) => afkItemSubject(h.id));
  return items.length ? { kind: "item", items } : null;
}

/**
 * Staging's held release with the stored Delivery items that alone hold
 * afk's own promotion of it to the release target (AFK-15253), each from
 * afk's stamp on it at the version that promotion evaluated. Any other
 * hold, or one no stamped item holds, as it stands.
 */
async function withPromotionItems(product: Product, train: TrainGroup, hold: NextHold): Promise<NextHold> {
  if (hold.kind !== "holds" && hold.kind !== "soaking-again") return hold;
  const { afkPromoteItemSubject, itemsHoldingPromotion } = await import("./proposed-deliveries-prepare");
  const found = await itemsHoldingPromotion(product, train.target);
  if (!found) return hold;
  const items = await stampedItems(product.id, "promote", found.held, (h) => afkPromoteItemSubject(storedOf(h) ?? "", found.delivery.version));
  return items.length ? { ...hold, items } : hold;
}

/** The stored item's id on a hold, null for one live in its asker's conversation. */
const storedOf = (h: Hold): string | null => (h.item && "stored" in h.item ? h.item.stored : null);

/** Each item hold afk stamped under `subjectOf`, from its first stamp of that kind: longest holding first, one unstamped left out. */
async function stampedItems(productId: string, kind: "prepare" | "promote", held: Hold[], subjectOf: (h: Hold) => string): Promise<HoldingItem[]> {
  const first = await opsFirstWoken(productId, kind, held.map(subjectOf));
  const items = held.flatMap((h): HoldingItem[] => {
    const since = first.get(subjectOf(h));
    return since && h.item ? [{ delivery: h.id, target: h.target, version: h.version ?? "", since, item: storedOf(h) }] : [];
  });
  return items.sort((a, b) => Date.parse(a.since) - Date.parse(b.since));
}

/** The Delivery items a hold names (AFK-14846, AFK-15253): an item hold's, or those holding afk's promotion of staging's held release. */
const holdingItemsOf = (hold: NextHold | null | undefined): HoldingItem[] => (hold?.kind === "item" ? hold.items : hold && "items" in hold ? (hold.items ?? []) : []);

/** What staging's own hold keeps from it, where something does: a delivery under way, or the release it holds, by the commit its candidate carries. */
async function stagingHoldOf(product: Product, targets: DeliveryTarget[], train: TrainGroup): Promise<NextHold | null> {
  const step = stagingBefore(await listDeliveryChains(product.id), targets, train.target);
  if (!step) return null;
  const { roundsRefused } = await import("./delivery/candidate-rounds");
  const hold = await stagingHold(product, step, roundsRefused);
  if (hold.free) return null;
  const candidate = hold.candidate;
  if (!candidate) return { kind: "running" };
  const kept = heldKept().get(product.id)?.deliveries.find((d) => d.id === candidate.id);
  if (kept) return heldRelease(hold, { key: kept.key, sha: kept.key.slice(kept.key.indexOf("@") + 1) });
  const byName = new Map(targets.map((t) => [t.name, t]));
  const pinned = (await pinsOf([candidate as unknown as VersionDelivery], byName, (repo) => bareOf(product, repo))).get(candidate.id);
  const c = pinned ?? { repo: train.repo, sha: candidate.version };
  return heldRelease(hold, { key: versionKey(c.repo, c.sha), sha: c.sha });
}

/** The release staging holds, as the next release's hold names it: soaking again where afk soaks it again after a spell crossed its targets (AFK-12235). */
export function heldRelease(hold: Pick<StagingHold, "soak">, release: { key: string; sha: string }): NextHold {
  return hold.soak?.state === "again" ? { kind: "soaking-again", ...release, from: hold.soak.from } : { kind: "holds", ...release };
}

/**
 * What holds staging, kept: the one reading Releases' row and a Delivery
 * item's pane both take (AFK-14846). A stored item it names drops it once
 * answered, so the next look reads it afresh.
 */
async function keptNextHold(productId: string) {
  return await keep(
    {
      key: holdKey(productId),
      ttlMs: NEXT_HOLD_MS,
      tags: [`releases:${productId}`],
      read: () => readNextHold(productId),
      still: async (hold) => (await Promise.all(holdingItemsOf(hold).map((i) => itemStands(i.item)))).join(","),
    },
    KEPT_WAIT_MS,
  );
}

/** Whether a stored item stands, as the kept reading's `still` reads it: answered, withdrawn or gone drops the reading. */
async function itemStands(id: string | null): Promise<string> {
  if (!id) return "live";
  const q = await getDeferredQuestion(id);
  return q ? `${q.answeredAt ?? ""}/${q.withdrawnAt ?? ""}` : "gone";
}

/** Whether a stored item still waits on its answer, on a product. */
const standsOpen = (q: Pick<DeferredQuestion, "productId" | "answeredAt" | "withdrawnAt">) => !!q.productId && !q.answeredAt && !q.withdrawnAt;

/**
 * Since when afk's next release has waited on a Delivery item (AFK-14846),
 * as its pane in the Inbox says: from the kept reading Releases' row takes,
 * where the item is unanswered and counted there. Where it holds afk's
 * promotion of the release staging holds (AFK-15253), `promotion` names
 * that release and the rung of the release target it waits to reach. Null
 * otherwise, and an item on a target outside the release target's cluster
 * reads nothing past the products and targets the store caches.
 */
export async function releaseWaitOf(q: Pick<DeferredQuestion, "id" | "productId" | "card" | "answeredAt" | "withdrawnAt">): Promise<ReleaseWait | null> {
  const target = cardDeliveryTarget(q.card);
  const product = target && standsOpen(q) ? (await listAllProducts()).find((p) => p.id === q.productId) : undefined;
  const release = product && (await releaseClusterOf(product, target!));
  if (!product || !release) return null;
  const hold = (await keptNextHold(product.id))?.value;
  const since = holdingItemsOf(hold).find((i) => i.item === q.id)?.since;
  return since ? { since, ...(await promotionOf(product, release, hold!)) } : null;
}

/** The release staging holds whose promotion to `release` the hold's items keep back, and the rung `release` stands on (AFK-15253); nothing for an item hold on afk's prepare. */
async function promotionOf(product: Product, release: string, hold: NextHold): Promise<Pick<ReleaseWait, "promotion">> {
  if (hold.kind !== "holds" && hold.kind !== "soaking-again") return {};
  const rung = (await listAllDeliveryTargets()).find((t) => t.productId === product.id && t.name === release)?.spec.place?.rung ?? null;
  return { promotion: { repo: hold.key.slice(0, hold.key.indexOf("@")), sha: hold.sha, rung } };
}

/** The list with what holds staging on the train's next release, where a reading of it is kept: absent while the first is read. */
async function withHold(product: Product, list: VersionsPayload): Promise<VersionsPayload> {
  if (!list.groups.some((g) => g.train && g.next)) return list;
  const k = await keptNextHold(product.id);
  if (!k) return list;
  return { ...list, groups: list.groups.map((g) => (g.train && g.next ? { ...g, next: { ...g.next, hold: k.value } } : g)) };
}

/* ---------- a release's todos, and a commit resolved (AFK-12339) ---------- */

/**
 * One release's todos, or a next release's, named by its key: from the
 * landings the kept list holds, with one read of the store and no git.
 * Null where the product isn't there or the list holds no such key; while
 * the list is first read, that it is still being read.
 */
export async function releaseTodosNow(productId: string, key: string): Promise<ReleaseTodos | ReleasesWaiting | null> {
  const product = (await listAllProducts()).find((p) => p.id === productId);
  if (!product) return null;
  const list = await keptVersions(productId, { coldWaitMs: VERSIONS_COLD_WAIT_MS });
  if (!list) return waitingOf(product, keptUnread(versionsKey(productId)));
  const held = heldKept().get(productId);
  const carried = held?.carried.get(key);
  if (!held || carried === undefined) return null;
  return { view: "todos", key, train: held.train.has(key), todos: await todosOf(carried ?? []), ...(list.refreshing ? { refreshing: list.refreshing } : {}) };
}

/**
 * The release a commit resolves to (AFK-12339), from what the list holds: a
 * version's own commit; a delivery's version that carried one (an
 * afk-deploy commit carrying an afk build); a commit on its repo's main
 * between two versions, the newer of which carried it, with the landing
 * whose commit it is marked; or one newer than the group's newest version,
 * its next release. Null where it is none of these.
 */
export function resolveCommit(held: Pick<Held, "groups" | "deliveries" | "mains" | "carried">, commit: string): Omit<OpenedRelease, "todos"> | null {
  const own = held.groups.flatMap((g) => g.versions.filter((v) => sameCommit(v.sha, commit)).map((v) => v.key));
  const delivered = held.deliveries.filter((d) => sameCommit(d.version, commit)).map((d) => d.key);
  const key = own[0] ?? delivered[0];
  const group = key && held.groups.find((g) => g.versions.some((v) => v.key === key));
  if (group) return { group: group.name, key, marked: null };
  for (const g of held.groups) {
    const carrier = carrierOnMain(g, held.mains, commit);
    if (carrier) return { group: g.name, key: carrier, marked: markedIn(held.carried.get(carrier), commit) };
  }
  return null;
}

/** The landing among `carried` whose commit is `commit`, as its todo and the commit. */
function markedIn(carried: Carrying[] | null | undefined, commit: string): OpenedRelease["marked"] {
  const landing = carried?.find((c) => sameCommit(c.sha, commit));
  return landing ? { ref: landing.ref, sha: landing.sha } : null;
}

/**
 * The key of the version of `g` that carried `commit` on main of the repo
 * its newest version is a commit of: the oldest at or newer than it, or its
 * next release where none is. Null where the commit isn't on that main, or
 * is no newer than its oldest version there.
 */
function carrierOnMain(g: Held["groups"][number], mains: Map<string, string[]>, commit: string): string | null {
  const repo = g.versions[0]?.repo;
  const pos = positionsOf((repo && mains.get(repo)) || []);
  const at = pos(commit);
  const placed = g.versions.filter((v) => v.repo === repo).map((v) => ({ key: v.key, at: pos(v.sha) })).filter((v) => v.at >= 0);
  if (at < 0 || at >= Math.max(-1, ...placed.map((v) => v.at))) return null;
  const carrier = placed.filter((v) => v.at <= at).sort((a, b) => b.at - a.at)[0];
  return carrier?.key ?? nextKey(g.name);
}

/**
 * Releases by version, opened at a commit (`?v=`, AFK-12339): the list, with
 * the release the commit resolves to and every todo it carries, and the
 * page cut to hold it under the chip asked for. Null where the product
 * isn't there or the commit resolves to nothing.
 */
export async function versionsOpenedNow(productId: string, commit: string): Promise<VersionsPayload | ReleasesWaiting | null> {
  if (!/^[0-9a-f]{7,40}$/.test(commit)) return null;
  const list = await versionsNow(productId);
  if (!list || isWaitingList(list)) return list;
  const held = heldKept().get(productId);
  const at = held && resolveCommit(held, commit);
  if (!held || !at) return null;
  return { ...list, opened: { ...at, todos: await todosOf(held.carried.get(at.key) ?? []) } };
}

const isWaitingList = (x: VersionsPayload | ReleasesWaiting): x is ReleasesWaiting => !("view" in x);

/** How many versions a look answered at `?v=` is cut to: as many pages as hold the release it opened under the chip, and at least `shown`. */
export function openedShown(payload: Pick<VersionsPayload, "groups" | "opened">, show: VersionsShow, shown: number): number {
  const o = payload.opened;
  const g = o && payload.groups.find((x) => x.name === o.group);
  const at = g ? g.versions.filter((v) => showsUnder(show, v)).findIndex((v) => v.key === o!.key) : -1;
  return at < 0 ? shown : Math.max(shown, Math.ceil((at + 1) / VERSIONS_PAGE) * VERSIONS_PAGE);
}

/** As one person may see it: the release train's group goes only to an Admin at All clients (AFK-1723). */
export function versionsSeenBy<T extends { groups: VersionGroup[]; opened?: OpenedRelease }>(payload: T, sight: Sight): T {
  if (adminAll(sight)) return payload;
  const groups = payload.groups.filter((g) => !g.train);
  const opened = payload.opened && groups.some((g) => g.name === payload.opened!.group) ? payload.opened : undefined;
  return { ...payload, groups, ...(payload.opened ? { opened } : {}) };
}
