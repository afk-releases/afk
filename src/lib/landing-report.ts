import type { CheckRun, Landing } from "./domain/chrome-status";
import { checkRunsOfLanding, getLanding, landingsAhead } from "./store/bound/landings";
import { getProductRepo } from "./store/bound/products";
import { mergeWhen, pullOf } from "./pull-requests/record";
import { checkLabel } from "./checks";
import { checkColumn, failedOrLost } from "./check-column";
import { CHECKED_ELSEWHERE, checkedAgainLine } from "./landing-words";
import { attemptRuns } from "./landing-attempts";

export { checkedAgainOf } from "./landing-attempts";

/**
 * A landing as `land` hands it back: apart from `lander.ts`, so a Do's wait
 * on a landing (`landing-wait.ts`) says what `land` would have said without
 * loading the lander that moves it (AFK-5214). `lander.ts` re-exports it.
 */

const span = (from: string, to: string) => Math.max(0, Date.parse(to) - Date.parse(from));

/**
 * Where a run's minutes went (AFK-2484), as `land` names them: `ms`, its run
 * from its admission to its end, the span the landing-speed reading counts,
 * with `beforeMs`, the time its pod took before its command, inside it; and
 * `waitedMs`, its last wait before it ran, with `waitedFor`, room (in its
 * cell, or for a Mac) or the checks it needs. A run that ended still waiting
 * has no `ms`, and its wait runs to its end; a reused run has neither.
 */
export function runTimes(r: CheckRun): Record<string, unknown> {
  if (r.reusedFrom) return { reusedFrom: r.reusedFrom };
  if (!r.endedAt) return {};
  if (r.waitsFor) return r.waitingSince ? { waitedMs: span(r.waitingSince, r.endedAt), waitedFor: r.waitsFor } : {};
  const waited = r.waitingSince && span(r.waitingSince, r.startedAt) > 0 ? { waitedMs: span(r.waitingSince, r.startedAt), ...(r.waitedFor ? { waitedFor: r.waitedFor } : {}) } : {};
  if (checkColumn(r.state) === "not_run") return waited;
  return { ms: span(r.startedAt, r.endedAt), ...(r.beforeMs != null ? { beforeMs: r.beforeMs } : {}), ...waited };
}

/** A run as `land` lists it, with its times: a failed or unrun one with the last `lines` of its output. */
const runOf = (r: CheckRun, lines: number) => ({
  name: checkLabel(r),
  state: r.state,
  ...runTimes(r),
  ...((failedOrLost(r.state) || checkColumn(r.state) === "not_run") && r.output ? { output: r.output.split("\n").slice(-lines).join("\n") } : {}),
});

/**
 * A landing's runs split by attempt (AFK-6351), as `attemptRuns` splits
 * them (AFK-8241): `own`, those of the attempt it ended on, and `before`,
 * each earlier attempt's, under the line naming the base it was set aside from.
 */
async function attemptsOf(landing: Landing, runs: CheckRun[]): Promise<{ own: CheckRun[]; before: { checked: string; checks: ReturnType<typeof runOf>[] }[] }> {
  const { own, before } = attemptRuns(landing, runs);
  if (before.length === 0) return { own, before: [] };
  // The landings it names, read now: one still in flight when its attempt was set aside has ended since.
  const ids = [...new Set(before.flatMap(({ attempt: a }) => (a ? [...a.carried, ...(a.moved ? [a.moved] : [])] : [])))];
  const rows = new Map((await Promise.all(ids.map((id) => getLanding(id)))).flatMap((l) => (l ? [[l.id, l] as const] : [])));
  return {
    own,
    before: before.map(({ attempt, runs: rs }) => ({ checked: attempt ? checkedAgainLine(attempt, (id) => rows.get(id)) : CHECKED_ELSEWHERE, checks: rs.map((r) => runOf(r, 10)) })),
  };
}

/** A landing as `land` hands it back. */
export async function landingReport(landing: Landing): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {
    landing: landing.id,
    state: landing.state,
    repo: landing.repoName,
    branch: `s/${landing.ref}/${landing.branch}`,
    head: landing.headSha,
  };
  if (landing.step) out.step = landing.step;
  if (landing.landedSha) out.sha = landing.landedSha;
  Object.assign(out, landing.result ?? {});
  // Its earlier attempts are said as lines under `checkedBefore`, never as the ids they keep, nor its place on the train (AFK-8733).
  delete out.checkedAgain;
  delete out.train;
  // Its time in the queue (AFK-2484): to its start, or to its end where it never started, as rule 2.39 counts each ask.
  const left = landing.startedAt ?? landing.endedAt;
  if (left) out.queuedMs = span(landing.createdAt, left);
  const runs = await checkRunsOfLanding(landing.id);
  const { own, before } = await attemptsOf(landing, runs);
  if (own.length > 0) out.checks = own.map((r) => runOf(r, 60));
  if (before.length > 0) out.checkedBefore = before;
  // Its turn in the queue, an incident's ahead of the rest (AFK-4073).
  if (landing.state === "queued") out.ahead = await landingsAhead(landing);
  if (landing.state === "queued" || landing.state === "running") {
    out.note = "Still in flight: call land again with the same repo and branch to wait on it.";
  } else if (landing.state === "in_review") {
    // Its pull request is open on GitHub (AFK-10411): the watch merges it, or adds it to main's merge queue, or wakes its Do (AFK-10417).
    const mode = (await getProductRepo(landing.productId, landing.repoName))?.pullRequests;
    const how = pullOf(landing.result)?.queue ? "it is in main's merge queue there, which merges it" : `afk merges it ${mergeWhen(mode?.merge, mode?.method ?? "rebase")}, or adds it to main's merge queue where main needs one`;
    out.note = `Every gate passed, and its pull request is open on GitHub: ${how}, and a Do waiting on it hears then.`;
  }
  return out;
}
