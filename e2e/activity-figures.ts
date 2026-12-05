/**
 * Each column's figures for the cards a still answers `/api/activity` with
 * (AFK-13255): the page draws its headers and every *N more* from the read's
 * `columns` (AFK-11914), so a still that swaps its own cards in answers their
 * figures too, by the route's own rule, rather than the real board's. The
 * stills' cards are the wire's JSON, written as object literals, so they are
 * taken as the cards they stand for.
 */
import { columnCounts } from "../src/lib/activity-columns";
import type { ActivityColumnCount, ActivityTodoCard } from "../src/lib/domain/route-contracts";
import type { ActivityColumn } from "../src/lib/domain/todos";

type Figures = Record<ActivityColumn, ActivityColumnCount>;

/** The figures of a board holding only `cards`. */
export const figuresOf = (cards: readonly object[]): Figures => columnCounts(cards as ActivityTodoCard[]);

/**
 * The real read's figures with `cards` put on the board beside its own: the
 * read sends each column cut at the cap, and its cards lean, so they are
 * never counted again. A read with no figures, which asked for every card,
 * gets none, and the page counts the cards it draws.
 */
export function figuresWith(columns: Figures | undefined, cards: readonly object[]): Figures | undefined {
  if (!columns) return undefined;
  const added = figuresOf(cards);
  return Object.fromEntries(
    Object.entries(columns).map(([column, f]) => [column, { count: f.count + added[column as ActivityColumn].count, queued: f.queued + added[column as ActivityColumn].queued }]),
  ) as Figures;
}
