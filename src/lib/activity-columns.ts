import { activityWord } from "./domain/activity";
import {
  ACTIVITY_CAPPED_COLUMNS,
  ACTIVITY_COLUMN_CAP,
  type ActivityAsk,
  type ActivityBoard,
  type ActivityColumnCount,
  type ActivityTodoCard,
} from "./domain/route-contracts";
import type { ActivityCardState, ActivityColumn, ActivityWord } from "./domain/todos";
import { ACTIVITY_COLUMNS } from "./activity-order";
import { landingWord } from "./landing-words";
import { verifyRoundWord } from "./verify-words";

/** Its wait over and nothing holding it but a slot (AFK-4932): its Do resumes by itself once one frees. */
export function resumesBySlot(card: ActivityTodoCard): boolean {
  return card.queued !== null && !card.queued.heldBy;
}

/**
 * Where the word at a card's band's end comes from (AFK-563): `activityWord`'s
 * key, which the page words; a card in Verifying's round (AFK-1747); or a
 * card whose Do sleeps on its landing's place (AFK-2291). The page's
 * `cardWord` draws it, and a column's count of `queued` reads it, so the two
 * never disagree (AFK-11914).
 */
export type CardWordPick =
  | { kind: "word"; key: ActivityWord }
  | { kind: "round"; text: string; live: boolean }
  | { kind: "landing"; text: string; className: string }
  | null;

export function cardWordPick(card: ActivityTodoCard, state: ActivityCardState = card.state): CardWordPick {
  const key = activityWord(state, card.column, card.session?.status ?? null, resumesBySlot(card));
  if (key === "queued") return { kind: "word", key };
  const round = card.column === "verifying" ? verifyRoundWord(card.todo, card.verify) : null;
  if (round) return { kind: "round", ...round };
  const landed = card.landing ? landingWord(card.landing, card.column) : null;
  if (landed) return { kind: "landing", ...landed };
  return key && { kind: "word", key };
}

/** Whether a card's word reads `queued`: a Do that resumes once a slot frees, or in Landing a landing queued on the lander (AFK-4932). */
export function readsQueued(card: ActivityTodoCard): boolean {
  const pick = cardWordPick(card);
  return pick?.kind === "word" ? pick.key === "queued" : pick?.kind === "landing" && pick.text === "queued";
}

/** Each column's whole count and its queued, over `cards`. */
export function columnCounts(cards: ActivityTodoCard[]): Record<ActivityColumn, ActivityColumnCount> {
  const counts = Object.fromEntries(ACTIVITY_COLUMNS.map((c) => [c, { count: 0, queued: 0 }])) as Record<ActivityColumn, ActivityColumnCount>;
  for (const card of cards) {
    const column = counts[card.column];
    column.count++;
    if (readsQueued(card)) column.queued++;
  }
  return counts;
}

/**
 * What a look at `/api/activity` asks beside its cards (AFK-11914), or null
 * where it asks for every card, as a bare GET and a tab on the release before
 * do. A limit under the cap, or one that isn't a whole number, is the cap.
 */
export function askOf(url: URL): ActivityAsk | null {
  if (url.searchParams.get("columns") !== ACTIVITY_CAPPED_COLUMNS) return null;
  const products = url.searchParams.get("products");
  const limits: ActivityAsk["limits"] = {};
  for (const part of (url.searchParams.get("limits") ?? "").split(",")) {
    const asked = limitOf(part);
    if (asked) limits[asked.column] = asked.limit;
  }
  return { products: products ? products.split(",").filter(Boolean) : null, limits, todo: url.searchParams.get("todo") || null };
}

/** One `column:n` of a look's `limits`, or null where it names no column or asks no more than the cap. */
function limitOf(part: string): { column: ActivityColumn; limit: number } | null {
  const [column, n] = part.split(":");
  const limit = Number(n);
  if (!(ACTIVITY_COLUMNS as readonly string[]).includes(column)) return null;
  return Number.isSafeInteger(limit) && limit > ACTIVITY_COLUMN_CAP ? { column: column as ActivityColumn, limit } : null;
}

/**
 * The board as one capped look asks for it (AFK-11914): the cards of the
 * asked products alone, each column cut at its limit, and a column holding
 * the `todo` card past it sent through that card. Every figure is read from
 * the cards before the cut: each column's count and queued, and the filter's
 * products, which stay every product on the board with its whole count.
 * `cards` must be in the line's order, as the route sorts them.
 */
export function capColumns(board: ActivityBoard, ask: ActivityAsk): ActivityBoard {
  const products = ask.products && new Set(ask.products);
  const scoped = products ? board.cards.filter((c) => products.has(c.product.id)) : board.cards;
  const limit = Object.fromEntries(
    ACTIVITY_COLUMNS.map((column) => {
      const own = Math.max(ACTIVITY_COLUMN_CAP, ask.limits[column] ?? 0);
      const at = ask.todo === null ? -1 : scoped.filter((c) => c.column === column).findIndex((c) => c.todo.ref === ask.todo);
      return [column, Math.max(own, at + 1)];
    }),
  ) as Record<ActivityColumn, number>;
  const sent = Object.fromEntries(ACTIVITY_COLUMNS.map((c) => [c, 0])) as Record<ActivityColumn, number>;
  const cards = scoped.filter((c) => sent[c.column]++ < limit[c.column]);
  return { ...board, cards, columns: columnCounts(scoped) };
}
