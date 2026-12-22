"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { format } from "date-fns/format";
import { ArrowUpRight, CalendarDays, ChevronDown, ChevronRight, CircleCheck, CircleDashed, CircleDot, CircleX, Clock, ListChecks, MessageCircleQuestion } from "lucide-react";
import { Button } from "@/components/ui/button";
import { HOW_WORDS, REQUEST_KIND_WORD } from "@/lib/domain/requests";
import type { LeanInboxItem } from "@/lib/domain/activity";
import type { BriefAsk, BriefIssue, BriefRequest, TeamBrief } from "@/lib/domain/teams";
import { answeredLine, dayOf, latestAnswer, mergedWords, raisesLine, recordedBy, roleWords } from "@/lib/requests/words";
import AnsweredWhere from "./AnsweredWhere";
import RefText from "./RefText";
import RefIcon from "./RefIcon";
import { stateWord } from "./IssueThread";
import { useMay } from "./SightProvider";
import { TITLE_LINK } from "./TeamParts";

/* ---------------------------------------------------------------------------
 * The pieces of the pane of a team's Inbox item (AFK-14296), which `TeamPane`
 * lays out: the people line, the next conversation and when they were last
 * met, a stall line, a request's row with its chip, what it unblocks and
 * when it is needed, a linked issue's row (AFK-14305), an Ask naming the
 * team (AFK-14303), Answered folded with Correct it…, and the foot.
 * ------------------------------------------------------------------------- */

/** "Dev Patel, tech lead · Hannah Webb, product owner · Runs payments-api". */
export function peopleLine(data: TeamBrief): ReactNode {
  const people = data.team.people.map((p) => (p.role ? `${p.name}, ${roleWords(p.role)}` : p.name));
  const runs = data.team.products.map((p) => p.name);
  const parts = [...people, ...(runs.length > 0 ? [`Runs ${runs.join(", ")}`] : [])];
  return parts.length > 0 ? parts.join(" · ") : "No people named yet";
}

/** The next conversation and when they were last met: "Next conversation Fri 18 Dec, 10:00 · Change… · Last met 4 Dec, weekly sync". */
export function NextLine({ data, presses, onChange }: { data: TeamBrief; presses: boolean; onChange: () => void }) {
  const next = data.team.nextConversationAt;
  const last = data.lastMet;
  return (
    <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
      <CalendarDays aria-hidden className="size-3.5" />
      {next ? (
        <span>
          Next conversation <span className="font-medium text-foreground">{format(new Date(next), "EEE d MMM, HH:mm")}</span>
        </span>
      ) : (
        <span>No next conversation set</span>
      )}
      {presses && (
        <Button variant="link" size="sm" className="h-auto min-h-11 px-0 text-xs lg:min-h-0" onClick={onChange}>
          {next ? "Change…" : "Set a date…"}
        </Button>
      )}
      <span aria-hidden>·</span>
      <span>{last ? `Last met ${dayOf(last.at)}${last.title ? `, ${last.title}` : ` ${HOW_WORDS[last.how]}`}` : "Never met"}</span>
    </p>
  );
}

/** An amber stall line the daily check put, with a press beside it where it offers one. */
export function StallLine({ words, press }: { words: string; press?: ReactNode }) {
  return (
    <p className="flex items-center gap-2 rounded-md bg-warning-soft px-3 py-1.5 text-xs text-warning">
      <Clock aria-hidden className="size-3.5 shrink-0" />
      <span className="min-w-0 flex-1">{words}</span>
      {press}
    </p>
  );
}

/** Where a request stands, as the Mark raised… list and its row's chip say it. */
export function positionLine(r: BriefRequest, me: string | null): string {
  if (r.tracker) return `Raised in their ${r.tracker.tool} as ${r.tracker.key}`;
  return r.events.raises.length > 0 ? raisesLine(r.events.raises, me) : "Not raised";
}

