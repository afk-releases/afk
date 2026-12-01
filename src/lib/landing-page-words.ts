import type { LandingGraphStep, LandingView } from "./domain/chrome-status";
import { aboutMinutes, minutesWords, placeIn, placeWords, POD_NOTE_LINE } from "./landing-words";

/**
 * What a landing's page says (AFK-4952, Part 2 of AFK-4930's plan): a step's
 * time, its state words, the output's heading and the summary band. The
 * times run up to the `now` the page ticks, once a second, from each step's
 * start, so they never wait for the page's next read. Pure, so the words are
 * held by tests; `LandingPage.tsx` draws them.
 */

/** A step's time, compact to fit a 152px step: "0s", "47s", "3m 43s", "1h 5m". A departure from DESIGN.md the design records. */
export function compactTime(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** A wait's time, to the minute once past one: "47s", "7m", "1h 5m", and past a day "1d 6h", as a wait on GitHub can run (AFK-10415). */
export function waitTime(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h ${m % 60}m` : `${Math.floor(h / 24)}d ${h % 24}h`;
}

/**
 * A check's output as the page draws it (AFK-5810): a line the pod's word
 * wrote counts up from its start at `now`, "[afk] the pod waits for a node,
 * which the cell's pool is adding · 2m"; with no `now`, an output no longer
 * live, the line says only what the pod did.
 */
export function podNoteAt(text: string, now: number | null): string {
  return text.replace(POD_NOTE_LINE, (_, doing: string, since: string) => (now === null ? doing : `${doing} · ${waitTime(now - Date.parse(since))}`));
}

/** A running step's time so far at `now`, from its start; any other step's as the read gave it. */
export function runMs(step: Pick<LandingGraphStep, "state" | "startedAt" | "ms">, now: number): number | null {
  if (step.state === "running" && step.startedAt) return Math.max(0, now - Date.parse(step.startedAt));
  return step.ms;
}

/** A waiting step's wait so far at `now`; any other step's as the read gave it. */
export function waitMs(step: Pick<LandingGraphStep, "state" | "waitingSince" | "waitedMs">, now: number): number | null {
  if ((step.state === "room" || step.state === "need" || step.state === "waiting") && step.waitingSince) return Math.max(0, now - Date.parse(step.waitingSince));
  return step.waitedMs;
}

/**
 * How full a running step's bar is: its time against its usual time, full
 * once past it, and null where it isn't running or has no usual time.
 */
export function barFill(step: Pick<LandingGraphStep, "state" | "startedAt" | "ms" | "usualMs">, now: number): number | null {
  if (step.state !== "running" || !step.usualMs) return null;
  return Math.min(1, (runMs(step, now) ?? 0) / step.usualMs);
}

/** The words under a step's name, where its state says any: a check waiting for a need says none, since its edge shows it. */
export function stateWords(step: Pick<LandingGraphStep, "state" | "detail"> & Partial<Pick<LandingGraphStep, "stage">>): string | null {
  // A check on GitHub says GitHub's own word for not running: skipped (AFK-10415).
  if (step.stage === "github" && step.state === "not_run" && step.detail) return step.detail;
  switch (step.state) {
    case "room":
      return "waiting for room";
    case "not_run":
      // Why it didn't run, such as another check failing first, is the output's heading.
      return "not run";
    case "reused":
      return "reused";
    case "pending":
      return step.detail ?? "pending";
    case "need":
      return null;
    default:
      return step.detail;
  }
}

/** A count of test files as a check's line writes it, with thousands commas. */
const files = (n: number) => n.toLocaleString("en-US");

/** Whether a step's selection words show: only while it runs or once it passed, every other state keeping its own (AFK-11886). */
const selectionShows = (step: Pick<LandingGraphStep, "state" | "selection">) => !!step.selection && (step.state === "running" || step.state === "passed");

/** A check's graph box words beside its time (AFK-11886, the plan's row 1): `selected` or `whole` while it runs or once it passed. */
export function boxWords(step: Pick<LandingGraphStep, "state" | "detail" | "selection"> & Partial<Pick<LandingGraphStep, "stage">>): string | null {
  if (!selectionShows(step)) return stateWords(step);
  return step.selection!.selected === null ? "whole" : "selected";
}

/** A check's list row words (AFK-11886, the plan's row 2): `N of M files` or `all M files` while it runs or once it passed. */
export function rowWords(step: Pick<LandingGraphStep, "state" | "detail" | "selection"> & Partial<Pick<LandingGraphStep, "stage">>): string | null {
  if (!selectionShows(step)) return stateWords(step);
  const { selected, of } = step.selection!;
  return selected === null ? `all ${files(of)} files` : `${files(selected)} of ${files(of)} files`;
}

/** The test files a run said it ran, for the output's heading (the plan's row 3): "the N of M test files this change reaches", "all M test files, since the change touches ‹path›". */
function ranWords(selection: NonNullable<LandingGraphStep["selection"]>): string {
  if (selection.selected !== null) return `the ${files(selection.selected)} of ${files(selection.of)} test files this change reaches`;
  return `all ${files(selection.of)} test files${selection.since ? `, since the change touches ${selection.since}` : ""}`;
}

/** A running step's time beside its usual time: " · 3m 43s of about 7m 30s". */
const timing = (step: Pick<LandingGraphStep, "usualMs">, ms: number | null) => `${ms !== null ? ` · ${compactTime(ms)}` : ""}${step.usualMs ? ` of about ${compactTime(step.usualMs)}` : ""}`;

/** A run's time after its words, where it has one: ", in 3m 43s". */
const took = (words: string, ms: number | null) => (ms !== null ? `${words} ${compactTime(ms)}` : "");

/** How a failed run's heading opens, by its detail: a failure, a timeout or an interrupt; any other reads as before. */
const FAILED_LEAD: Record<string, string> = { "": "Failed in", "timed out": "Timed out in", interrupted: "Interrupted in" };

/** A heading's words around the files a run said it ran, by its state: what comes before them and what after, or null where the state reads as before. */
function selectionLead(step: LandingGraphStep, ms: number | null, lastToEnd: boolean): [string, string] | null {
  if (step.state === "running") return ["Running", timing(step, ms)];
  if (step.state === "passed") return ["Passed:", `${took(", in", ms)}${lastToEnd ? ", the last check to end" : ""}`];
  const failed = step.state === "failed" ? FAILED_LEAD[step.detail ?? ""] : undefined;
  return failed ? [failed, took(", after", ms)] : null;
}

/** The output's heading for a check that said what it ran (AFK-11886), or null where it said nothing or its state reads as before. */
function selectionHeading(step: LandingGraphStep, ms: number | null, lastToEnd: boolean): string | null {
  const lead = step.selection ? selectionLead(step, ms, lastToEnd) : null;
  return lead && step.selection ? `${lead[0]} ${ranWords(step.selection)}${lead[1]}` : null;
}

/** What a screen reader hears for a step's mark, which the icon alone can't say. */
export const STATE_NAME: Record<LandingGraphStep["state"], string> = {
  passed: "passed",
  running: "running",
  room: "waiting for room",
  need: "waiting for the checks it needs",
  failed: "failed",
  not_run: "not run",
  reused: "reused",
  pending: "pending",
  waiting: "waiting",
  commented: "commented",
};

/** The output's heading beside the step's name: "running · 3m 43s of about 7m 30s", "failed after 5m 58s". */
export function outputWords(step: LandingGraphStep, now: number, lastToEnd: boolean): string {
  const ms = runMs(step, now);
  return selectionHeading(step, ms, lastToEnd) ?? stateHeading(step, ms, now, lastToEnd);
}

/** The output's heading by the step's state alone. */
function stateHeading(step: LandingGraphStep, ms: number | null, now: number, lastToEnd: boolean): string {
  switch (step.state) {
    case "running":
      return `running${timing(step, ms)}`;
    case "passed":
      return `passed${ms !== null ? ` in ${compactTime(ms)}` : ""}${lastToEnd ? ", the last check to end" : ""}`;
    case "failed":
      return `${step.detail ?? "failed"}${ms !== null ? ` after ${compactTime(ms)}` : ""}`;
    case "room": {
      const w = waitMs(step, now);
      return `waiting for room${w !== null ? ` · ${waitTime(w)}` : ""}`;
    }
    case "need":
      return step.detail ?? "waiting for the checks it needs";
    case "reused":
      return step.detail ?? "reused";
    case "not_run":
      return step.detail ?? "not run";
    case "pending":
      return step.detail ?? "pending";
    // A wait on people on GitHub reads how long it has waited, never a time left (AFK-10415).
    case "waiting": {
      const w = waitMs(step, now);
      return `waiting${w !== null ? ` ${waitTime(w)}` : ""}`;
    }
    case "commented":
      return step.detail ?? "commented";
  }
}

/** A sharded check's words beside its name: "2 of 4 done", "1 failed", "4 passed", or how many shards while none has run. */
export function shardWords(shards: Pick<LandingGraphStep, "state">[]): string {
  const failed = shards.filter((s) => s.state === "failed").length;
  if (failed > 0) return `${failed} failed`;
  const passed = shards.filter((s) => s.state === "passed" || s.state === "reused").length;
  if (passed === shards.length) return `${passed} passed`;
  if (shards.every((s) => s.state === "pending" || s.state === "not_run")) return `${shards.length}`;
  return `${passed} of ${shards.length} done`;
}

/** The mark a group draws for its members together: failed, running, waiting, then passed, else pending. */
export function groupState(steps: Pick<LandingGraphStep, "state">[]): LandingGraphStep["state"] {
  const has = (s: LandingGraphStep["state"]) => steps.some((x) => x.state === s);
  if (has("failed")) return "failed";
  if (has("running")) return "running";
  if (has("room")) return "room";
  if (has("need")) return "need";
  if (steps.length > 0 && steps.every((x) => x.state === "passed" || x.state === "reused")) return "passed";
  if (has("not_run") && !has("pending")) return "not_run";
  return "pending";
}

/**
 * A queued landing's place, counted and worded as its card words it
 * (AFK-5441): the train ahead counts as one, so "Starting on afk" with
 * nothing ahead, "Next on afk" behind a train alone, "2 ahead on afk".
 */
export function aheadWords(view: Pick<LandingView, "id" | "repo" | "queue">): string {
  const words = placeWords(placeIn([...(view.queue?.ahead ?? []), { id: view.id, state: "queued" }], view.id), view.repo);
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** The ends the page draws as failed: every end short of the push but a conflict (AFK-4930's plan, Decided). */
export function endedShort(state: LandingView["state"]): boolean {
  return state === "failed" || state === "held" || state === "declined" || state === "interrupted" || state === "opened";
}

/** The summary band's headline, by the landing's end. */
export function headline(view: LandingView, now: number): string {
  const repo = view.repo;
  switch (view.state) {
    case "queued":
      return aheadWords(view);
    case "running":
      return `Running${view.startedAt ? ` · ${minutesWords(now - Date.parse(view.startedAt))}` : ""}`;
    case "landed":
      return `Landed on ${repo} as ${(view.landedSha ?? "").slice(0, 7)}`;
    case "nothing":
      return `Main on ${repo} already contained it`;
    case "conflict":
      return `A conflict on ${repo}`;
    default: {
      const failed = view.steps.find((s) => s.state === "failed" && s.id !== "rebase");
      return failed ? `Failed on ${repo}: ${failed.label}` : `Failed on ${repo}`;
    }
  }
}

/** The band's second line, before any refs: the count and what is left, or how long it took and when, in the reader's zone through `when`. */
export function bandLine(view: LandingView, now: number, when: (iso: string) => string, wake = true): string {
  const done = `${view.done} of ${view.total} done`;
  const took = view.startedAt && view.endedAt ? minutesWords(Date.parse(view.endedAt) - Date.parse(view.startedAt)) : null;
  switch (view.state) {
    case "queued":
      return view.queue?.startsInMs !== null && view.queue?.startsInMs !== undefined ? `Starts in ${aboutMinutes(view.queue.startsInMs)}` : "";
    case "running":
      if (view.waitingForRoom > 0) return `${done} · ${view.waitingForRoom} ${view.waitingForRoom === 1 ? "check" : "checks"} waiting for room in the cell`;
      return view.leftMs !== null ? `${done} · ${aboutMinutes(view.leftMs)} left` : done;
    case "landed":
    case "nothing":
      return [took && `Took ${took}`, view.endedAt && `landed ${when(view.endedAt)}`, done].filter(Boolean).join(" · ");
    default:
      return [
        took && `After ${took}`,
        view.endedAt && when(view.endedAt),
        "main is unchanged",
        wake && view.doSleeps && "the Do wakes with this output when a slot is free",
      ]
        .filter(Boolean)
        .join(" · ");
  }
}

/**
 * A group's members as one step, for the row that folds them (AFK-4953): its
 * mark from `groupState`, its time from the first member's start to the last
 * one's end, ticking while any runs, and its usual time the longest member's.
 */
export function groupStep(id: string, label: string, members: LandingGraphStep[]): LandingGraphStep {
  const state = groupState(members);
  const ran = members.filter((m) => m.startedAt !== null);
  const start = ran.length > 0 ? Math.min(...ran.map((m) => Date.parse(m.startedAt!))) : null;
  const end = ran.length > 0 && ran.every((m) => m.state !== "running" && m.ms !== null) ? Math.max(...ran.map((m) => Date.parse(m.startedAt!) + m.ms!)) : null;
  const usual = members.map((m) => m.usualMs).filter((u): u is number => u !== null);
  return {
    id,
    label,
    stage: members[0]?.stage ?? "checks",
    group: null,
    state,
    detail: null,
    startedAt: start === null ? null : new Date(start).toISOString(),
    ms: start !== null && end !== null ? end - start : null,
    waitingSince: null,
    waitedMs: null,
    usualMs: state === "running" && usual.length === members.length ? Math.max(...usual) : null,
    needs: [],
  };
}
