import type { Proposal } from "./domain/activity";
import type { Product } from "./domain/products";
import type { ArchitectState, LaneReading, LaneVerdict, PairReading, PartReading } from "./domain/sessions";
import { CHANGE_FLOOR, changeTogether, partsOf, readChanges, type ChangeTogether, type PartFigure } from "./change-together";
import { laneIn, type LaneFigure } from "./line-speed";
import type { QueueRise } from "./landing-speed-types";
import { architectWorld, type ArchitectWorld } from "./architect";
import { architectLaneTask, architectMergeTask } from "./wakes";
import { log } from "./log";

/**
 * The architect's lane and pair checks (AFK-2434, P9 of AFK-2399's plan):
 * when a split or a merge may pay, worked out by code and handed to the
 * architect with its figures.
 *
 * - **The trigger.** The landing-speed reading's tick hands over each repo
 *   whose queue grew while its checks didn't (`queueRose`), and *Check now*
 *   reads every repo by hand.
 * - **The lane** (`laneIn`): under pressure where at least a quarter of at
 *   least 10 busy hours in the last 7 days asked more than it could land in
 *   the hour.
 * - **The rule** (`laneVerdict`, `mergePairs`):
 *   - split only where the lane is under pressure *and* a part of that repo
 *     has a boundary fewer than one recent change in ten crosses;
 *   - under pressure with no such part, the cheaper relief comes first
 *     (path-scoped checks and the queue, AFK-2435 and AFK-2437), and nobody
 *     is woken;
 *   - merge two repos where more than one change in three that touches
 *     either touches both, read by the weekly check whatever the lane.
 * - **Told once.** A lane is told once a spell, keyed by its repo and the
 *   parts that may split. A spell lasts while reads keep finding that key:
 *   found again within a day, it keeps its tell; clear for more than a day,
 *   its return is new and told again (Verification standard 2.17). A merge pair is told once, and again only
 *   after its share has fallen back to a third or under at a check.
 */

/** A lane is under pressure where at least this share of its busy hours were over. */
export const PRESSED_SHARE = 0.25;
/** A lane with fewer busy hours than this in the week judges nothing. */
export const BUSY_FLOOR = 10;
/** A part may split where fewer than this share of the changes touching it cross its boundary. */
export const SPLIT_SHARE = 0.1;
/** Two repos may merge where more than this share of the changes touching either touch both. */
export const MERGE_SHARE = 1 / 3;
/** A lane spell back within this long keeps its tell. */
export const LANE_HOLD_MS = 24 * 3_600_000;
/** The lane read: the trailing week. */
export const LANE_WINDOW_MS = 7 * 24 * 3_600_000;

/** A lane figure as the verdict carries it. */
export function laneReading(l: LaneFigure, queue: LaneReading["queue"]): LaneReading {
  return {
    repo: l.repo,
    busyHours: l.busyHours,
    over: l.over,
    peak: l.peak,
    holdMs: l.holdMs,
    queue,
    pressed: l.busyHours >= BUSY_FLOOR && l.over / l.busyHours >= PRESSED_SHARE,
  };
}

const partReading = (f: PartFigure): PartReading => ({ ...f.part, touching: f.touching, crossed: f.crossed });

/** Whether a part's boundary is clean enough to split along: enough changes touch it, and fewer than one in ten of them cross it. */
export function cleanBoundary(f: { touching: number; crossed: number }): boolean {
  return f.touching >= CHANGE_FLOOR && f.crossed / f.touching < SPLIT_SHARE;
}

/**
 * The rule on one lane: what may split, or whether the cheaper relief comes
 * first. A part is a deployable of the lane's repo, never the repo itself.
 */
export function laneVerdict(lane: LaneReading, together: ChangeTogether, at: string): LaneVerdict {
  const parts = together.parts.filter((f) => f.part.repo === lane.repo && f.part.dir !== null).map(partReading);
  const split = lane.pressed ? parts.filter(cleanBoundary) : [];
  return { at, lane, changes: together.changes, split, relief: lane.pressed && split.length === 0, parts };
}

/** The repo pairs over a third: what may merge. */
export function mergePairs(together: ChangeTogether): PairReading[] {
  return together.pairs
    .filter((p) => p.a.kind === "repo" && p.b.kind === "repo" && p.either >= CHANGE_FLOOR && p.both / p.either > MERGE_SHARE)
    .map((p) => ({ a: p.a.repo, b: p.b.repo, either: p.either, both: p.both }));
}

