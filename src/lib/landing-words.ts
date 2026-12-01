import type { CheckPodPrep, CheckPodRoom } from "./cells/types";
import type { CheckRun, Landing, LandingOnCard } from "./domain/chrome-status";
import { pullCardLine } from "./pull-landing-words";

/**
 * What Activity says of a landing (AFK-2291, L3 of AFK-2275's plan): a card's
 * word and line in Landing, and in Proving after the push, the estimate of
 * when a queued landing starts, and what a running one is doing. Pure, so
 * the card, the region's picker and their tests read one set of rules;
 * `landing-read.ts` reads the rows they are worked out from.
 */

/**
 * `?session=` naming a card's landing rather than one of its sessions: the
 * region's picker writes it, and on a phone the journey's Landing row leads
 * there, where the region opens full screen with a back named for the ref.
 */
export const LANDING_SESSION = "landing";

/** `?session=` naming one landing of the card's todo by its id, whatever its state (AFK-10697): `landing:<id>`. */
export const landingSession = (id: string): string => `${LANDING_SESSION}:${id}`;

/** The landing a `?session=` of `landingSession`'s names, or null where it names none. */
export function landingOfSession(param: string | null): string | null {
  return param?.startsWith(`${LANDING_SESSION}:`) ? param.slice(LANDING_SESSION.length + 1) || null : null;
}

/**
 * A landing named as the todo page's Work section and Activity's picker name
 * it (AFK-4952, AFK-10697): "Landing on afk as 9fc4e07" once landed, "Main on
 * afk already contained it" where main had it, else "Landing on afk".
 */
export function landingTitle(l: { state: string; repoName: string; landedSha: string | null }): string {
  if (l.state === "landed" && l.landedSha) return `Landing on ${l.repoName} as ${l.landedSha.slice(0, 7)}`;
  if (l.state === "nothing") return `Main on ${l.repoName} already contained it`;
  return `Landing on ${l.repoName}`;
}

/** Minutes, to the nearest and at least one: "4 min", rounded as the journey's `journeySpan` is, so the card and its journey's Landing step agree. */
export function minutesWords(ms: number): string {
  return `${Math.max(1, Math.round(ms / 60_000))} min`;
}

/** "about 14 min", never less than a minute. */
export function aboutMinutes(ms: number): string {
  return `about ${Math.max(1, Math.round(ms / 60_000))} min`;
}

/**
 * When a queued landing should start: the head's time left against the
 * repo's median run this week, plus a median run for each train's worth of
 * landings queued ahead of it, a train being as deep as the one running now
 * (AFK-4435): a landing joins as one ahead lands and leaves it room. Null
 * where the repo has no landed run this week to go by. A head past the
 * median counts as about to push.
 */
export function startsIn(input: { runningFor: number | null; queuedAhead: number; medianRun: number | null; running?: number }): number | null {
  const { runningFor, queuedAhead, medianRun } = input;
  if (medianRun === null) return null;
  const left = runningFor === null ? 0 : Math.max(0, medianRun - runningFor);
  return left + Math.floor(queuedAhead / Math.max(1, input.running ?? 1)) * medianRun;
}

/** The lander's step for a landing behind the head whose checks passed, until those ahead land as it was checked on them (AFK-2437). */
export const TRAIN_WAIT_STEP = "waiting for the landings ahead of it to land as it was checked on them";
/** The lander's step for a landing checked again, since one ahead didn't land as it was checked on (AFK-2437). */
export const TRAIN_AGAIN_STEP = "checking again: a landing ahead of it didn't land as it was checked on";
/**
 * An attempt of a landing set aside to be checked again (AFK-6351): `shas`,
 * the commits its checks ran on and any its checks handed back; `carried`,
 * the landings ahead its base carried, front first; `moved`, the landing
 * ahead whose move set it aside, where one did; and `why`, where that move
 * was only what checks handed back, or main moving under it.
 */
