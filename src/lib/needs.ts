import type { Todo, ListedTodo } from "./domain/todos";
import { isIced } from "./icebox";
import { isScheduled } from "./scheduled";
import { isAwaiting } from "./awaits";
import { hiddenLine } from "./hidden-line";

/**
 * The one reading of a needs edge (AFK-170, ADR 0019): has the todo a need
 * names been done?
 *
 * Pure and store-free, as `scheduled.ts` is, so the board, the tools, the
 * briefing and the start route all ask one question and cannot disagree about
 * the answer. The edge is stored (`store/needs.ts`); whether it is met never
 * is, so closing a todo writes nothing about the todos that needed it, and
 * reopening one holds them back again without anyone remembering to.
 *
 * A need is **met** by exactly one thing: the todo it names closing as done.
 * Closed as won't do is not met — that work will never land — so the todo that
 * needed it stays held until a human cuts the edge or rescopes, and nothing
 * here cuts one for them.
 */
type NeedEnd = Pick<ListedTodo, "state" | "outcome">;

export function isMet(need: NeedEnd): boolean {
  return need.state === "closed" && need.outcome === "done";
}

/** Closed as won't do: unmet, and never going to be met on its own. */
export function isAbandoned(need: NeedEnd): boolean {
  return need.state === "closed" && need.outcome === "wont_do";
}

/**
 * The needs still holding a todo back, in the order they were written — except
 * that abandoned ones come first, because they are the ones a human has to act
 * on, and the first is the one a mark names.
 */
export function unmetNeeds<T extends NeedEnd>(needs: T[]): T[] {
  const unmet = needs.filter((need) => !isMet(need));
  return [...unmet.filter(isAbandoned), ...unmet.filter((need) => !isAbandoned(need))];
}

const NONE: never[] = [];

/**
 * What holds Start back on this todo (AFK-240): an open todo's unmet needs, as
 * `unmetNeeds` orders them. A closed todo is held by nothing — Reopen is its
 * only act — so its edges are not read. Every Start, the route's refusal and
 * each surface's greyed button, asks this, so none can disagree; Start anyway
 * (`despiteNeeds`) is the only way past it.
 *
 * Nor is a parked card (AFK-1921): open, on Activity, with a wait or a rest
 * standing. Start there revives its Do now, which is what Start on a parked
 * card has always meant, so a need it parked on, or one written onto it
 * since, greys nothing. The card's needs mark reads `unmetNeeds` itself.
 *
 * Iced and scheduled hold nothing here: a hand Start on either is deliberate.
 */
export function heldBy<T extends NeedEnd>(todo: Pick<ListedTodo, "state" | "onActivityAt" | "waitOn" | "restAt">, needs: T[]): T[] {
  return todo.state === "open" && !isParkedCard(todo) ? unmetNeeds(needs) : NONE;
}

/**
 * What an open todo still needs, for a mark that shows it (AFK-1921): its
 * unmet needs, parked or not, as `unmetNeeds` orders them; nothing once it
 * has closed. `heldBy` is what Start reads, and holds nothing on a parked
 * card, so a mark reads this instead and a parked card keeps showing the
 * need it waits on.
 */
export function outstandingNeeds<T extends NeedEnd>(todo: Pick<ListedTodo, "state">, needs: T[]): T[] {
  return todo.state === "open" ? unmetNeeds(needs) : NONE;
}

/** Open, on Activity, and waiting or resting (AFK-1921): a card whose Start is a revive. */
export function isParkedCard(todo: Pick<ListedTodo, "state" | "onActivityAt" | "waitOn" | "restAt">): boolean {
  return todo.state === "open" && todo.onActivityAt !== null && (todo.waitOn !== null || todo.restAt !== null);
}

/**
 * Whether nothing stands between this todo and a Do nobody pressed (AFK-240):
 * open, not held by a need, and neither iced nor scheduled, since only a human
 * thaws the one and only its day surfaces the other — not waiting on an
 * event, a check or a written condition (AFK-1180), which lifts itself or is
 * lifted by hand — and not a hold
 * (AFK-525), whose next step is never a Do's. What the ready sweep starts, of what carries the mark.
 *
 * Whether a session is live on it, and whether it is on Activity, are the
 * caller's to ask: those are questions of the session manager and the board,
 * not of the todo.
 */
export function startable(
  todo: Pick<ListedTodo, "state" | "icedAt" | "surfacesOn" | "hold" | "awaits" | "onActivityAt" | "waitOn" | "restAt">,
  needs: NeedEnd[],
): boolean {
  return (
    todo.state === "open" &&
    todo.hold === null &&
    heldBy(todo, needs).length === 0 &&
    !isIced(todo) &&
    !isScheduled(todo) &&
    !isAwaiting(todo)
  );
}

/** A need's state as it is said beside its ref. */
export function needState(need: NeedEnd): "open" | "done" | "won't do" {
  if (need.state === "open") return "open";
  return need.outcome === "wont_do" ? "won't do" : "done";
}

/** `AFK-156 (open) and AFK-157 (won't do)` — the refusal's list, and the briefing's. */
export function sayNeeds(needs: (NeedEnd & { ref: string; hidden?: true })[]): string {
  // Those on products the reader can't see are one count, naming none (AFK-1131).
  const hidden = needs.filter((need) => need.hidden).length;
  const said = [
    ...needs.filter((need) => !need.hidden).map((need) => `${need.ref} (${needState(need)})`),
    ...(hidden ? [hiddenLine(hidden)] : []),
  ];
  if (said.length <= 1) return said[0] ?? "";
  return `${said.slice(0, -1).join(", ")} and ${said[said.length - 1]}`;
}