/** A pair's key, the same whichever way round. */
export const pairKey = (p: { a: string; b: string }) => [p.a, p.b].sort().join("+");

/** What a lane's tell is keyed by: its repo and the parts that may split. */
export const laneKey = (v: LaneVerdict) => [v.lane.repo, ...v.split.map((p) => p.key).sort()].join("|");

/**
 * Whether this verdict was already told in the spell it continues: its key
 * was told, and last found within the hold. `laneToldAt` is when a read last
 * found that key, so reads that find the lane clear never stretch a spell,
 * and a full lane back after more than a day clear is new (2.17).
 */
export function laneTold(state: Pick<ArchitectState, "laneToldKey" | "laneToldAt"> | null, v: LaneVerdict, now: Date): boolean {
  if (!state?.laneToldKey || state.laneToldKey !== laneKey(v) || !state.laneToldAt) return false;
  return now.getTime() - Date.parse(state.laneToldAt) <= LANE_HOLD_MS;
}

/** What the lane and pair checks need of the world beyond the rule, which the suite scripts. */
export interface LaneWorld {
  product: (id: string) => Promise<Product | null>;
  /** Whether the product's Architecture is accepted. */
  accepted: (productId: string) => Promise<boolean>;
  lanes: (productId: string, from: Date, to: Date) => Promise<LaneFigure[]>;
  /** What changes together on the product, read from its shape at main and git on afk's remote. */
  together: (product: Product) => Promise<ChangeTogether>;
  state: (productId: string) => Promise<ArchitectState | null>;
  stampLane: (productId: string, at: string, lane: LaneVerdict, told: string | null) => Promise<void>;
  stampPairs: (productId: string, pairs: readonly PairReading[], told: readonly string[]) => Promise<void>;
  /** The architect's own proposals still open on the product. */
  openProposals: (productId: string) => Promise<Proposal[]>;
  tell: ArchitectWorld["tell"];
}

export const laneWorld: LaneWorld = {
  product: async (id) => (await import("./store/bound/products")).getProduct(id),
  accepted: async (productId) => !!(await (await import("./architect")).acceptedArchitecture(productId)),
  lanes: async (productId, from, to) => {
    const db = { ...(await import("./store/bound/line-speed")) };
    return laneIn({ laneHours: db.laneHours }, { from, to }, [productId]);
  },
  together: async (product) => {
    const db = { ...(await import("./store/bound/line-speed")) };
    const { readShape } = await import("./shape");
    const { bareRepoPath } = await import("./git-remote");
    const repos = product.repos.map((r) => r.name);
    const [shape, landed] = await Promise.all([readShape(product), db.landedShas(product.id, 1_000)]);
    const { changes } = await readChanges(landed, (repo) => bareRepoPath(product.slug, repo));
    return changeTogether(partsOf(repos, shape.items), changes);
  },
  state: async (productId) => (await import("./store/bound/architect")).getArchitectState(productId),
  stampLane: async (...a) => (await import("./store/bound/architect")).stampArchitectLane(...a),
  stampPairs: async (...a) => (await import("./store/bound/architect")).stampArchitectPairs(...a),
  openProposals: async (productId) => (await (await import("./store/bound/proposals")).listProposals(productId)).filter((p) => p.state === "open" && p.fromJob === "architect"),
  tell: (...a) => architectWorld.tell(...a),
};

export type LaneResult =
  | { ran: false; why: string }
  | { ran: true; verdict: LaneVerdict; told: boolean; why?: string };

/** Whether the architect reads this product's lanes and pairs: on, with its Architecture accepted. */
async function ready(world: LaneWorld, productId: string): Promise<{ product: Product } | { why: string }> {
  const product = await world.product(productId);
  if (!product) return { why: "no such product" };
  if (!product.rolesOn.includes("architect")) return { why: "the architect is off on this product" };
  if (!(await world.accepted(productId))) return { why: "nothing accepted yet: the architect gates nothing until its baseline is" };
  return { product };
}

/**
 * One lane check on one repo: the lane over the last 7 days, what changes
 * together, the verdict recorded, and the architect told where a part may
 * split and this spell hasn't been told. `queue` is the reading's rise, null
 * by hand.
 */