export interface CheckedAgain {
  shas: string[];
  carried: string[];
  moved: string | null;
  why?: "handedBack" | "newerMain";
}

/** How a landing ahead ended, after "which". */
const ENDED_HOW: Record<string, string> = {
  failed: "failed",
  conflict: "met a conflict",
  held: "was held for the Security lead",
  declined: "was declined",
  interrupted: "was interrupted",
  nothing: "landed nothing",
};

/**
 * The line a landing's result gives an attempt checked again (AFK-6351),
 * from the rows of the landings it names as they stand now: "checked first
 * on AFK-2282's landing, which failed, then again without it", so a run
 * that failed there reads as that base's, never the change's. A carried
 * landing that ended without landing is named first, since it is the cause
 * however many landings between moved because of it.
 */
export function checkedAgainLine(c: CheckedAgain, rowOf: (id: string) => { ref: string; state: string } | undefined): string {
  if (c.why === "newerMain") return "checked first on an older main, then again on a newer one";
  const ended = c.carried.map(rowOf).find((r) => r && r.state in ENDED_HOW);
  if (ended) return `checked first on ${ended.ref}'s landing, which ${ENDED_HOW[ended.state]}, then again without it`;
  const moved = c.moved ? rowOf(c.moved) : undefined;
  if (!moved) return "checked first on a base that moved, then again";
  if (c.why === "handedBack") return `checked first on ${moved.ref}'s landing, which then took a commit of what its checks handed back, then again on that`;
  if (!c.carried.includes(c.moved!)) return `checked first without ${moved.ref}'s landing, which was checked again, then again with it`;
  return `checked first on ${moved.ref}'s landing, which was checked again, then again on it as it then stood`;
}

/** Runs of a landing on a commit no attempt it recorded ran on: an earlier life's, or main's move before AFK-6351. */
export const CHECKED_ELSEWHERE = "checked earlier on a base since set aside, then again";

/** The step of a queued landing whose guardrail change the Security lead judges while it waits (AFK-4588). */
export const QUEUED_HELD_STEP = "held for the Security lead's verdict while it queues";

/**
 * What a landing does in a card's line and the region's picker, short enough
 * for the column's 216px floor (AFK-4435): a train's steps in a few words,
 * where the lander's own sentence runs too long.
 */
export function shortDoing(doing: string | null): string | null {
  if (doing === TRAIN_WAIT_STEP) return "waiting on those ahead";
  if (doing === TRAIN_AGAIN_STEP) return "checking again";
  if (doing === QUEUED_HELD_STEP) return "held for the Security lead";
  return doing;
}

/**
 * A queued landing's place, from its repo's landings in flight in the
 * queue's own order (running first): the queued ahead of it, and one more for
 * the train while anything runs, however deep (AFK-4435), so the first queued
 * is next. 0 for a landing that runs, or that is not in the queue. What
 * `placeWords` words, on the card, the picker and the journey alike (AFK-5129).
 */
export function placeIn(queue: readonly { id: string; state: string }[], id: string): number {
  const at = queue.findIndex((r) => r.id === id);
  if (at < 0 || queue[at].state !== "queued") return 0;
  const queuedAhead = queue.slice(0, at).filter((r) => r.state === "queued").length;
  return queuedAhead + (queue.some((r) => r.state === "running") ? 1 : 0);
}

/** Its place in its repo's queue: "next on afk", "2 ahead on afk". */
export function placeWords(ahead: number, repo: string): string {
  if (ahead <= 0) return `starting on ${repo}`;
  return ahead === 1 ? `next on ${repo}` : `${ahead} ahead on ${repo}`;
}

/**
 * The running checks' names, three at most and then a count (AFK-4126):
 * checks run side by side, so a landing may run ten at once. "types",
 * "suite-1 and types", "suite-1, suite-2 and types", "suite-1, suite-2,
 * suite-3 and 7 more".
 */
function checkingNames(names: string[]): string {
  if (names.length <= 3) return andList(names);
  return `${names.slice(0, 3).join(", ")} and ${names.length - 3} more`;
}

