import type { PlaceNextApplied, PlaceNextHeld, PlaceNextMilestone } from "./domain/activity";

/**
 * What What to place next says in words (AFK-12526, P5 of AFK-12504's plan,
 * the plan's words table): the line beside Place in this order, saying each
 * thing the press does, and History's line for one placed. Pure, so each
 * case is tested without a pane.
 */

/** A row as the line beside the press reads it. */
export interface WillDoRow {
  status: "ready" | "placed" | "waits" | "settled";
  /** The epic's ref, on a row with an epic. */
  ref: string | null;
  /** The milestone it names: a Plan milestone's title, or the title of one the item adds; null on a row of free text. */
  milestone: string | null;
  addsMilestone: boolean;
  /** Whether its proposal still waits for the person's Accept. */
  waitsOnProposal: boolean;
}

/** A row as the pane reads it, enough to say what the press does with it. */
export interface PaneRow {
  status: WillDoRow["status"];
  epic: { ref: string } | null;
  plan: { title: string } | null;
  milestone: string;
  addsMilestone?: boolean;
  proposal: { state: string } | null;
}

/** A pane's row as the line beside the press reads it (AFK-12526). */
export function willDoRow(r: PaneRow): WillDoRow {
  const adds = !!r.addsMilestone;
  return {
    status: r.status,
    ref: r.epic?.ref ?? null,
    milestone: r.plan?.title ?? (adds ? r.milestone : null),
    addsMilestone: adds,
    waitsOnProposal: r.status === "waits" && r.proposal?.state === "open",
  };
}

/** Words joined as a person lists them: "a", "a and b", "a, b and c". */
export function listed(words: readonly string[]): string {
  if (words.length <= 1) return words.join("");
  return `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}

function journeysCount(n: number): string {
  return n === 1 ? "its 1 journey" : `its ${n} journeys`;
}

/** The ready rows' refs that go into each milestone, in the rows' order. */
function readyByMilestone(rows: readonly WillDoRow[]): Map<string | null, string[]> {
  const by = new Map<string | null, string[]>();
  for (const r of rows) if (r.status === "ready" && r.ref) by.set(r.milestone, [...(by.get(r.milestone) ?? []), r.ref]);
  return by;
}

/** Where ready rows are placed, a sentence a milestone: one added is said to join Plan only here. */
function placedSentences(ready: Map<string | null, string[]>, added: readonly PlaceNextMilestone[]): string[] {
  return [...ready.entries()].map(([milestone, refs]) => {
    const are = refs.length === 1 ? "is" : "are";
    if (milestone === null) return `${listed(refs)} ${are} placed now.`;
    const adds = added.find((m) => m.title === milestone);
    if (!adds) return `${listed(refs)} ${are} placed now, in ${milestone}.`;
    const journeys = adds.journeys.length > 0 ? ` with ${journeysCount(adds.journeys.length)}` : "";
    return `${milestone} is added${journeys} and joins Plan, and ${listed(refs)} ${are} placed in it now.`;
  });
}

/** An added milestone no ready row goes into: added, waiting off Plan for its work. */
function waitingAddedSentence(m: PlaceNextMilestone, onProposal: boolean): string {
  const journeys = m.journeys.length > 0 ? ` with ${journeysCount(m.journeys.length)}` : "";
  return `${m.title} is added${journeys} and waits for work${onProposal ? " until you accept the proposal" : ""}.`;
}

/** A changed milestone: it changes, its new journeys are added and its changed ones rewritten. */
function changedSentence(m: PlaceNextMilestone): string {
  const fresh = m.journeys.filter((j) => !j.ref).length;
  const rewritten = m.journeys.filter((j) => j.ref && j.changed).map((j) => j.ref!);
  const parts = [
    fresh > 0 ? `gains ${fresh === 1 ? "a journey" : `${fresh} journeys`}` : null,
    rewritten.length > 0 ? `${listed(rewritten)} ${rewritten.length === 1 ? "is" : "are"} rewritten` : null,
  ].filter(Boolean);
  return parts.length === 0 ? `${m.title} changes.` : `${m.title} changes, and ${parts.join(", and ")}.`;
}

/**
 * The line beside Place in this order (the plan's `willDo`): where the ready
 * rows are placed, each milestone added or changed, each journey added or
 * rewritten, and what waits on a proposal. An added milestone no ready row
 * goes into *is added with its {n} journeys and waits for work*; *joins
 * Plan* is said only of one a ready row is placed into.
 */
export function placeNextWillDo(rows: readonly WillDoRow[], milestones: readonly PlaceNextMilestone[], held: PlaceNextHeld = { milestones: [], journeys: [] }): string {
  const heldAs = new Set(held.milestones.map((h) => h.title));
  // An added milestone Plan already holds under its title is named as that one, and said to be left out.
  const added = milestones.filter((m) => m.ref === null && !heldAs.has(m.title));
  const ready = readyByMilestone(rows);
  const waits = rows.filter((r) => r.waitsOnProposal);
  // An added one no ready row goes into waits for work; its own waiting rows are said with it.
  const waiting = added.filter((m) => !ready.has(m.title));
  return [
    ...(ready.size > 0 ? placedSentences(ready, added) : ["Nothing is ready to place yet."]),
    ...waiting.map((m) => waitingAddedSentence(m, waits.some((r) => r.milestone === m.title))),
    ...milestones.filter((m) => m.ref !== null).map(changedSentence),
    ...othersSentence(waits.filter((r) => !waiting.some((m) => m.title === r.milestone)).length),
    ...leftOutSentences(held),
  ].join(" ");
}

/** The proposals still to accept that no added milestone waits on: they go in on Accept. */
function othersSentence(n: number): string[] {
  if (n === 0) return [];
  return [`The other ${n === 1 ? "one goes in" : `${n} go in`} when you accept ${n === 1 ? "the proposal" : "the proposals"}.`];
}

/** What the press would leave out, a sentence each. */
function leftOutSentences(held: PlaceNextHeld): string[] {
  return [
    ...held.milestones.map((h) => `${h.title} is on Plan already as ${h.ref}, so it is not added again.`),
    ...held.journeys.map((h) => `The journey "${h.title}" is on Journeys already as ${h.ref}, so it is not added again.`),
  ];
}

/** A count of things said with its noun: "1 journey", "2 journeys". */
function counted(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** What a press applied beyond placing, in History's words: the milestones added or changed, and the journeys added. */
function appliedParts(applied: PlaceNextApplied | null): string[] {
  if (!applied) return [];
  return [
    ...(applied.milestones.length > 0 ? [`${listed(applied.milestones.map((m) => m.title))} added or changed`] : []),
    ...(applied.journeysAdded.length > 0 ? [`${counted(applied.journeysAdded.length, "journey", "journeys")} added`] : []),
  ];
}

/**
 * History's line for a placed What to place next, after *Placed by {name}
 * at {moment}*: the refs placed, the milestones added or changed, the
 * journeys added, then what waits on a proposal and what was left out.
 */
export function placedThen(placed: readonly string[], applied: PlaceNextApplied | null, waiting: number): string {
  const parts = [placed.length > 0 ? `${listed(placed)} placed` : "nothing new placed", ...appliedParts(applied)];
  const wait = waiting === 0 ? "" : `; ${waiting} ${waiting === 1 ? "is" : "are"} placed once you accept ${waiting === 1 ? "the proposal" : "the proposals"}`;
  const left = applied?.leftOut.length ? `. Left out: ${applied.leftOut.join(" ")}` : "";
  return `: ${parts.join(", ")}${wait}${left}`;
}