/** A request's chip: Not raised, Raised, Answered or Closed: they said no. */
function Chip({ r }: { r: BriefRequest }) {
  const raised = r.events.raises.length > 0 || r.tracker !== null;
  const [Icon, word, tone] =
    r.state === "closed"
      ? r.closed?.how === "no"
        ? [CircleX, "Closed: they said no", "bg-destructive-soft text-destructive"]
        : [CircleCheck, "Answered", "bg-success-soft text-success"]
      : raised
        ? [CircleDot, "Raised", "bg-info-soft text-info"]
        : [CircleDashed, "Not raised", "border border-border text-muted-foreground"];
  return (
    <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-2xs ${tone}`}>
      <Icon aria-hidden className="size-3" />
      {word}
    </span>
  );
}

/** What a request or Ask unblocks: the refs a reader opens, the titles and products its holder reads, and a count of the rest. */
function Unblocks({ r }: { r: Pick<BriefRequest, "unblocks" | "hidden"> }) {
  const named = r.unblocks.map((w) => (w.ref ? w.ref : `${w.title} (${w.product})`));
  const words = [...named, ...(r.hidden > 0 ? [`${r.hidden} more you can't open`] : [])];
  if (words.length === 0) return null;
  return (
    <span className="min-w-0 text-2xs text-muted-foreground">
      {/* Each ref a 44pt target on a phone, which a Guest reads this on (AFK-14304). */}
      Unblocks <RefText text={words.join(", ")} reach />
    </span>
  );
}

function neededWords(r: Pick<BriefRequest, "neededBy">): string | null {
  const by = r.neededBy;
  if (!by) return null;
  return "now" in by ? "Needed now" : `Needed by ${dayOf(by.date)}`;
}

function MergedLine({ merged }: { merged: BriefRequest["merged"] }) {
  if (!merged) return null;
  return (
    <p className="text-xs text-muted-foreground">
      <RefText text={mergedWords(merged)} />
    </p>
  );
}

export function RequestRow({ r, me }: { r: BriefRequest; me: string | null }) {
  const needed = neededWords(r);
  return (
    <div className="flex flex-col gap-1 rounded-lg border border-border bg-secondary px-3 py-2">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <MessageCircleQuestion aria-hidden className="size-3.5 text-person-sky" />
        <span className="text-2xs text-muted-foreground">{REQUEST_KIND_WORD[r.kind]}</span>
        <Chip r={r} />
        <span className="ml-auto flex flex-wrap items-center gap-x-2">
          <Unblocks r={r} />
          {needed && <span className="text-2xs text-muted-foreground">· {needed}</span>}
        </span>
      </div>
      <p className="text-sm font-medium wrap-anywhere">{r.opens ? <Link href={`/todos/${encodeURIComponent(r.ref)}`} className={TITLE_LINK}>{r.title}</Link> : r.title}</p>
      {(r.events.raises.length > 0 || r.tracker) && <p className="text-xs text-muted-foreground wrap-anywhere">{positionLine(r, me)}</p>}
      {latestAnswer(r.events) && (
        <p className="text-xs text-muted-foreground">
          So far: &ldquo;{latestAnswer(r.events)!.words}&rdquo; · {answeredLine(latestAnswer(r.events)!)}
        </p>
      )}
      <MergedLine merged={r.merged} />
      {r.known.length > 0 && (
        <div className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 text-xs">
          <span className="text-2xs uppercase tracking-wide text-muted-foreground">What we know</span>
          <ul className="flex flex-col gap-0.5">
            {r.known.map((k, i) => (
              <li key={i}>
                {k.line} <span className="text-muted-foreground">· <RefText text={k.source} /></span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {r.stall && <StallLine words={r.stall} />}
    </div>
  );
}

/** Where a linked issue stands, as its row says it: "Filed 9 Dec in their Jira as PAY-1482 · in review · no reply yet". */
export function issueLine(i: BriefIssue): string {
  const parts = [`Filed ${dayOf(i.filedAt)} in their ${i.tool} as ${i.key}`];
  if (i.gone) parts.push(i.gone);
  else if (i.raw) parts.push(stateWord(i.raw));
  parts.push(i.lastReplyAt ? `last reply ${dayOf(i.lastReplyAt)}` : "no reply yet");
  return parts.join(" · ");
}

/**
 * A linked issue among the open requests (AFK-14305): a request raised
 * through the team's tracker, which the tracker answers, so it takes no
 * press here. Its issue opens in the tracker, but a restricted one, whose
 * page stays with those it names.
 */
export function IssueRow({ i }: { i: BriefIssue }) {
  return (
    <div className="flex flex-col gap-1 rounded-lg border border-border bg-secondary px-3 py-2">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <RefIcon kind={{ names: "todo", kind: null, hold: "issue", productId: "", restricted: i.restricted }} />
        <span className="font-mono text-2xs text-muted-foreground">{i.ref}</span>
        <span className="inline-flex items-center gap-1 rounded-full bg-info-soft px-2 py-0.5 text-2xs text-info">
          <CircleDot aria-hidden className="size-3" />
          Raised
        </span>
        <span className="ml-auto flex flex-wrap items-center gap-x-2">
          <Unblocks r={i} />
        </span>
      </div>
      {/* A title can hold an unbroken path as long as a phone is wide (AFK-10684's words). */}
      <p className="text-sm font-medium wrap-anywhere">{i.opens ? <Link href={`/todos/${encodeURIComponent(i.ref)}`} className={TITLE_LINK}>{i.title}</Link> : i.title}</p>
      <p className="flex flex-wrap items-center gap-x-1 text-xs text-muted-foreground wrap-anywhere">
        {issueLine(i)}
        {i.url && (
          <a href={i.url} target="_blank" rel="noreferrer" aria-label={`${i.key} in their ${i.tool}`} className="inline-flex min-h-11 min-w-11 items-center justify-center text-primary lg:min-h-0 lg:min-w-0">
            <ArrowUpRight aria-hidden className="size-3" />
          </a>
        )}
      </p>
      {i.silence && <StallLine words={i.silence} />}
    </div>
  );
}

/** An open Ask naming the team (AFK-14303): its ref, what it unblocks and when, its title, and how many of its steps are done. */
export function AskRow({ a }: { a: BriefAsk }) {
  const needed = neededWords(a);
  return (
    <div className="flex flex-col gap-1 rounded-lg border border-border bg-secondary px-3 py-2">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <ListChecks aria-hidden className="size-3.5 text-kind-proof" />
        {/* The title links to the Ask, so its ref reads as words alone: one press to it, at the floor below lg. */}
        <span className="text-2xs text-muted-foreground">
          <span className="font-mono">{a.ref}</span> · Ask
        </span>
        <span className="ml-auto flex flex-wrap items-center gap-x-2">
          <Unblocks r={a} />
          {needed && <span className="text-2xs text-muted-foreground">· {needed}</span>}
        </span>
      </div>
      <p className="text-sm font-medium wrap-anywhere">{a.opens ? <Link href={`/todos/${encodeURIComponent(a.ref)}`} className={TITLE_LINK}>{a.title}</Link> : a.title}</p>
      {a.ticked.of > 0 && (
        <p className="text-xs text-muted-foreground">
          {a.ticked.done} of {a.ticked.of} {a.ticked.of === 1 ? "step" : "steps"} done
        </p>
      )}
    </div>
  );
}

/** Answered, folded: each answer or no with its source and the team's words, and Correct it… for whoever may press. */
export function Answered({ data, me, presses, onCorrect }: { data: TeamBrief; me: string | null; presses: boolean; onCorrect: (r: BriefRequest, a: BriefRequest["events"]["answers"][number]) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <section aria-label="Answered" className="flex flex-col gap-2">
      <Button variant="ghost" size="sm" className="w-fit px-1 text-xs" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
        Answered · {data.answered.length}
      </Button>
      {open &&
        data.answered.map((r) => {
          const a = latestAnswer(r.events);
          return (
            <div key={r.id} className="flex flex-col gap-1 rounded-lg border border-border px-3 py-2">
              <div className="flex flex-wrap items-center gap-2">
                <Chip r={r} />
                <span className="min-w-0 flex-1 text-sm">{r.title}</span>
                {r.unblocks[0]?.ref && <span className="text-2xs text-muted-foreground">For <RefText text={r.unblocks[0].ref} /></span>}
              </div>
              {a ? (
                <>
                  <p className="text-xs text-muted-foreground">
                    <AnsweredWhere a={a} />
                    {recordedBy(a, me) ? ` · recorded by ${recordedBy(a, me)}` : ""}
                  </p>
                  <blockquote className="border-l-2 border-border pl-2 text-sm">{a.words}</blockquote>
                  {presses && (
                    <Button variant="link" size="sm" className="h-auto min-h-11 w-fit px-0 text-xs lg:min-h-0" onClick={() => onCorrect(r, a)}>
                      Correct it…
                    </Button>
                  )}
                </>
              ) : (
                <p className="text-xs text-muted-foreground">{r.closed?.reason ?? "Closed"}</p>
              )}
            </div>
          );
        })}
    </section>
  );
}

/** The foot: who it waits on, for how long, and Assign… where the reader names holders; or, read only, who acts. */
export function Foot({ item, data, readLine, onAssign }: { item: LeanInboxItem; data: TeamBrief; readLine: string | null; onAssign: () => void }) {
  // Naming a holder needs steer at the client (Laurence's answer 2); its dialog sends it.
  const assign = useMay("steer", { kind: "client", id: data.client.id });
  const days = item.team ? Math.max(0, Math.floor((Date.now() - Date.parse(item.team.oldestAt)) / 86_400_000)) : 0;
  return (
    <div className="flex flex-wrap items-center gap-3 border-t border-border pt-3">
      <p className="min-w-0 flex-1 text-xs text-muted-foreground">{readLine ?? `${item.why ?? "Waiting on whoever holds the team"}; waiting ${days} ${days === 1 ? "day" : "days"}.`}</p>
      {assign && !item.settled && (
        <Button variant="outline" size="sm" onClick={onAssign}>
          Assign…
        </Button>
      )}
    </div>
  );
}

