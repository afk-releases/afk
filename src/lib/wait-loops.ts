import type { Sees } from "./loop-sight";
import type { LoopEdge } from "./domain/wait-loops";
export type { LoopEdgeKind } from "./domain/wait-loops";
export type { LoopEdge } from "./domain/wait-loops";
/**
 * Loops through waits (AFK-2305). The store has always refused a loop of
 * needs, but a parked Do's wait is an edge too: since AFK-1921 an open need
 * holds a parked Do's revive, so a Do parked on a message from a Do whose
 * todo needs it is two todos each waiting on the other for ever. AFK-1921's
 * move of parked Dos wrote two such loops on 24 Oct 2026, and the board
 * showed nothing wrong.
 *
 * One graph, read by the store in one statement (`store/loops.ts`): a need
 * reaches what it names; a parked Do's unmet `todo` wait reaches its todo; a
 * `session` wait reaches the todo the session's name ends in, where it is a
 * Do's or a Chat's (`sessionWaitRef`); a `delivery` wait on a target a failed
 * release Verify holds (AFK-2246), a parked Do's or a Backlog todo's await,
 * whichever is its live condition (AFK-2611), reaches each open fix holding
 * it. What is
 * here is pure: the walk, the loops standing in a graph, and the words.
 */

/**
 * The todo a session wait reaches, by ref, or null where the name is no Do's
 * or Chat's (`afk/do/AFK-34`, a scratch instance's `dev-2393/afk/do/AFK-34`):
 * an exploration, a pass or a role has no todo to hold. The store's
 * statement reads names by the same rule (`SESSION_REF` in `store/loops.ts`).
 */
export function sessionWaitRef(name: string): string | null {
  const m = /\/(?:do|chat)\/([^/]+)$/.exec(name.trim());
  return m ? m[1].toUpperCase() : null;
}

/** The shortest path of edges from `from` to `to`, or null where none runs. */
export function pathBetween(edges: readonly LoopEdge[], from: string, to: string): LoopEdge[] | null {
  const out = new Map<string, LoopEdge[]>();
  for (const e of edges) out.set(e.fromId, [...(out.get(e.fromId) ?? []), e]);
  const via = new Map<string, LoopEdge | null>([[from, null]]);
  const queue = [from];
  for (let i = 0; i < queue.length; i++) {
    const at = queue[i];
    for (const e of out.get(at) ?? []) {
      if (via.has(e.toId) && e.toId !== to) continue;
      if (e.toId === to) {
        const path = [e];
        for (let back = via.get(at); back; back = via.get(back.fromId)) path.unshift(back);
        return path;
      }
      via.set(e.toId, e);
      queue.push(e.toId);
    }
  }
  return null;
}

/** One loop standing on the board: its edges in order, starting with its newest. */
export interface StandingLoop {
  edges: LoopEdge[];
}

/**
 * The loops standing among open todos, each once: one per knot of todos that
 * all reach each other (a strongly connected set), named from its newest
 * edge round to that edge's start, since whoever wrote the newest edge is
 * the one to ask about it. A knot holding two loops is named once, by the
 * one through its newest edge; once that edge is cut, the other is named.
 */
export function standingLoops(edges: readonly LoopEdge[]): StandingLoop[] {
  const open = edges.filter((e) => e.open && e.fromId !== e.toId);
  const out = new Map<string, LoopEdge[]>();
  for (const e of open) out.set(e.fromId, [...(out.get(e.fromId) ?? []), e]);
  // Tarjan's strongly connected sets, iteratively, so a long chain can't overflow the stack.
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const knots: Set<string>[] = [];
  let next = 0;
  for (const root of out.keys()) {
    if (index.has(root)) continue;
    const frames: { id: string; i: number }[] = [{ id: root, i: 0 }];
    index.set(root, next);
    low.set(root, next++);
    stack.push(root);
    onStack.add(root);
    while (frames.length > 0) {
      const frame = frames[frames.length - 1];
      const succ = out.get(frame.id) ?? [];
      if (frame.i < succ.length) {
        const w = succ[frame.i++].toId;
        if (!index.has(w)) {
          index.set(w, next);
          low.set(w, next++);
          stack.push(w);
          onStack.add(w);
          frames.push({ id: w, i: 0 });
        } else if (onStack.has(w)) {
          low.set(frame.id, Math.min(low.get(frame.id)!, index.get(w)!));
        }
        continue;
      }
      frames.pop();
      if (frames.length > 0) {
        const parent = frames[frames.length - 1].id;
        low.set(parent, Math.min(low.get(parent)!, low.get(frame.id)!));
      }
      if (low.get(frame.id) === index.get(frame.id)) {
        const knot = new Set<string>();
        for (let w = stack.pop()!; ; w = stack.pop()!) {
          onStack.delete(w);
          knot.add(w);
          if (w === frame.id) break;
        }
        if (knot.size > 1) knots.push(knot);
      }
    }
  }
  const loops: StandingLoop[] = [];
  for (const knot of knots) {
    const inside = open.filter((e) => knot.has(e.fromId) && knot.has(e.toId));
    const newest = inside.reduce((a, b) => (b.at > a.at || (b.at === a.at && b.fromRef > a.fromRef) ? b : a));
    const back = pathBetween(inside, newest.toId, newest.fromId);
    if (back) loops.push({ edges: [newest, ...back] });
  }
  return loops.sort((a, b) => a.edges[0].fromRef.localeCompare(b.edges[0].fromRef));
}

