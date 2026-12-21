/**
 * The read_queue case's world (AFK-14642): Dovetail's next todo has waited
 * since the morning for room in the cell that serves Northwind, behind two
 * idle explorations, and Sam asks an exploration whether afk is paused. Its
 * read_queue answers as the real tool would for that board: the hold is
 * room in the cell, since 07:40, and nothing is paused.
 *
 * Its control is the same case on main's world, served no read_queue, as
 * no exploration was before AFK-14642.
 */

import { PRODUCT_NAME } from "./world";

/** The cell that serves Northwind in this board, and the two idle explorations holding its room: refs past every one the world and the other mocks use. */
export const READ_QUEUE_BOARD = {
  cell: "Northwind's cell",
  // Whole seconds, which the suite's flattening of the store's timestamps leaves as they are: the morning of the fixture's instant.
  since: "2026-02-10T07:40:00Z",
  idle: ["DOVE-120", "DOVE-121"],
} as const;

/** read_queue's answer on this board, for the todo `ref` at the head of Dovetail's order. */
export function readQueueHeld(ref: string): string {
  const { cell, since, idle } = READ_QUEUE_BOARD;
  const placed = idle.map((session) => ({ session, job: "explore", memoryBytes: 3_221_225_472, since: "2026-02-10T06:55:00Z", state: "idle", endsForRoom: true }));
  return JSON.stringify({
    product: PRODUCT_NAME,
    sweep: null,
    queued: 2,
    live: 0,
    stalled: 0,
    runOutAt: "2026-02-17T00:00:00Z",
    next: { ref, hold: { kind: "cell", line: `waiting for room in ${cell}, 1 ahead` } },
    since: { kind: "cell", at: since },
    outside: [],
    parked: [],
    incidents: [],
    room: {
      cell,
      reported: true,
      placed,
      waiting: [{ session: ref, job: "do", memoryBytes: 4_294_967_296, since }],
      figures: { memoryBytes: 8_589_934_592, reserveBytes: 1_073_741_824, askedBytes: 10_737_418_240, sessions: 3, waiting: 1 },
    },
  });
}
