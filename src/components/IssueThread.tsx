"use client";

import { ArrowUpRight, Bot } from "lucide-react";
import type { TodoNeed } from "@/lib/domain/todos";
import { relativeTime } from "./relative-time";

/** Whose tracker the issue is in: a request's linked todo's product, not the request's own (AFK-14299), else the need's. */
function trackerOf(need: TodoNeed): string {
  return need.issueProductName ?? need.productName;
}

/**
 * A need on a linked todo, beyond its row (AFK-2656, board 5 of AFK-2418's
 * design): where its issue is, its state there and when it last moved, with
 * a link out to the tracker, and then the replies on it under *On PAY-1482*.
 * The team's replies sit under their authors' names in a box; afk's own is a
 * muted row with afk's icon and no box, since an agent never looks like a
 * person speaking. A restricted issue shows no replies and no link, as its
 * body doesn't.
 */
export default function IssueThread({ need }: { need: TodoNeed }) {
  const issue = need.issue;
  if (!issue) return null;
  const where = `${trackerOf(need)}'s ${issue.tool}`;
  const line = [
    `${issue.key} in ${where}`,
    issue.raw ? stateWord(issue.raw) : "",
    issue.movedAt ? `updated ${relativeTime(issue.movedAt)}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 px-1.5 pb-1 pl-7">
        <p className="text-2xs text-muted-foreground">{line}</p>
        {issue.url && (
          <a
            href={issue.url}
            target="_blank"
            rel="noreferrer"
            className="inline-flex min-h-6 items-center gap-1 text-2xs text-primary hover:underline"
          >
            Open in {issue.tool}
            <ArrowUpRight aria-hidden className="size-3" />
          </a>
        )}
        {issue.gone && (
          <p className="w-full text-2xs text-warning">
            afk can no longer follow it: {issue.gone}.
          </p>
        )}
      </div>
      {issue.replies.length > 0 && (
        <div className="mt-3 border-t border-border pt-2">
          <p className="flex items-baseline justify-between gap-1.5 text-2xs uppercase tracking-wide text-muted-foreground">
            <span>On {issue.key}</span>
            <span className="normal-case tracking-normal">
              {issue.replies.length}{" "}
              {issue.replies.length === 1 ? "reply" : "replies"}
            </span>
          </p>
          <ol className="mt-1.5 flex flex-col gap-2">
            {issue.replies.map((r) =>
              r.byAfk ? (
                <li
                  key={`${r.at}-${r.author}`}
                  className="px-1.5 text-muted-foreground"
                >
                  <p className="flex items-center gap-1.5 text-2xs">
                    <Bot aria-hidden className="size-3.5 shrink-0" />
                    <span>
                      afk{r.forRef ? ` · for ${r.forRef}` : ""} ·{" "}
                      {relativeTime(r.at)}
                    </span>
                  </p>
                  <p className="whitespace-pre-wrap break-words pl-5 text-xs">
                    {r.body}
                  </p>
                </li>
              ) : (
                <li key={`${r.at}-${r.author}`} className="px-1.5">
                  <p className="text-2xs text-muted-foreground">
                    <span className="font-medium text-foreground">
                      {r.author}
                    </span>{" "}
                    · in their {issue.tool} · {relativeTime(r.at)}
                  </p>
                  <p className="mt-1 whitespace-pre-wrap break-words rounded-md border border-border bg-muted/40 px-2.5 py-1.5 text-xs">
                    {r.body}
                  </p>
                </li>
              ),
            )}
          </ol>
        </div>
      )}
    </>
  );
}

/** The tracker's word for a state as a line says it: Jira's status without its category, GitHub's reason in words. */
export function stateWord(raw: string): string {
  return raw
    .replace(/ \[[a-z-]+\](, .*)?$/, "")
    .replace(/_/g, " ")
    .toLowerCase();
}
