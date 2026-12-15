import path from "node:path";
import { deliveryMovesOf, evaluatedDeliveries, getDelivery, getDeliveryTarget, lastDelivered, listDeliveries, listDeliveryTargets, runningDeliveries } from "./store/bound/deliveries";
import { listDeliveryChains } from "./store/bound/chains";
import { listDeliveryProposals, proposeDelivery } from "./store/bound/ops";
import { preparedReleaseBuilds, trainBuilds } from "./store/bound/release-builds";
import { heldAsksFor, standingCardsFor } from "./store/bound/deferred-questions";
import { getSession } from "./store/bound/sessions";
import { roleJobsOf } from "./asker";
import { cardsDelivery } from "./stored-card";
import { getTodo, listOpenTodosForProduct } from "./store/bound/products";
import { landedOfRef } from "./store/bound/landings";
import { rangeReviewsTo } from "./store/bound/range-cover";
import type { Delivery, DeliveryMove, DeliveryState, EvidenceItem } from "./domain/declared-tools";
import type { ReleaseBuild } from "./domain/delivery-chains";
import type { RangeReview } from "./domain/chrome-status";
import type { Product, ProductRepo } from "./domain/products";
import type { DeliveryChain } from "./domain/delivery-chains";
import type { DeliveryTarget, PreparedOnHub, PreparedStaging, StagingAt, TargetSource } from "./domain/releases";
import type { DeliveryWaitSpec, ListedTodo } from "./domain/todos";
import { run, tool } from "./delivery/exec";
import { pinAt, targetSource } from "./delivery/source";
import { contractingSteps } from "./delivery/store-steps";
import { afkPreparesHub, afterStaging, CELL_SCRIPT, climbing, CLUSTER_BASE_SCRIPT, stagingBefore, stagingHold, stagingStepFor, type RefusedOnStaging, type StagingHold } from "./delivery/candidates";
import { descendsIn, onStaging, takenBy, type StagingStep } from "./delivery/staging";
import { lastPrepared } from "./delivery/prepared";
import { bareOf, isAncestor } from "./delivery/verdicts";
import { placeCarries } from "./place-carries";
import { releasePrep, releaseTarget, type ReleaseTarget } from "./release-target";
import { repoDirName } from "./repo-path";
import { targetRepo } from "./delivery/target-repo";
import { readJobSources, type JobSources } from "./delivery/job-source";
import { deliveryWaitOf, holds, namesDelivery, type HoldsOptions, type StillOn, type WaitingTodo } from "./target-holds";
import type { Hold } from "./target-holds-types";
import type { DeliveryProposal } from "./store/ops";
import { log as serverLog } from "./log";
import { AFK_PROMOTION, deliveryGate, heldAgainst, heldByMateCard, type DeliveryAsker } from "./delivery/gate";
import { AFK_PROMOTION_JOB, afkLines, afkPrepareSubject, heldPromotions, PROMOTE_CLOCK } from "./afk-jobs";
import { nudgeClock } from "./clock";
import { opsPolicyAcross, platformOpsWorld, readOpsPolicy, type OpsWorld } from "./ops-wakes";
import type { OpsPolicyReading } from "./ops-wakes-types";
import { holdsBuild, incidentAmong, incidentLandedIn, incidentsLandedIn, incidentSubject, incidentWaits, pastTheHold, readReleaseHold, type IncidentPast, type PastHold, type ReleaseHoldReading } from "./release-hold";

/**
 * Deliveries work waits on are proposed (AFK-1925, P5 of AFK-1911's plan
 * *Blockers that show and lift*). A delivery happens only when someone makes
 * it, so a delivery wait with nobody making it waited silently, and carrier
 * todos existed only to make it. Now:
 *
 * - a landing that changes what a target delivers leaves a proposal for that
 *   target (`proposeAfterLanding`), and the ops wake sweep wakes the ops
 *   manager to evaluate it only while nothing holds its target
 *   (`target-holds.ts`, AFK-2554), nor a `deliver:` line that leaves the ops
 *   manager out while nobody waits on it (`policyHold`, AFK-4854); on a
 *   hub, the release train's target only for a landing that leaves its pin,
 *   and only while a todo waits on it (AFK-4445);
 * - the ops manager's evaluation supersedes earlier evaluated ones to the
 *   target (`deliver.ts`), and the sweep wakes it again to confirm only once
 *   that evaluation's evidence is met (`confirmDue`);
 * - on a hub, a built release that an open todo's delivery wait needs wakes
 *   it to prepare that release (`prepareDue`), and Install now stays the
 *   user's press.
 *
 * The ops manager evaluates and confirms as itself, so the delivery gate,
 * the record and the user's card are unchanged. Nothing here delivers.
 */

/** The script a hub's own chart is installed by: its target is the release train's, whose pin alone carries no image (AFK-1912). */
const HUB_SCRIPT = "deploy/hub/install.sh";

/** The kinds a landing proposes: what an installation repo declares, and a Vercel app's tree (AFK-8364). A kubernetes target's pointer moves by its environment's own build, and publish and app-store targets by their roles' wakes. */
const PROPOSED_KINDS = new Set<DeliveryTarget["spec"]["kind"]>(["terraform", "terraform-job", "helm", "vercel"]);

const hubEnvIn = (dir: string) => `${dir ? `${dir}/` : ""}hub.env`;

/** A directory as a prefix: "" for the repo's root. */
const dirOf = (p: string) => p.replace(/\/+$/, "").replace(/^\.$/, "");

/** A file is one of `paths`, or directly in one of them, never in a directory below it (AFK-2554). */
function directlyIn(file: string, paths: string[]): boolean {
  return paths.some((p) => {
    const dir = dirOf(p);
    if (file === dir) return true;
    const rest = dir === "" ? file : file.startsWith(`${dir}/`) ? file.slice(dir.length + 1) : null;
    return rest !== null && !rest.includes("/");
  });
}

/** A file is in one of `dirs` at any depth: a local module's whole directory. */
function within(file: string, dirs: string[]): boolean {
  return dirs.some((d) => {
    const dir = dirOf(d);
    return dir === "" || file === dir || file.startsWith(`${dir}/`);
  });
}

/**
 * What of its own repo a target delivers (AFK-2554): a Terraform root's own
 * files, never its subdirectories (a `job/setup.sh` is a person's script, and
 * a nested root its own target), or a helm script's inputs: the files
 * directly in each argument, which is an installation directory (a bare
 * cell name read as `cells/<name>`, as the cell script reads it) and, where
 * the script is its repo's own, the script. Of the cluster-base bundle's
 * directory only its hub.env (AFK-4120), and the issuers file hub.env names
 * is read at the commit (`clusterIssuers`). A root's local modules are read
 * from its files at the commit (`localModules`).
 */
export function ownPaths(target: Pick<DeliveryTarget, "spec">): string[] {
  const spec = target.spec;
  if (spec.kind === "terraform") return [spec.directory ?? ""];
  if (spec.kind === "terraform-job") return [spec.directory];
  if (spec.kind === "helm") {
    const [script, ...args] = spec.script.trim().split(/\s+/);
    const out = args.filter((a) => /^[A-Za-z0-9._/-]+$/.test(a) && !a.startsWith("-"));
    if (script === CELL_SCRIPT) out.push(...out.filter((a) => !a.includes("/")).map((a) => `cells/${a}`));
    if (script === CLUSTER_BASE_SCRIPT) out.splice(0, out.length, ...out.map((a) => hubEnvIn(dirOf(a))));
    if (!spec.source) out.push(script);
    return out;
  }
  return [];
}

/**
 * The local module sources in `.tf` files at `sha` (`source = "./…"` or
 * `"../…"`), as directories of the repo, each normalised from the file's own
 * directory, `..` escapes included; null where git can't read them. `files`
 * are pathspecs of the files to read.
 */
async function moduleSources(git: string, sha: string, files: string[]): Promise<string[] | null> {
  const r = await run(tool("git"), ["grep", "-E", "source[[:space:]]*=[[:space:]]*\"\\.\\.?/", sha, "--", ...files], { cwd: git });
  // git grep exits 1 where nothing matched.
  if (!r.ok) return r.code === 1 ? [] : null;
  const dirs = new Set<string>();
  for (const line of r.stdout.split("\n")) {
    const file = line.slice(sha.length + 1).split(":")[0];
    for (const m of line.matchAll(/source\s*=\s*"(\.\.?\/[^"]*)"/g)) dirs.add(dirOf(path.posix.normalize(path.posix.join(path.posix.dirname(file), m[1]))));
  }
  return [...dirs];
}

/** A Terraform root's own .tf files, as a pathspec. */
const rootFiles = (root: string) => `:(glob)${root ? `${root}/` : ""}*.tf`;

/**
 * The local modules a Terraform root sources at `sha`, as directories of the
 * repo: a module's files are what the root delivers too. One level: a
 * module's own local modules aren't followed.
 */
async function localModules(git: string, sha: string, target: Pick<DeliveryTarget, "spec">, reads: LandingReads): Promise<string[]> {
  const spec = target.spec;
  if (spec.kind !== "terraform" && spec.kind !== "terraform-job") return [];
  return ((await reads.sources(git, sha, [rootFiles(dirOf(spec.directory ?? ""))])) ?? []).filter((d) => !d.startsWith(".."));
}

/**
 * What of its source a terraform-job root runs at a pin (AFK-6527): the
 * modules its own files source at `sha` from the directory the job packs the
 * source into (`repoDirName`, as terraform-job.ts packs it), followed through
 * those modules' own local sources at `pin`, each module's whole directory
 * (a module reads files beside it), inside the declared `source.paths`. A
 * root that sources none runs none of it; a read git fails is the whole
 * declared path, as the job packs it.
 */
async function sourcedModules(git: string, sha: string, sourceGit: string, pin: string, target: DeliveryTarget, source: TargetSource, reads: LandingReads): Promise<string[]> {
  const declared = pinnedPaths(target, listedScript(target) ? await reads.list(sourceGit, pin) : null);
  if (target.spec.kind !== "terraform-job") return declared;
  const packed = `${repoDirName(source.repo)}/`;
  const fromRoot = await reads.sources(git, sha, [rootFiles(dirOf(target.spec.directory))]);
  if (!fromRoot) return declared;
  const found = new Set<string>();
  let next = fromRoot.filter((d) => d.startsWith(packed)).map((d) => d.slice(packed.length));
  while (next.length) {
    const fresh = next.filter((d) => !within(d, [...found]) && within(d, declared));
    if (!fresh.length) break;
    for (const d of fresh) found.add(d);
    const below = await reads.sources(sourceGit, pin, fresh.map((d) => `:(glob)${d}/**/*.tf`));
    if (!below) return declared;
    next = below.filter((d) => !d.startsWith(".."));
  }
  return [...found];
}

/** The cluster-base bundle's installation directories: its script's arguments. */
function clusterBaseDirs(target: Pick<DeliveryTarget, "spec">): string[] {
  const spec = target.spec;
  if (spec.kind !== "helm") return [];
  const [script, ...args] = spec.script.trim().split(/\s+/);
  return script === CLUSTER_BASE_SCRIPT ? args.filter((a) => /^[A-Za-z0-9._/-]+$/.test(a) && !a.startsWith("-")).map(dirOf) : [];
}

/**
 * The issuers file each cluster-base installation's hub.env names at `sha`
 * as AFK_CLUSTER_ISSUERS (AFK-4120), as a file of the repo: install.sh
 * applies `$INST/$ISSUERS`. A hub.env that can't be read names none.
 */
