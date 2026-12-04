import type { EpicPlace, ListedTodo, TodoNeed, TodoPlacing } from "./domain/todos";
import { byFiling } from "./filing-order";
import { isIced } from "./icebox";
import { isScheduled } from "./scheduled";

/*
 * What Place on several todos presses (AFK-254, AFK-1184), pure and
 * store-free: an epic pane's `Place N +M` and a drop on the order. Backlog's
 * rules held them until Up next on Activity retired it (AFK-3593).
 */

/** One press of Place on several todos: this todo's row, and the needs it names. */
export interface ReadyStep {
  todo: ListedTodo;
  with: string[];
}

/**
 * Place on several todos at once (AFK-254; AFK-1184): a selection, or a
 * drop of rows on *In your order*. Read from each row's own placing,
 * never a closure of its own: `extra` is what comes along that is not one
 * of the rows — the `+M` — and `blockedBy` every need that takes a decision,
 * which the press leaves as it is and the rows wait on (AFK-12885).
 *
 * `steps` is one `POST /place` per row not already in the order, oldest
 * filed first, each naming only what no earlier step has placed: the server
 * recomputes the closure without what is in the order, so a step that names
 * what an earlier one placed would be refused. Two todos in one Roadmap row
 * are a step each: the second's row is placed already, which the server
 * passes over, and the needs only it brings are still placed.
 */
export function readyPlan(
  rows: { todo: ListedTodo; placing: TodoPlacing }[],
): { steps: ReadyStep[]; extra: TodoNeed[]; blockedBy: TodoPlacing["blockedBy"] } {
  const inPlan = new Set(rows.map((r) => r.todo.id));
  const sorted = [...rows].sort((a, b) => byFiling(a.todo, b.todo));
  const marked = new Set<string>();
  const steps: ReadyStep[] = [];
  const extra = new Map<string, TodoNeed>();
  const blocked = new Map<string, TodoPlacing["blockedBy"][number]>();
  for (const { todo, placing } of sorted) {
    for (const b of placing.blockedBy) blocked.set(b.id, b);
    for (const m of placing.marks) if (!inPlan.has(m.id)) extra.set(m.id, m);
    if (placing.queued || todo.hold !== null || marked.has(todo.id)) continue;
    const names = placing.marks.filter((m) => !marked.has(m.id));
    names.forEach((m) => marked.add(m.id));
    marked.add(todo.id);
    steps.push({ todo, with: names.map((m) => m.ref) });
  }
  return { steps, extra: [...extra.values()], blockedBy: [...blocked.values()] };
}

/**
 * What an epic pane's `Place N +M` presses (AFK-256; AFK-1184): `readyPlan`
 * over the members a row's own Place would take — open, not started,
 * nothing live, not already in the order — leaving out an iced or scheduled
 * member, which is a human's "not now". One that another member needs is
 * left as it is, that member waiting on it, through its placing. `extra` is then only
 * needs outside the epic, and `count` is the N: every member the press puts
 * in the order.
 */
export function epicReadyPlan(
  rows: { todo: ListedTodo; live: boolean; placing: TodoPlacing }[],
): ReturnType<typeof readyPlan> & { count: number } {
  const readyable = rows.filter(epicPlaces);
  return { ...readyPlan(readyable), count: readyable.length };
}

/** Whether an epic's `Place N` takes this member: open, not started, nothing live, not in the order, nor iced or scheduled. */
export function epicPlaces({ todo, live, placing }: { todo: ListedTodo; live: boolean; placing: { queued: boolean } }): boolean {
  return todo.state === "open" && todo.onActivityAt === null && !live && !placing.queued && !isIced(todo) && !isScheduled(todo);
}

/**
 * An epic's `Place N +M` as its pane receives it (AFK-1773): `epicReadyPlan`
 * over the members' whole placings, on the server, with each step naming its
 * member by ref. The pane carries this union once rather than each member's
 * closure, which grew as the square of a chain of needs.
 */
export function epicPlace(rows: { todo: ListedTodo; live: boolean; placing: TodoPlacing }[]): EpicPlace {
  const { steps, extra, blockedBy, count } = epicReadyPlan(rows);
  return { count, steps: steps.map((s) => ({ ref: s.todo.ref, with: s.with })), extra, blockedBy };
}
