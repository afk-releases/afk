"use client";

import type { ReactNode } from "react";
import { ExternalLink, GitPullRequest } from "lucide-react";
import type { LandingGraphStep, LandingView, PullCheckView, PullReplyView, PullReviewView, PullView } from "@/lib/domain/chrome-status";
import { journeyWhen } from "@/lib/journey-steps";
import { compactTime, outputWords, runMs, waitMs, waitTime } from "@/lib/landing-page-words";
import { githubWords, reviewerName, reviewWords } from "@/lib/pull-landing-words";
import { cn } from "@/lib/utils";
import Markdown from "./Markdown";
import Loading from "./Loading";
import { MemberRows } from "./LandingList";

/**
 * A landing through a pull request (AFK-10415, the design's boards): the
 * output of its GitHub steps, Push to GitHub, a check on GitHub, a review,
 * the merge and afk's main, drawn from what the watch kept on the record.
 * GitHub's own text is markdown, drawn as markdown and never as a log, since
 * afk can't read a check's log: Open on GitHub goes there instead.
 */

/** A link to GitHub, opening a new tab: the pull request, a check, a review. */
export function OnGitHub({ href, children = "Open on GitHub", className }: { href: string | null; children?: ReactNode; className?: string }) {
  if (!href) return null;
  return (
    <a href={href} target="_blank" rel="noreferrer" className={cn("inline-flex items-center gap-1 text-primary hover:underline max-lg:min-h-11", className)}>
      {children}
      <ExternalLink aria-hidden className="size-3 shrink-0" />
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  );
}

/** The pull request's link in the band and Activity's region: "Pull request #57 on GitHub ↗". */
export function PullLink({ pull, short = false, className }: { pull: Pick<PullView, "number" | "url">; short?: boolean; className?: string }) {
  return (
    <OnGitHub href={pull.url} className={className}>
      {!short && <GitPullRequest aria-hidden className="size-3 shrink-0" />}
      {short ? `#${pull.number} on GitHub` : `Pull request #${pull.number} on GitHub`}
    </OnGitHub>
  );
}

/** Whether a step is one of a pull request's, whose output this draws. */
export function isPullStep(step: Pick<LandingGraphStep, "stage" | "id">): boolean {
  return step.stage === "github" || step.stage === "review" || step.stage === "after" || (step.stage === "main" && step.id === "push");
}

const Kicker = ({ children }: { children: ReactNode }) => <p className="mt-4 mb-1.5 text-2xs uppercase tracking-wide text-muted-foreground first:mt-0">{children}</p>;

