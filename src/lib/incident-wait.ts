import { HOLD_WORD } from "./holds";
import type { ListedTodo } from "./domain/todos";
import { holdLine, type Hold } from "./admission";
import { sayAwait } from "./awaits";
import { within } from "./hold-words";
import { nextStartTryAt } from "./start-failure";
import { stoppedWords } from "./stop-words";
import { waitingOf } from "./standing";

/**
 * Why the ready sweep passed an open incident over (AFK-3995), as the todo
 * carries it: `kind` is the reason, which the stamp's "since" keys on, and
 * `line` its words, rewritten when they change. Every reason the sweep can
 * meet has one: an admission hold's, its standing's where it is outside the
 * order, a failed start's backoff, the spend ceiling, and the whole sweep's
 * hold (the kill switch).
 */
export interface IncidentWait {
  kind: string;
  line: string;
}

/**
 * An admission hold's own words (`holdLine`). A hub cell's queue count is
 * left out, since it moves from tick to tick while the reason stands, and a
 * stamp that moved with it would write a row every sweep.
 */
export function holdWait(hold: Hold): IncidentWait {
  return { kind: hold.kind, line: holdLine(hold.kind === "cell" ? { kind: "cell", cell: hold.cell } : hold) };
}

/** A failed start's backoff (AFK-548): the failure, and when the sweep tries it again. */
export function backoffWait(todo: Pick<ListedTodo, "startFailedAt" | "startFailedWhy" | "startFailures">): IncidentWait | null {
  const at = nextStartTryAt(todo);
  if (at === null) return null;
  const when = `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  return { kind: "backoff", line: `${todo.startFailedWhy ?? "the last start failed"}; next try at ${when}` };
}

/** A start the sweep tried that threw: what a backoff will say once the failure is recorded. */
export function startThrewWait(why: string): IncidentWait {
  return { kind: "backoff", line: `its start failed: ${why.split("\n")[0].trim()}` };
}

/**
 * What keeps an incident outside the order, in its standing's words
 * (`waitingOf`), or null where nothing does. `needs` are its unmet needs.
 */
export function standingWait(
  todo: Pick<ListedTodo, "state" | "stoppedAt" | "stoppedBy" | "icedAt" | "surfacesOn" | "hold" | "awaits">,
  needs: readonly Pick<ListedTodo, "ref">[],
): IncidentWait | null {
  const waiting = waitingOf(todo, needs.length);
  switch (waiting) {
    case null:
      return null;
    case "stopped":
      return { kind: "stopped", line: stoppedWords(todo) };
    case "iced":
      return { kind: "iced", line: "it is iced, and starts once a person thaws it" };
    case "scheduled":
      return { kind: "scheduled", line: `it is scheduled for ${todo.surfacesOn}` };
    case "held":
      return { kind: "held", line: `it is ${todo.hold === "trust" ? "a trust change" : HOLD_WORD[todo.hold!]}, which no Do picks up` };
    case "awaiting":
      return { kind: "awaiting", line: `it waits on ${todo.awaits ? within(sayAwait(todo.awaits)) : "a condition"}` };
    case "needs":
      return { kind: "needs", line: needsLine(needs.map((n) => n.ref)) };
  }
}

/** A `needs` wait's words, over the refs of its unmet needs. */
export function needsLine(refs: readonly string[]): string {
  return `it needs ${refs.join(", ")} done first`;
}

/**
 * The refs a `needs` wait's line names, as `needsLine` wrote them (AFK-14634),
 * so a reader can say each as it may see it; null where the line isn't one.
 */
export function needsLineRefs(line: string): string[] | null {
  const words = /^it needs (.+) done first$/.exec(line);
  return words ? words[1].split(", ") : null;
}
