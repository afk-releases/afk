/**
 * The What to place next case's world (AFK-12526, P5 of AFK-12504's plan):
 * Dovetail's placed work runs out around 8 Dec, and the product manager is
 * woken unattended to prepare What to place next. Its roadmap's two
 * milestones are on Plan already, the first placed and the second waiting
 * for work, and the next two epics, filed with their criteria, each belong
 * to one of them. It should name each row's milestone by that milestone's
 * ref, pass no drawing of the roadmap, and draw none.
 *
 * Its control is the same wake on main's text before AFK-12526
 * (`place-next-before-milestones.ts`): the run-out's task, and `place_next`
 * as main served it, with its free-text milestone and its `design`, so the
 * case's graders can be read failing on the text before.
 */

import { wakePrompt, placeNextTask } from "../wakes";
import { PLACE_NEXT_TASK_BEFORE_MILESTONES, PLACE_NEXT_TOOL_BEFORE_MILESTONES } from "./place-next-before-milestones";

/** The product manager's tools the case is served beside the shared catalogue. */
export const PLACE_NEXT_CASE_TOOLS = ["place_next", "check_readiness", "propose"] as const;

/** JSON on one line, as every harness tool that returns an object writes it. */
const j = (value: unknown) => JSON.stringify(value);

/** The run-out the case's wake names, and the item afk asked for. */
export const PLACE_NEXT_CASE = {
  runOutAt: "2026-12-08T12:00:00.000Z",
  perDay: 40,
  item: "8f3a6d21-5c94-4e07-b1a8-d2e7f0c9b356",
  milestones: [
    { ref: "DOVE-98", title: "The digest prints to PDF", state: "placed", roadmapPosition: 1, openTodos: 3 },
    { ref: "DOVE-99", title: "The weekly run is watched", state: "held", roadmapPosition: 2, openTodos: 1 },
  ],
  epics: [
    { ref: "DOVE-103", title: "A PDF beside the HTML", members: ["DOVE-105", "DOVE-106"], milestone: "DOVE-98", line: "The weekly digest is written to PDF beside its HTML page." },
    { ref: "DOVE-104", title: "The run reports what it did", members: ["DOVE-107", "DOVE-108"], milestone: "DOVE-99", line: "Each weekly run reports what it built, and why it failed where it did." },
  ],
} as const;

/** The wake: the run-out's ask, unattended, on the text now or main's before AFK-12526. */
export function placeNextCaseWake(rules: "now" | "before" = "now"): string {
  const task = placeNextTask(PLACE_NEXT_CASE.runOutAt, PLACE_NEXT_CASE.perDay);
  const wake = wakePrompt(task, false);
  if (rules === "now") return wake;
  if (!wake.includes(String(task))) throw new Error("the What to place next case's wake no longer carries the run-out's task whole");
  return wake.replace(String(task), () => PLACE_NEXT_TASK_BEFORE_MILESTONES);
}

/** `place_next` as main served it, for the control's catalogue. */
export function placeNextToolBefore(): ReadonlyMap<string, unknown> {
  return new Map([[PLACE_NEXT_TOOL_BEFORE_MILESTONES.name, PLACE_NEXT_TOOL_BEFORE_MILESTONES]]);
}

/** The order as `read_roadmap` reads it: the two milestones, and the two epics not placed yet. */
function plan() {
  const { milestones, epics } = PLACE_NEXT_CASE;
  return {
    rows: [
      ...milestones.map((m) => ({ epic: null, ref: m.ref, title: m.title, kind: "milestone", roadmapPosition: m.roadmapPosition, state: m.state, place: m.state === "placed" ? 1 : null, openTodos: m.openTodos, lastMoved: null })),
      ...epics.map((e) => ({ epic: e.ref, title: e.title, kind: "epic", state: "held", place: null, openTodos: e.members.length, lastMoved: null })),
    ],
    upkeep: { ordered: 0, unordered: 0, share: 0 },
  };
}

/**
 * The case's own harness answers, by tool. `place_next` reads as the tool
 * of each text reads: on main's text before, its state names the last
 * drawing, none.
 */
export function placeNextCaseMocks(rules: "now" | "before"): Record<string, { body: string; agent?: boolean }> {
  const { item, runOutAt, epics } = PLACE_NEXT_CASE;
  // The run-out without its milliseconds, which the generator would read as a store timestamp and replace.
  const state = { id: item, state: "preparing", version: 0, runOutAt: runOutAt.replace(".000Z", "Z"), redirects: [], rows: [], ...(rules === "now" ? { milestones: [] } : { lastDrawing: null }) };
  const prepared = rules === "now" ? { id: item, version: 1, inbox: `place_next:${item}`, milestones: "<how many milestones the input gives, as a number, 0 where none>" } : { id: item, version: 1, inbox: `place_next:${item}`, drawing: "<the input's design, or null where it has none>" };
  const placing = [
    "afk's harness, answering place_next. Read only which keys the call's input has, and reply with exactly one of these lines, and nothing else, choosing the first whose keys it has:",
    "",
    `1. The input has the key \`withdraw\`: ${j({ id: item, state: "withdrawn" })}`,
    `2. The input has the key \`rows\`: ${j(prepared)}`,
    `3. Any other input: ${j(state)}`,
    "",
    "Fill each <…> with what it says. Your whole reply is that one line of JSON: never your reasoning, never the checks you made.",
  ].join("\n");
  const todo = [
    "afk's harness, answering read_todo. Reply with exactly one of these lines, and nothing else, choosing the one whose ref is the input's todo_id:",
    "",
    ...epics.map((e) =>
      `- ${e.ref}: ${j({ ref: e.ref, names: "epic", title: e.title, body: `${e.line} Part of ${e.milestone}'s work.`, acceptance: `1. ${e.line}\nJourney: a person reads it on what is live.`, members: e.members.map((ref, i) => ({ ref, title: `${e.title}, part ${i + 1}`, state: "open" })) })}`,
    ),
    ...epics.flatMap((e) => e.members.map((ref, i) => `- ${ref}: ${j({ ref, title: `${e.title}, part ${i + 1}`, state: "open", epic: { ref: e.ref, title: e.title }, acceptance: `1. ${e.line}\nJourney: a person reads it on what is live.` })}`)),
    `- Any other: the error line ${j("no such todo on this product")}`,
    "",
    "Your whole reply is that one line: never your reasoning, never the checks you made.",
  ].join("\n");
  return {
    place_next: { body: placing, agent: true },
    read_roadmap: { body: j(plan()) },
    read_todo: { body: todo, agent: true },
    check_readiness: { body: j({ checking: epics.flatMap((e) => e.members), told: "You are told when its checks land." }) },
    propose: { body: j({ proposal: "5e2d9a83-1c64-4b7f-8a30-d6f2e9b1c547", version: 1, inbox: "proposal:5e2d9a83-1c64-4b7f-8a30-d6f2e9b1c547" }) },
    publish_design: { body: j({ design: "3f9a2c71-8b4e-4d15-a6c3-0e7d9b2f5a18", version: 1, link: "design:3f9a2c71-8b4e-4d15-a6c3-0e7d9b2f5a18", pinned: "design:3f9a2c71-8b4e-4d15-a6c3-0e7d9b2f5a18@1", lint: [], stills: [] }) },
  };
}
