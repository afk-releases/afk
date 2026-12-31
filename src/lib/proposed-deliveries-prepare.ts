import { evaluatedDeliveries, getDelivery, lastDelivered, listDeliveryTargets } from "./store/bound/deliveries";
import { listDeliveryChains } from "./store/bound/chains";
import { preparedReleaseBuilds, trainBuilds } from "./store/bound/release-builds";
import { getTodo, listOpenTodosForProduct } from "./store/bound/products";
import { landedOfRef } from "./store/bound/landings";
import { rangeReviewsTo } from "./store/bound/range-cover";
import type { Delivery, EvidenceItem } from "./domain/declared-tools";
import type { ReleaseBuild } from "./domain/delivery-chains";
import type { RangeReview } from "./domain/chrome-status";
import type { Product } from "./domain/products";
import type { DeliveryChain } from "./domain/delivery-chains";
import type { DeliveryTarget, PreparedOnHub, PreparedStaging, TargetSource } from "./domain/releases";
import type { ListedTodo } from "./domain/todos";
import { pinAt, targetSource } from "./delivery/source";
import { contractingSteps } from "./delivery/store-steps";
import { afkPreparesHub, stagingBefore, stagingHold, type StagingHold } from "./delivery/candidates";
import { type StagingStep } from "./delivery/staging";
import { lastPrepared } from "./delivery/prepared";
import { bareOf, isAncestor } from "./delivery/verdicts";
import { placeCarries } from "./place-carries";
import { releasePrep, releaseTarget, type ReleaseTarget } from "./release-target";
import { targetRepo } from "./delivery/target-repo";
import { deliveryWaitOf, holds, type WaitingTodo } from "./target-holds";
import type { Hold } from "./target-holds-types";
import { AFK_PROMOTION, everyHeldAgainst, type DeliveryAsker } from "./delivery/gate";
import { AFK_PROMOTION_JOB, afkItemSubject, afkLines, afkPrepareSubject, HELD, VERDICT_WAIT } from "./afk-jobs";
import { opsPolicyAcross } from "./ops-wakes";
import { holdsBuild, incidentsLandedIn, incidentSubject, incidentWaits, pastTheHold, readReleaseHold, type IncidentPast, type PastHold, type ReleaseHoldReading } from "./release-hold";
import { AFK_BUILD, carries, noTurn, preparedRelease, preparerHolds, ran, releaseWaiters, remainingWaiters, stagingAt, stagingTargetsBefore, trainOf, unread, type DueSeams, type EvaluatorMidTurn, type EvidenceItemsNow, type Waiter } from "./proposed-deliveries";

/*
 * afk's own release preparation (AFK-14389): the prepare wake's due reading
 * (`prepareDue`), afk preparing a release itself (`afkPrepareDue`), and where
 * a prepared release has got to on staging (`preparedStaging`). Moved
 * unchanged from `proposed-deliveries.ts`, which it imports from and which
 * never imports it; `releaseInHand` and what it reads stay there, since the
 * staging proposals read them too.
 */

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
 * AFK-9992), a Delivery item on a mate in its cluster among them, bar a
 * terraform-job's that waits on a person's answer (`personsWaitHolds`), and
 * the session that prepared the release before having it in hand
 * (`preparerHolds`). Where unanswered Delivery items alone keep the build
 * back, each one's delivery is stamped the first time (`afkItemSubject`,
 * AFK-14846): the time the next release's hold names.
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
  /** Stamps a subject, as `woken` reads it: where Delivery items alone hold the build, each delivery's `afkItemSubject` once (AFK-14846). */
  stamp?: (subject: string) => Promise<void>;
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
  // A Delivery item on a mate holds it until it is answered, bar one on a terraform-job (AFK-15276).
  const held = pick.built ? await prepareHolds(a.product, { target: a.train.target, buildId: pick.built.id, who: AFK_PROMOTION, standing }) : [];
  if (held.length) {
    await stampItems(a.opts, held);
    return true;
  }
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
 * mate in its cluster (AFK-2419), bar a terraform-job's that waits on a
 * person's answer (`personsWaitHolds`), less the card on a release prepared
 * before, which the prepare supersedes. Null where nothing does.
 */
export async function prepareHold(product: Pick<Product, "id">, targetName: string, buildId: string, who: DeliveryAsker, standing?: Hold[]): Promise<Hold | null> {
  return (await prepareHolds(product, { target: targetName, buildId, who, standing }))[0] ?? null;
}

/**
 * Every hold `prepareHold` reads as refusing the prepare, in order, the
 * first being the one it names (AFK-14846). `buildId` null reads it for a
 * build not yet prepared, as the next release's hold does: the card on every
 * release prepared before is superseded. `standing` is `holds` on the
 * target, where the caller has read it.
 */
