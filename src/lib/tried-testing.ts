import { FIRST_GUESS, projectCellSliced, type CellInput } from "./projection";
import type * as OrderHorizon from "./order-horizon";

/**
 * A tried pace made slow, for a case of a run of presses (AFK-11366): while
 * `todos` is above 0, each is worked out after a schedule of a cell of that
 * many todos, as one at a low pace on a busy cell took hundreds of
 * milliseconds of the slicer's turns, and dropped with it: about 40 ms at
 * 1,000 todos and 400 ms at 4,000. A case mocks `order-horizon` with
 * `slowTried`.
 */
export const heavy = { todos: 0 };

/** An unpaced cell of `n` todos, whose schedule takes the slicer's turns in proportion. */
function cellOf(n: number): CellInput {
  const refs = Array.from({ length: n }, (_, i) => `H${i}`);
  return {
    now: new Date().toISOString(),
    slots: 3,
    products: [{ productId: "h", clientId: "h", rows: [{ key: "h", placed: true, todos: refs.map((ref) => ({ ref, inEpic: true })) }], open: new Set(refs), pace: { perDay: null }, averages: FIRST_GUESS }],
  };
}

/** The module with its `triedSchedule` slowed while `heavy.todos` is above 0. */
export function slowTried(real: typeof OrderHorizon): typeof OrderHorizon {
  const triedSchedule: typeof real.triedSchedule = async (schedules, productId, perDay, signal) => {
    if (heavy.todos > 0) await projectCellSliced(cellOf(heavy.todos), undefined, signal);
    return await real.triedSchedule(schedules, productId, perDay, signal);
  };
  return { ...real, triedSchedule };
}