/** The heading and body of a pull request step's output. */
export function pullOutput(view: LandingView, step: LandingGraphStep, now: number): { head: ReactNode; body: ReactNode } {
  const pull = view.pull;
  const when = (iso: string) => journeyWhen(iso, now);
  const name = (label: string, words: ReactNode, link: string | null = null) => (
    <>
      <span className="font-mono font-semibold">{label}</span>
      <span className="text-muted-foreground">{words}</span>
      {link && <OnGitHub href={link} className="ml-auto" />}
    </>
  );
  if (!pull) {
    return { head: name(step.label, "to come"), body: <p className="text-sm text-muted-foreground">Each step on GitHub shows here once afk has pushed the landing and opened the pull request.</p> };
  }
  if (step.id === "push") return pushOutput(view, pull, when, name);
  if (step.id === "github") {
    return {
      head: name("Checks on GitHub", githubWords(pull.checks, view.state) ?? "none ran"),
      body: <p className="text-sm text-muted-foreground">{pull.checks.length > 0 ? "Choose a check to see what GitHub says of it." : "Checks show here once GitHub reports them on afk's push."}</p>,
    };
  }
  if (step.id.startsWith("github:")) {
    const c = pull.checks.find((x) => `github:${x.name}` === step.id);
    // Its summary comes with the read that shows it, as a check's log does.
    if (c && !c.sent) return { head: name(step.label, outputWords(step, now, false), c.url), body: <Loading /> };
    const words = step.state === "running" ? `running · ${compactTime(runMs(step, now) ?? 0)}` : outputWords(step, now, false);
    return {
      head: name(step.label, words, c?.url ?? null),
      body:
        c && (c.title || c.summary) ? (
          <div>
            {c.title && <p className="mb-2 font-semibold">{c.title}</p>}
            {c.summary && <Markdown>{c.summary}</Markdown>}
          </div>
        ) : (
          <NoSummary check={c} label={step.label} />
        ),
    };
  }
  if (step.id === "review") {
    const members = view.steps.filter((s) => s.group === "review");
    const wait = waitMs(step, now);
    return {
      head: name("Review", `${reviewWords(pull)}${wait !== null ? ` · waiting ${waitTime(wait)}` : ""}`),
      body: (
        <div>
          {members.length > 0 ? <MemberRows label="Review" members={members} now={now} selected={null} onSelect={() => {}} /> : <p className="text-sm text-muted-foreground">Nobody has reviewed it yet.</p>}
          {step.state === "waiting" && <NobodyNamed repo={view.repo} />}
        </div>
      ),
    };
  }
  if (step.id === "review:approval") {
    const wait = waitMs(step, now);
    return { head: name(step.label, `waiting${wait !== null ? ` ${waitTime(wait)}` : ""}`), body: <NobodyNamed repo={view.repo} /> };
  }
  if (step.id === "review:closed" && pull.closed) {
    const c = pull.closed;
    return {
      head: name(c.who, `closed the pull request${c.at ? ` at ${when(c.at)}` : ""}`, c.url ?? pull.url),
      body: c.comment ? <Markdown>{c.comment}</Markdown> : <p className="text-sm text-muted-foreground">{c.who} closed it without a comment.</p>,
    };
  }
  if (step.id.startsWith("review:")) {
    const r = pull.reviews.find((x) => `review:${x.key}` === step.id);
    if (r && !r.sent) return { head: name(reviewerName(r.who), reviewWhen(r, when), r.url), body: <Loading /> };
    if (r) return reviewOutput(r, when, name);
  }
  if (step.id === "merge") return mergeOutput(view, pull, step, when, name);
  if (step.id === "update") {
    const text =
      view.state === "landed"
        ? `afk's main is at ${(view.landedSha ?? "").slice(0, 7)}, as main on GitHub is: the merge is afk's landing.`
        : view.state === "merged"
          ? "Not run: the merge isn't the change afk checked, so afk's main is unchanged and the ops manager was told."
          : step.state === "running"
            ? "afk's main takes the merge once the lander's other work on this repo is done."
            : step.state === "not_run"
              ? "Not run: nothing merged, so afk's main is unchanged."
              : "Once GitHub merges the pull request, afk's main takes the merge.";
    return { head: name(step.label, step.state === "passed" ? "passed" : step.state === "not_run" ? "not run" : step.state === "running" ? "running" : "to come"), body: <p className="text-sm">{text}</p> };
  }
  return { head: name(step.label, outputWords(step, now, false)), body: null };
}

/** A check with no title or summary: "yet" only while it is still to finish, since a GitHub Actions run never sends one (AFK-12365). */
function NoSummary({ check, label }: { check: PullCheckView | undefined; label: string }) {
  const done = check && check.state !== "queued" && check.state !== "running";
  return <p className="text-sm text-muted-foreground">{check?.app ?? label} {done ? "gave no summary." : "hasn't reported a summary yet."}</p>;
}

function NobodyNamed({ repo }: { repo: string }) {
  return <p className="mt-2 text-sm text-muted-foreground">Nobody is named as a reviewer on GitHub, so anyone with write access to {repo} can approve.</p>;
}

type Name = (label: string, words: ReactNode, link?: string | null) => ReactNode;

