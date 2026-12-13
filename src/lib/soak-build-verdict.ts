import { SOAK_BUILD_TRIES, type SoakBuild, type SoakBuildCause, type SoakBuildPod } from "./domain/chrome-status";
import type { CellAgentPod } from "./cells/types";
import { makeRules, redactText } from "./redaction";

/** How a staging hub's build of its own release is judged (AFK-12618, `soak-build.ts`): when a try may start, its verdict against the agent's pod, and the build's state after it. Pure, for the suite. */

/** How long a build may wait for a quiet board and its cell before it stands unrun, so a board that never quietens holds the soak rather than its load. */
export const START_BY_MS = 3 * 3600_000;
/** How long the cell's agent must have run before a try starts under it: the upgrade that brings it starts tasks first (AFK-12618). */
export const SETTLE_MS = 2 * 60_000;
/**
 * A failure that is staging's own rather than the candidate's: BuildKit lost
 * under it (`buildkitEndsOf` in the agent: killed for memory, evicted,
 * preempted or lost with its node), its disk or Zot full, or its reach out
 * (egress, a registry or a mirror) down, or BuildKit never placed within
 * the agent's wait, where no node had room for its request (AFK-12647). Read as
 * a reason to build again, then to hold the soak, never to fail it: a
 * candidate's fault worded so still holds the soak, as `unrun`.
 */
export const STAGING_FAULT = /lost with its BuildKit|died under this build|BuildKit did not come up|no space left on device|ENOSPC|disk quota exceeded|quota exceeded|i\/o timeout|TLS handshake timeout|temporary failure in name resolution|could not resolve host|proxyconnect|403 Forbidden.*proxy|503 Service Unavailable|too many requests|429 Too Many Requests/i;

/** The record of a build that can't be asked, since the board's image names no whole commit: unrun, never the candidate's. */
export function noCommitBuild(product: string, version: string, at = new Date()): SoakBuild {
  return { ...freshBuild(product, version, at), state: "unrun", why: "this hub's image names no whole commit (AFK_BUILD_COMMIT), which the cell's release build needs", cause: "commit", endedAt: at.toISOString() };
}

/** What a build waits on before a try can start, and whose that is. */
export type Waiting = { why: string; cause: SoakBuildCause };

const RULES = makeRules([]);
/** A why cut to its first line, which names what failed, and its last three, where buildctl says why; anything afk's patterns take for a secret replaced. */
export function cleanBuildWhy(why: string): string {
  const lines = why.split("\n").filter((l) => l.trim());
  const kept = lines.length > 4 ? [lines[0], "…", ...lines.slice(-3)] : lines;
  return redactText(kept.join("\n").slice(-1000), RULES).text;
}

/** The agent's pod as a build sees it: null where its hello didn't say its restarts. */
export function podSeen(record: CellAgentPod | null | undefined): SoakBuildPod | null {
  return record && record.restarts !== null ? { pod: record.pod, restarts: record.restarts, startedAt: record.startedAt } : null;
}

/** The agent's highest per-minute peak from the minute `from` falls in to `to`, in bytes; null where it said none in that span. Pure, for the suite. */
export function peakAcross(peaks: CellAgentPod["peaks"], from: string, to: string): number | null {
  const start = Math.floor(Date.parse(from) / 60_000) * 60_000;
  const end = Date.parse(to);
  const inside = (peaks ?? []).filter((p) => Date.parse(p.at) >= start && Date.parse(p.at) <= end).map((p) => p.bytes);
  return inside.length ? Math.max(...inside) : null;
}

/** Why a try can't start under the cell's agent yet, or null where it may: the chart it runs, and how long it has run. Pure, for the suite. */
export function notYetUnder(agent: CellAgentPod, chart: { running: string | null; named: string | null }, at: Date): Waiting | null {
  if (!chart.named) return { why: "waiting for this hub to name an afk-cell chart, whose agent the build runs under", cause: "staging" };
  if (chart.running !== chart.named) return { why: `waiting for the cell's agent to run afk-cell ${chart.named}, the chart this release names (it runs ${chart.running ?? "a chart it hasn't said"})`, cause: "agent" };
  const ran = at.getTime() - Date.parse(agent.startedAt);
  if (!(ran >= SETTLE_MS)) return { why: `waiting for the cell's agent to have run ${SETTLE_MS / 60_000} minutes since its start at ${agent.startedAt}, so no upgrade under way ends the build`, cause: "agent" };
  return null;
}

/** How a build ended, as the cell answered. */
export type BuildEnd = { ok: true } | { ok: false; lost: boolean; message: string };

/** A try's verdict: the build stands judged, or it is built again, saying why. */
export type BuildVerdict = { state: "passed" | "failed"; why: string | null } | { again: string };

/**
 * Judge one try, given the agent's pod before it and after (AFK-12618). Pure,
 * for the suite. A rise in the restart count on the same pod is the
 * candidate's, whatever the build answered; a pod replaced under it, a build
 * that answered built with no word from the pod it started under (AFK-14008), a task
 * the hub lost with the agent running on, or a failure {@link STAGING_FAULT}
 * reads as staging's, is built again.
 */
export function judgeTry(end: BuildEnd, before: SoakBuildPod, after: CellAgentPod | null, what = "build"): BuildVerdict {
  const byPod = podVerdict(before, after, what);
  if (byPod) return byPod;
  if (end.ok) return after?.pod === before.pod ? { state: "passed", why: null } : { again: `the cell's agent said nothing of its pod ${before.pod} within ${HELLO_WAIT_MS / 60_000} minutes of the ${what}'s end, so ${what === "build" ? "its limit and peak" : "the agent's restarts"} across it are unsaid` };
  return failureVerdict(end.lost, end.message, what);
}

