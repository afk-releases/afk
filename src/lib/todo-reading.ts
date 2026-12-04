import type { TodoReading } from "./domain/activity";
import type { DocMeta } from "./domain/documents";
import type { NeedLeaf, ProductTodoMaps } from "./domain/route-contracts";
import type { ListedPlacing, YieldPlacing, TodoFiledBySession, TodoNeed, TodoNeeds, TodoPlacing } from "./domain/todos";
import { placeWaits } from "./place-waits";

/** A todo with no needs edges either way. */
export const NO_NEEDS: TodoNeeds = { needs: [], neededBy: [] };

/** A todo outside every order, or one the read had nothing to say of: nothing to place, nothing comes with it. */
export const NO_PLACING: TodoPlacing = { row: null, queued: false, stopped: false, marks: [], blockedBy: [], stalled: false };

/**
 * A placing as a list's row carries it (AFK-1769): without the closure Place
 * meets, which grows as the square of a chain of needs across a list.
 */
export function listedPlacing({ marks: _marks, blockedBy: _blockedBy, ...placing }: TodoPlacing): ListedPlacing {
  return placing;
}

/**
 * A placing as a yield row carries it (AFK-1773): a list's, with the closure
 * counted rather than named, and which of the row's own needs are in it while
 * it stalls. Its Place reads the closure when it is used.
 */
export function yieldPlacing(placing: TodoPlacing, own: { ref: string }[]): YieldPlacing {
  const closure = new Set([...placing.marks, ...placing.blockedBy].map((n) => n.ref));
  const stalledOn = placing.queued && placing.stalled ? own.filter((n) => closure.has(n.ref)).map((n) => n.ref) : [];
  const waitsOn = placeWaits(placing.blockedBy.map((n) => n.why));
  return {
    ...listedPlacing(placing),
    comes: placing.marks.length + placing.blockedBy.length,
    blocked: waitsOn.decision || waitsOn.day,
    waitsOn,
    ...(stalledOn.length ? { stalledOn } : {}),
  };
}

/**
 * The maps a reading is zipped from: a list's, but whole, as the server reads
 * them and as a todo's pane carries them.
 */
export type ReadingMaps = Omit<ProductTodoMaps, "todoPlacing" | "todoNeeds" | "todoDocs" | "todoFiledBy"> & {
  todoDocs: Record<string, DocMeta[]>;
  todoNeeds: Record<string, TodoNeeds>;
  todoPlacing: Record<string, TodoPlacing>;
  todoFiledBy: Record<string, TodoFiledBySession>;
};

/** A need as a list's row names it (AFK-1769): a leaf, its title and the rest the pane's. */
export function needLeaf({ ref, state, outcome, productId, hidden }: TodoNeed): NeedLeaf {
  return { ref, state, outcome, productId, ...(hidden ? { hidden } : {}) };
}

/**
 * The maps a list sends beside its rows (AFK-1769): each placing without its
 * closure, each todo's needs as leaves, and nothing only the pane draws.
 */
export function listedMaps({ todoDocs: _docs, todoFiledBy: _filedBy, ...maps }: ReadingMaps): ProductTodoMaps {
  return {
    ...maps,
    todoNeeds: Object.fromEntries(Object.entries(maps.todoNeeds).filter(([, n]) => n.needs.length > 0).map(([ref, n]) => [ref, { needs: n.needs.map(needLeaf) }])),
    todoPlacing: Object.fromEntries(Object.entries(maps.todoPlacing).map(([ref, p]) => [ref, listedPlacing(p)])),
  };
}

/**
 * One todo's reading off the maps the server reads for a list of them
 * (AFK-1098): what Backlog, Activity, the Inbox and a todo's own pane send,
 * and what the Todos tab hands the pane of a todo it holds whole, from that
 * todo's pane. Client-safe, so the board and the server read it alike.
 */
export function readingOf(maps: ReadingMaps, ref: string): TodoReading {
  return {
    session: maps.todoSessions[ref] ?? null,
    attachments: maps.todoDocs[ref] ?? [],
    filedBy: maps.todoFiledBy[ref] ?? null,
    epic: maps.todoEpic[ref] ?? null,
    ...(maps.todoEpicHidden?.includes(ref) ? { epicHidden: true as const } : {}),
    needs: maps.todoNeeds[ref] ?? NO_NEEDS,
    placing: maps.todoPlacing[ref] ?? NO_PLACING,
    classifying: maps.todosClassifying.includes(ref),
    verify: maps.todoVerify?.[ref] ?? null,
    ...(maps.todoAmends?.[ref] ? { amends: maps.todoAmends[ref] } : {}),
    ...(maps.todoAgreement?.includes(ref) ? { agreement: true as const } : {}),
    ...(maps.todoRevive?.[ref] ? { revive: maps.todoRevive[ref] } : {}),
  };
}