async function clusterIssuers(git: string, sha: string, dirs: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const dir of dirs) {
    const r = await run(tool("git"), ["show", `${sha}:${hubEnvIn(dir)}`], { cwd: git });
    if (!r.ok) continue;
    const value = /^\s*(?:export\s+)?AFK_CLUSTER_ISSUERS=(["']?)([^"'\s#]+)\1/m.exec(r.stdout)?.[2];
    if (!value) continue;
    const file = path.posix.normalize(path.posix.join(dir || ".", value));
    if (!file.startsWith("..")) out.push(file);
  }
  return out;
}

/** The install script whose entry in job-sources.json `pinnedPaths` reads: a helm target's with a source and no declared `paths`, else null. */
export function listedScript(target: Pick<DeliveryTarget, "spec">): string | null {
  const source = targetSource(target);
  if (!source || source.paths?.length || target.spec.kind !== "helm") return null;
  return target.spec.script.trim().split(/\s+/)[0];
}

/**
 * What of the code it runs at its pin a target delivers: its source's
 * `paths`, or, for a helm script, what `listed`, job-sources.json at the
 * newer pin, names for it (AFK-11046), every file it sources, runs or
 * applies from outside its own directory among them. A pin with no list,
 * or none for the script, reads the script's own directory.
 */
export function pinnedPaths(target: Pick<DeliveryTarget, "spec">, listed: JobSources | null = null): string[] {
  const source = targetSource(target);
  if (!source) return [];
  if (source.paths?.length) return source.paths;
  const script = listedScript(target);
  if (script) return listed?.[script] ?? [path.posix.dirname(script)];
  return [""];
}

async function changedBetween(git: string, from: string, to: string, paths: string[]): Promise<string[]> {
  const r = await run(tool("git"), ["diff", "--name-only", from, to, "--", ...paths.filter((p) => p && p !== ".")], { cwd: git });
  if (!r.ok) throw new Error(`reading what changed between ${from.slice(0, 7)} and ${to.slice(0, 7)} failed: ${r.out.slice(-300)}`);
  return r.stdout.split("\n").filter(Boolean);
}

/**
 * The git reads one landing makes, kept for that landing's call alone
 * (AFK-4701): every target of a repo asks what the same range changed, and
 * each target with a source reads the same pins, so each is read once. A
 * read that fails fails each target that asks it, as it would alone.
 */
export interface LandingReads {
  changed(git: string, from: string, to: string, paths: string[]): Promise<string[]>;
  pin(git: string, source: TargetSource, commit: string): Promise<string | null>;
  /** The local module sources in `files` at `sha` (`moduleSources`): a root's own read twice for each of its targets, and a module's read for each root that sources it (AFK-7540). */
  sources(git: string, sha: string, files: string[]): Promise<string[] | null>;
  /** job-sources.json at a pin (`readJobSources`): read once for every helm target the pin move reaches (AFK-11046). */
  list(git: string, sha: string): Promise<JobSources | null>;
}

export function landingReads(): LandingReads {
  const kept = new Map<string, Promise<string[] | string | JobSources | null>>();
  const once = <T extends string[] | string | JobSources | null>(key: string, read: () => Promise<T>): Promise<T> => {
    if (!kept.has(key)) kept.set(key, read());
    return kept.get(key) as Promise<T>;
  };
  return {
    changed: (git, from, to, paths) => once(JSON.stringify(["changed", git, from, to, paths]), () => changedBetween(git, from, to, paths)),
    pin: (git, source, commit) => once(JSON.stringify(["pin", git, source.pin, commit]), () => pinAt(git, source, commit)),
    sources: (git, sha, files) => once(JSON.stringify(["sources", git, sha, files]), () => moduleSources(git, sha, files)),
    list: (git, sha) => once(JSON.stringify(["list", git, sha]), () => readJobSources(git, sha)),
  };
}

/** A move of a repo's main, or of a pin, from one commit to another. */
export interface LandingRange {
  from: string;
  to: string;
}

/** One target's reading of one landing: the files the landing changed in the target's repo, read once. */
interface TargetLanding {
  product: Product;
  target: DeliveryTarget;
  range: LandingRange;
  reads: LandingReads;
  git: string;
  changed: string[];
}

/**
 * How a landing over `range` changes what `target` delivers: `own` where it
 * changes the target's own paths (`changesOwn`), `pin` where it moves the pin
 * and the code the target runs at it changed between the two pins
 * (`changesAtPin`), or null.
 */
export async function howLandingChanges(product: Product, target: DeliveryTarget, range: LandingRange, reads: LandingReads = landingReads()): Promise<"own" | "pin" | null> {
  const git = await bareOf(product, targetRepo(target));
  const landing: TargetLanding = { product, target, range, reads, git, changed: await reads.changed(git, range.from, range.to, []) };
  if (await changesOwn(landing)) return "own";
  return await changesAtPin(landing);
}

/** Whether a landing changes the target's own paths, its Vercel app's tree, its bundle's issuers file or a local module its root sources. */
async function changesOwn(l: TargetLanding): Promise<boolean> {
  if (l.changed.some((f) => directlyIn(f, ownPaths(l.target)))) return true;
  if (vercelTreeChanged(l.target, l.changed)) return true;
  if (await issuersChanged(l)) return true;
  const modules = l.changed.length ? await localModules(l.git, l.range.to, l.target, l.reads) : [];
  return modules.length > 0 && l.changed.some((f) => within(f, modules));
}

/** A Vercel target builds its app's whole tree, at any depth, .vercelignore's files included (AFK-8364). */
function vercelTreeChanged(target: DeliveryTarget, changed: string[]): boolean {
  const spec = target.spec;
  return spec.kind === "vercel" && changed.some((f) => within(f, [spec.directory ?? ""]));
}

/** Whether a landing changes the issuers file a changed cluster-base installation's hub.env names. */
async function issuersChanged(l: TargetLanding): Promise<boolean> {
  const bundle = clusterBaseDirs(l.target).filter((d) => l.changed.some((f) => within(f, [d])));
  if (!bundle.length) return false;
  const issuers = await clusterIssuers(l.git, l.range.to, bundle);
  return l.changed.some((f) => issuers.includes(f));
}

/** `pin` where a landing moves the target's pin, and the code it runs at the pin changed between the two, or the pin had no commit before. */
async function changesAtPin(l: TargetLanding): Promise<"pin" | null> {
  const source = targetSource(l.target);
  if (!source || !l.changed.includes(source.pin)) return null;
  const [before, after] = await Promise.all([l.reads.pin(l.git, source, l.range.from), l.reads.pin(l.git, source, l.range.to)]);
  if (!after || before === after) return null;
  return before ? await pinCodeChanged(l, source, { from: before, to: after }) : "pin";
}

/** Whether what the target runs of its source changed between two pins (`sourcedModules`). */
async function pinCodeChanged(l: TargetLanding, source: TargetSource, pins: LandingRange): Promise<"pin" | null> {
  const sourceGit = await bareOf(l.product, source.repo);
  const paths = await sourcedModules(l.git, l.range.to, sourceGit, pins.to, l.target, source, l.reads);
  if (!paths.length) return null;
  return (await l.reads.changed(sourceGit, pins.from, pins.to, paths)).length > 0 ? "pin" : null;
}

/** Whether a landing proposes this target at all: the kinds an installation declares. */
export function proposable(target: DeliveryTarget): boolean {
  return PROPOSED_KINDS.has(target.spec.kind);
}

/**
 * Whether this is the target the hub's release train promotes through
 * (AFK-638), or a staging step before it in its chain (AFK-5516), whose
 * directory the train writes in the same commit (AFK-5514): on either, a
 * release is the train's to order, never a landing's to propose.
 */
function isTrainTarget(product: Pick<Product, "slug">, target: Pick<DeliveryTarget, "name">, chains: readonly Pick<DeliveryChain, "spec">[] = [], targets: readonly Pick<DeliveryTarget, "name" | "spec">[] = []): boolean {
  const train = releaseTarget();
  if (!train || train.product !== product.slug) return false;
  if (train.target === target.name) return true;
  return chains.some((c) => {
    const at = c.spec.steps.findIndex((s) => s.target === train.target);
    return c.spec.steps.slice(0, Math.max(at, 0)).some((s) => s.target === target.name && targets.some((t) => t.name === target.name && onStaging(t)));
  });
}

/**
 * Whether a landing from `from` to `to` moves the target's pin. On the
 * release train's target that is a release, which its prepare evaluates and
 * Install now delivers, so the landing proposes nothing (AFK-1925); a
 * landing that changes only its own files, such as the hub's values, is
 * proposed like any other target's (AFK-4445).
 */
async function movesPin(product: Product, target: DeliveryTarget, range: LandingRange, reads: LandingReads): Promise<boolean> {
  const source = targetSource(target);
  if (!source) return false;
  return (await reads.changed(await bareOf(product, targetRepo(target)), range.from, range.to, [])).includes(source.pin);
}

/**
 * A hub's chart whose wait reads only its repo's pin, not the images it runs:
 * never proposed on a pin alone. One declaring its `images` (AFK-1912) is
 * read by every image commit, so a pin move proposes it like any other.
 */
function pinOnlyHubChart(target: DeliveryTarget): boolean {
  return target.spec.kind === "helm" && target.spec.script.trim().split(/\s+/)[0] === HUB_SCRIPT && !(target.spec as { images?: unknown }).images;
}

/**
 * The staging step a landing on `repo` proposes for a change to `target`, a
 * step after it (AFK-7071): the nearest staging target before it in its
 * chain, where that delivers from the same repo and a landing proposes it;
 * null otherwise, and the change rides the next candidate staging takes.
 */
function stagingInPlace(chains: readonly DeliveryChain[], targets: readonly DeliveryTarget[], target: string, repo: string): string | null {
  const staging = stagingBefore(chains, targets, target)?.staging;
  return staging && targetRepo(staging) === repo && proposable(staging) ? staging.name : null;
}

/** One landing as `proposeAfterLanding` reads it for each target: the product's targets and chains, read once. */
interface LandingProposals {
  product: Product;
  repo: Pick<ProductRepo, "name">;
  range: LandingRange;
  reads: LandingReads;
  targets: DeliveryTarget[];
  chains: DeliveryChain[];
  log: (m: string) => void;
}

/**
 * After a landing on `repo` moved its main over `range`: a proposal for each
 * target whose files it changed, or, for a step after a chain's staging
 * step, for that staging step (`stagingInPlace`). Never throws: a landing is
 * never failed by what it proposes, and a target it can't read is logged and
 * left.
 */
export async function proposeAfterLanding(product: Product, repo: Pick<ProductRepo, "name">, range: LandingRange, log: (m: string) => void = (m) => serverLog.warn("proposals", m)): Promise<string[]> {
  if (range.from === range.to) return [];
  const read = await targetsAndChains(product, log);
  if (!read) return [];
  const landing: LandingProposals = { product, repo, range, log, reads: landingReads(), ...read };
  const proposed: string[] = [];
  for (const target of read.targets) {
    const name = await proposeFor(landing, target, proposed);
    if (name) proposed.push(name);
  }
  if (proposed.length) {
    log(`${product.slug}'s landing of ${range.to.slice(0, 7)} proposes ${proposed.join(", ")}`);
    // afk delivers a line that names it at once rather than at its next tick (AFK-9440).
    nudgeClock(PROMOTE_CLOCK);
  }
  return proposed;
}

/** The product's targets and chains, or null, logged, where they can't be read. */
async function targetsAndChains(product: Product, log: (m: string) => void): Promise<{ targets: DeliveryTarget[]; chains: DeliveryChain[] } | null> {
  try {
    const [targets, chains] = await Promise.all([listDeliveryTargets(product.id), listDeliveryChains(product.id)]);
    return { targets, chains };
  } catch (e) {
    log(`reading ${product.slug}'s targets failed: ${(e as Error).message}`);
    return null;
  }
}

/** The target a landing proposes for `target` (`proposedName`), once it is proposed and not already in `proposed`; null otherwise, a read that throws logged. */
async function proposeFor(l: LandingProposals, target: DeliveryTarget, proposed: readonly string[]): Promise<string | null> {
  try {
    const name = await proposedName(l, target);
    if (!name || proposed.includes(name)) return null;
    return (await proposeDelivery(l.product.id, name, l.range.to)) ? name : null;
  } catch (e) {
    l.log(`reading what ${l.product.slug}/${target.name} delivers failed: ${(e as Error).message}`);
    return null;
  }
}

/** The target a landing's change to `target` proposes: the target, the staging step before it, or null where the landing proposes nothing for it. */
async function proposedName(l: LandingProposals, target: DeliveryTarget): Promise<string | null> {
  if (targetRepo(target) !== l.repo.name || !proposable(target)) return null;
  const how = await howLandingChanges(l.product, target, l.range, l.reads);
  if (!how) return null;
  if (how === "pin" && pinOnlyHubChart(target)) return null;
  if (await trainTakes(l, target, how)) return null;
  // A step after a staging step takes only what staging ran, so its change proposes that staging step at this commit, which the Promote wake then climbs (AFK-5516, AFK-7071).
  return afterStaging(l.chains, l.targets, target.name) ? stagingInPlace(l.chains, l.targets, target.name, l.repo.name) : target.name;
}

/** Whether a landing's change to the release train's target, or a staging step before it, is a release, the train's to order: a pin move. */
async function trainTakes(l: LandingProposals, target: DeliveryTarget, how: "own" | "pin"): Promise<boolean> {
  if (!isTrainTarget(l.product, target, l.chains, l.targets)) return false;
  return how === "pin" || (await movesPin(l.product, target, l.range, l.reads));
}

/* ---------- who waits ---------- */

/** Where a hub release build carries a commit: afk's own history, at the build's sha. */
const AFK_BUILD = { by: "commit", repo: "afk" } as const;

/** A todo waiting on a delivery: its own wait, or its parked Do's. */
export interface Waiter {
  todoId: string;
  ref: string;
  title: string;
  how: "parked" | "waits";
  wait: DeliveryWaitSpec;
}

/** Each open todo's delivery wait on `target`, unmet, as the waiter it is. */
export function deliveryWaiters(todos: WaitingTodo[], target: string): Waiter[] {
  const out: Waiter[] = [];
  for (const t of todos) {
    const of = deliveryWaitOf(t);
    if (!of || of.wait.target !== target) continue;
    const { how, wait } = of;
    out.push({ todoId: t.id, ref: t.ref, title: t.title, how, wait: { target: wait.target, repo: wait.repo, commit: wait.commit, ...(wait.by ? { by: wait.by } : {}) } });
  }
  return out;
}

/**
 * The open todos whose delivery wait `target` running `version` would meet.
 * `prepare: false` asks the bare copies as they stand, for a look
 * (`placeCarries`).
 */
export async function waitersMetBy(product: Product, target: DeliveryTarget, version: string, todos?: WaitingTodo[], opts: { prepare?: boolean } = {}): Promise<Waiter[]> {
  const out: Waiter[] = [];
  for (const w of deliveryWaiters(todos ?? (await listOpenTodosForProduct(product.id)), target.name)) {
    if (await placeCarries(product, { by: "target", target }, w.wait.repo, w.wait.commit, version, opts).catch(() => false)) out.push(w);
  }
  return out;
}

/**
 * The open todos a hub release built at afk's `sha` would meet: a wait on
 * the release target for a commit of afk at or before it, and one on a
 * target pinned at the release target's own pin (`pinnedWaiters`, AFK-6069),
 * which needs the release installed before a delivery of its own can carry
 * it. The release has no commit of the installation yet, so afk's own
 * history is read (AFK-1726), as `placeCarries` reads a commit of afk, so
 * each answer is kept by its two full commits (AFK-3924). `prepare: false`
 * asks the bare copy as it stands.
 */
export async function releaseWaiters(product: Product, targetName: string, sha: string, todos?: WaitingTodo[], opts: { prepare?: boolean } = {}): Promise<Waiter[]> {
  const out: Waiter[] = [];
  const afk = product.repos.find((r) => r.name === "afk");
  if (!afk) return out;
  todos ??= await listOpenTodosForProduct(product.id);
  for (const w of [...deliveryWaiters(todos, targetName), ...(await pinnedWaiters(product, targetName, todos, opts))]) {
    if (w.wait.repo === afk.name && (await placeCarries(product, AFK_BUILD, afk.name, w.wait.commit, sha, opts).catch(() => false))) out.push(w);
  }
  return out;
}

/**
 * The open todos waiting on a commit of afk at another target pinned at the
 * release target's own pin file, in its own repo (a cell fence, the
 * cluster-base bundle, a Terraform root, a staging step: AFK-6069), less
 * those the release the release target last delivered already carries. Only
 * a prepare moves that pin, so such a wait needs a release as a wait on the
 * release target does, and then a delivery of its own target. Lifted as a
 * wait on the release target is: by that delivery here, and by a standing
 * prepared release in `remainingWaiters`, never by the pin as it stands on
 * main, which a Decline or a landing moves with nothing installed.
 */
async function pinnedWaiters(product: Product, targetName: string, todos: WaitingTodo[], opts: { prepare?: boolean }): Promise<Waiter[]> {
  // Most reads have none, and read no target.
  const others = todos.filter((t) => {
    const w = deliveryWaitOf(t)?.wait;
    return w && w.target !== targetName && w.repo === "afk";
  });
  if (!others.length) return [];
  const targets = await listDeliveryTargets(product.id);
  const release = targets.find((t) => t.name === targetName);
  const source = release && targetSource(release);
  if (!release || !source) return [];
  const pinned = targets.filter((t) => t.name !== targetName && targetRepo(t) === targetRepo(release) && targetSource(t)?.repo === source.repo && targetSource(t)?.pin === source.pin);
  if (!pinned.length) return [];
  const delivered = await lastDelivered(product.id, targetName);
  const out: Waiter[] = [];
  for (const w of pinned.flatMap((t) => deliveryWaiters(others, t.name))) {
    if (delivered && (await placeCarries(product, { by: "target", target: release }, w.wait.repo, w.wait.commit, delivered.version, opts).catch(() => false))) continue;
    out.push(w);
  }
  return out;
}

/* ---------- what is due ---------- */

/**
 * The holds a proposal waits on (`target-holds.ts`): every one, bar an
 * evaluation that doesn't carry its commit, which the ops manager's
 * evaluation then supersedes. Given the Ops policy, also its `deliver:` line
 * where that leaves the ops manager out (`policyHold`).
 */
async function holdsOnProposal(product: Product, proposal: DeliveryProposal, opts: HoldsOptions & { policy?: OpsPolicyReading }): Promise<Hold[]> {
  const target = await getDeliveryTarget(product.id, proposal.target);
  const out: Hold[] = [];
  for (const h of await holds(product, proposal.target, opts)) {
    if (h.why === "evaluation" && !(target && h.version && (await carries(product, target, proposal, h.version)))) continue;
    out.push(h);
  }
  const byPolicy = target && opts.policy ? await policyHold(product, target, proposal, opts.policy, opts.todos) : null;
  if (byPolicy) out.push(byPolicy);
  return out;
}

/**
 * A proposal the ops manager may not deliver (AFK-4854): the accepted Ops
 * policy's `deliver:` line for its target names other jobs and not
 * `ops_manager`, so the gate (`deliveryGate`) would refuse it and a wake
 * could only decline, and the Do whose proof needs the target delivers it
 * itself (the AWS rehearsal's helm targets). It holds
 * only while no open todo waits on a delivery its commit meets: a waiter
 * still wakes the ops manager, to tell that todo's session who may deliver.
 * No line for the target, or a policy not accepted, holds nothing, so the
 * ops manager is woken to amend it. Read on each tick and never marked, so
 * an amendment naming the ops manager makes the proposal due on the next.
 */
async function policyHold(product: Product, target: DeliveryTarget, proposal: DeliveryProposal, policy: OpsPolicyReading, todos?: WaitingTodo[]): Promise<Hold | null> {
  if (policy.status !== "accepted") return null;
  const rule = policy.schedule?.deliveries.find((d) => d.target === target.name);
  // No line wakes the ops manager to amend the policy; a line's jobs are the gate's to judge.
  if (!rule || typeof deliveryGate(product, target.name, "ops_manager", policy) !== "string") return null;
  if ((await waitersMetBy(product, target, proposal.commit, todos)).length) return null;
  return {
    why: "policy",
    target: target.name,
    by: { sessionId: null, job: null, ref: null },
    until: null,
    id: `deliver: ${rule.text}`,
    version: proposal.commit,
    says: `the accepted Ops policy's \`deliver: ${rule.text}\` line lets ${rule.jobs.join(", ")} deliver to ${target.name}, not the ops manager, and no open todo waits on a delivery of it at ${short(proposal.commit)}, so the proposal is left to them`,
  };
}

const short = (sha: string) => sha.slice(0, 7);

/** Whether a delivery at `version` carries the proposal's commit. */
const carries = (product: Product, target: DeliveryTarget, proposal: DeliveryProposal, version: string) =>
  placeCarries(product, { by: "target", target }, targetRepo(target), proposal.commit, version).catch(() => false);

/**
 * The delivery that already carries a proposal, or null (AFK-2308): one
 * delivered to its target since the landing at its commit or a later one,
 * or one that holds the proposal (`holdsOnProposal`) at its commit or a later
 * one, running or evaluated by the ops manager or a session still on it, or
 * an evaluation at any commit whose card waits on the user (AFK-2476). Once
 * nothing carries it any more the proposal is due again, since it was never
 * marked woken.
 */
export async function carriedBy(product: Product, proposal: DeliveryProposal, on?: StillOn): Promise<Delivery | null> {
  const target = await getDeliveryTarget(product.id, proposal.target);
  let held: Hold | undefined;
  for (const h of await holdsOnProposal(product, proposal, { on })) {
    // A running delivery holds every proposal of its target, but carries only one at its commit or later.
    if (h.why === "card" || h.why === "evaluation" || (h.why === "delivery" && target && h.version && (await carries(product, target, proposal, h.version)))) {
      held = h;
      break;
    }
  }
  if (held) return await getDelivery(held.id);
  return await deliveredSince(product, proposal);
}

/**
 * A delivery to the proposal's target since its landing, delivered at its
 * commit or a later one: no hold, but the proposal is spent. It reads the
 * target's deliveries delivered since the landing alone, however many
 * others came between (AFK-8983).
 */
async function deliveredSince(product: Product, proposal: DeliveryProposal): Promise<Delivery | null> {
  const done = await listDeliveries(product.id, { target: proposal.target, state: "delivered", since: proposal.landedAt, limit: null });
  if (!done.length) return null;
  const target = await getDeliveryTarget(product.id, proposal.target);
  if (!target) return null;
  for (const d of done) if (await carries(product, target, proposal, d.version)) return d;
  return null;
}

/** Where the rounds' verdict isn't handed in, staging reads as never refused: it stays held until the step after it takes its candidate. */
const unread: RefusedOnStaging = async () => false;

/** A proposal due a wake, whether its target is a chain's staging step, whose wake names main's tip as the candidate (AFK-5516), and whether that step is the release chain's, which the ops manager's hold keeps back (AFK-5884). */
export type DueProposal = DeliveryProposal & { staging?: true; release?: true };

/**
 * The proposals due a wake: not yet woken, on a target nothing holds
 * (`holdsOnProposal`, the accepted Ops policy's line included, read on
 * each tick), and delivered by nothing since its landing. One of
 * the release train's target is due only while an open todo's delivery wait
 * for a commit of the target's own repo is one its commit meets, on it or,
 * on a staging step, on a step after it (`trainWaited`, AFK-4445):
 * its values otherwise ride the next release, as they did, and a wait for a
 * commit of afk stays the prepare wake's (`prepareDue`). A Do lands before it parks on the delivery, so this
 * is read on each tick, not at the landing.
 *
 * Where a chain has a staging step (AFK-5516): one on the staging target is
 * due only while staging is free (`stagingHold`), so a landing never takes
 * staging's candidate from under its soak, and it waits, unwoken, until
 * then; one on a step after it never is, since that step takes only what
 * staging ran. One on the release chain's staging target waits too while the
 * ops manager's hold stands (`release-hold.ts`, AFK-5884), unless an open
 * incident waits on what its commit carries, or it carries an incident's
 * landed commit the release target doesn't run yet (`incidentLandedIn`, AFK-8011). `refused` reads the rounds' verdict (`roundsRefused`), handed
 * in by the sweep.
 *
 * On a hub's release product, one on a staging step waits too while the
 * session holding the release it was proposed for has it in hand
 * (`releaseInHand`, AFK-9626), with `midTurn` handed in by the sweep.
 */
export async function proposalsDue(product: Product, on?: StillOn, seams: ProposalsSeams = {}): Promise<DueProposal[]> {
  const pending = (await listDeliveryProposals(product.id)).filter((p) => !p.wokenAt);
  if (!pending.length) return [];
  const read = await proposalsRead(product, on, seams, pending);
  const due: DueProposal[] = [];
  for (const p of pending) {
    const d = await dueOf(read, p);
    if (d) due.push(d);
  }
  return due;
}

/**
 * What the wakes' reads of what is due take from the sweep, each a test's to
 * hand in: the time, the rounds' verdict on staging (`roundsRefused`), and
 * which sessions are mid-turn.
 */
export interface DueSeams {
  now?: number;
  refused?: RefusedOnStaging;
  midTurn?: EvaluatorMidTurn;
}

/** `proposalsDue`'s seams: also where the Ops policy is read from. */
export interface ProposalsSeams extends DueSeams {
  ops?: Pick<OpsWorld, "opsPolicyFor" | "getDoc">;
}

/** What `proposalsDue` reads once for all the pending proposals. */
interface ProposalsRead {
  product: Product;
  on?: StillOn;
  now: number;
  refused: RefusedOnStaging;
  midTurn: EvaluatorMidTurn;
  chains: DeliveryChain[];
  targets: DeliveryTarget[];
  policy: OpsPolicyReading;
  running: Delivery[];
  todos: ListedTodo[];
  /** The release chain's staging target on this product, which the ops manager's hold keeps back (AFK-5884). */
  releaseStaging: string | null;
  hold: ReleaseHoldReading | null;
  /** `releaseInHand`, read once, and only where a staging step's proposal on the release product is pending (AFK-9626). */
  inHand: Promise<(p: DeliveryProposal) => Promise<boolean>> | null;
}

async function proposalsRead(product: Product, on: StillOn | undefined, seams: ProposalsSeams, pending: DeliveryProposal[]): Promise<ProposalsRead> {
  const now = seams.now ?? Date.now();
  const [chains, targets, policy] = await Promise.all([listDeliveryChains(product.id), listDeliveryTargets(product.id), readOpsPolicy(product.id, seams.ops ?? platformOpsWorld)]);
  const running = await runningDeliveries();
  const todos = await listOpenTodosForProduct(product.id);
  const releaseStaging = releaseStagingOf(product, chains, targets);
  const hold = releaseStaging && pending.some((p) => p.target === releaseStaging) ? await readReleaseHold(product.id, now) : null;
  return { product, on, now, refused: seams.refused ?? unread, midTurn: seams.midTurn ?? noTurn, chains, targets, policy, running, todos, releaseStaging, hold, inHand: null };
}

/** The release train's target on this product, or null off it. */
function trainOf(product: Pick<Product, "slug">): ReleaseTarget | null {
  const train = releaseTarget();
  return train && train.product === product.slug ? train : null;
}

/** The staging target the release chain puts before the release train's target on this product, or null. */
function releaseStagingOf(product: Product, chains: readonly DeliveryChain[], targets: readonly DeliveryTarget[]): string | null {
  const train = trainOf(product);
  return train ? (stagingBefore(chains, targets, train.target)?.staging.name ?? null) : null;
}

/** A pending proposal as due a wake, marked where it is a staging step's, or null where it is not due. */
async function dueOf(r: ProposalsRead, p: DeliveryProposal): Promise<DueProposal | null> {
  if (await notDue(r, p)) return null;
  const step = stagingStepFor(r.chains, r.targets, p.target);
  return step ? await stagingDue(r, p, step) : p;
}

/** Whether a proposal waits: on a step after staging, on a hold, on a delivery since that carries it, on no waiter for a train target, or on the release hold. */
async function notDue(r: ProposalsRead, p: DeliveryProposal): Promise<boolean> {
  if (afterStaging(r.chains, r.targets, p.target)) return true;
  if ((await holdsOnProposal(r.product, p, { on: r.on, now: r.now, running: r.running, todos: r.todos, policy: r.policy })).length) return true;
  if (await deliveredSince(r.product, p)) return true;
  if (await trainUnwaited(r, p)) return true;
  return await releaseHeld(r, p);
}

/** A train target's proposal nobody waits on (`trainWaited`, AFK-4445). */
async function trainUnwaited(r: ProposalsRead, p: DeliveryProposal): Promise<boolean> {
  if (!isTrainTarget(r.product, { name: p.target }, r.chains, r.targets)) return false;
  return !(await trainWaited(r.product, p, r.chains, r.targets, r.todos));
}

/** The release chain's staging proposal while the ops manager's hold stands, with no incident waiting on it nor landed in it (AFK-5884, AFK-8011). */
async function releaseHeld(r: ProposalsRead, p: DeliveryProposal): Promise<boolean> {
  if (!holdStands(r, p)) return false;
  if (incidentAmong(await stepWaiters(r.product, p, r.chains, r.targets, r.todos), r.todos)) return false;
  const staging = r.targets.find((t) => t.name === p.target)!;
  return !(await incidentLandedIn(r.product, trainOf(r.product)!.target, { by: "target", target: staging }, p.commit));
}

const holdStands = (r: ProposalsRead, p: DeliveryProposal) => p.target === r.releaseStaging && !!r.hold && !r.hold.lifted;

/** A staging step's proposal, due only while staging is free (`stagingHold`) and the release it was proposed for is in no session's hand (`releaseInHand`). */
async function stagingDue(r: ProposalsRead, p: DeliveryProposal, step: StagingStep): Promise<DueProposal | null> {
  if (!(await stagingHold(r.product, step, r.refused)).free) return null;
  if (await inHandOf(r, p)) return null;
  return { ...p, staging: true, ...(p.target === r.releaseStaging ? { release: true as const } : {}) };
}

async function inHandOf(r: ProposalsRead, p: DeliveryProposal): Promise<boolean> {
  const train = trainOf(r.product);
  if (!train) return false;
  r.inHand ??= releaseInHand(r.product, train.target, r.chains, r.targets, r.midTurn, r.now);
  return await (await r.inHand)(p);
}

/**
 * Whether an open todo waits on a train target's proposal (AFK-4445): a
 * delivery wait for a commit of the target's own repo that its commit meets,
 * on the target or, on a staging step, on a step after it in its chain,
 * whose change the landing proposed staging for (AFK-7071).
 */
async function trainWaited(product: Product, p: DeliveryProposal, chains: readonly DeliveryChain[], targets: readonly DeliveryTarget[], todos: WaitingTodo[]): Promise<boolean> {
  const target = targets.find((t) => t.name === p.target);
  if (!target) return false;
  return (await stepWaiters(product, p, chains, targets, todos)).some((w) => w.wait.repo === targetRepo(target));
}

/** The open todos a proposal's commit meets, on its target or, on a staging step, on a step after it in its chain. */
async function stepWaiters(product: Product, p: DeliveryProposal, chains: readonly DeliveryChain[], targets: readonly DeliveryTarget[], todos: WaitingTodo[]): Promise<Waiter[]> {
  const target = targets.find((t) => t.name === p.target);
  if (!target) return [];
  const later = chains.flatMap((c) => {
    const at = c.spec.steps.findIndex((s) => s.target === p.target);
    return at < 0 || !onStaging(target) ? [] : c.spec.steps.slice(at + 1).map((s) => s.target);
  });
  const out: Waiter[] = [];
  for (const name of [p.target, ...new Set(later)]) {
    const t = targets.find((x) => x.name === name);
    if (t) out.push(...(await waitersMetBy(product, t, p.commit, todos)));
  }
  return out;
}

/** What `read_proposals` says holds a proposal: each hold it waits on, in words. */
export async function proposalHolds(product: Product, proposal: DeliveryProposal, todos?: WaitingTodo[], policy?: OpsPolicyReading): Promise<Pick<Hold, "why" | "by" | "until" | "says">[]> {
  return (await holdsOnProposal(product, proposal, { todos, policy })).map(({ why, by, until, says }) => ({ why, by, until, says }));
}

/** Why an evaluation's evidence is unmet now, read without asking for anything; null where every line is met. Handed in, so the sweep needn't import the delivery machinery. */
export type EvidenceNow = (product: Product, delivery: Delivery) => Promise<string | null>;

/**
 * Whether a confirming call on a delivery is under way, whoever made it: the
 * leader's mark (`confirmingNow`, AFK-5809) or an Install now press still
 * judging its gates (`pressUnderWay`). Handed in, as `EvidenceNow` is.
 */
export type ConfirmUnderWay = (deliveryId: string) => boolean;

/** Whether a session is live and mid-turn (`isMidTurn`), as the leader's live map holds it. Handed in, as `ConfirmUnderWay` is. */
export type EvaluatorMidTurn = (sessionId: string) => boolean;

/** How long the confirm and Promote wakes pass over an evaluation while the session that evaluated it is mid-turn (AFK-8574). */
export const EVALUATOR_GRACE_MS = 15 * 60_000;

const graceKept = globalThis as unknown as { __confirmGraceSince?: Map<string, number> };

/**
 * Whether a wake now due on an evaluation waits on the session that
 * evaluated it (AFK-8574): that session is mid-turn, as an evaluator
 * waiting out its own range review in a foreground sleep is, and less than
 * `EVALUATOR_GRACE_MS` has passed since the first tick at which the wake
 * fell due, for this evaluation and its last held call. Past the warm
 * ceiling such an evaluator hears no wake, so the wake started a fresh
 * session beside it to find the act held. An idle evaluator waits on
 * nothing: its wake reaches a session that hears for the role, or starts
 * the one that confirms. The first due tick is kept on the leader, so a
 * leader change starts the count again. Called only once the wake is due.
 */
export function waitsOnEvaluator(d: Pick<Delivery, "id" | "sessionId" | "heldAt">, midTurn: EvaluatorMidTurn, now: number): boolean {
  if (!d.sessionId || !midTurn(d.sessionId)) return false;
  const since = (graceKept.__confirmGraceSince ??= new Map());
  for (const [key, at] of since) if (now - at > 24 * 60 * 60_000) since.delete(key);
  const key = graceKey(d);
  const first = since.get(key) ?? now;
  since.set(key, first);
  return now - first < EVALUATOR_GRACE_MS;
}

/**
 * Whether a Promote now due on a step nobody has evaluated waits on the
 * session that delivered the step before at that version (AFK-9220): its
 * delivery made the step due, and *Ops lessons: deliveries* has that
 * session promote the chain's steps in order, so while it is mid-turn,
 * within `EVALUATOR_GRACE_MS` of the first tick the step fell due, the act
 * is under way. Past the warm ceiling it hears no wake, so the wake
 * started a fresh session beside it to find the act held. The session is
 * the one whose confirming call ran that delivery (`confirmedBy`), never
 * the one that evaluated it, which is often another; a delivery a person's
 * press ran has none, and waits on nothing. Once any session evaluates the
 * step, `waitsOnEvaluator` judges it instead. Called only once the Promote
 * is due.
 */
export function waitsOnDeliverer(p: { target: string; version: string; deliveredBy?: string | null }, midTurn: EvaluatorMidTurn, now: number): boolean {
  if (!p.deliveredBy || !midTurn(p.deliveredBy)) return false;
  const since = (graceKept.__confirmGraceSince ??= new Map());
  for (const [key, at] of since) if (now - at > 24 * 60 * 60_000) since.delete(key);
  const key = `promote:${p.target}@${p.version}`;
  const first = since.get(key) ?? now;
  since.set(key, first);
  return now - first < EVALUATOR_GRACE_MS;
}

/** A live session of the ops manager as `waitsOnRole` reads it: whether it hears for the role (`hearsForRole`), and whether it is mid-turn. */
export interface RoleLive {
  hears: boolean;
  midTurn: boolean;
}

/**
 * Whether a prepare wake now due on a build waits on the role's live
 * sessions (AFK-9327): every one is past the warm ceiling, so none hears
 * the wake and the door would start a fresh session beside them, and one is
 * mid-turn, within `EVALUATOR_GRACE_MS` of the first tick the wake fell due
 * for that build. Such a session turns to the newest build on no wake and
 * calls `prepare_release` on it, and nothing in the store shows that until
 * the call (`prepareDue`'s holds, AFK-5658), so any mid-turn session
 * counts, not only one already on the build. One that hears for the role
 * waits on nothing here, since the door tells it or holds the words for its
 * turn end; nor do sessions all idle, or none live. Called only once the
 * wake is due.
 */
export function waitsOnRole(build: string, lives: readonly RoleLive[], now: number): boolean {
  if (!lives.some((l) => l.midTurn) || lives.some((l) => l.hears)) return false;
  const since = (graceKept.__confirmGraceSince ??= new Map());
  for (const [key, at] of since) if (now - at > 24 * 60 * 60_000) since.delete(key);
  const key = `prepare:${build}`;
  const first = since.get(key) ?? now;
  since.set(key, first);
  return now - first < EVALUATOR_GRACE_MS;
}

/**
 * The questions on screen or out with a role (each grill's current and
 * upcoming) in the live sessions of a role on a product, as the leader's
 * live map holds them (AFK-7555). Handed in, as `EvaluatorMidTurn` is.
 */
export type LiveAsking = (productId: string, jobs: string[]) => { question: string; header: string | null }[];

/**
 * What the confirm and Promote wakes read beside a confirming call under way: the evaluator's turn (`waitsOnEvaluator`),
 * the role's live questions (`questionHolds`), and the time.
 */
export interface ConfirmWaits {
  midTurn?: EvaluatorMidTurn;
  asking?: LiveAsking;
  now?: number;
}

/**
 * Whether the role has a question out about an evaluation (AFK-7555): one
 * naming it, whole or by its first 8 characters (`namesDelivery`), on
 * screen or out with a role in a live session of the role, or held for
 * another role (`held_for`), unanswered, by its asker or a session of its
 * role, since a batch asked through afk-tool is held and its call returns
 * at once (AFK-7627). A stored question for the user is `holds`' `card`
 * already. Unbounded, as that card is: once the question is answered or
 * withdrawn the wake falls due at the next tick, or, where the evaluator
 * is still mid-turn, at the end of its grace. The delivery gate reads
 * neither, so another asker is held only as before.
 */
async function askedAbout(product: Pick<Product, "id">, d: Delivery, asking: LiveAsking | undefined): Promise<boolean> {
  const jobs = roleJobsOf(d.job);
  if (asking?.(product.id, jobs).some((q) => namesDelivery(q, d))) return true;
  if (!d.sessionId) return false;
  const session = await getSession(d.sessionId);
  const held = await heldAsksFor({
    productId: product.id,
    todoId: session?.altitude === "todo" ? session.attachId : null,
    sessionId: d.sessionId,
    role: jobs.length ? { productId: product.id, jobs } : null,
  });
  return held.some((q) => namesDelivery(q, d));
}

/** The key `waitsOnEvaluator` keeps an evaluation's first due tick under: the evaluation and its last held call. */
const graceKey = (d: Pick<Delivery, "id" | "heldAt">) => `${d.id}@${d.heldAt ?? ""}`;

/**
 * Whether the role has a question out about an evaluation (`askedAbout`,
 * AFK-7555); while it does, no grace is kept for it, so the evaluator's
 * grace counts from the first due tick after the answer: an asker waiting
 * inside `ask_questions` reads mid-turn, and a grace spent while it waited
 * would let the wake out as it makes its call (wake 977).
 */
async function questionHolds(product: Pick<Product, "id">, d: Delivery, asking: LiveAsking | undefined): Promise<boolean> {
  if (!(await askedAbout(product, d, asking))) return false;
  graceKept.__confirmGraceSince?.delete(graceKey(d));
  return true;
}

/**
 * The ops manager's evaluations due a wake to confirm: still evaluated, on a
 * target nothing runs on, every line of evidence met now, and a change set
 * to make, or an open delivery wait its version meets, so an empty change
 * set at a version a todo waits on is recorded and lifts it, and an empty
 * one on a staging step that the step after it hasn't taken lets that
 * step's Promote fall due (`stagingClimbs`, AFK-7071). One on a step
 * after a staging step, at the version the step before runs, is the
 * Promote wake's instead (`climbing`, AFK-5516). One whose confirming call
 * is under way is passed over until the call ends (AFK-4844): it either
 * delivers, stores a card, or leaves the evaluation as it was, due again.
 * One whose confirming call came back held on lines a wait lifts (`heldAt`,
 * AFK-8400) is due once more for each such call, though its wake was spent
 * before it, and past its own accepted Delivery item where the held call
 * tried that Accept (`heldCallOf`): `woken` reads only wakes since the call.
 * One whose evaluator is still mid-turn is passed over for a grace from
 * the tick it fell due (`waitsOnEvaluator`, AFK-8574), and one the role
 * has a question out about (`questionHolds`, AFK-7555) until it is answered,
 * the evaluator's grace counted only from the first due tick after that.
 */
export async function confirmDue(product: Product, reads: ConfirmReads, waits: ConfirmWaits = {}): Promise<Delivery[]> {
  // Every evaluation still waiting on its confirming call, however old (AFK-8983): the ops manager's own, and afk's promotions held for a person,
  // which only a session's confirming call puts to the user (AFK-9440).
  const all = await evaluatedDeliveries(product.id);
  const evaluated = [...all.filter((d) => d.job === "ops_manager"), ...heldPromotions(all)];
  if (!evaluated.length) return [];
  const read: ConfirmRead = { product, ...reads, waits, running: await runningDeliveries() };
  const due: Delivery[] = [];
  for (const d of evaluated) if (await confirmable(read, d)) due.push(d);
  return due;
}

/** What `confirmDue` reads each evaluation with, handed in by the sweep: a confirming call under way, its evidence now, and whether it was woken since its last held call. */
export interface ConfirmReads {
  underWay: ConfirmUnderWay;
  evidenceNow: EvidenceNow;
  woken: (deliveryId: string, since: string | null) => Promise<boolean>;
}

/** `confirmDue`'s reads, with what it reads once for every evaluation: the running deliveries, and the open todos once one needs them. */
interface ConfirmRead extends ConfirmReads {
  product: Product;
  waits: ConfirmWaits;
  running: Delivery[];
  todos?: WaitingTodo[];
}

/** Whether one evaluation is due a wake to confirm, as `confirmDue` says. */
async function confirmable(c: ConfirmRead, d: Delivery): Promise<boolean> {
  if (c.underWay(d.id) || (await c.woken(d.id, d.heldAt))) return false;
  if (await heldOnTarget(c, d)) return false;
  if (!(await changesWanted(c, d))) return false;
  if ((await c.evidenceNow(c.product, d)) !== null) return false;
  return !(await waitsOnAsker(c, d));
}

/** Whether something on its target, its own card, or a climb from staging keeps the confirm wake off an evaluation. */
async function heldOnTarget(c: ConfirmRead, d: Delivery): Promise<boolean> {
  // Never beside a delivery or a tool's call on its target, or a delivery into its cluster (`target-holds.ts`), and never for an evaluation
  // already on the user's card, or a question naming it, by any session of the role (AFK-2784, AFK-4844): its answer goes to whichever session
  // hears it, which makes the identical call. Its own evaluation is what it confirms. Nor beside a card on a mate in its cluster, which its
  // confirming call would be held by (AFK-2419): it falls due once that card is answered, since it was never marked woken.
  const standing = await holds(c.product, d.target, { running: c.running });
  if (standing.some((h) => h.why === "delivery" || h.why === "tool") || heldByMateCard(standing, OPS_MANAGER, d.target, d.id)) return true;
  if (await ownCardHolds(c.product, d, standing)) return true;
  // A climb from staging is the Promote wake's, which names its step (AFK-5516).
  return await climbing(c.product, d);
}

/** Whether an evaluation has a change set to make, or an empty one worth confirming: a staging candidate the step after hasn't taken, or a version an open todo waits on. */
async function changesWanted(c: ConfirmRead, d: Delivery): Promise<boolean> {
  if (d.changes.length > 0 || (await stagingClimbs(c.product, d))) return true;
  const target = await getDeliveryTarget(c.product.id, d.target);
  if (!target) return false;
  c.todos ??= await listOpenTodosForProduct(c.product.id);
  return (await waitersMetBy(c.product, target, d.version, c.todos)).length > 0;
}

/** Whether the role has a question out about an evaluation (`questionHolds`), or its evaluator is mid-turn within its grace (`waitsOnEvaluator`). */
async function waitsOnAsker(c: ConfirmRead, d: Delivery): Promise<boolean> {
  if (await questionHolds(c.product, d, c.waits.asking)) return true;
  return !!c.waits.midTurn && waitsOnEvaluator(d, c.waits.midTurn, c.waits.now ?? Date.now());
}

/**
 * Whether an evaluation is already being confirmed or is with the user
 * (AFK-4844): a confirming call under way on it, or a card or a question
 * naming it standing (`holds`' `card`), whose answer goes to the session
 * that asked, or a card on a mate in its cluster, which would hold its
 * confirming call (AFK-2419), or its evaluator still mid-turn within its
 * grace (`waitsOnEvaluator`, AFK-8574), or a question the role has out
 * about it (`questionHolds`, AFK-7555). What the Promote wake passes over, as
 * `confirmDue` does.
 */
export async function confirmHeld(product: Product, deliveryId: string, underWay: ConfirmUnderWay, waits: ConfirmWaits = {}): Promise<boolean> {
  if (underWay(deliveryId)) return true;
  const d = await getDelivery(deliveryId);
  if (!d) return false;
  const standing = await holds(product, d.target);
  if (heldByMateCard(standing, OPS_MANAGER, d.target, deliveryId) || (await ownCardHolds(product, d, standing))) return true;
  if (d.state === "evaluated" && (await questionHolds(product, d, waits.asking))) return true;
  return !!waits.midTurn && waitsOnEvaluator(d, waits.midTurn, waits.now ?? Date.now());
}

/**
 * Whether an evaluation's own card or question (`holds`' `card`) keeps the
 * confirm and Promote wakes off it (AFK-2784, AFK-4844): it does, unless it
 * is an accepted Delivery item whose Accept a held call already tried
 * (`heldCallOf`, AFK-8400), which nothing else would carry to a session
 * again. The hold itself still stands for every other asker.
 */
async function ownCardHolds(product: Product, d: Delivery, standing: Hold[]): Promise<boolean> {
  const own = standing.find((h) => h.why === "card" && h.id === d.id);
  if (!own) return false;
  return !(own.accepted && (await heldCallOf(product, d))?.item);
}

/** A confirming call held on lines a wait lifts (AFK-8400): when, and the accepted Delivery item whose Accept it tried, where one stands. */
export interface HeldCall {
  at: string;
  item: { id: string; header: string | null } | null;
}

/**
 * The last held confirming call on an evaluation still `evaluated`, or null
 * where none was (AFK-8400). `item` is its accepted, unspent Delivery item,
 * read as `holds` reads a card (by any session of the role), where the
 * Accept came before the held call, so that call tried it: one accepted
 * after it has a hearer in the session the answer reaches.
 */
export async function heldCallOf(product: Pick<Product, "id">, delivery: Delivery | string): Promise<HeldCall | null> {
  const d = typeof delivery === "string" ? await getDelivery(delivery) : delivery;
  if (!d || d.productId !== product.id || d.state !== "evaluated" || !d.heldAt) return null;
  const at = d.heldAt;
  if (!d.sessionId) return { at, item: null };
  const session = await getSession(d.sessionId);
  const jobs = roleJobsOf(d.job);
  const cards = await standingCardsFor({
    productId: d.productId,
    todoId: session?.altitude === "todo" ? session.attachId : null,
    sessionId: d.sessionId,
    role: jobs.length ? { productId: d.productId, jobs } : null,
  });
  const item = cards.find((q) => q.card && cardsDelivery(q.card, d) && q.answeredAt !== null && Date.parse(q.answeredAt) <= Date.parse(at));
  return { at, item: item ? { id: item.id, header: item.header } : null };
}

/** Who the confirm and Promote wakes wake, as the delivery gate reads an asker. */
const OPS_MANAGER = { sessionId: null, job: "ops_manager" } as const;

/**
 * Whether an evaluation of the ops manager's on a staging step is a candidate
 * the step after it hasn't taken (`takenBy`): confirmed, even with an empty
 * change set, so that step's Promote falls due (AFK-7071). A landing proposes
 * staging for a later step's change alone, so its own change set may be empty.
 */
async function stagingClimbs(product: Product, d: Pick<Delivery, "target" | "version" | "job">): Promise<boolean> {
  if (d.job !== "ops_manager" && d.job !== AFK_PROMOTION_JOB) return false;
  const [chains, targets] = await Promise.all([listDeliveryChains(product.id), listDeliveryTargets(product.id)]);
  const step = stagingStepFor(chains, targets, d.target);
  if (!step?.next) return false;
  return !(await takenBy(product.id, step.next, d, descendsIn(product, step.chain)));
}

/**
 * Whether an evaluation with an empty change set is worth confirming, as
 * `confirmDue` reads it for the ops manager's: a staging candidate the step
 * after hasn't taken (`stagingClimbs`), or a version an open todo waits on.
 * afk's promotion reads the same (AFK-9440).
 */
export async function emptyWanted(product: Product, d: Delivery): Promise<boolean> {
  if (await stagingClimbs(product, d)) return true;
  const target = await getDeliveryTarget(product.id, d.target);
  return !!target && (await waitersMetBy(product, target, d.version)).length > 0;
}

/** A delivery's evidence judged afresh, line by line, or a string where it can't be: `evidenceItemsNow`, handed in as `EvidenceNow` is. */
export type EvidenceItemsNow = (product: Product, delivery: Delivery) => Promise<{ evidence: EvidenceItem[] } | string>;

/** The release prepared for Install now, and whether it still stands for the waits it meets (AFK-4489). */
export interface PreparedRelease {
  build: ReleaseBuild;
  delivery: Delivery;
  /**
   * Running, since its confirming call judged every line; or evaluated with
   * no line that only a new evaluation lifts (`untilReevaluated`) left unmet.
   * A line a person or a clock lifts, such as an acceptance or a replay not
   * yet asked, leaves it standing: a newer build would wait on it too.
   */
  stands: boolean;
}

export { lastPrepared } from "./delivery/prepared";

/** The release prepared last, as Releases reads it (`hubReleaseView`), or null where none is. */
export async function preparedRelease(product: Product, builds: ReleaseBuild[], itemsNow: EvidenceItemsNow): Promise<PreparedRelease | null> {
  const prepared = await lastPrepared(builds);
  if (!prepared) return null;
  const { build, delivery } = prepared;
  let stands = delivery.state === "running";
  if (delivery.state === "evaluated") {
    const now = await itemsNow(product, delivery).catch((e: Error) => e.message);
    stands = typeof now !== "string" && !now.evidence.some((e) => e.untilReevaluated && !e.met);
  }
  return { build, delivery, stands };
}

/**
 * The open todos the newest built release would lift that the prepared
 * release doesn't already: `releaseWaiters` at `built`'s afk, less those
 * the prepared delivery's afk-deploy commit meets where it stands, read as
 * Releases reads them (`releaseWaiting`), and those on a target pinned
 * beside it whose commit the prepared release's afk carries (AFK-6069).
 * Both the prepare wake and read_proposals count with it.
 */
export async function remainingWaiters(product: Product, release: NewestRelease, todos?: WaitingTodo[]): Promise<Waiter[]> {
  todos ??= await listOpenTodosForProduct(product.id);
  const waiters = await releaseWaiters(product, release.target, release.built.sha, todos);
  const prepared = preparedBefore(release);
  if (!waiters.length || !prepared) return waiters;
  return await notLifted(product, { ...release, prepared }, waiters, todos);
}

/** The waiters the standing prepared release doesn't lift: by its afk-deploy commit, or on a target pinned beside the release target by its afk (`liftedBeside`). */
async function notLifted(product: Product, release: NewestRelease & { prepared: PreparedRelease }, waiters: Waiter[], todos: WaitingTodo[]): Promise<Waiter[]> {
  const target = await getDeliveryTarget(product.id, release.target);
  if (!target) return waiters;
  const prepared = release.prepared;
  const lifted = new Set((await waitersMetBy(product, target, prepared.build.deployCommit ?? prepared.delivery.version, todos)).map((w) => w.todoId));
  const out: Waiter[] = [];
  for (const w of waiters) if (!lifted.has(w.todoId) && !(await liftedBeside(product, release.target, w, prepared))) out.push(w);
  return out;
}

/** The newest built release on the release target, and the release prepared last, as `remainingWaiters` reads them. */
export interface NewestRelease {
  target: string;
  built: ReleaseBuild;
  prepared: PreparedRelease | null;
}

/** The prepared release where it stands and is another build than the newest, or null. */
const preparedBefore = (r: NewestRelease): PreparedRelease | null => (r.prepared?.stands && r.prepared.build.id !== r.built.id ? r.prepared : null);

/** A wait on a target pinned beside the release target is lifted as far as the prepared release's afk reaches (AFK-6069). */
async function liftedBeside(product: Product, release: string, w: Waiter, prepared: PreparedRelease): Promise<boolean> {
  if (w.wait.target === release) return false;
  return await placeCarries(product, AFK_BUILD, w.wait.repo, w.wait.commit, prepared.build.sha).catch(() => false);
}

/**
 * On a hub: the newest built release that an open todo's delivery wait
 * needs, where none is prepared for it yet, the release prepared before it
 * doesn't already meet that wait (`remainingWaiters`), and nothing runs on
 * the release target: a prepare mid-install would detach the install from
 * Releases and its evaluation would be refused (AFK-4489). Null off a hub's
 * release product.
 *
 * Where the release target's chain has a staging step (AFK-5516), the train
 * orders every newest built release onto it, waiting todo or not: due once
 * staging is free (`stagingHold`) and doesn't already run the release's
 * prepared afk-deploy commit, and nothing runs on the release target.
 * `staging` names the staging target, which the ops manager delivers at
 * the prepared commit; the train itself delivers nothing.
 *
 * On either arm, the ops manager's hold keeps the build back while it
 * stands (`holdsBuild`, AFK-5884), unless an open incident is among the
 * release target's waiters that the build meets, or the build carries an
 * incident's landed commit the release target doesn't run yet (AFK-8011):
 * past the hold, but due only where it would be with none. Each such
 * commit takes one build past a hold, not every build after it that
 * carries it too (`pastTheHold`, AFK-8150), and `pastHold` names the hold
 * and the commits that let this build past, for the wake to stamp and say.
 *
 * `woken` reads a prepare wake's stamp for a subject, a build's id or an
 * incident's, at or after `since` where it is given.
 *
 * Neither arm is due for any build while a prepare runs (AFK-5658): this
 * process's step, or afk-deploy's `release` landing queued or running,
 * since a second prepare is refused then and read_proposals can't show the
 * build as prepared yet. Nor is the staging arm while the session that
 * prepared the release before has it in hand (`preparerHolds`, with
 * `midTurn`).
 */
export async function prepareDue(product: Product, builds: ReleaseBuild[], opts: PrepareOptions): Promise<PrepareDue | null> {
  const train = trainOf(product);
  if (!train || releasePrep().step) return null;
  const built = builds.find((b) => b.state === "built");
  if (!built || (await opts.woken(built.id))) return null;
  const [chains, targets] = await Promise.all([listDeliveryChains(product.id), listDeliveryTargets(product.id)]);
  const read: PrepareRead = { product, builds, opts, train, built, chains, targets, now: opts.now ?? Date.now() };
  const step = stagingBefore(chains, targets, train.target);
  return step ? await stagingPrepareDue(read, step) : await waitedPrepareDue(read);
}

/** What `prepareDue` reads beside the builds, handed in by the sweep: whether a build is prepared, a prepare wake's stamp, and a delivery's evidence now. */
export interface PrepareOptions extends DueSeams {
  prepared: (b: ReleaseBuild) => Promise<boolean>;
  woken: (subject: string, since?: string) => Promise<boolean>;
  itemsNow: EvidenceItemsNow;
}

/** The build a prepare wake is due for, the todos it would lift, and the staging target it goes to first, if any. */
export interface PrepareDue {
  build: ReleaseBuild;
  waiters: Waiter[];
  staging: string | null;
  pastHold?: PastHold;
}

/** What `prepareDue` has read by the time it takes an arm. */
interface PrepareRead {
  product: Product;
  builds: ReleaseBuild[];
  opts: PrepareOptions;
  train: ReleaseTarget;
  built: ReleaseBuild;
  chains: DeliveryChain[];
  targets: DeliveryTarget[];
  now: number;
}

/** The staging arm: due once staging is free and lacks the build's commit, nothing holds the release target, and the preparer doesn't have the release before in hand. */
async function stagingPrepareDue(r: PrepareRead, step: StagingStep): Promise<PrepareDue | null> {
  const hold = await stagingHold(r.product, step, r.opts.refused ?? unread);
  if (!hold.free || candidateIs(hold, r.built)) return null;
  if ((await holds(r.product, r.train.target)).some(holdsPrepare)) return null;
  if (await preparerHolds(r.product, await lastPrepared(r.builds), r.train.target, r.chains, r.targets, r.opts.midTurn ?? noTurn, r.now)) return null;
  return await stagingPastHold(r, { build: r.built, waiters: [], staging: step.staging.name });
}

/** The ops manager's hold (AFK-5884): the staging arm reads no waiters, bar an incident that goes past it. */
async function stagingPastHold(r: PrepareRead, due: PrepareDue): Promise<PrepareDue | null> {
  const reading = await releaseHeldAt(r.product, r.now, r.built.sha);
  if (!reading) return due;
  const todos = await listOpenTodosForProduct(r.product.id);
  const waits = incidentWaits(ownWaits(r.train.target, await releaseWaiters(r.product, r.train.target, r.built.sha, todos)), todos);
  const pastHold = await pastTheHold(r.product, r.train.target, reading, r.built.sha, waits, { woken: r.opts.woken });
  return pastHold ? { ...due, pastHold } : null;
}

/** The arm with no staging step: due for a build not yet prepared that an open todo waits on, unless the release before already lifts it. */
async function waitedPrepareDue(r: PrepareRead): Promise<PrepareDue | null> {
  if (await r.opts.prepared(r.built)) return null;
  const todos = await listOpenTodosForProduct(r.product.id);
  // A quiet tick reads only who waits, as it always has.
  const waiting = await releaseWaiters(r.product, r.train.target, r.built.sha, todos);
  if (!waiting.length) return null;
  if ((await holds(r.product, r.train.target)).some(holdsPrepare)) return null;
  const past = await waitedPastHold(r, waiting, todos);
  if (!past) return null;
  const waiters = await remainingWaiters(r.product, { target: r.train.target, built: r.built, prepared: await preparedRelease(r.product, r.builds, r.opts.itemsNow) }, todos);
  return waiters.length ? { build: r.built, waiters, staging: null, ...past } : null;
}

/** The ops manager's hold on the waited arm: nothing where none holds the build, the hold and the incidents' commits that go past it, or null where none does. */
async function waitedPastHold(r: PrepareRead, waiting: Waiter[], todos: ListedTodo[]): Promise<{ pastHold?: PastHold } | null> {
  const reading = await releaseHeldAt(r.product, r.now, r.built.sha);
  if (!reading) return {};
  const pastHold = await pastTheHold(r.product, r.train.target, reading, r.built.sha, incidentWaits(ownWaits(r.train.target, waiting), todos), { woken: r.opts.woken });
  return pastHold ? { pastHold } : null;
}

/** Only the release target's own waits go past the hold, as Releases reads them (`standingHold`). */
const ownWaits = (release: string, ws: Waiter[]) => ws.filter((w) => w.wait.target === release);

/** Whether staging's candidate is the build's own afk-deploy commit. */
const candidateIs = (hold: StagingHold, b: ReleaseBuild) => !!b.deployCommit && hold.candidate?.version === b.deployCommit;

/** The ops manager's hold on new releases, where it stands and keeps the build at afk's `sha` back (`holdsBuild`, AFK-5884), or null. */
async function releaseHeldAt(product: Product, now: number, sha: string): Promise<ReleaseHoldReading | null> {
  const reading = await readReleaseHold(product.id, now);
  return reading && (await holdsBuild(product, reading, sha)) ? reading : null;
}

/** A build every image and its chart of is signed (AFK-1874): what a cell that verifies afk's signatures runs. */
export function signedBuild(b: Pick<ReleaseBuild, "images" | "chart">): boolean {
  const images = Object.values(b.images ?? {});
  return images.length > 0 && images.every((i) => !!i.signature) && (!b.chart || !!b.chart.signature);
}

/** afk's stamp for an incident's commit that took one build past a soaking candidate (AFK-9441): once per commit, apart from the hold's (`incidentSubject`). */
export const afkSupersedeSubject = (p: Pick<IncidentPast, "repoName" | "sha">): string => `afk:${incidentSubject(p)}`;

/** The build afk prepares itself, and why it may now (`afkPrepareDue`). */
export interface AfkPrepare {
  /** The build to prepare; null where afk prepares none and only hands `handBack` over. */
  build: ReleaseBuild | null;
  /** The release target, whose evaluation the prepare ends in. */
  release: string;
  /** The staging step before it, which afk then delivers at the prepared commit. */
  staging: string;
  /** The hold and the incidents' commits that took the build past it, as the prepare wake's are (AFK-8150). */
  pastHold?: PastHold;
  /** The incidents' fixes the release target doesn't run yet that take the build past a candidate still soaking on staging. */
  superseding?: IncidentPast[];
  /** The newest build, left to the ops manager's prepare wake: its range adds a store step marked `-- contracts:` whose named step a place doesn't run yet. */
  handBack?: { build: ReleaseBuild; step: string };
}

/**
 * On a hub whose accepted Ops policy names afk on both the release target's
 * `deliver:` line and its staging step's (AFK-9441, part 5 of AFK-9415's
 * plan): the newest built release afk prepares itself, through the release
 * train's own prepare, where the ops manager's prepare wake asked for it.
 * `lines` is the policy's lines that name afk (`afkLines`).
 *
 * Due once staging is free (`stagingHold`), for the newest build that is
 * signed, not dropped from its cell's Zot, and not yet tried by afk (`woken`
 * reads `afkPrepareSubject`): once per build. Never for a build that staging's
 * candidate or the release target already carries, which takes in one whose
 * range past it changes only `docs/store` (`placeCarries`). While staging
 * still soaks a candidate the release target hasn't taken, due only for a
 * build carrying an incident's fix the release target doesn't run yet and
 * the candidate doesn't carry either: a landed commit of a todo marked
 * incident (`incidentsLandedIn`), or a commit an open incident waits on there
 * that the build meets. Each such commit supersedes a soaking candidate once
 * (`afkSupersedeSubject`), since builds land faster than a soak. A release
 * hold keeps the build back as it keeps the prepare wake (`holdsBuild`,
 * `pastTheHold`), and so do a prepare under way, a hold on the release
 * target, whatever would refuse the prepare at its start (`prepareHold`,
 * AFK-9992), a Delivery item on a mate in its cluster among them, and the
 * session that prepared the release before having it in hand
 * (`preparerHolds`).
 *
 * Where the newest build's range past what the release target runs adds a
 * store step marked `-- contracts:` whose named step the release the
 * release target runs, or the one staging runs, lacks (`contractingSteps`),
 * afk hands that build to the ops manager's prepare wake (`handBack`) and
 * prepares the newest signed build before it that adds none, where one is
 * untried and neither place carries it yet; `build` is null where none is.
 *
 * afk's own evaluation of the staging step at the prepared commit holds
 * afk's prepare as any other does, until a failed release Verify of that
 * step's chain has spent it and every fix of that review has closed as done,
 * or waits open on a release carrying a commit the prepared build lacks
 * (`spentOnFixes`, AFK-10653, AFK-10874, AFK-14162): from then on it holds
 * nothing, and afk takes, or hands back, only a build whose afk descends
 * from every fix's commit. A session's
 * evaluation there still holds it (AFK-5658), and `preparedStagingDue`
 * and `releaseInHand` still read afk's.
 */
export async function afkPrepareDue(product: Product, builds: ReleaseBuild[], lines: ReadonlyMap<string, unknown>, opts: AfkPrepareOptions): Promise<AfkPrepare | null> {
  const a = await afkPrepareRead(product, builds, lines, opts);
  if (!a) return null;
  const pick = await pastFixes(a, await afkPick(a));
  if (!pick) return null;
  const todos = await listOpenTodosForProduct(product.id);
  const superseding = await afkSuperseding(a, pick.built, todos);
  if (superseding === null) return null;
  if (await afkPrepareHeld(a, pick)) return null;
  const due: AfkPrepare = { build: pick.built, release: a.train.target, staging: a.step.staging.name, ...(superseding ? { superseding } : {}), ...(pick.handBack ? { handBack: pick.handBack } : {}) };
  return await afkPastHold(a, due, todos);
}

/** What `afkPrepareDue` reads beside the builds and the policy's lines, handed in by the sweep: afk's stamps by subject. */
export interface AfkPrepareOptions extends DueSeams {
  woken: (subject: string, since?: string) => Promise<boolean>;
}

/** What `afkPrepareDue` has read once it knows afk may prepare on this hub and the newest build is untried and not yet carried. */
interface AfkPrepareRead {
  product: Product;
  builds: ReleaseBuild[];
  opts: AfkPrepareOptions;
  now: number;
  train: ReleaseTarget;
  chains: DeliveryChain[];
  targets: DeliveryTarget[];
  step: StagingStep;
  release: DeliveryTarget;
  source: TargetSource;
  newest: ReleaseBuild;
  hold: StagingHold;
  /** What the release target runs. */
  hubRuns: string | undefined;
}

/** The build afk takes, and the newest handed back to the ops manager, with afk's bare copy they were read from. */
interface AfkPick {
  built: ReleaseBuild | null;
  handBack?: { build: ReleaseBuild; step: string };
  afkGit: string | null;
}

/** An `AfkPick` past afk's own staging evaluation a failed review spent (`spentOnFixes`), with the prepared release it was read against. */
interface AfkPicked extends AfkPick {
  prepared: Awaited<ReturnType<typeof lastPrepared>>;
  spent: Awaited<ReturnType<typeof spentOnFixes>>;
}

/** Null where afk prepares nothing on this hub now, or its newest build is unfit, tried, or carried by staging's candidate or the release target already. */
async function afkPrepareRead(product: Product, builds: ReleaseBuild[], lines: ReadonlyMap<string, unknown>, opts: AfkPrepareOptions): Promise<AfkPrepareRead | null> {
  const train = trainOf(product);
  if (!train || preparing()) return null;
  const [chains, targets] = await Promise.all([listDeliveryChains(product.id), listDeliveryTargets(product.id)]);
  const place = afkTrainPlace(chains, targets, train.target, lines);
  if (!place) return null;
  const newest = await afkNewest(builds, opts.woken);
  if (!newest) return null;
  const hold = await stagingHold(product, place.step, opts.refused ?? unread);
  const hubRuns = (await lastDelivered(product.id, place.release.name))?.version;
  const a: AfkPrepareRead = { product, builds, opts, now: opts.now ?? Date.now(), train, chains, targets, ...place, newest, hold, hubRuns };
  return (await afkCarries(a, newest)) ? null : a;
}

/** A prepare under way in this process, or afk's claim on a build. */
const preparing = () => !!(releasePrep().step || releasePrep().afkClaim);

/** The release target, its source and the staging step before it, where the policy's lines name afk on both (`afkPreparesHub`); null otherwise. */
function afkTrainPlace(chains: DeliveryChain[], targets: DeliveryTarget[], train: string, lines: ReadonlyMap<string, unknown>): { step: StagingStep; release: DeliveryTarget; source: TargetSource } | null {
  const step = stagingBefore(chains, targets, train);
  const release = targets.find((t) => t.name === train);
  const source = release ? targetSource(release) : null;
  if (!release || !source) return null;
  return step && afkPreparesHub(lines, chains, targets, train) ? { step, release, source } : null;
}

/** The newest built release, where afk may still try it (`afkUntried`). */
async function afkNewest(builds: ReleaseBuild[], woken: AfkPrepareOptions["woken"]): Promise<ReleaseBuild | null> {
  const newest = builds.find((b) => b.state === "built");
  return newest && (await afkUntried(woken, newest)) ? newest : null;
}

/** A build afk may still try: signed, not dropped from its cell's Zot, and not yet stamped tried. */
async function afkUntried(woken: AfkPrepareOptions["woken"], b: ReleaseBuild): Promise<boolean> {
  return !b.droppedAt && signedBuild(b) && !(await woken(afkPrepareSubject(b.id)));
}

/** Whether staging's candidate or the release target already carries a build. */
async function afkCarries(a: AfkPrepareRead, b: ReleaseBuild): Promise<boolean> {
  if (candidateIs(a.hold, b)) return true;
  if (await carried(a.product, a.step.staging, a.hold.candidate?.version, b.sha)) return true;
  return await carried(a.product, a.release, a.hubRuns, b.sha);
}

/** A contracting store step a place doesn't run the base of yet: the newest goes to the ops manager, and afk takes the newest build before it. */
async function afkPick(a: AfkPrepareRead): Promise<AfkPick> {
  const deployGit = await bareOf(a.product, targetRepo(a.release)).catch(() => null);
  const afkGit = await bareOf(a.product, AFK_BUILD.repo).catch(() => null);
  const pins = deployGit ? await Promise.all([a.hubRuns, a.hold.candidate?.version].map((v) => (v ? pinAt(deployGit, a.source, v) : null))) : [];
  const runs = pins.filter((p): p is string => !!p);
  if (!afkGit || !runs.length) return { built: a.newest, afkGit };
  const contracting = async (b: ReleaseBuild) => (await contractingSteps(afkGit, runs[0], b.sha, runs)).map((s) => s.file);
  const stepsOf = await contracting(a.newest);
  if (!stepsOf.length) return { built: a.newest, afkGit };
  return { built: await afkBuildBefore(a, contracting), handBack: { build: a.newest, step: stepsOf[0] }, afkGit };
}

/** The newest fit, untried build before the newest that adds no contracting step, where neither place carries it yet; null where none is. */
async function afkBuildBefore(a: AfkPrepareRead, contracting: (b: ReleaseBuild) => Promise<string[]>): Promise<ReleaseBuild | null> {
  for (const b of a.builds.slice(a.builds.indexOf(a.newest) + 1)) {
    if (b.state !== "built" || !(await afkUntried(a.opts.woken, b))) continue;
    if ((await contracting(b)).length) continue;
    return (await afkCarries(a, b)) ? null : b;
  }
  return null;
}

/** afk's own staging evaluation a failed review spent, its fixes all done: only a build carrying every fix goes past it (AFK-10653). Null where nothing is left to take. */
async function pastFixes(a: AfkPrepareRead, pick: AfkPick): Promise<AfkPicked | null> {
  const prepared = await lastPrepared(a.builds);
  const spent = await spentOnFixes(a.product, prepared, a.train.target, a.chains, a.targets);
  if (!spent) return { ...pick, prepared, spent };
  const carries = (b: ReleaseBuild) => carriesFixes(pick.afkGit, spent.shas, b);
  const built = pick.built && (await carries(pick.built)) ? pick.built : null;
  const handBack = pick.handBack && (await carries(pick.handBack.build)) ? pick.handBack : undefined;
  return built || handBack ? { built, handBack, afkGit: pick.afkGit, prepared, spent } : null;
}

/** Whether afk at a build descends from every fix's landing. */
async function carriesFixes(afkGit: string | null, shas: string[], b: ReleaseBuild): Promise<boolean> {
  if (!shas.length) return true;
  if (!afkGit) return false;
  for (const sha of shas) if (!(await isAncestor(afkGit, sha, b.sha).catch(() => false))) return false;
  return true;
}

/**
 * Where staging is free, undefined. Where a delivery to staging still runs or
 * a candidate soaks, only an incident's fix the candidate lacks goes past it:
 * those fixes, or null where none does.
 */
async function afkSuperseding(a: AfkPrepareRead, built: ReleaseBuild | null, todos: ListedTodo[]): Promise<IncidentPast[] | null | undefined> {
  if (a.hold.free) return undefined;
  const candidate = a.hold.candidate?.version;
  if (!candidate || !built) return null;
  const landed = (await incidentsLandedIn(a.product, a.train.target, AFK_BUILD, built.sha)).map((l) => ({ ref: l.ref, repoName: l.repoName, sha: l.landedSha, by: "landed" as const }));
  const superseding: IncidentPast[] = [];
  for (const p of [...(await afkOwnIncidents(a, built.sha, todos)), ...landed]) if (await supersedes(a, superseding, p, candidate)) superseding.push(p);
  return superseding.length ? superseding : null;
}

/** The open incidents waiting on the release target that afk at `sha` meets. */
async function afkOwnIncidents(a: AfkPrepareRead, sha: string, todos: ListedTodo[]): Promise<IncidentPast[]> {
  return incidentWaits(ownWaits(a.train.target, await releaseWaiters(a.product, a.train.target, sha, todos)), todos);
}

/** Whether an incident's commit takes the build past the soaking candidate: not already among `taken`, not yet stamped, and not carried by the candidate. */
async function supersedes(a: AfkPrepareRead, taken: IncidentPast[], p: IncidentPast, candidate: string): Promise<boolean> {
  if (taken.some((s) => incidentSubject(s) === incidentSubject(p))) return false;
  if (await a.opts.woken(afkSupersedeSubject(p))) return false;
  return !(await placeCarries(a.product, { by: "target", target: a.step.staging }, p.repoName, p.sha, candidate).catch(() => false));
}

/** Whether a hold on the release target, whatever would refuse the prepare at its start (AFK-9992), or the preparer before keeps afk's prepare back. */
async function afkPrepareHeld(a: AfkPrepareRead, pick: AfkPicked): Promise<boolean> {
  const standing = await holds(a.product, a.train.target);
  if (standing.some(holdsPrepare)) return true;
  // A Delivery item on a mate holds it until it is answered.
  if (pick.built && (await prepareHold(a.product, a.train.target, pick.built.id, AFK_PROMOTION, standing))) return true;
  return await preparerHolds(a.product, pick.prepared, a.train.target, a.chains, a.targets, a.opts.midTurn ?? noTurn, a.now, pick.spent?.deliveryId ?? null);
}

/** A release hold keeps the build back as it keeps the prepare wake (`holdsBuild`, `pastTheHold`): past it, or only the hand-back where one stands. */
async function afkPastHold(a: AfkPrepareRead, due: AfkPrepare, todos: ListedTodo[]): Promise<AfkPrepare | null> {
  const built = due.build;
  const reading = built && (await releaseHeldAt(a.product, a.now, built.sha));
  if (!built || !reading) return due;
  const pastHold = await pastTheHold(a.product, a.train.target, reading, built.sha, await afkOwnIncidents(a, built.sha, todos), { woken: a.opts.woken });
  if (pastHold) return { ...due, pastHold };
  return due.handBack ? { ...due, build: null } : null;
}

/** Whether `target`, at `version`, runs afk at `sha` already, a range of `docs/store/` alone past it included (`placeCarries`). */
async function carried(product: Product, target: DeliveryTarget, version: string | undefined, sha: string): Promise<boolean> {
  return !!version && (await placeCarries(product, { by: "target", target }, AFK_BUILD.repo, sha, version).catch(() => false));
}

/**
 * Whether afk's try at preparing `build` failed (AFK-9441): afk stamped it,
 * no prepare runs in this process nor holds afk's claim on it
 * (`afkClaim`, taken before the stamp), and the build names no hub delivery that
 * stands evaluated, running or delivered. The ops manager's prepare wake
 * for that build then goes as it would on a line that doesn't name afk.
 */
export async function afkPrepareFailed(build: Pick<ReleaseBuild, "id" | "deliveryId">, woken: (subject: string) => Promise<boolean>): Promise<boolean> {
  // A prepare under way, or afk's claim on this build before its prepare has set a step, is no failure yet.
  if (releasePrep().step || releasePrep().afkClaim === build.id || !(await woken(afkPrepareSubject(build.id)))) return false;
  const d = build.deliveryId ? await getDelivery(build.deliveryId) : null;
  return !d || !(d.state === "evaluated" || d.state === "running" || d.state === "delivered");
}

/**
 * What refuses a prepare of `buildId` for `targetName` now (AFK-4489), as
 * `prepareRelease` reads it at its start and again where its evaluation
 * throws (AFK-9992), and `afkPrepareDue` before afk tries a build: a
 * running delivery, a tool's call, or a card on the release target or on a
 * mate in its cluster (AFK-2419), less the card on a release prepared
 * before, which the prepare supersedes. Null where nothing does.
 */
export async function prepareHold(product: Pick<Product, "id">, targetName: string, buildId: string, who: DeliveryAsker, standing?: Hold[]): Promise<Hold | null> {
  const superseding = new Set((await preparedReleaseBuilds(product.id)).flatMap((b) => (b.deliveryId && b.id !== buildId ? [b.deliveryId] : [])));
  const all = standing ?? (await holds(product, targetName));
  return heldAgainst(all.filter((h) => !(h.why === "card" && superseding.has(h.id))), who, targetName);
}

/** No session is mid-turn: what a caller that reads no live map hands in. */
const noTurn: EvaluatorMidTurn = () => false;

/** A hold on the release target that keeps a prepare wake back: a delivery, a tool's call, or a prepare's own `release` landing on afk-deploy (AFK-5658). */
const holdsPrepare = (h: Hold) => h.why === "delivery" || h.why === "tool" || (h.why === "landing" && h.by.ref === "release");

/** The staging targets the release target's chain puts before it, in chain order: what a prepared commit runs on first. */
function stagingTargetsBefore(chains: readonly DeliveryChain[], targets: readonly DeliveryTarget[], release: string): string[] {
  const chain = chains.find((c) => c.spec.steps.some((s) => s.target === release));
  if (!chain) return [];
  const at = chain.spec.steps.findIndex((s) => s.target === release);
  return chain.spec.steps.slice(0, at).map((s) => targets.find((t) => t.name === s.target)).filter((t): t is DeliveryTarget => !!t && onStaging(t)).map((t) => t.name);
}

/** How far back a staging target's deliveries are read for the prepared commit: a release's tries there, and the deliveries between. */
const STAGING_MOVES = 20;

/**
 * Where a staging delivery at the prepared commit has got to, by every
 * state a delivery takes (AFK-6850): a superseded evaluation says nothing,
 * so the one before it, or none, speaks.
 */
const STAGING_AT: Record<DeliveryState, StagingAt | null> = {
  evaluated: "evaluating",
  running: "delivering",
  delivered: "delivered",
  failed: "failed",
  refused: "refused",
  declined: "declined",
  interrupted: "interrupted",
  superseded: null,
  // Taken back by its asker (AFK-12493): says nothing, as a superseded one doesn't.
  withdrawn: null,
};

/**
 * Each staging target before the release target, in chain order, with
 * where its newest delivery at `commit` has got to, or null where it has
 * none, and that delivery's move: one statement for them all, of a move's
 * columns alone.
 */
async function stagingAt(product: Product, release: string, commit: string, chains: readonly DeliveryChain[], targets: readonly DeliveryTarget[]): Promise<{ target: string; at: StagingAt | null; move: DeliveryMove | null }[]> {
  const before = stagingTargetsBefore(chains, targets, release);
  if (!before.length) return [];
  const moves = await deliveryMovesOf(before.map((target) => ({ productId: product.id, target })), STAGING_MOVES);
  return before.map((target) => {
    const m = moves.find((x) => x.target === target && x.version === commit && STAGING_AT[x.state] !== null);
    return { target, at: m ? STAGING_AT[m.state] : null, move: m ?? null };
  });
}

/** A staging target has run the commit, or is running it. */
const ran = (at: StagingAt | null) => at === "delivering" || at === "delivered";

/** What holds the first staging target still owed the prepared commit: a delivery, a tool's call, a card, or an evaluation at that commit. */
const holdsStaging = (commit: string) => (h: Hold) => h.why === "delivery" || h.why === "tool" || h.why === "card" || (h.why === "evaluation" && h.version === commit);

/**
 * Whether the session that prepared the release, or delivered its staging
 * step, has it in hand, so the staging wakes wait on it rather than start a
 * fresh session beside it (AFK-5658). Each grace holds only while that
 * session is mid-turn (`midTurn`), as a session past the role's warm
 * ceiling is, since an idle one hears its wake at its turn end or waits on
 * nothing, and lasts at most `EVALUATOR_GRACE_MS` from the store's own
 * times, so a session that stops short still draws the wake:
 *
 * - after the prepared `hub` evaluation records, until a staging target
 *   has a delivery at the prepared commit;
 * - after the newest delivery of the first staging target still owed the
 *   commit failed, while the session that asked for it (`sessionId`,
 *   standing for its confirmer) is mid-turn.
 *
 * Past the first grace, a delivery, a tool's call, a card or an evaluation
 * at the commit on that target holds it as long as it stands. Nothing holds
 * once the prepared delivery is no longer evaluated, or staging has run
 * the commit. `prepared` is `lastPrepared`'s, never the newest build.
 * `spent` names afk's own evaluation there that a failed review spent
 * (`spentOnFixes`), which holds nothing: only `afkPrepareDue` passes it.
 */
async function preparerHolds(
  product: Product,
  prepared: { build: ReleaseBuild; delivery: Delivery } | null,
  release: string,
  chains: readonly DeliveryChain[],
  targets: readonly DeliveryTarget[],
  midTurn: EvaluatorMidTurn,
  now: number,
  spent: string | null = null,
): Promise<boolean> {
  const commit = prepared?.build.deployCommit;
  if (!prepared || !commit || prepared.delivery.state !== "evaluated") return false;
  const steps = await stagingAt(product, release, commit, chains, targets);
  const owed = steps.filter((s) => !ran(s.at));
  if (!owed.length) return false;
  const hub = prepared.delivery;
  const since = Date.parse(hub.createdAt);
  const staged = steps.some((s) => s.move && Date.parse(s.move.createdAt) >= since);
  if (!staged && hub.sessionId && midTurn(hub.sessionId) && now - since < EVALUATOR_GRACE_MS) return true;
  if ((await holds(product, owed[0].target)).some((h) => holdsStaging(commit)(h) && !(h.why === "evaluation" && h.id === spent))) return true;
  const failed = owed[0].at === "failed" ? owed[0].move : null;
  if (!failed?.finishedAt || now - Date.parse(failed.finishedAt) >= EVALUATOR_GRACE_MS) return false;
  const asker = (await getDelivery(failed.id))?.sessionId;
  return !!asker && midTurn(asker);
}

/**
 * afk's own evaluation of a staging step before the release target at the
 * prepared commit that a failed release Verify spent (AFK-10653): its
 * `range` line failed, unmet and not overridden, the newest review of the
 * evaluation's chain to that commit that ended in a verdict failed with fix
 * todos (AFK-10874: another chain's review there, such as the cluster-base
 * bundle's, is never the one read), and every fix is accounted for
 * (`fixShas`). Only a version carrying the fixes gets a review of its own,
 * and only a prepare brings one, so the evaluation holds nothing then. Any
 * other unmet line only a new evaluation lifts, such as a failed journey
 * replay, which no fix todo marks fixed, keeps it holding. `shas` are the
 * fixes' commits on afk, which the next build must carry. Null where no
 * such evaluation stands.
 */
async function spentOnFixes(
  product: Product,
  prepared: { build: ReleaseBuild; delivery: Delivery } | null,
  release: string,
  chains: readonly DeliveryChain[],
  targets: readonly DeliveryTarget[],
): Promise<{ deliveryId: string; reviewId: string; shas: string[] } | null> {
  const failed = await failedOnRange(product, prepared, { release, chains, targets });
  if (!failed) return null;
  const on = { chainTargets: [...stagingTargetsBefore(chains, targets, release), release], preparedSha: failed.prepared.build.sha };
  const shas: string[] = [];
  for (const ref of failed.review.fixTodos) {
    const fixed = await fixShas(product, ref, on);
    if (!fixed) return null;
    shas.push(...fixed);
  }
  return { deliveryId: failed.delivery.id, reviewId: failed.review.id, shas };
}

/**
 * afk's own evaluation of a staging step before the release target at the
 * prepared commit, standing on a failed `range` line alone, unmet and not
 * overridden, with the newest review of its chain to that commit that ended
 * in a verdict failed with fix todos: what `spentOnFixes` spends once the
 * fixes are accounted for, and what `afkSpentHeld` tells of while they
 * aren't. Null where none stands.
 */
async function failedOnRange(product: Product, prepared: { build: ReleaseBuild; delivery: Delivery } | null, on: TrainPlace): Promise<FailedOnRange | null> {
  const commit = prepared?.delivery.state === "evaluated" ? prepared.build.deployCommit : null;
  if (!prepared || !commit) return null;
  const own = await afkStagingAt(product, commit, on);
  if (!own || !onRangeAlone(own.delivery)) return null;
  const [review] = (await rangeReviewsTo(product.id, own.chain.repo, commit, own.chain.name)).filter((r) => r.state === "passed" || r.state === "failed");
  return review?.state === "failed" && review.fixTodos.length ? { prepared, delivery: own.delivery, review } : null;
}

/** The release target with the chains and targets it is read among. */
interface TrainPlace {
  release: string;
  chains: readonly DeliveryChain[];
  targets: readonly DeliveryTarget[];
}

/** What `failedOnRange` finds: the prepared release, afk's own staging evaluation at its commit, and the failed review that holds it. */
interface FailedOnRange {
  prepared: { build: ReleaseBuild; delivery: Delivery };
  delivery: Delivery;
  review: RangeReview;
}

/** afk's own evaluation of a staging step before the release target at `commit`, with that step's chain; null where none stands. */
async function afkStagingAt(product: Product, commit: string, on: TrainPlace): Promise<{ delivery: Delivery; chain: DeliveryChain } | null> {
  const before = stagingTargetsBefore(on.chains, on.targets, on.release);
  const d = (await evaluatedDeliveries(product.id)).find((x) => x.job === AFK_PROMOTION_JOB && x.version === commit && before.includes(x.target));
  const chain = d && on.chains.find((c) => c.spec.steps.some((s) => s.target === d.target));
  return d && chain ? { delivery: d, chain } : null;
}

/** An evaluation whose `range` line failed, unmet and not overridden, with no other unmet line only a new evaluation lifts. */
function onRangeAlone(d: Delivery): boolean {
  const range = d.evidence.find((e) => e.key === "range");
  if (!range || !unmetTillReevaluated(range)) return false;
  return !d.evidence.some((e) => e !== range && unmetTillReevaluated(e));
}

/** An evidence line unmet and not overridden that only a new evaluation lifts. */
function unmetTillReevaluated(e: EvidenceItem): boolean {
  if (e.met || e.override) return false;
  return !!e.untilReevaluated;
}

/** The later of a failed review's end and the first signed build after the prepared one: when `afkSpentHeld` starts counting. */
function heldSince(review: Pick<RangeReview, "endedAt" | "createdAt">, first: Pick<ReleaseBuild, "endedAt" | "createdAt">): string {
  const ended = review.endedAt ?? review.createdAt;
  const built = first.endedAt ?? first.createdAt;
  return ended > built ? ended : built;
}

/**
 * The commits on afk that fix a failed review's fix todo, which the next
 * build must carry, or null where the fix still holds the prepare. A fix
 * closed done gives its landings on afk; a fix with no landing there, on
 * afk-deploy or with none at all, bounds nothing. An open fix gives its
 * landings on afk and the commit its delivery wait on the release target,
 * or a staging step its chain puts before it, names (AFK-14162): a fix already on main when the
 * review failed, such as another todo's landing, waits there for a release
 * carrying it, and only a prepare brings one. That commit bounds the build
 * where it is on afk and the prepared build lacks it; one on afk-deploy
 * rides any prepare. A fix closed won't do, or open with no such wait,
 * holds.
 */
async function fixShas(product: Product, ref: string, on: { chainTargets: string[]; preparedSha: string }): Promise<string[] | null> {
  const fix = await getTodo(ref);
  if (!fix || fix.productId !== product.id) return null;
  const landed = (await landedOfRef(product.id, ref)).flatMap((l) => (l.repoName === AFK_BUILD.repo && l.landedSha ? [l.landedSha] : []));
  if (fix.state === "closed") return fix.outcome === "done" ? landed : null;
  const waited = await waitedFix(product, fix, on);
  return waited && [...landed, ...waited];
}

/** The commit an open fix's delivery wait on the release target or a staging step before it names, as `fixShas` reads it: none on afk-deploy, and null where it holds. */
async function waitedFix(product: Product, fix: WaitingTodo, on: { chainTargets: string[]; preparedSha: string }): Promise<string[] | null> {
  const wait = deliveryWaitOf(fix)?.wait;
  if (!wait || !on.chainTargets.includes(wait.target)) return null;
  if (wait.repo !== AFK_BUILD.repo) return [];
  const afkGit = await bareOf(product, AFK_BUILD.repo).catch(() => null);
  // A commit the prepared build already carries fixes nothing its review found, and one afk can't read is no fix either.
  if (!afkGit || (await isAncestor(afkGit, wait.commit, on.preparedSha).catch(() => true))) return null;
  return [wait.commit];
}

/** How long afk's prepare stands behind its own spent staging evaluation, with a newer signed build to take, before the ops manager hears of it (AFK-14162). */
export const SPENT_HELD_MS = 2 * 60 * 60_000;

/** afk's own staging evaluation holding afk's prepare past `SPENT_HELD_MS` (`afkSpentHeld`): the evaluation, its review and fix todos, and the newest signed build. */
export interface SpentHeld {
  deliveryId: string;
  target: string;
  /** The release target, whose delivery or staging step's carrying the fix lets afk past. */
  release: string;
  commit: string;
  reviewId: string;
  fixTodos: string[];
  newest: Pick<ReleaseBuild, "id" | "sha">;
  /** When the hold began to count: the later of the review's end and the first signed build after the prepared one. */
  since: string;
}

/**
 * Where afk prepares on this hub, afk's own staging evaluation at the
 * prepared commit standing on a failed review (`failedOnRange`) that
 * `spentOnFixes` doesn't pass, so it holds afk's prepare, while a signed
 * build newer than the prepared one has stood for `SPENT_HELD_MS` past the
 * review's end (AFK-14162). The clock starts at the first such build, since
 * builds land faster than the bound. Null while afk's own prepare goes past
 * the evaluation, or while a release hold keeps the newest build back.
 * `builds` are newest first, as `trainBuilds` gives them.
 */
export async function afkSpentHeld(product: Product, builds: ReleaseBuild[], lines: ReadonlyMap<string, unknown>, now: number): Promise<SpentHeld | null> {
  const on = await afkTrainOn(product, lines);
  if (!on) return null;
  const prepared = await lastPrepared(builds);
  const failed = await failedOnRange(product, prepared, on);
  if (!failed || (await spentOnFixes(product, prepared, on.release, on.chains, on.targets))) return null;
  const past = await heldPast(product, builds, failed, now);
  if (!past) return null;
  const d = failed.delivery;
  return { deliveryId: d.id, target: d.target, release: on.release, commit: d.version, reviewId: failed.review.id, fixTodos: failed.review.fixTodos, newest: { id: past.newest.id, sha: past.newest.sha }, since: past.since };
}

/** The newest signed build after the prepared one and when `afkSpentHeld` started counting, once `SPENT_HELD_MS` has passed and no release hold keeps that build back; null otherwise. */
async function heldPast(product: Product, builds: ReleaseBuild[], failed: FailedOnRange, now: number): Promise<{ newest: ReleaseBuild; since: string } | null> {
  const newer = builds.filter((b) => b.state === "built" && !b.droppedAt && signedBuild(b) && b.createdAt > failed.prepared.build.createdAt);
  if (!newer.length) return null;
  const since = heldSince(failed.review, newer[newer.length - 1]);
  if (now - Date.parse(since) < SPENT_HELD_MS) return null;
  return (await releaseHeldAt(product, now, newer[0].sha)) ? null : { newest: newer[0], since };
}

/** The release train's place on this product, where the policy's lines name afk on its target and the staging step before it (`afkPreparesHub`); null otherwise. */
async function afkTrainOn(product: Product, lines: ReadonlyMap<string, unknown>): Promise<TrainPlace | null> {
  const train = trainOf(product);
  if (!train) return null;
  const [chains, targets] = await Promise.all([listDeliveryChains(product.id), listDeliveryTargets(product.id)]);
  return afkPreparesHub(lines, chains, targets, train.target) ? { release: train.target, chains, targets } : null;
}

/**
 * Whether afk prepares past this failed review once its fixes have closed
 * (AFK-10653): on a hub where afk prepares (`afkPreparesHub`), the review is
 * the one that spent afk's own staging evaluation of the prepared release
 * (`spentOnFixes`), or one on the release target's chain to the commit of
 * a release afk prepared whose first staging step owed it has no delivery
 * at it yet. afk's prepare asks that review for the release target itself,
 * so it is targeted there, or at the staging step. A fix that closed
 * before its review failed tells before afk stages the commit, and afk's
 * staging evaluation then reads the failed review and is spent at once.
 * What the fixed tell says the role must do follows it.
 */
export async function afkPreparesPast(product: Product, review: Pick<RangeReview, "id" | "chain" | "target" | "ranges">): Promise<boolean> {
  const train = releaseTarget();
  if (!train || train.product !== product.slug) return false;
  const [chains, targets, policy] = await Promise.all([listDeliveryChains(product.id), listDeliveryTargets(product.id), opsPolicyAcross(product.id)]);
  if (!afkPreparesHub(afkLines(policy), chains, targets, train.target)) return false;
  const prepared = await lastPrepared(await trainBuilds(product.id));
  const spent = await spentOnFixes(product, prepared, train.target, chains, targets);
  if (spent) return spent.reviewId === review.id;
  // Not staged yet: afk stages its own prepared release at the commit, and that evaluation reads this review.
  const commit = prepared?.build.deployCommit;
  if (!prepared || !commit || prepared.delivery.state !== "evaluated" || prepared.delivery.job !== AFK_PROMOTION_JOB || review.ranges[0]?.to !== commit) return false;
  const chain = chains.find((c) => c.name === review.chain);
  if (!chain?.spec.steps.some((s) => s.target === train.target)) return false;
  const owed = (await stagingAt(product, train.target, commit, chains, targets)).filter((s) => !ran(s.at));
  return !!owed[0] && owed[0].at === null && (review.target === train.target || review.target === owed[0].target);
}

/**
 * Whether a staging step's proposal waits on the session holding the
 * release it was proposed for (AFK-9626): a prepare's `release` landing
 * proposes each staging step its pin move changes, such as the cells'
 * fences and the cluster-base bundle, while the preparer still has the
 * release in hand, and its wake would start a fresh session beside a
 * preparer past the warm ceiling. It waits
 *
 * - while a prepare runs in this process, where it landed since the
 *   prepare began (`releasePrep().since`), since the store names the
 *   prepare's commit only once its evaluation records;
 * - at the prepared `deployCommit`, while `preparerHolds` holds;
 * - at that commit, while the session whose confirming call ran the newest
 *   delivery there of a staging target before the release target, one with
 *   `confirmedBy` and `finishedAt` both set, whatever its state, is
 *   mid-turn, within `EVALUATOR_GRACE_MS` of its end, as `waitsOnDeliverer`
 *   waits for a Promote (AFK-9220).
 *
 * A proposal at any other commit waits on none of these. The release is
 * read once, and the predicate it returns is asked of each proposal.
 */
async function releaseInHand(
  product: Product,
  release: string,
  chains: readonly DeliveryChain[],
  targets: readonly DeliveryTarget[],
  midTurn: EvaluatorMidTurn,
  now: number,
): Promise<(p: DeliveryProposal) => Promise<boolean>> {
  const prep = releasePrep();
  const since = prep.step && prep.since != null ? prep.since : null;
  const prepared = await lastPrepared(await trainBuilds(product.id));
  const commit = prepared?.build.deployCommit ?? null;
  let held: Promise<boolean> | null = null;
  return async (p) => {
    if (since !== null && Date.parse(p.landedAt) >= since) return true;
    if (!prepared || !commit || p.commit !== commit) return false;
    return await (held ??= preparedInHand(product, prepared, commit, release, chains, targets, midTurn, now));
  };
}

/** `releaseInHand` at the prepared commit: the preparer's holds, then the staging deliverer's grace. */
async function preparedInHand(
  product: Product,
  prepared: { build: ReleaseBuild; delivery: Delivery },
  commit: string,
  release: string,
  chains: readonly DeliveryChain[],
  targets: readonly DeliveryTarget[],
  midTurn: EvaluatorMidTurn,
  now: number,
): Promise<boolean> {
  if (await preparerHolds(product, prepared, release, chains, targets, midTurn, now)) return true;
  for (const target of stagingTargetsBefore(chains, targets, release)) {
    const ended = (await listDeliveries(product.id, { target, version: commit, limit: STAGING_MOVES })).find((d) => d.confirmedBy && d.finishedAt);
    if (ended && now - Date.parse(ended.finishedAt!) < EVALUATOR_GRACE_MS && midTurn(ended.confirmedBy!)) return true;
  }
  return false;
}

/**
 * Whether the ops manager's hold on new releases was set after the newest
 * delivery of the first staging target still owed the prepared commit
 * failed, and keeps the prepared build back (AFK-5658): the session that
 * read the failure chose to hold rather than deliver staging again.
 */
async function heldAfterFailure(product: Product, build: ReleaseBuild, failedAt: string | null, now: number): Promise<boolean> {
  if (!failedAt) return false;
  const reading = await readReleaseHold(product.id, now);
  return !!reading && Date.parse(reading.hold.setAt) >= Date.parse(failedAt) && (await holdsBuild(product, reading, build.sha));
}

/**
 * On a hub (AFK-6850): the prepared release whose staging hasn't run its
 * afk-deploy commit, due a wake once per prepared delivery, whoever
 * prepared it. The build's own prepare wake (`prepareDue`) goes once per
 * build, often before the release was prepared, so without this nothing put the prepared
 * commit on staging and Install now waited on a step nobody moved. Due
 * whether or not staging holds an older candidate: the prepare chose this
 * release, and the release target takes it only once staging has run it.
 * Not while a delivery, a tool call or a card holds the first staging
 * target owed, or an evaluation of it at the prepared commit stands: the
 * session that prepared it may be delivering it already. Nor while that
 * session has it in hand (`preparerHolds`, AFK-5658), or the ops manager's
 * hold on new releases, set after the staging delivery at the commit
 * failed, keeps the build back. `targets` lists each staging target still
 * owed the commit, in chain order. The prepared release is
 * `lastPrepared`'s, as read_proposals reads it.
 */
export async function preparedStagingDue(
  product: Product,
  builds: ReleaseBuild[],
  woken: (deliveryId: string) => Promise<boolean>,
  midTurn: EvaluatorMidTurn = noTurn,
  now = Date.now(),
): Promise<{ build: ReleaseBuild; deliveryId: string; commit: string; targets: string[] } | null> {
  const train = releaseTarget();
  if (!train || train.product !== product.slug) return null;
  const prepared = await lastPrepared(builds);
  const commit = prepared?.build.deployCommit;
  if (!prepared || !commit || prepared.delivery.state !== "evaluated") return null;
  const [chains, targets] = await Promise.all([listDeliveryChains(product.id), listDeliveryTargets(product.id)]);
  const owed = (await stagingAt(product, train.target, commit, chains, targets)).filter((s) => !ran(s.at));
  if (!owed.length || (await woken(prepared.delivery.id))) return null;
  if (await preparerHolds(product, prepared, train.target, chains, targets, midTurn, now)) return null;
  if (owed[0].at === "failed" && (await heldAfterFailure(product, prepared.build, owed[0].move?.finishedAt ?? null, now))) return null;
  return { build: prepared.build, deliveryId: prepared.delivery.id, commit, targets: owed.map((s) => s.target) };
}

/**
 * Where the prepared release has got to on the staging step the release
 * target waits on (AFK-6850), as Install now's pop-out says it: the first
 * staging target before it that hasn't run the prepared commit, or the
 * nearest one where all have. Its delivery at that commit, where there is
 * one, says where it has got to; with none, woken where the ops manager was
 * woken for this prepared delivery or prepared it itself, and waiting
 * otherwise. `chains` and `targets` are the caller's, read as Releases keeps
 * them. Null off the hub's release product, where the release target's
 * chain has no staging step, or where nothing evaluated is prepared.
 */
export async function preparedStaging(
  product: Product,
  prepared: PreparedOnHub,
  chains: readonly DeliveryChain[],
  targets: readonly DeliveryTarget[],
  woken: (deliveryId: string) => Promise<boolean>,
): Promise<PreparedStaging | null> {
  const train = releaseTarget();
  if (!train || train.product !== product.slug || prepared.state !== "evaluated" || !prepared.deployCommit) return null;
  const steps = await stagingAt(product, train.target, prepared.deployCommit, chains, targets);
  if (!steps.length) return null;
  const step = steps.find((s) => !ran(s.at)) ?? steps[steps.length - 1];
  // afk stages what it prepared (AFK-9441), and wakes nobody for it.
  if (prepared.by === "afk") return { target: step.target, commit: prepared.deployCommit, at: step.at ?? "waiting", byAfk: true };
  const at = step.at ?? (prepared.by === "ops_manager" || (await woken(prepared.deliveryId)) ? "woken" : "waiting");
  return { target: step.target, commit: prepared.deployCommit, at };
}