function pushOutput(view: LandingView, pull: PullView, when: (iso: string) => string, name: Name): { head: ReactNode; body: ReactNode } {
  const afks = pull.pushes.filter((p) => p.push !== null).length;
  const theirs = pull.pushes.filter((p) => p.push === null);
  const words = theirs.length > 0 ? `${afks} ${afks === 1 ? "push" : "pushes"} by afk, and ${theirs.length === 1 ? `a commit by ${theirs[0].who ?? "someone"}` : `${theirs.length} commits by people`}` : `${afks} ${afks === 1 ? "push" : "pushes"} to this pull request`;
  return {
    head: name("Push to GitHub", words),
    body: (
      <div>
        <table className="w-full max-w-4xl border-collapse text-sm">
          <caption className="sr-only">Pushes to pull request #{pull.number}, newest first</caption>
          <tbody>
            {pull.pushes.map((p) => (
              <tr key={`${p.push ?? "theirs"}:${p.head}`} className="border-b border-border align-top">
                <th scope="row" className="w-8 py-1.5 pr-2 text-left font-normal tabular-nums">
                  {p.push ?? <span className="sr-only">not afk&apos;s</span>}
                </th>
                <td className="w-20 py-1.5 pr-3 font-mono text-2xs text-muted-foreground" title={p.head}>
                  {p.head.slice(0, 7)}
                </td>
                <td className="w-24 py-1.5 pr-3 whitespace-nowrap tabular-nums">{p.at ? when(p.at) : ""}</td>
                <td className="py-1.5">
                  <Markdown>{[p.why, p.came ? `${p.came.text}${p.came.at ? ` at ${when(p.came.at)}` : ""}${p.came.then ? `, ${p.came.then}` : ""}.` : null].filter(Boolean).join(" ")}</Markdown>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {pull.through && (
          <>
            <Kicker>Pushed through</Kicker>
            <p className="text-sm">
              {pull.through.by.kind === "app" ? (
                <>
                  afk&apos;s GitHub App <b>{pull.through.by.app}</b> on {pull.through.by.owner}. The pull request, its pushes and afk&apos;s replies show on GitHub as the App&apos;s bot.
                </>
              ) : (
                <>
                  {pull.through.by.clientName}&apos;s connection <b>{pull.through.by.connection}</b>
                  {pull.through.who ? `, ${pull.through.who}'s token` : ""}. The pull request, its pushes and afk&apos;s replies show on GitHub as {pull.through.who ?? "the token's owner"}.
                </>
              )}
            </p>
          </>
        )}
      </div>
    ),
  };
}

/** A review's verb and when, as its output's heading says it: "commented at 09:21 on push 1 · dismissed at 13:04". */
function reviewWhen(r: PullReviewView, when: (iso: string) => string): string {
  const verb = r.kind === "comment" ? "commented" : r.state === "APPROVED" ? "approved" : r.state === "CHANGES_REQUESTED" ? "asked for changes" : r.state === "DISMISSED" ? "approved" : "commented";
  return [`${verb}${r.at ? ` at ${when(r.at)}` : ""}${r.push !== null ? ` on push ${r.push}` : ""}`, r.dismissedAt ? `dismissed at ${when(r.dismissedAt)}` : null].filter(Boolean).join(" · ");
}

function Replies({ replies, when }: { replies: PullReplyView[]; when: (iso: string) => string }) {
  if (replies.length === 0) return null;
  return (
    <>
      <Kicker>afk&apos;s {replies.length === 1 ? "reply" : "replies"} on GitHub</Kicker>
      {replies.map((x, i) => (
        <div key={i} className="mb-2 border-l-2 border-primary/50 pl-3">
          <Markdown>{x.body}</Markdown>
          <p className="mt-0.5 text-2xs text-muted-foreground">
            {when(x.at)}
            {x.url && (
              <>
                {" · "}
                <OnGitHub href={x.url}>Open the reply on GitHub</OnGitHub>
              </>
            )}
          </p>
        </div>
      ))}
    </>
  );
}

function reviewOutput(r: PullReviewView, when: (iso: string) => string, name: Name): { head: ReactNode; body: ReactNode } {
  return {
    head: name(reviewerName(r.who), reviewWhen(r, when), r.url),
    body: (
      <div>
        {r.body ? <Markdown>{r.body}</Markdown> : <p className="text-sm text-muted-foreground">{r.lines.length > 0 ? "The review’s words are on the lines below." : "No words beside the verdict."}</p>}
        {r.state === "DISMISSED" && (
          <>
            <Kicker>Dismissed</Kicker>
            <p className="text-sm">A later push dismissed this approval: the repo&apos;s rules dismiss an approval when new commits are pushed, so the pull request needs one again.</p>
          </>
        )}
        {r.lines.length > 0 && <Kicker>On the lines</Kicker>}
        {r.lines.map((l) => (
          <section key={l.id} aria-label={`${l.path}${l.line !== null ? `:${l.line}` : ""}`} className="mb-2 max-w-4xl rounded-md border border-border">
            <h4 className="border-b border-border px-3 py-1.5 font-mono text-2xs">
              {l.path}
              {l.line !== null ? `:${l.line}` : ""} <span className="text-muted-foreground">{l.who}</span>
            </h4>
            <div className="px-3 py-2">
              <Markdown>{l.body}</Markdown>
              <Replies replies={l.replies} when={when} />
            </div>
          </section>
        ))}
        <Replies replies={r.replies} when={when} />
      </div>
    ),
  };
}

function mergeOutput(view: LandingView, pull: PullView, step: LandingGraphStep, when: (iso: string) => string, name: Name): { head: ReactNode; body: ReactNode } {
  const method = pull.method === "merge" ? "merge commit" : pull.method;
  if (pull.merged && view.state === "landed") {
    const n = pull.merged.commits.length;
    const lead = pull.method === "rebase" ? `GitHub rebased ${n} ${n === 1 ? "commit" : "commits"} onto main, each keeping afk's message:` : pull.method === "squash" ? "GitHub squashed it into one commit on main:" : "GitHub merged it into main with a merge commit:";
    return {
      head: name("Merge on GitHub", `${method}${pull.merged.at ? ` · ${when(pull.merged.at)}` : ""}${pull.merged.by ? ` · by ${pull.merged.by}` : ""}`, pull.url),
      body: (
        <div>
          <p className="mb-2 text-sm">{lead}</p>
          <ul className="max-w-4xl text-sm">
            {[...pull.merged.commits].reverse().map((c) => (
              <li key={c.sha} className="flex gap-3 border-b border-border py-1.5">
                <span className="w-20 shrink-0 font-mono text-2xs text-muted-foreground" title={c.sha}>
                  {c.sha.slice(0, 7)}
                </span>
                <span>{c.subject ?? ""}</span>
              </li>
            ))}
          </ul>
        </div>
      ),
    };
  }
  if (view.state === "merged") {
    return {
      head: name("Merge on GitHub", `merged${pull.merged?.at ? ` · ${when(pull.merged.at)}` : ""}${pull.merged?.by ? ` · by ${pull.merged.by}` : ""}`, pull.url),
      body: <p className="text-sm">Merged on GitHub, but not as afk checked it: {pull.unchecked}. afk&apos;s main is unchanged, and the ops manager was told.</p>,
    };
  }
  if (pull.refused) {
    return {
      head: name("Merge on GitHub", `refused at ${when(pull.refused.at)}`),
      body: (
        <div>
          <pre className="font-mono text-2xs whitespace-pre-wrap break-words">{pull.refused.said}</pre>
          <Kicker>What afk does</Kicker>
          <p className="text-sm">GitHub can take it later, so afk goes back to waiting and merges once GitHub allows it.</p>
        </div>
      ),
    };
  }
  if (step.state === "not_run") return { head: name("Merge on GitHub", "not run"), body: <p className="text-sm">Not run: {pull.closed ? "the pull request was closed without a merge" : "the landing went back to its Do before GitHub could merge it"}.</p> };
  return {
    head: name("Merge on GitHub", step.state === "passed" ? method : "to come"),
    body: <p className="text-sm">{pull.queue ? "In main's merge queue: GitHub's queue merges it." : `afk merges it by ${method} once GitHub allows it.`}</p>,
  };
}
