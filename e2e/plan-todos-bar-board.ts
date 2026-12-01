/**
 * The board AFK-6133's still draws (`plan-todos-bar.still.spec.ts`): three
 * placed epics on Plan, apart so a person proving it on a copy of a branch
 * can hand the same rows to the copy's Plan. One has a todo on Activity and
 * a proof on Activity, one's open todos all need a todo outside it, and one's
 * only open todo waits on a written condition longer than the Todos cell.
 * The refs and titles are a neutral fixture's.
 */
import type { EpicColour } from "../src/lib/epic-colour";
import type { PlanEpic, PlanRow } from "../src/lib/plan-rows";

export const WRITTEN =
  "the person who runs the shop has moved the weekend menu onto the new till, checked it against Saturday's orders and said so here";

const epic = (ref: string, label: string, colour: EpicColour, title: string): PlanEpic => ({ ref, label, colour, title, href: `/epics/${ref}`, homeName: null });

function row(key: string, over: Partial<PlanRow>): PlanRow {
  return {
    key,
    kind: "epic",
    state: "placed",
    title: "",
    epic: null,
    ref: null,
    since: "2026-10-01T00:00:00.000Z",
    todos: [],
    doneCount: 0,
    working: false,
    waitingOn: null,
    needsYou: [],
    movedBack: null,
    bar: { segments: [{ kind: "work", fromH: 0, toH: 30 }], beganBefore: true, runningNow: true, waits: [], ifPlacedLast: null },
    status: { done: 0, proof: 0, proofRunning: 0, running: 0, ready: 0, waiting: 0 },
    band: null,
    lead: null,
    ...over,
  } as PlanRow;
}

/** Upkeep's own figures, so its words show on a board whose upkeep is empty. */
export const upkeepStatus = { done: 0, proof: 1, proofRunning: 0, running: 2, ready: 14, waiting: 6 };

export const rows: PlanRow[] = [
  row("epic:e2e0epic0001", {
    title: "Orders reach the kitchen before the customer sits down",
    ref: "JRN-10",
    epic: epic("JRN-10", "Kitchen", "green", "Orders reach the kitchen before the customer sits down"),
    working: true,
    status: { done: 9, proof: 2, proofRunning: 1, running: 1, ready: 3, waiting: 1 },
  }),
  row("epic:e2e0epic0002", {
    title: "Gift cards work at every till",
    ref: "JRN-20",
    epic: epic("JRN-20", "Gift cards", "blue", "Gift cards work at every till"),
    status: { done: 3, proof: 0, proofRunning: 0, running: 0, ready: 0, waiting: 3 },
    band: "waiting",
    lead: { kind: "needs", ref: "JRN-31", more: 1 },
    bar: { segments: [{ kind: "work", fromH: 60, toH: 120 }], beganBefore: false, runningNow: false, waits: [{ ref: "JRN-21", until: null }], ifPlacedLast: null },
  }),
  row("epic:e2e0epic0003", {
    title: "The weekend menu moves to the new till",
    ref: "JRN-40",
    epic: epic("JRN-40", "Weekend menu", "orange", "The weekend menu moves to the new till"),
    status: { done: 66, proof: 0, proofRunning: 0, running: 0, ready: 0, waiting: 2 },
    band: "waiting",
    lead: {
      kind: "state",
      todo: { ref: "JRN-41", title: "Switch the weekend menu over", kind: "feature", size: "S", state: { kind: "until", words: `until ${WRITTEN}`, at: null }, bar: null },
    },
    bar: { segments: [], beganBefore: false, runningNow: false, waits: [{ ref: "JRN-41", until: null }], ifPlacedLast: null },
  }),
];