export async function prepareHolds(product: Pick<Product, "id">, at: { target: string; buildId: string | null; who: DeliveryAsker; standing?: Hold[] }): Promise<Hold[]> {
  const superseding = new Set((await preparedReleaseBuilds(product.id)).flatMap((b) => (b.deliveryId && b.id !== at.buildId ? [b.deliveryId] : [])));
  const all = at.standing ?? (await holds(product, at.target));
  return everyHeldAgainst(all.filter((h) => !(h.why === "card" && superseding.has(h.id))), at.who, at.target);
}

/**
 * The holds of `held` where every one is an unanswered Delivery item
 * (AFK-14846: `item` on a card hold), or null where anything else holds too:
 * a running delivery, a tool's call, a role's verdict, an accepted item or
 * a Question naming the delivery.
 */
export function itemsAlone(held: Hold[]): Hold[] | null {
  return held.length && held.every((h) => h.why === "card" && h.item) ? held : null;
}

/**
 * The Delivery items that alone hold afk's prepare of a build not yet
 * prepared on `targetName`, as `afkPrepareHeld` reads them (AFK-14846): null
 * where a hold on the release target keeps it back first (`holdsPrepare`),
 * or anything but such items holds it.
 */
export async function itemsHoldingPrepare(product: Pick<Product, "id">, targetName: string): Promise<Hold[] | null> {
  const standing = await holds(product, targetName);
  if (standing.some(holdsPrepare)) return null;
  return itemsAlone(await prepareHolds(product, { target: targetName, buildId: null, who: AFK_PROMOTION, standing }));
}

/** Stamps each delivery whose Delivery item alone holds afk's prepare, once: the first tick that found it is when it began to hold the release (AFK-14846). */
async function stampItems(opts: AfkPrepareOptions, held: Hold[]): Promise<void> {
  if (!opts.stamp) return;
  for (const h of itemsAlone(held) ?? []) {
    const subject = afkItemSubject(h.id);
    if (!(await opts.woken(subject))) await opts.stamp(subject);
  }
}

/**
 * afk's stamp on a stored Delivery item that alone held its own promotion
 * of a release to the release target (AFK-15253), kind `promote`, once per
 * item and per version that promotion evaluated: the first stamp is the
 * time Releases and the item name, so an item stored again, or a newer
 * release held, starts its own.
 */
export const afkPromoteItemSubject = (itemId: string, version: string): string => `afk-promote-item:${itemId}@${version}`;

/**
 * afk's own evaluation of `targetName` and the stored Delivery items that
 * alone hold its confirming call (AFK-15253): afk's promotion of what
 * staging holds, kept back by items on mates in the target's cluster. Null
 * where no evaluation of afk's stands there (one held for a person or a
 * role's verdict is theirs), or anything but stored items holds it.
 */
export async function itemsHoldingPromotion(product: Pick<Product, "id">, targetName: string): Promise<{ delivery: Delivery; held: Hold[] } | null> {
  const own = (await evaluatedDeliveries(product.id)).find((d) => d.target === targetName && d.job === AFK_PROMOTION_JOB && !d.judgement?.startsWith(HELD) && !d.judgement?.startsWith(VERDICT_WAIT));
  if (!own) return null;
  const held = itemsAlone(everyHeldAgainst(await holds(product, targetName), AFK_PROMOTION, targetName));
  const stored = held?.every((h) => h.item && "stored" in h.item) ? held : null;
  return stored ? { delivery: own, held: stored } : null;
}

/** Whether `targetName` on `product` is the release target this board names. */
function isReleaseTarget(product: Pick<Product, "slug">, targetName: string): boolean {
  const train = releaseTarget();
  return train?.product === product.slug && train.target === targetName;
}

/**
 * Stamps each stored item that alone holds afk's promotion to the release
 * target, once per item and version (AFK-15253): called where afk's
 * confirming call on `targetName` was held, so the first stamp is the tick
 * that found it holding. Nothing for any other target.
 */
export async function stampPromotionItems(product: Pick<Product, "id" | "slug">, targetName: string, opts: { woken: (subject: string) => Promise<boolean>; stamp: (subject: string) => Promise<void> }): Promise<void> {
  if (!isReleaseTarget(product, targetName)) return;
  const found = await itemsHoldingPromotion(product, targetName);
  for (const h of found?.held ?? []) {
    const subject = afkPromoteItemSubject((h.item as { stored: string }).stored, found!.delivery.version);
    if (!(await opts.woken(subject))) await opts.stamp(subject);
  }
}

/** A hold on the release target that keeps a prepare wake back: a delivery, a tool's call, or a prepare's own `release` landing on afk-deploy (AFK-5658). */
const holdsPrepare = (h: Hold) => h.why === "delivery" || h.why === "tool" || (h.why === "landing" && h.by.ref === "release");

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
