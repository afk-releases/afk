import type { JourneyReplay } from "../store/journey-replays";

/**
 * A candidate's rounds on a staging place, judged from its replays
 * (AFK-5510, part 4 of AFK-5244's plan; settled with AFK-5244 on 8 Nov
 * 2026). Pure: `staging-rounds.ts` asks the next attempt from it, and
 * `journeys-replayed` reads the newest round that ended.
 *
 * - **A round** replays every complete journey the candidate declares on
 *   the staging place, one attempt at a time. Round 1 starts once the
 *   staging step's delivery of the candidate finished, and each next round
 *   {@link ROUND_GAP_MS} after the last ended.
 * - **A journey that ran and failed at a step** runs once more at once, in
 *   the same round. A second failure refuses the candidate: its rounds stop.
 * - **A lost attempt**, the infrastructure's rather than the journey's,
 *   runs again {@link LOST_RETRY_MS} after it ended, refusing nothing. The
 *   {@link LOST_MOST}th lost attempt of one journey holds the round as
 *   "couldn't run", which ends it, and the next round tries afresh.
 * - **A round passes** once every journey passed in it.
 */

/** How long after a round ends the next starts. */
export const ROUND_GAP_MS = 15 * 60_000;
/** How long after a lost attempt ends the journey runs again. */
export const LOST_RETRY_MS = 5 * 60_000;
/** Lost attempts of one journey that hold its round as couldn't run. */
export const LOST_MOST = 3;
/** Failed attempts of one journey that refuse the candidate. */
export const FAILED_MOST = 2;

/** One complete journey the candidate's build declares, at the commit of the repo that declares it. */
export interface RoundJourney {
  journeyId: string;
  ref: string;
  repo: string;
  sha: string;
  /** Its entry says `replay: copy`: its attempts serve a copy at `sha` rather than run against the place (AFK-10901). */
  onCopy?: boolean;
}

/** Where one journey stands in a round. */
export type JourneyInRound =
  | { state: "waiting" | "running" | "passed" | "refused" | "held"; attempts: JourneyReplay[] }
  /** It failed once at a step: it runs again now. */
  | { state: "failed-once"; attempts: JourneyReplay[] }
  /** Its last attempt was lost: it runs again at `retryAt`. */
  | { state: "lost"; attempts: JourneyReplay[]; retryAt: number };

/** One round: under way, passed, held (couldn't run) or refused. */
export interface Round {
  round: number;
  state: "running" | "passed" | "held" | "refused";
  /** When it ended, the newest of its attempts' ends; null while under way. */
  endedAt: string | null;
  journeys: { journey: RoundJourney; at: JourneyInRound }[];
}

const endOf = (r: JourneyReplay) => (r.endedAt ? Date.parse(r.endedAt) : 0);

function journeyIn(attempts: JourneyReplay[]): JourneyInRound {
  const failed = attempts.filter((a) => a.state === "failed" && !a.lost).length;
  const lost = attempts.filter((a) => a.state === "failed" && a.lost).length;
  const last = attempts.at(-1);
  if (attempts.some((a) => a.state === "passed")) return { state: "passed", attempts };
  if (failed >= FAILED_MOST) return { state: "refused", attempts };
  if (lost >= LOST_MOST) return { state: "held", attempts };
  if (!last) return { state: "waiting", attempts };
  if (last.state === "running") return { state: "running", attempts };
  return last.lost ? { state: "lost", attempts, retryAt: endOf(last) + LOST_RETRY_MS } : { state: "failed-once", attempts };
}

/** Every round the rows hold for these journeys, oldest first. Rows of other journeys or commits are passed over. */
export function judgeRounds(journeys: readonly RoundJourney[], rows: readonly JourneyReplay[]): Round[] {
  const mine = rows.filter((r) => r.round !== null && journeys.some((j) => j.journeyId === r.journeyId && j.sha === r.sha));
  const most = mine.reduce((m, r) => Math.max(m, r.round ?? 0), 0);
  const out: Round[] = [];
  for (let n = 1; n <= most; n++) {
    const inRound = mine.filter((r) => r.round === n);
    const each = journeys.map((journey) => ({
      journey,
      at: journeyIn(inRound.filter((r) => r.journeyId === journey.journeyId && r.sha === journey.sha).sort((a, b) => (a.attempt ?? 0) - (b.attempt ?? 0))),
    }));
    const state = each.some((e) => e.at.state === "refused")
      ? "refused"
      : each.some((e) => e.at.state === "held")
        ? "held"
        : each.every((e) => e.at.state === "passed")
          ? "passed"
          : "running";
    const ended = state === "running" ? null : inRound.reduce((m, r) => Math.max(m, endOf(r)), 0);
    out.push({ round: n, state, endedAt: ended === null ? null : new Date(ended).toISOString(), journeys: each });
  }
  return out;
}

