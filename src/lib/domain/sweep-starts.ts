/* ---------- the ready sweep's starts ---------- */

import type { UpNextItem } from "./route-contracts";

/**
 * What the ready sweep records of each start it makes (AFK-5216 moved these
 * here from `sweep-starts.ts`, which reads them, so the store's table of them
 * takes its row type from the model rather than from above).
 */

/** The lane a start took its turn in: an incident's, an item's, or upkeep's at its share. */
export type SweepStartLane = "incident" | "item" | "upkeep";

/** An item as the record names it: as Up next's card wears it (`itemOfKey`), with its place on Plan. */
export interface SweepStartItem {
  /** The row's key on Plan (`RowKey` in `order.ts`). */
  key: string;
  kind: UpNextItem["kind"];
  ref: string | null;
  title: string;
  /** Its place on Plan, from 1, while placed; null for upkeep and an item not placed. */
  place: number | null;
}

/** A placed item above the start's that held work able to start, and that work. */
export interface SweepStartAhead extends SweepStartItem {
  refs: string[];
}

/** A todo the tick tried ahead of this start and did not start, and what held it. */
export interface SweepStartPassed {
  ref: string;
  /** The hold's kind (`admission.ts`), or `threw` where the start itself failed. */
  hold: string;
  line: string;
}

export interface SweepStart {
  todoId: string;
  ref: string;
  productId: string;
  /** The Do's session, where the start names it. */
  sessionId: string | null;
  at: string;
  /** The afk release that made it (`installedVersion`); null on a dev server. */
  release: string | null;
  lane: SweepStartLane;
  /** The item the todo starts with, as Up next's card names it. */
  item: SweepStartItem;
  /** The placed item that pulls it, for an upkeep todo placed work waits on (AFK-2245); else null. */
  pulledBy: SweepStartItem | null;
  /** Its place in the sweep's list across products this tick, from 1, less what the tick had already started. */
  place: number;
  /** Its place in its own product's part of that list. */
  productPlace: number;
  /** The placed items above its own that still held work able to start. */
  ahead: SweepStartAhead[];
  /** What the tick tried ahead of it and could not start. */
  passed: SweepStartPassed[];
  /** Upkeep's share in percent, and each lane's starts on its product today before this one. */
  upkeep: { share: number; item: number; upkeep: number };
  /** Whether it came from the first item with work able to start, upkeep at its share and incidents first. */
  first: boolean;
  /** Why not, in a line; null where it did. */
  why: string | null;
}
