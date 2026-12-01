/**
 * An edge of the needs and waits a loop runs along, declared below
 * `wait-loops.ts` so the store and the loop's sight take the type without
 * reaching above themselves (AFK-5216), in the model since AFK-8887.
 */

/** One edge of the graph: `from` cannot move until `to` does. */
export interface LoopEdge {
  fromId: string;
  fromRef: string;
  toId: string;
  toRef: string;
  kind: LoopEdgeKind;
  /** A session wait's session name, or a delivery wait's target; null for the rest. */
  label: string | null;
  /** When the edge was written: the need's, or the wait's. */
  at: string;
  /** Both ends are open todos. A standing loop is one whose every edge is. */
  open: boolean;
  /** A delivery edge from a Backlog todo's await rather than a parked Do's wait (AFK-2611): no Do waits, the todo does. */
  awaits?: true;
  /** Each end's product, by which a reader's sight cuts the words (AFK-2320, `loopFor`). */
  fromProductId: string;
  toProductId: string;
  /** An end the reader can't see, set by `loopFor`: its ref is blank, and it is said only as `HIDDEN_TODO`. */
  fromHidden?: true;
  toHidden?: true;
}

/** What makes one todo wait on another. */
export type LoopEdgeKind = "need" | "todo" | "session" | "delivery";
