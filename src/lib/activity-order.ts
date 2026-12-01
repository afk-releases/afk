import type { ActivityTodoCard } from "./domain/route-contracts";
import type { ActivityColumn } from "./domain/todos";

/**
 * The seven columns, left to right (AFK-573): the two holds, read first, then
 * the flow — Building → Verifying → Landing → Proving → Done (AFK-1747,
 * AFK-2290).
 */
export const ACTIVITY_COLUMNS = [
  "needs_you",
  "blocked",
  "building",
  "verifying",
  "landing",
  "proving",
  "done",
] as const satisfies readonly ActivityColumn[];

/**
 * The whole board in one order: across the columns, then within each.
 *
 * A Do's column is **longest-in-it first** — one rule, no groups, so a parked
 * card floats up on its own (it has by definition sat longest) and nothing
 * re-sorts under you while you read. Done takes two rules instead, and the nag
 * is why: **unpushed first, then newest closed**, so a card still holding
 * commits cannot sink under work that landed clean.
 *
 * **Cards at work come before queued ones** (AFK-4932). A queued card is one
 * whose Do resumes by itself once a slot frees (its `queued`, with no need
 * holding it), and it sits in the column it resumes into after that
 * column's other cards, in the order the ready sweep revives them: incidents
 * first, oldest mark first, then by when the wait ended, as `listDueRests`
 * orders them (`COALESCE(rest_at, wait_met_at, on_activity_at)`), oldest
 * filed among equals.
 *
 * **Landing draws in the lander's order** (AFK-5129), never by when a card
 * went quiet, so a Do that wakes and parks again keeps its place. The running
 * landings come first, head first in each train's order (`train`), then the
 * queued ones by their place (`ahead`, which counts in the lander's own
 * `QUEUE_ORDER`, a red check's fix first, then an incident's), repos
 * interleaved by place, nearest first, and product, repo and landing between
 * cards at the same place. The
 * column's cards with no place on the lander follow by the rules above.
 *
 * Sorted on the server rather than in the component because the order is a
 * fact about the board, and a client that re-derived it would be a second
 * place able to disagree about what "longest" means.
 */
export function inLineOrder(a: ActivityTodoCard, b: ActivityTodoCard): number {
  const column = ACTIVITY_COLUMNS.indexOf(a.column) - ACTIVITY_COLUMNS.indexOf(b.column);
  if (column !== 0) return column;
  if (a.column === "done") {
    const holding = (c: ActivityTodoCard) => ((c.unpushed?.count ?? 0) > 0 ? 0 : 1);
    return holding(a) - holding(b) || b.enteredAt.localeCompare(a.enteredAt);
  }
  const la = onLander(a);
  const lb = onLander(b);
  if (la || lb) {
    if (!la) return 1;
    if (!lb) return -1;
    return landerOrder(la, lb, a, b);
  }
  const qa = queuedForSlot(a);
  const qb = queuedForSlot(b);
  if (qa !== qb) return qa ? 1 : -1;
  if (qa) return reviveOrder(a, b);
  return a.enteredAt.localeCompare(b.enteredAt);
}

type InFlight = NonNullable<ActivityTodoCard["landing"]> & { state: "queued" | "running" };

/** A Landing card's landing while the lander holds it, queued or running; null for any other card. */
function onLander(card: ActivityTodoCard): InFlight | null {
  const l = card.landing;
  return card.column === "landing" && l && (l.state === "queued" || l.state === "running") ? (l as InFlight) : null;
}

/** The lander's order between two landings in flight: the running first by train place, then the queued by place, then a fixed order. */
function landerOrder(la: InFlight, lb: InFlight, a: ActivityTodoCard, b: ActivityTodoCard): number {
  const stage = (l: InFlight) => (l.state === "running" ? 0 : 1);
  const place = (l: InFlight) => (l.state === "running" ? (l.train ?? 0) : l.ahead);
  return (
    stage(la) - stage(lb) ||
    place(la) - place(lb) ||
    a.product.name.localeCompare(b.product.name) ||
    la.repo.localeCompare(lb.repo) ||
    la.id.localeCompare(lb.id)
  );
}

/** Whether a card's Do resumes by itself once a slot frees: its wait over, nothing live, and no need holding it. */
function queuedForSlot(card: ActivityTodoCard): boolean {
  return card.queued !== null && !card.queued.heldBy;
}

/** The ready sweep's revive order between two queued cards: incidents first by their mark, then the longest due. */
function reviveOrder(a: ActivityTodoCard, b: ActivityTodoCard): number {
  const ia = a.todo.incidentAt;
  const ib = b.todo.incidentAt;
  if (ia !== null || ib !== null) {
    if (ia === null) return 1;
    if (ib === null) return -1;
    if (ia !== ib) return ia.localeCompare(ib);
  }
  const due = (c: ActivityTodoCard) => c.todo.restAt ?? c.todo.waitMetAt ?? c.todo.onActivityAt ?? "";
  return Date.parse(due(a)) - Date.parse(due(b)) || a.todo.createdAt.localeCompare(b.todo.createdAt);
}
