import { closureCounts, roadmapMilestoneFacts } from "./store/bound/roadmap";
import type { RoadmapMilestoneFacts } from "./store/roadmap";
import type { RoadmapJourneyStanding, RoadmapMilestone } from "./domain/role-pages";
import { journeyLines, journeysNamed } from "./journey-lines";
import { readJourneys } from "./journeys-read";
import type { OrderRow, RowCounts } from "./order";
import type { Orders } from "./order-read";
import { keptOrders } from "./plan-kept";
import { remember } from "./read-memo";

/**
 * The roadmap's list of milestones (AFK-12522, P2 of AFK-12504's plan): the
 * product's milestones in the roadmap's order, as the Roadmap card on the
 * product manager page shows them and What to place next will. The open ones
 * come from the orders Plan's kept reading was worked out from, the
 * journeys' standings from Journeys' own read, and only the milestones
 * themselves, with their criteria and roadmap positions, and a reached
 * one's needs, are read here.
 */

/** A reached milestone's own closure, by status: what Plan's bar would have drawn as it closed. */
export type ReachedCounts = ReadonlyMap<string, RowCounts>;

/** What the list is worked out from: pure, so each state a row can show is tested without a store. */
export interface RoadmapInput {
  facts: readonly RoadmapMilestoneFacts[];
  /** The product's order rows, as Plan reads them. */
  rows: readonly Pick<OrderRow, "kind" | "state" | "todoId" | "place" | "counts">[];
  /** The open milestones that have held work (`Orders.heldWork`). */
  heldWork: ReadonlySet<string>;
  reached: ReachedCounts;
  /** Each journey's standing by ref, in Journeys' order. */
  journeys: ReadonlyMap<string, RoadmapJourneyStanding>;
}

/** Where each kind of row falls in the list: reached, placed, Not placed yet, iced, then waiting for work. */
const GROUP = { reached: 0, placed: 1, not_placed: 2, iced: 3, waiting: 4 } as const;

/** Any of the row's todos on Activity, proofs included. */
function running(counts: RowCounts): boolean {
  return counts.running > 0 || counts.proofRunning > 0;
}

/** The roadmap's order: a written position first, lowest first, then filing order. */
function byRoadmap(a: RoadmapMilestoneFacts, b: RoadmapMilestoneFacts): number {
  const pa = a.roadmapPosition ?? Number.POSITIVE_INFINITY;
  const pb = b.roadmapPosition ?? Number.POSITIVE_INFINITY;
  return pa - pb || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
}

/** A milestone placed in the list: its group, its place within the group, and its row. */
interface Listed {
  m: RoadmapMilestoneFacts;
  group: number;
  at: number;
  line: RoadmapMilestone;
}

type Base = Pick<RoadmapMilestone, "ref" | "title" | "journeys">;
type FoundRow = { row: RoadmapInput["rows"][number]; i: number };

/** Plan's row state, as where a milestone with work in it stands. */
const KIND_OF = { placed: "placed", iced: "iced", held: "not_placed" } as const;

/**
 * An open milestone with no row of its own, as one a placed journey's row holds since its Journey: line names it:
 * read as held, waiting for work where it never held any, with nothing to count.
 */
function rowlessListed(m: RoadmapMilestoneFacts, base: Base, heldWork: ReadonlySet<string>): Listed {
  const kind = heldWork.has(m.id) ? "not_placed" : "waiting";
  return { m, group: GROUP[kind], at: Number.POSITIVE_INFINITY, line: { ...base, stands: { kind }, status: null } };
}

/** An open milestone, by the row Plan holds it in. */
function openListed(m: RoadmapMilestoneFacts, base: Base, { row, i }: FoundRow, heldWork: ReadonlySet<string>): Listed {
  if (row.state === "held" && !heldWork.has(m.id)) return { m, group: GROUP.waiting, at: 0, line: { ...base, stands: { kind: "waiting" }, status: null } };
  const kind = KIND_OF[row.state];
  const counts = { ...row.counts };
  const stands: RoadmapMilestone["stands"] = running(counts) ? { kind: "under_way" } : { kind };
  return { m, group: GROUP[kind], at: kind === "placed" ? (row.place ?? i) : i, line: { ...base, stands, status: counts } };
}

export function roadmapMilestones(input: RoadmapInput): RoadmapMilestone[] {
  const journeyRefs = [...input.journeys.keys()];
  const rowOf = new Map(input.rows.flatMap((r, i) => (r.kind === "milestone" && r.todoId ? [[r.todoId, { row: r, i }] as const] : [])));
  const listed = input.facts.map((m): Listed => {
    const base = { ref: m.ref, title: m.title, journeys: journeysNamed(m.criteria, journeyRefs).map((ref) => input.journeys.get(ref)!) };
    if (m.state === "open") {
      const found = rowOf.get(m.id);
      return found ? openListed(m, base, found, input.heldWork) : rowlessListed(m, base, input.heldWork);
    }
    const line: RoadmapMilestone = { ...base, stands: { kind: "reached", at: m.closedAt ?? m.createdAt }, status: input.reached.get(m.id) ?? null };
    return { m, group: GROUP.reached, at: 0, line };
  });
  // Reached and waiting ones in the roadmap's order; the rest in Plan's.
  const byRoadmapOrder = (g: number) => g === GROUP.reached || g === GROUP.waiting;
  return listed.sort((a, b) => a.group - b.group || (byRoadmapOrder(a.group) ? byRoadmap(a.m, b.m) : a.at - b.at)).map((l) => l.line);
}

/**
 * A reached milestone's bar from its closure's counts: done, and still open as
 * waiting, as `RowCounts` counts them. One whose closure is empty has no bar,
 * so its row reads that no work was in it.
 */
export function reachedStatuses(counts: ReadonlyMap<string, { done: number; open: number }>): ReachedCounts {
  const out = new Map<string, RowCounts>();
  for (const [id, { done, open }] of counts) {
    if (done + open > 0) out.set(id, { done, proof: 0, proofRunning: 0, running: 0, ready: 0, waiting: open });
  }
  return out;
}

/** Each journey's standing on the product, as Journeys' page reads it, remembered as that page's read is. */
async function journeyStandings(productId: string): Promise<Map<string, RoadmapJourneyStanding>> {
  const read = await remember(`journeys ${productId}`, () => readJourneys(productId));
  return new Map((read?.journeys ?? []).map((j) => [j.ref, j.standing.kind]));
}

/**
 * The product's milestones in the roadmap's order. Journeys are read only
 * where a milestone's criteria carry a `Journey:` line, and a reached
 * milestone's needs only where one is reached.
 */
export async function readRoadmapMilestones(productId: string, orders: () => Promise<Orders> = () => keptOrders(productId)): Promise<RoadmapMilestone[]> {
  const facts = await roadmapMilestoneFacts(productId);
  if (facts.length === 0) return [];
  const names = facts.some((m) => journeyLines(m.criteria ?? "").length > 0);
  const [kept, reached, journeys] = await Promise.all([
    orders(),
    closureCounts(facts.filter((m) => m.state === "closed").map((m) => m.id)).then(reachedStatuses),
    names ? journeyStandings(productId) : new Map<string, RoadmapJourneyStanding>(),
  ]);
  return roadmapMilestones({ facts, rows: kept.byProduct.get(productId)?.rows ?? [], heldWork: kept.heldWork, reached, journeys });
}
