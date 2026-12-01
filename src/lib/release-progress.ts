import type { ReleaseGate, ReleaseGateMark, ReleaseMove, ReleaseRow } from "./domain/releases";
import { ago } from "./run-status";

/* ---------------------------------------------------------------------------
 * Where one of Releases' rows of places has got to (AFK-2012), read once
 * for every view that sums a row up: a todo's journey, Overview's Releases
 * card and the move sheet. Pure and browser-safe: it reads the row as
 * `readReleases` hands it over, its places named as the row has them.
 * ------------------------------------------------------------------------- */

/** A version as a row shows it: a commit short, anything else whole. */
export function shownVersion(version: string, commit: boolean): string {
  return commit ? version.slice(0, 7) : version;
}

/** The furthest place on the row that holds a version, or null where none does. */
export function furthestHeld(row: Pick<ReleaseRow, "cells">): number | null {
  for (let i = row.cells.length - 1; i >= 0; i--) if (row.cells[i].version) return i;
  return null;
}

/** A mark's weight, so a line wears its gates' most pressing one. */
const LEAD: Record<ReleaseGateMark, number> = { you: 3, "under-way": 2, "not-yet": 1, met: 0 };

/** A move's gates not met yet, in their order. */
export function waitingGates(move: Pick<ReleaseMove, "gates">): ReleaseGate[] {
  return move.gates.filter((g) => g.mark !== "met");
}

/** The most pressing mark of a move's gates not met; under way where every one is. */
export function leadMark(move: Pick<ReleaseMove, "gates">): ReleaseGateMark {
  const waiting = waitingGates(move);
  return waiting.length ? waiting.reduce<ReleaseGateMark>((a, g) => (LEAD[g.mark] > LEAD[a] ? g.mark : a), "not-yet") : "under-way";
}

/** One version on its way along a row. */
export interface Moving {
  /** `moves[index]`, from `places[index]` to `places[index + 1]`. */
  index: number;
  version: string;
  shown: string;
  /** The place it moves to, as the row names it. */
  to: string;
  waiting: ReleaseGate[];
  mark: ReleaseGateMark;
  /** The stored card a gate of it waits on, where one does. */
  card: string | null;
}

/** Every version on its way along a row, nearest the workshop first. */
export function movesOn(row: Pick<ReleaseRow, "moves" | "places">): Moving[] {
  return row.moves.flatMap((m, index): Moving[] => {
    // A version nobody asked to deliver isn't on its way (AFK-1803).
    if (!m.version || m.unasked) return [];
    return [
      {
        index,
        version: m.version,
        shown: shownVersion(m.version, m.commit),
        to: row.places[index + 1]?.name ?? "its next place",
        waiting: waitingGates(m),
        mark: leadMark(m),
        card: m.gates.find((g) => g.card)?.card ?? null,
      },
    ];
  });
}

/** Where a row has got: its furthest place holding a version, and the first version on its way. */
export interface RowProgress {
  /** The furthest place holding a version, as the row names it, or null where none does. */
  place: string | null;
  /** Its version as shown, or null where none is held. */
  version: string | null;
  next: Moving | null;
}

export function rowProgress(row: Pick<ReleaseRow, "cells" | "moves" | "places">): RowProgress {
  const at = furthestHeld(row);
  const cell = at === null ? null : row.cells[at];
  return {
    place: at === null ? null : (row.places[at]?.name ?? null),
    version: cell?.version ? shownVersion(cell.version, cell.commit) : null,
    next: movesOn(row)[0] ?? null,
  };
}

/**
 * Gates being read again (AFK-1672), on a move and on its sheet (AFK-4290):
 * when the reading shown was taken, or that the first is on its way.
 */
export function refreshingWords(r: NonNullable<ReleaseMove["refreshing"]>): string {
  return r.readAt ? `read ${ago(r.readAt)} · refreshing` : "reading gates…";
}