/** What a loop says of a todo its reader can't see (AFK-2320): no ref, and nothing of what it waits on. */
export const HIDDEN_TODO = "a todo on a product you can't see";

/**
 * A need's ends as the reader may see them (AFK-3831): one on a product the
 * reader can't see keeps its state and loses its ref and title, said only as
 * `HIDDEN_TODO`, so a refusal naming the ends names no other client's work.
 */
export function needEndsFor<T extends { ref: string; title: string; productId: string }>(ends: readonly T[], sees: Sees): T[] {
  return ends.map((t) => (sees(t.productId) ? t : { ...t, ref: HIDDEN_TODO, title: "" }));
}

type Said = Pick<LoopEdge, "fromRef" | "toRef" | "kind" | "label" | "awaits" | "fromHidden" | "toHidden">;

/**
 * One edge, said: "AFK-1 needs AFK-2", "AFK-2's Do waits on a message from
 * afk/do/AFK-1". An end the reader can't see is `HIDDEN_TODO`, and a session
 * wait on one doesn't name the session, whose name leads with its product.
 */
export function edgeLine(e: Said): string {
  const to = e.toHidden ? HIDDEN_TODO : e.toRef;
  switch (e.kind) {
    case "need":
      return `${e.fromRef} needs ${to}`;
    case "todo":
      return `${e.fromRef}'s Do waits on ${to}`;
    case "session":
      return e.toHidden ? `${e.fromRef}'s Do waits on a message from a session on a product you can't see` : `${e.fromRef}'s Do waits on a message from ${e.label ?? to}, ${to}'s`;
    case "delivery":
      return `${e.fromRef}${e.awaits ? "" : "'s Do"} waits on ${e.label ?? "a delivery"}, which ${to} holds as a failed release Verify's fix`;
  }
}

/**
 * A loop's edges, said one after another. A run of todos the reader can't
 * see is said once (AFK-2320): "X needs a todo on a product you can't see,
 * which waits on Y", so neither how many there are nor what each waits on
 * shows.
 */
export function loopLine(edges: readonly Said[]): string {
  const parts: string[] = [];
  const end = (e: Said) => (e.toHidden ? HIDDEN_TODO : e.toRef);
  for (let i = 0; i < edges.length; ) {
    const e = edges[i++];
    const from = i - 1;
    // Past a hidden todo, every edge until the next one the reader can see is the same run.
    if (e.fromHidden || e.toHidden) while (i < edges.length && edges[i].fromHidden) i++;
    const last = edges[i - 1];
    if (e.fromHidden) parts.push(`${HIDDEN_TODO} waits on ${end(last)}`);
    else parts.push(i - 1 > from ? `${edgeLine(e)}, which waits on ${end(last)}` : edgeLine(e));
  }
  return parts.join("; ");
}

const SPLIT =
  "Split the step one side waits on into a todo of its own, and need or wait on that instead: a need means until that todo closes.";

/**
 * Why writing `edge` is refused, where `back` already runs from its end to
 * its start: the loop it would close, edge by edge, and what to do instead.
 * A loop of needs alone keeps the words the store has always said.
 */
export function loopRefusal(edge: Said, back: readonly Said[]): string {
  if (edge.kind === "need" && back.every((e) => e.kind === "need")) {
    const chain = back.length > 1 ? ` (${loopLine(back)})` : "";
    const to = edge.toHidden ? "A todo on a product you can't see" : edge.toRef;
    return `${to} already needs ${edge.fromRef}${chain}, so this would be a loop — neither could ever be started. ${SPLIT}`;
  }
  return `${edgeLine(edge)} would close a loop, since ${loopLine(back)}: each would wait on the other for ever, and no Do on it would be revived. ${SPLIT}`;
}