/** How the agent ended last, as words: `OOMKilled, exit 137`; empty where its pod didn't say. */
function endWords(last: CellAgentPod["lastEnd"] | undefined): string {
  const exit = typeof last?.exitCode === "number" ? `exit ${last.exitCode}` : null;
  return [last?.reason, exit].filter(Boolean).join(", ");
}

/** What the agent's pod after a try says of it, whatever the build answered: a rise in its restarts on the same pod fails it, a pod replaced under it builds it again; null where the pod says neither. */
function podVerdict(before: SoakBuildPod, after: CellAgentPod | null, what: string): BuildVerdict | null {
  const seen = podSeen(after);
  if (!seen) return null;
  if (seen.pod !== before.pod) return { again: `the cell's agent pod was replaced under it (${before.pod} to ${seen.pod}), by a fence delivery or a self-upgrade` };
  const n = seen.restarts - before.restarts;
  if (n <= 0) return null;
  const how = endWords(after?.lastEnd);
  return { state: "failed", why: `the cell's agent restarted ${n} time${n === 1 ? "" : "s"} across the ${what}${how ? `, its last end ${how}` : ""}` };
}

/** A failed try with the agent's pod unchanged: built again where the hub lost it or staging's own fault failed it, else the candidate's. */
function failureVerdict(lost: boolean, message: string, what: string): BuildVerdict {
  if (lost) return { again: `the ${what} was lost with the agent's pod unchanged: ${cleanBuildWhy(message)}` };
  if (STAGING_FAULT.test(message)) return { again: `staging's own disk, reach or room: ${cleanBuildWhy(message)}` };
  return { state: "failed", why: cleanBuildWhy(message) };
}

/**
 * What a try's record holds, whether a build's or a setup run's
 * (`soak-setup.ts`, AFK-14021): both wait, are judged and stand unrun alike.
 */
export type TryRecord = Pick<SoakBuild, "why" | "cause" | "tries" | "since" | "endedAt"> & { state: string };

/** The build's next state after a try's verdict, `again` naming what a try is: built again, or run again. Pure, for the suite. */
export function afterTry<T extends TryRecord>(build: T, verdict: BuildVerdict, at: Date, again = "built again"): T {
  const endedAt = at.toISOString();
  if ("state" in verdict) return { ...build, state: verdict.state, why: verdict.why, endedAt };
  if (build.tries >= SOAK_BUILD_TRIES) return { ...build, state: "unrun", why: `${build.tries} tries kept from running by staging itself, the last: ${verdict.again}`, cause: "staging", endedAt };
  return { ...build, state: "waiting", why: `${again}: ${verdict.again}`, cause: "staging", endedAt };
}

/** The gap after a try staging lost, growing with each: 5 minutes after the first, 10 after the second, so a fault that mends itself in minutes isn't spent on at once, and three tries still fit well inside {@link START_BY_MS}. */
export const RETRY_GAP_MS = 5 * 60_000;

/**
 * What a build waits on while its gap after a try staging lost runs, or null
 * where a try may start. Pure, for the suite. Keyed on the lost try itself
 * (a waiting build with tries and an end: only {@link afterTry} leaves one),
 * never on the kept cause, which a wait for the agent during the gap
 * replaces.
 */
export function retryGapLeft(build: Pick<TryRecord, "tries" | "endedAt">, at: Date): Waiting | null {
  if (build.tries < 1 || !build.endedAt) return null;
  const left = Date.parse(build.endedAt) + build.tries * RETRY_GAP_MS - at.getTime();
  return left > 0 ? { why: `waiting ${(build.tries * RETRY_GAP_MS) / 60_000} minutes after try ${build.tries}, which staging lost, before the next`, cause: "staging" } : null;
}

/** How long a try waits for the agent's first hello after its end, to read its pod and peaks: an agent says hello every 10 minutes. */
export const HELLO_WAIT_MS = 12 * 60_000;

/** Why a try can't start where the cell's agent was last heard past {@link HELLO_WAIT_MS} before `at`, as a pod that crashed before its hello leaves it; null where it was heard within it, or not at all. Pure, for the suite. */
export function unheardSince(heard: { at: number } | null, at: Date): Waiting | null {
  if (!heard || at.getTime() - heard.at <= HELLO_WAIT_MS) return null;
  return { why: `waiting for the cell's agent to say hello again: last heard ${new Date(heard.at).toISOString()}, past the ${HELLO_WAIT_MS / 60_000} minutes it says hello within`, cause: "agent" };
}

/** Whether a waiting build already says this wait, so keeping it again would change nothing. */
export const sameWait = (build: Pick<TryRecord, "why" | "cause">, w: Waiting) => build.why === w.why && build.cause === w.cause;

/** A fresh build of a commit, waiting for a quiet board. */
export function freshBuild(product: string, commit: string, at = new Date()): SoakBuild {
  return { product, commit, state: "waiting", why: null, cause: null, tries: 0, since: at.toISOString(), startedAt: null, endedAt: null, pod: null, limitBytes: null, endLimitBytes: null, peakBytes: null };
}

/** A build that has waited past {@link START_BY_MS} to start a try, standing unrun; null where it may wait on. Pure, for the suite. */
export function startedTooLate<T extends TryRecord>(build: T, at: Date): T | null {
  const from = Date.parse(build.endedAt ?? build.since);
  if (build.state !== "waiting" || !(at.getTime() - from > START_BY_MS)) return null;
  return { ...build, state: "unrun", why: `no try could start within ${START_BY_MS / 3600_000} hours${build.why ? `: ${build.why}` : ""}`, cause: build.cause ?? "staging", endedAt: at.toISOString() };
}