export async function runLaneCheck(productId: string, repo: string, queue: LaneReading["queue"], now: Date, world: LaneWorld = laneWorld): Promise<LaneResult> {
  const r = await ready(world, productId);
  if ("why" in r) return { ran: false, why: r.why };
  const at = now.toISOString();
  const figure = (await world.lanes(productId, new Date(now.getTime() - LANE_WINDOW_MS), now)).find((l) => l.repo === repo) ?? {
    productId,
    repo,
    busyHours: 0,
    over: 0,
    peak: 0,
    holdMs: null,
  };
  const lane = laneReading(figure, queue);
  // What changes together is read only for a lane under pressure: it walks git.
  const together = lane.pressed ? await world.together(r.product) : { changes: 0, parts: [], pairs: [] };
  const verdict = laneVerdict(lane, together, at);
  const before = await world.state(productId);
  if (verdict.split.length === 0) {
    await world.stampLane(productId, at, verdict, null);
    return { ran: true, verdict, told: false, why: verdict.relief ? "no part has a clean boundary: the cheaper relief comes first" : "the lane isn't under pressure" };
  }
  if (laneTold(before, verdict, now)) {
    // Found again: the spell goes on from this read.
    await world.stampLane(productId, at, verdict, laneKey(verdict));
    return { ran: true, verdict, told: false, why: "the architect was already told of this lane" };
  }
  if ((await world.openProposals(productId)).some((p) => p.figures?.kind === "split" && p.figures.lane.repo === repo)) {
    // The waiting split answers it; a key it was told under stays found.
    await world.stampLane(productId, at, verdict, before?.laneToldKey === laneKey(verdict) ? laneKey(verdict) : null);
    return { ran: true, verdict, told: false, why: "a split of this repo already waits in the Inbox" };
  }
  const how = await world.tell(productId, "architect_lane", "Lane full", architectLaneTask(verdict));
  // Words nothing will say leave it untold, so the next tick tries again.
  await world.stampLane(productId, at, verdict, how === "dropped" ? null : laneKey(verdict));
  return { ran: true, verdict, told: how !== "dropped", ...(how === "dropped" ? { why: "the architect couldn't be told" } : {}) };
}

/** The reading's tick: each repo whose queue grew while its checks didn't, on a product whose architect reads it. */
export async function checkLanes(rises: readonly QueueRise[], now: Date, world: LaneWorld = laneWorld): Promise<LaneResult[]> {
  const out: LaneResult[] = [];
  for (const r of rises) {
    try {
      out.push(await runLaneCheck(r.productId, r.repo, { nowMs: r.nowMs, thenMs: r.thenMs }, now, world));
    } catch (e) {
      log.error("architect-lane", `the lane check on ${r.repo} failed`, e);
    }
  }
  return out;
}

export type PairResult = { ran: false; why: string } | { ran: true; pairs: PairReading[]; told: PairReading[] };

/**
 * The weekly check's pair read: repo pairs changing together in more than
 * one change in three, each told once until it falls back, and none while
 * the architect's merge of it waits in the Inbox.
 */
export async function runPairCheck(productId: string, world: LaneWorld = laneWorld): Promise<PairResult> {
  const r = await ready(world, productId);
  if ("why" in r) return { ran: false, why: r.why };
  if (r.product.repos.length < 2) {
    await world.stampPairs(productId, [], []);
    return { ran: true, pairs: [], told: [] };
  }
  const pairs = mergePairs(await world.together(r.product));
  const before = new Set((await world.state(productId))?.pairsTold ?? []);
  const waiting = new Set(
    (await world.openProposals(productId)).flatMap((p) => (p.figures?.kind === "merge" ? [pairKey(p.figures.pair)] : [])),
  );
  const fresh = pairs.filter((p) => !before.has(pairKey(p)) && !waiting.has(pairKey(p)));
  let told: PairReading[] = [];
  if (fresh.length) {
    const how = await world.tell(productId, "architect_merge", "Repos change together", architectMergeTask(fresh));
    if (how !== "dropped") told = fresh;
  }
  // A pair told stays told while it stands; one fallen back is forgotten, so its return is new.
  const still = pairs.map(pairKey).filter((k) => before.has(k) || told.some((t) => pairKey(t) === k));
  await world.stampPairs(productId, pairs, still);
  return { ran: true, pairs, told };
}

/** *Check now*'s lane read: every repo with a lander, by hand. */
export async function checkLanesByHand(product: Product, now: Date, world: LaneWorld = laneWorld): Promise<LaneResult[]> {
  const out: LaneResult[] = [];
  for (const repo of product.repos.filter((r) => r.lander)) out.push(await runLaneCheck(product.id, repo.name, null, now, world));
  return out;
}
