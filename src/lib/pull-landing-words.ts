import type { LandingView, PullOnCard, PullReviewView, PullView } from "./domain/chrome-status";
import { approvalSince, CHECKS_APPEAR_MS } from "./pull-requests/record";

/**
 * What a landing through a pull request says (AFK-10415, the R6 rows of
 * AFK-10372's plan and its design's boards): the summary band's headline
 * and line in each state the boards draw, and Activity's card line. A wait
 * on GitHub reads how long it has waited, never a bar or a time left. The
 * times of day go through `when`, in the reader's own zone. Pure, so tests
 * hold the words; `LandingPage.tsx` and `ActivityCard.tsx` draw them.
 */

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const short = (sha: string | null | undefined) => (sha ?? "").slice(0, 7);

/** Why afk made a push, in the push list's words. */
export function pushWhy(push: number, updating: string | null, after: string | null): string {
  if (updating) return `Brought up to date with main: ${updating}.`;
  if (push === 1) return "Opened the pull request.";
  return after ? `The Do pushed again after ${after}.` : "The Do pushed again.";
}

/** A person's commit on the pull request, in the push list's words. */
export function theirWhy(who: string, subject: string, merge: boolean): string {
  if (merge) return `${who}'s merge of main into it, not pushed by afk, which afk's next push replaces.`;
  return `${who}'s commit *${subject}*, not pushed by afk. The Do takes it in and asks for its Verify again; afk merges only once that passes.`;
}

