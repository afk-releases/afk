/**
 * The row AFK-4135's still draws (`plan-resting-window.still.spec.ts`), apart
 * so a person proving it on a copy of a branch can hand the same row to the
 * copy's Plan: one placed epic whose only open todo is a research todo read
 * as waiting 168 hours after an install, whose Do rests for proving until
 * 10:00 four days from now. Its bar comes from `projectCell`, as afk's own read
 * makes it, so the bar and Done by are the schedule's. The todos are a
 * neutral fixture's.
 */
import { FIRST_GUESS, drawn, projectCell } from "../src/lib/projection";
import type { PlanRow } from "../src/lib/plan-rows";

const HOUR = 3_600_000;
export const now = new Date();
const at = (h: number) => new Date(now.getTime() + h * HOUR).toISOString();
// At 10:00 four days on, so the landing and the class's rest after it stay on that day.
const fourth = new Date(now.getTime() + 96 * HOUR);
fourth.setHours(10, 0, 0, 0);
export const restUntil = fourth.toISOString();
export const ref = "JRN-41";

export function planRow(productId: string): PlanRow {
  const todo = {
    ref,
    inEpic: true,
    size: "M" as const,
    startedAt: at(-72),
    underWay: "resting" as const,
    restUntil,
    forecast: { anchor: "install", windowHours: 168, event: null, provesAfter: [] },
  };
  const projection = projectCell({
    now: now.toISOString(),
    slots: 3,
    products: [
      {
        productId,
        clientId: "e2e0client01",
        rows: [{ key: "epic:e2e0epic0041", placed: true, todos: [todo] }],
        open: new Set([ref]),
        pace: { perDay: 100 },
        averages: {
          ...FIRST_GUESS,
          landers: [{ repo: "app", perTodo: 1, landingHours: 0.5, restartHours: 0.1 }],
          // Installs carried a landing in 20 to 30 hours.
          arrivals: { "install app": [20, 24, 30] },
        },
      },
    ],
  }).get(productId)!;
  const row = projection.rows[0];
  const own = projection.todos[ref];
  return {
    key: "epic:e2e0epic0041",
    kind: "epic",
    state: "placed",
    title: "A shop's stock counts checked a week after release",
    epic: { ref: "JRN-40", title: "A shop's stock counts checked a week after release", label: "Stock counts", colour: "petrol", href: "/todos/JRN-40", homeName: null },
    ref: "JRN-40",
    since: at(-200),
    todos: [
      {
        ref,
        title: "Stock counts read against the till a week after release",
        kind: "research",
        size: "M",
        state: { kind: "proving", landed: null, until: restUntil, line: null },
        bar: { spans: drawn(own.spans, own.startH, own.endH), startH: own.startH, endH: own.endH, underWay: true, running: false },
      },
    ],
    doneCount: 0,
    working: false,
    waitingOn: null,
    needsYou: [],
    movedBack: null,
    status: { done: 2, proof: 0, proofRunning: 0, running: 1, ready: 0, waiting: 0 },
    band: null,
    lead: null,
    bar: { segments: row.segments, beganBefore: row.beganBefore ?? true, runningNow: false, waits: row.waits, ifPlacedLast: null },
  };
}
