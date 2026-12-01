import type { PlanPayload, PlanRow } from "./plan-rows";

/** What a move reads of a row: folded or not (AFK-4525), its todos are no part of it. */
type MovedRow = Pick<PlanRow, "key" | "state" | "since">;
/** What a move reads of the page: its rows and upkeep's share. */
type Moved = { rows: MovedRow[]; upkeep: Pick<PlanPayload["upkeep"], "share"> };

/**
 * A move in Plan (AFK-3592) as the page shows it before the server answers (AFK-1597).
 * The POST's answer is the page afresh, but that is the write, a sweep's start
 * and a full read away, so the page moves the rows at once to where the move
 * sends them and holds them there until it lands.
 */

/** A row's key, or a selection's keys in page order, which move as a block (AFK-1510). */
export type PlanKeys = string | string[];
/** One POST to `/api/products/[id]/plan` from Plan, as its route takes it:  */
export type PlanMove =
  | { place: PlanKeys; before?: string | "top" }
  | { unplace: PlanKeys }
  | { ice: PlanKeys; on: boolean }
  | { share: number };

/** A move in flight: the page as it will read, the rows it moves, and what they say until the answer. */
export interface PendingMove<P extends Moved = PlanPayload> {
  data: P;
  moving: string[];
  word: "Moving…" | "Thawing…";
}

const listOf = (keys: PlanKeys) => (typeof keys === "string" ? [keys] : keys);

/**
 * The page with the move made, as far as the page can know it. It sorts as
 * `readOrders` does: your order by hand, Not placed yet newest first, Iced
 * oldest first, each by key after that. A thaw stays where it is, since the
 * page doesn't know where the row was placed before; nor can it know the
 * rows a held row's outside needs bring in ahead of it (AFK-1375), which
 * come with the answer.
 */
export function projectMove<P extends Moved>(data: P, move: PlanMove): PendingMove<P> {
  if ("share" in move) return { data: { ...data, upkeep: { ...data.upkeep, share: move.share } } as P, moving: [], word: "Moving…" };
  if ("ice" in move && !move.on) return { data, moving: listOf(move.ice), word: "Thawing…" };
  const keys = listOf("place" in move ? move.place : "unplace" in move ? move.unplace : move.ice);
  const moved = keys.flatMap((k) => data.rows.filter((r) => r.key === k));
  const rest = data.rows.filter((r) => !keys.includes(r.key));
  let placed = rest.filter((r) => r.state === "placed");
  let held = rest.filter((r) => r.state === "held");
  let iced = rest.filter((r) => r.state === "iced");
  if ("place" in move) {
    // Where the route puts them: ahead of the first other placed row for the
    // top, ahead of `before` unless it is the first row moved, else the end.
    const before = move.before === "top" ? placed[0]?.key : move.before !== keys[0] ? move.before : undefined;
    const at = before === undefined ? -1 : placed.findIndex((r) => r.key === before);
    const block = moved.map((r) => ({ ...r, state: "placed" as const }));
    placed = at < 0 ? [...placed, ...block] : [...placed.slice(0, at), ...block, ...placed.slice(at)];
  } else if ("unplace" in move) {
    held = [...held, ...moved.map((r) => ({ ...r, state: "held" as const }))];
  } else {
    iced = [...iced, ...moved.map((r) => ({ ...r, state: "iced" as const }))];
  }
  const bySince = (dir: 1 | -1) => (a: MovedRow, b: MovedRow) => dir * a.since.localeCompare(b.since) || a.key.localeCompare(b.key);
  held.sort(bySince(-1));
  iced.sort(bySince(1));
  return { data: { ...data, rows: [...placed, ...held, ...iced] } as P, moving: keys, word: "Moving…" };
}