/** A wait on GitHub as the card and the band give it (design v4): minutes, then 3h 12m past an hour, then 1d 6h past a day. */
export function githubWait(ms: number): string {
  const min = Math.max(1, Math.floor(ms / 60_000));
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h}h ${min % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** How many approvals are still needed. */
export const approvalsShort = (pull: Pick<PullView, "approvals">) => Math.max(0, pull.approvals.required - pull.approvals.given.length);

/** A review's words on its row: its verdict and the push it was on, and its comments on lines (AFK-10372's answer). */
export function reviewDetail(r: Pick<PullReviewView, "kind" | "state" | "push" | "lines">): string {
  const verdict = r.kind === "comment" ? "commented" : r.state === "APPROVED" ? "approved" : r.state === "CHANGES_REQUESTED" ? "asked for changes" : r.state === "DISMISSED" ? "dismissed" : "commented";
  const on = r.push !== null ? `, push ${r.push}` : "";
  const lines = r.lines.length > 0 ? ` · ${r.lines.length} on lines` : "";
  return `${verdict}${on}${lines}`;
}

/** What Review says beside its name: "1 approval needed", "1 of 2 approvals", "no approval needed". */
export function reviewWords(pull: Pick<PullView, "approvals">): string {
  const { required, given } = pull.approvals;
  if (required === 0) return given.length > 0 ? `${given.length} ${given.length === 1 ? "approval" : "approvals"}` : "no approval needed";
  if (given.length === 0) return `${required} ${required === 1 ? "approval" : "approvals"} needed`;
  return `${Math.min(given.length, required)} of ${required} ${required === 1 ? "approval" : "approvals"}`;
}

/** What the box of checks on GitHub says beside its caption: "2 passed, 1 skipped", "1 failed", "1 of 3 reported", or none yet. */
export function githubWords(checks: Pick<PullView["checks"][number], "state">[], state: LandingView["state"]): string | null {
  if (checks.length === 0) return state === "in_review" ? "none reported yet" : null;
  const n = (s: string) => checks.filter((c) => c.state === s).length;
  const running = n("running") + n("queued");
  if (running > 0) return `${checks.length - running} of ${checks.length} reported`;
  return [n("failed") && `${n("failed")} failed`, n("passed") && `${n("passed")} passed`, n("skipped") && `${n("skipped")} skipped`].filter(Boolean).join(", ");
}

/** A reviewer as a row names it: a bot by its app, without GitHub's `[bot]`, as the design names CodeScene's. */
export const reviewerName = (who: string) => who.replace(/\[bot\]$/, "");

/** Whether the live push brought the pull request up to date with main. */
const isUpdate = (pull: PullView) => pull.pushes.find((p) => p.push === pull.push)?.why.startsWith("Brought up to date") ?? false;

/** Whether the checks on GitHub are still running at the live head, or afk still waits for them to appear. */
function checksRunning(pull: PullView, now: number): boolean {
  if (pull.checks.some((c) => c.state === "queued" || c.state === "running")) return true;
  return pull.checks.length === 0 && now - Date.parse(pull.pushedAt) < CHECKS_APPEAR_MS;
}

/** The band's headline and line for a landing through a pull request, or null where the lander's own words stand (a later push on the lander, a gate that failed it). */
export function pullBand(view: Pick<LandingView, "state" | "endedAt" | "doSleeps" | "landedSha">, pull: PullView, now: number, when: (iso: string) => string, wake = true): { headline: string; line: string; tone: "wait" | "running" | "done" | "back" | "failed" } | null {
  // Where the caller says when the Do wakes itself, as Activity's region does, the line leaves it out.
  const woke = !wake ? null : view.doSleeps ? "the Do wakes with it when a slot is free" : "the Do woke with it";
  switch (view.state) {
    case "queued":
    case "running":
      return null;
    case "landed": {
      const took = view.endedAt ? githubWait(Date.parse(view.endedAt) - Date.parse(pull.firstAt)) : null;
      const sha = short(view.landedSha);
      return {
        headline: `Merged on GitHub as ${sha}`,
        line: [took && `Took ${took}`, `merged${view.endedAt ? ` ${when(view.endedAt)}` : ""} by ${pull.merged?.by ?? "afk"}`, `afk's main is at ${sha}`].filter(Boolean).join(" · "),
        tone: "done",
      };
    }
    case "merged":
      return { headline: "Merged on GitHub, not as afk checked it", line: `${capital(pull.unchecked ?? "main moved under it just before the merge")} · afk's main is unchanged · the ops manager was told`, tone: "back" };
    case "in_review":
      return inReview(pull, now, when);
    default: {
      if (pull.closed && view.state === "failed") {
        const c = pull.closed;
        return { headline: "Closed on GitHub without a merge", line: [`${c.who} closed it${c.at ? ` at ${when(c.at)}` : ""}${c.comment ? " with a comment" : ""}`, "afk's main is unchanged", woke].filter(Boolean).join(" · "), tone: "failed" };
      }
      if (!pull.woke) return null;
      const at = view.endedAt ? when(view.endedAt) : null;
      const theirs = pull.pushes[0]?.push === null ? pull.pushes[0] : null;
      if (theirs) {
        return {
          headline: `Back with the Do: ${pull.woke}`,
          line: [`${theirs.who ?? "Someone"}'s commit is on the pull request, not yet Verified`, wake && `${view.doSleeps ? "the Do wakes" : `the Do woke${at ? ` at ${at}` : ""}`} to take it in and ask for its Verify again`].filter(Boolean).join(" · "),
          tone: "back",
        };
      }
      // The cause is a login's words, kept as GitHub writes it, never capitalised.
      return { headline: `Back with the Do: ${pull.woke}`, line: `${pull.woke}${at ? ` at ${at}` : ""}${woke ? `, and ${woke}` : ""} · the pull request stays open`, tone: "back" };
    }
  }
}

function inReview(pull: PullView, now: number, when: (iso: string) => string): { headline: string; line: string; tone: "wait" | "running" | "done" | "back" | "failed" } {
  const need = approvalsShort(pull);
  if (pull.step?.startsWith("merged on GitHub")) return { headline: `Merged on GitHub · following it`, line: "afk's main takes the merge once the lander's other work on this repo is done", tone: "running" };
  if (pull.held) return { headline: "Held on GitHub", line: pull.held, tone: "wait" };
  if (pull.queue) return { headline: `In main's merge queue on GitHub${pull.queue.position ? ` at ${pull.queue.position}` : ""}`, line: "GitHub's queue brings it up to date and merges it", tone: "wait" };
  if (pull.refused) {
    return {
      headline: `GitHub refused the merge · ${need > 0 ? `waiting for ${plural(need, "more approval")}` : "afk waits"}`,
      line: `At ${when(pull.refused.at)} GitHub answered: ${pull.refused.said} · afk merges once it allows`,
      tone: "wait",
    };
  }
  if (checksRunning(pull, now)) {
    const reported = pull.checks.filter((c) => c.state !== "queued" && c.state !== "running").length;
    const appearUntil = Date.parse(pull.pushedAt) + CHECKS_APPEAR_MS;
    const parts = [pull.checks.length > 0 ? `${reported} of ${plural(pull.checks.length, "check")} reported` : "No check has reported yet"];
    if (now < appearUntil) parts.push(`afk waits for more until ${when(new Date(appearUntil).toISOString())}, 5 min after the push`);
    if (isUpdate(pull)) {
      const why = pull.pushes.find((p) => p.push === pull.push)?.why ?? "";
      parts.unshift(why.replace(/\.$/, ""));
      const dismissed = pull.reviews.filter((r) => r.state === "DISMISSED" && r.push === pull.push - 1);
      if (dismissed.length > 0 && need > 0) parts.push(`${dismissed.map((r) => `${r.who}'s approval`).join(" and ")} was dismissed by the push, so ${plural(need, "approval")} ${need === 1 ? "is" : "are"} needed again`);
    }
    return { headline: `${isUpdate(pull) ? "Checks again after an update from main" : "Checks running on GitHub"} · ${githubWait(now - Date.parse(pull.pushedAt))}`, line: parts.join(" · "), tone: "running" };
  }
  const failed = pull.checks.filter((c) => c.state === "failed");
  const ended = pull.checks.map((c) => c.endedAt).filter((x): x is string => !!x).sort().at(-1);
  const checks = pull.checks.length === 0 ? "No check ran on GitHub" : failed.length > 0 ? `${failed.map((c) => c.name).join(", ")} failed` : `Checks passed${ended ? ` at ${when(ended)}` : ""}`;
  const approved = pull.approvals.given.map((who) => `${who} approved`);
  if (need > 0) {
    const people = pull.reviews.some((r) => !r.bot && r.who !== "afk" && r.push === pull.push);
    return {
      headline: `Waiting for ${plural(need, "approval")} on GitHub · ${githubWait(now - Date.parse(approvalSince(pull)))}`,
      line: [checks, ...approved, people ? null : "no reviewer has looked yet"].filter(Boolean).join(" · "),
      tone: "wait",
    };
  }
  return { headline: "Merging on GitHub", line: [checks, ...approved, "afk merges once GitHub allows it"].join(" · "), tone: "running" };
}

/** Activity's card line for a landing's pull request (the plan's words table, R6), its waits in the band's form. */
export function pullCardLine(pull: PullOnCard, now: number): string {
  const t = pull.since ? ` · ${githubWait(now - Date.parse(pull.since))}` : "";
  switch (pull.kind) {
    case "checks":
      return `checks running on GitHub${t}`;
    case "approval":
      return `waiting for ${plural(pull.approvals, "approval")} on GitHub${t}`;
    case "refused":
      return `GitHub refused the merge, afk waits${t}`;
    case "queue":
      return `in main's merge queue on GitHub${t}`;
    case "held":
      return `held on GitHub${t}`;
    case "merging":
      return "merging on GitHub";
    case "following":
      return "merged on GitHub, afk's main following";
    case "woke":
      return `back with the Do: ${pull.cause ?? "GitHub woke it"}`;
    case "merged":
      return `merged on GitHub as ${short(pull.sha)}`;
    case "unchecked":
      return "merged on GitHub, not as checked";
  }
}
