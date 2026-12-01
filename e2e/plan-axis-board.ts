/**
 * The Plan AFK-6113's still draws (`plan-axis.still.spec.ts`), apart so a
 * person proving it on a copy of a branch can hand the same rows to the
 * copy's Plan: placed items ending this week, next week and three weeks out,
 * one waiting on a need nothing has placed, and upkeep's stream running past
 * them all. Hours are from the page's own `now`. The items are a neutral
 * fixture's.
 */
import type { PlanPayload, PlanRow, PlanTodo } from "../src/lib/plan-rows";
import type { Stretch } from "../src/lib/projection";

const DAY = 24;

function stretches(...edges: [number, number, Stretch["kind"]][]): Stretch[] {
  return edges.map(([fromH, toH, kind]) => ({ kind, fromH, toH }));
}

function item(n: number, label: string, colour: string, title: string, over: Partial<PlanRow>): PlanRow {
  return {
    key: `epic:e2e${n}`,
    kind: "epic",
    state: "placed",
    title,
    epic: { ref: `JRN-${n}`, title, label, colour, href: `/epics/JRN-${n}`, homeName: null },
    ref: `JRN-${n}`,
    since: "2026-10-01T00:00:00.000Z",
    todos: [],
    doneCount: 0,
    working: false,
    waitingOn: null,
    needsYou: [],
    movedBack: null,
    status: { done: 4, proof: 0, proofRunning: 0, running: 1, ready: 2, waiting: 0 },
    band: null,
    lead: null,
    bar: { segments: [], beganBefore: false, runningNow: false, waits: [], ifPlacedLast: null },
    ...over,
  } as PlanRow;
}

function todo(n: number, title: string, spans: Stretch[], state: PlanTodo["state"], wait?: { until: string | null }): PlanTodo {
  return {
    ref: `JRN-${n}`,
    title,
    kind: "feature",
    size: "M",
    state,
    bar: { spans, startH: spans[0]?.fromH ?? null, endH: spans.at(-1)?.toH ?? null, underWay: false, running: false, ...(wait ? { wait } : {}) },
  };
}

/** Plan's payload as the still draws it, around the read the board answered. */
export function planBoard(read: PlanPayload): PlanPayload {
  const rows: PlanRow[] = [
    item(101, "Checkout", "green", "Checkout takes a saved card in one step", {
      working: true,
      bar: { segments: stretches([0, 5, "work"], [5, 30, "idle"], [30, 34, "work"]), beganBefore: true, runningNow: true, waits: [], ifPlacedLast: null },
    }),
    item(102, "Search", "blue", "Search finds a dish by what is in it", {
      status: { done: 3, proof: 0, proofRunning: 0, running: 0, ready: 3, waiting: 1 },
      bar: { segments: stretches([20, 26, "work"], [26, 3 * DAY, "idle"], [3 * DAY, 3 * DAY + 6, "work"], [3 * DAY + 6, 8 * DAY, "idle"], [8 * DAY, 8 * DAY + 5, "work"]), beganBefore: false, runningNow: false, waits: [], ifPlacedLast: null },
      todos: [
        todo(201, "Index each dish's ingredients", stretches([20, 26, "work"]), { kind: "queued", startsAt: new Date(Date.parse(read.now) + 20 * 3_600_000).toISOString() }),
        todo(202, "Rank a dish by how many words it matches", stretches([3 * DAY, 3 * DAY + 6, "work"]), { kind: "needs", refs: ["JRN-201"], more: 0 }),
        todo(203, "Say when nothing matches", stretches([8 * DAY, 8 * DAY + 5, "work"]), { kind: "needs", refs: ["JRN-202"], more: 0 }),
      ],
    }),
    item(103, "Launch", "petrol", "The shop opens to its first customers", {
      kind: "milestone",
      epic: null,
      key: "milestone:e2e103",
      status: { done: 9, proof: 0, proofRunning: 0, running: 0, ready: 1, waiting: 2 },
      bar: { segments: stretches([2 * DAY, 2 * DAY + 4, "work"], [2 * DAY + 4, 21 * DAY, "idle"], [21 * DAY, 21 * DAY + 6, "work"]), beganBefore: true, runningNow: false, waits: [], ifPlacedLast: null },
    }),
    item(104, "Payments", "red", "Refunds go back to the card they came from", {
      band: "waiting",
      waitingOn: ["JRN-301"],
      lead: { kind: "needs", ref: "JRN-301", more: 0 },
      status: { done: 1, proof: 0, proofRunning: 0, running: 0, ready: 0, waiting: 3 },
      bar: { segments: [], beganBefore: false, runningNow: false, waits: [{ ref: "JRN-302", until: null }], ifPlacedLast: null },
    }),
  ];
  return {
    ...read,
    incidents: [],
    hold: null,
    upkeep: { ...read.upkeep, untilH: 40 * DAY, status: { done: 0, proof: 0, proofRunning: 0, running: 1, ready: 12, waiting: 4 } },
    rows,
  };
}