type DoingRun = Pick<CheckRun, "name" | "state" | "startedAt"> & Partial<Pick<CheckRun, "output" | "waitsFor" | "waitingSince">>;

/** What a running check waits for before it runs, if anything (AFK-4951): its row's record, or the note a row made before it carries. */
export function runWaitsFor(run: Pick<CheckRun, "state"> & Partial<Pick<CheckRun, "output" | "waitsFor">>): "room" | "needs" | null {
  if (run.state !== "running") return null;
  if (run.waitsFor) return run.waitsFor;
  return waitingFor(run.output) !== null ? "needs" : null;
}

/**
 * What a running landing is doing, in a few words: the lander's step, or
 * where it is checking, the checks of its actually running, so "checking:
 * suite and types" becomes "checking: suite" once types has passed, three
 * names at most (AFK-4951). A sharded check is named once, however many of
 * its shards still run (AFK-4129). A check waiting for room in its cell or
 * for its needs isn't checking yet; where every check of the landing waits
 * and one waits for room, it is "waiting for room". With since when. A
 * queued landing does nothing, unless the lander sent it back to the queue
 * and its step says what it waits on (AFK-4822).
 */
export function doingOf(landing: Pick<Landing, "state" | "step" | "startedAt">, runs: DoingRun[]): { doing: string | null; since: string | null } {
  if (landing.state === "queued") return { doing: landing.step ?? null, since: null };
  if (landing.state !== "running") return { doing: null, since: null };
  const step = landing.step ?? null;
  const running = runs.filter((r) => r.state === "running" && runWaitsFor(r) === null);
  if (step?.startsWith("checking") && running.length > 0) {
    return { doing: `checking: ${checkingNames([...new Set(running.map((r) => r.name))])}`, since: running[0].startedAt };
  }
  const forRoom = runs.filter((r) => runWaitsFor(r) === "room");
  if (step?.startsWith("checking") && forRoom.length > 0) {
    const since = forRoom.map((r) => r.waitingSince ?? r.startedAt).sort()[0];
    return { doing: "waiting for room", since };
  }
  // Before its first check starts, the lander's step names them all.
  if (step?.startsWith("checking: ")) return { doing: `checking: ${checkingNames(step.slice("checking: ".length).split(", "))}`, since: landing.startedAt };
  return { doing: step, since: landing.startedAt };
}

/** The card's word at its band's end, where its landing says one: queued, landing, landed. */
export function landingWord(landing: LandingOnCard, column: string): { text: string; className: string } | null {
  if (column === "landing") {
    // A pull request open on GitHub is still landing (AFK-10415).
    return landing.state === "running" || landing.state === "in_review"
      ? { text: "landing", className: "text-primary" }
      : landing.state === "queued"
        ? { text: "queued", className: "text-muted-foreground" }
        : null;
  }
  if (column === "proving" && landing.landed) return { text: "landed", className: "text-success" };
  return null;
}

/**
 * The card's line, where its landing says one: its place and start, what it
 * is checking, its restart, or where its pull request on GitHub stands
 * (AFK-10415). Without `startsIn`, a queued landing's
 * *starts in about …* is left off, as a lead that would pass Line 3's two
 * lines drops it first (AFK-5119).
 */
export function landingLine(landing: LandingOnCard, column: string, now: number, startsIn = true): string | null {
  // Its pull request on GitHub, once afk has pushed (AFK-10415): a later push still on the lander says what the lander does.
  if (landing.pull && landing.state !== "queued" && landing.state !== "running") return pullCardLine(landing.pull, now);
  if (column === "landing" && landing.state === "queued") {
    const place = placeWords(landing.ahead, landing.repo);
    // One held for the Security lead keeps its place beside the hold (AFK-4588).
    if (landing.doing === QUEUED_HELD_STEP) return `${place} · ${shortDoing(landing.doing)}`;
    // One the lander sent back to the queue says what it waits on (AFK-4822).
    if (landing.doing) return landing.doing;
    return startsIn && landing.ahead > 0 && landing.startsInMs !== null ? `${place} · starts in ${aboutMinutes(landing.startsInMs)}` : place;
  }
  if (column === "landing" && landing.state === "running") {
    const doing = shortDoing(landing.doing);
    if (!doing) return `landing on ${landing.repo}`;
    return landing.doingSince ? `${doing} · ${minutesWords(now - Date.parse(landing.doingSince))}` : doing;
  }
  return null;
}

