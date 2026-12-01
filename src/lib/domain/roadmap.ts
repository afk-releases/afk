import type { Epic } from "./todos";

/**
 * The Plan's rows as the store keeps them (AFK-1316, AFK-3594): a row's key
 * and spot, what a person or a session did to it, and how the order names an
 * epic and an exploration, in the model (AFK-8887) so the store reads them
 * without reaching above itself. `order.ts` orders the rows.
 */

/** The key a row is stored and found under, unique within a product. */
export type RowKey = string;

/** Where a placement goes in the hand order: the end, the front, or just ahead of another row. */
export type RowSpot = "end" | "front" | { before: RowKey };

/** What a person did to one row, as `roadmap_rows` keeps it. */
export interface Placement {
  productId: string;
  key: RowKey;
  /** Where it sits in the hand order, ascending; null while it isn't in it. */
  position: number | null;
  /** When it was first placed. */
  placedAt: string | null;
  icedAt: string | null;
  /** Who last placed or unplaced it (AFK-1190): null for a move made before that was kept. */
  movedBy?: RowMover | null;
  movedAt?: string | null;
  /** Why the product manager moved it back, kept until anyone moves it again. */
  movedBackWhy?: string | null;
  /** The exploration that placed it, and the person's answer it acted on (AFK-3594). */
  movedBySessionId?: string | null;
  movedOnAnswer?: string | null;
}

/**
 * Who moves a row: a person by hand, the product manager (AFK-1190), or an
 * exploration on a person's answer to its placing question (AFK-3594).
 */
export type RowMover = "person" | "product_manager" | "exploration";

/** Who a placing or unplacing is by, with the why where it moves the row back. */
export interface RowMove {
  by: RowMover;
  why?: string | null;
  /** The exploration that placed it, where `by` is one (AFK-3594). */
  sessionId?: string | null;
  /** The answer it placed on: a stored question's id, or `event:<seq>` for a live card's. */
  answer?: string | null;
}

/** What the order needs to know of an epic. */
export type OrderEpic = Pick<Epic, "id" | "ref" | "productId" | "title" | "label" | "colour" | "creatorSessionId">;

/** An exploration, as a todo's filer is named by it. */
export interface OrderExploration {
  id: string;
  ref: string | null;
  title: string;
}

/** An exploration as the store reads it, with where it is attached, which says what a reader must see to read its name (AFK-2365). */
export interface ScopedExploration extends OrderExploration {
  altitude: "product" | "client";
  attachId: string;
}