/** The attempt a round's runner asks next, or why none is due: refused, waiting on what runs, or due at a time. */
export type NextAttempt =
  | { kind: "attempt"; journey: RoundJourney; round: number; attempt: number }
  | { kind: "refused" }
  | { kind: "busy" }
  | { kind: "due"; at: number };

/** What comes next for a candidate whose rounds stand as `rounds`, at `now`. */
export function nextAttempt(journeys: readonly RoundJourney[], rounds: readonly Round[], now: number): NextAttempt {
  if (journeys.length === 0) return { kind: "busy" };
  const latest = rounds.at(-1);
  if (!latest) return { kind: "attempt", journey: journeys[0], round: 1, attempt: 1 };
  if (latest.state === "refused") return { kind: "refused" };
  if (latest.state !== "running") {
    const at = Date.parse(latest.endedAt!) + ROUND_GAP_MS;
    return now >= at ? { kind: "attempt", journey: journeys[0], round: latest.round + 1, attempt: 1 } : { kind: "due", at };
  }
  if (latest.journeys.some((e) => e.at.state === "running")) return { kind: "busy" };
  let due = Infinity;
  for (const { journey, at } of latest.journeys) {
    const attempt = at.attempts.length + 1;
    if (at.state === "waiting" || at.state === "failed-once") return { kind: "attempt", journey, round: latest.round, attempt };
    if (at.state === "lost") {
      if (now >= at.retryAt) return { kind: "attempt", journey, round: latest.round, attempt };
      due = Math.min(due, at.retryAt);
    }
  }
  return due < Infinity ? { kind: "due", at: due } : { kind: "busy" };
}

/** The newest round that ended, passed, held or refused; null while none has. */
export const lastEnded = (rounds: readonly Round[]): Round | null => [...rounds].reverse().find((r) => r.state !== "running") ?? null;

/**
 * What an attempt came to, in one line (AFK-6080): its error's first line,
 * or, where that line ends in a colon, a header over a pod's output, the
 * first `[afk]` line under the output's `[afk] check:`, which says why
 * (the staging place didn't answer, say). Null for an attempt with no error.
 */
export function attemptReason(error: string | null | undefined): string | null {
  if (!error) return null;
  const lines = error.split("\n");
  const first = lines[0].trim();
  if (!first.endsWith(":")) return first;
  const check = lines.findIndex((l) => l.trim() === "[afk] check:");
  const why = check < 0 ? undefined : lines.slice(check + 1).find((l) => /^\[afk\] \S/.test(l.trim()));
  return why ? why.trim().replace(/^\[afk\] /, "") : first;
}

/**
 * What a lost attempt's reason says where its step failed while the place's
 * cell had no room for what the test started there (AFK-8193): read by the
 * held round's words, which then point at the place's capacity.
 */
export const NO_ROOM = "had no room in its cell for what the test started there";

/** Rounds after a told hold within which a hold for the same reasons is told to nobody (AFK-6389). */
export const QUIET_ROUNDS = 6;

/** What a held round was lost to: each held journey's ref with each distinct reason its attempts came to, sorted. */
export function heldReasons(round: Round): string[] {
  const out = new Set<string>();
  for (const { journey, at } of round.journeys) {
    if (at.state !== "held") continue;
    for (const a of at.attempts) out.add(`${journey.ref}: ${attemptReason(a.error) ?? "no reason recorded"}`);
  }
  return [...out].sort();
}

/**
 * The told hold that the newest round, held, repeats (AFK-6389): the newest
 * earlier round of the same candidate whose hold a session heard (a stamp
 * stands on one of its attempts), where it was lost to exactly the same
 * reasons and is fewer than {@link QUIET_ROUNDS} rounds back. Null where the
 * hold is news: no told round, a changed reason, or the rhythm come round.
 * A new commit is a new candidate, whose rounds start afresh.
 */
export function repeatedHold(rounds: readonly Round[]): Round | null {
  const held = rounds.at(-1);
  if (!held || held.state !== "held") return null;
  const told = [...rounds.slice(0, -1)].reverse().find((r) => r.state === "held" && r.journeys.some((e) => e.at.attempts.some((a) => a.toldAt)));
  if (!told || held.round - told.round >= QUIET_ROUNDS) return null;
  const was = heldReasons(told);
  const now = heldReasons(held);
  return was.length === now.length && was.every((x, i) => x === now[i]) ? told : null;
}