/** A landing's state in a word or two, as its picker and the todo page's Work rows say it. */
export type LandingStateWord = "landed" | "conflict" | "failed" | "queued" | "running" | "open on GitHub" | "merged on GitHub";

/**
 * The region's picker beside "Landing on afk": the landing's state in a word.
 * A pull request open on GitHub (AFK-10411) is *open on GitHub*, and a merge
 * there afk didn't check is *merged on GitHub*: neither failed.
 */
export function landingStateWord(landing: { state: string }): LandingStateWord {
  if (landing.state === "landed" || landing.state === "nothing") return "landed";
  if (landing.state === "conflict") return "conflict";
  if (landing.state === "queued" || landing.state === "running") return landing.state;
  if (landing.state === "in_review") return "open on GitHub";
  if (landing.state === "merged") return "merged on GitHub";
  return "failed";
}

/** What a check's run row says while it waits on its needs (AFK-4127), until its clock restarts. */
const WAITING = "[afk] waiting for ";

/** "build", "setup and build", "setup, pool and build". */
export function andList(names: string[]): string {
  return names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** The note a check's run row carries while it waits on these needs (AFK-4127). */
export function waitingNote(needs: string[]): string {
  return `${WAITING}${andList(needs)}`;
}

/** What a running check waits on, "waiting for build", from its row's note, or null where it isn't waiting. */
export function waitingFor(output: string | null | undefined): string | null {
  return output?.startsWith(WAITING) ? output.slice("[afk] ".length).split("\n")[0] : null;
}

/** The line a check ends `skipped` with where a need didn't pass (AFK-4127): "[afk] skipped: build failed". */
export function needSkipped(why: string): string {
  return `[afk] skipped: ${why}`;
}

/** What a check reused rather than run says (AFK-4128): "[afk] reused from <sha>", the whole commit whose landed run published its key. */
export function reusedNote(from: string): string {
  return `[afk] reused from ${from}`;
}

/** What a placed check pod's step does, in words (AFK-5810). */
const PREP_WORDS: Record<CheckPodPrep["step"], string> = {
  tree: "fetching the tree",
  keep: "copying the kept files",
  setup: "running setup",
  check: "starting the check",
};

/** What a check's pod does before its command prints (AFK-5810), where its cell says it. */
function podDoing(room: CheckPodRoom, prep: CheckPodPrep | null | undefined): string {
  if (room === "node") return "waits for a node, which the cell's pool is adding";
  if (room === "room") return "waits for room no node of the cell's pool can make";
  if (room === "cell") return "is made again on the cell's own pool";
  if (!prep) return "is on a node, preparing";
  return `is on a node, preparing: ${prep.pulling ? `pulling an image, then ${PREP_WORDS[prep.step]}` : PREP_WORDS[prep.step]}`;
}

const POD_NOTE = "[afk] the pod ";

/**
 * The line a running check's output carries until its command prints
 * (AFK-5810): what its pod does, and since when, which the page counts up
 * from (`podNoteAt`) and a reader of the raw output reads as it is.
 */
export function podNote(room: CheckPodRoom, prep: CheckPodPrep | null | undefined, since: string): string {
  return `${POD_NOTE}${podDoing(room, prep)} (since ${since})`;
}

/** A `podNote` line in a check's output: what it says, and since when. */
export const POD_NOTE_LINE = /^(\[afk\] the pod [^\n]*) \(since (\d{4}-\d\d-\d\dT[\d:.]+Z)\)$/gm;
