"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { ArrowUpRight, CalendarDays, ChevronDown, ChevronRight, Clock, ListChecks, MessageCircleQuestion } from "lucide-react";
import { Button } from "@/components/ui/button";
import { REQUEST_KIND_WORD } from "@/lib/domain/requests";
import type { LeanInboxItem } from "@/lib/domain/activity";
import type { Actor } from "@/lib/domain/jobs";
import type { BriefAsk, BriefIssue, BriefRequest, TeamBrief } from "@/lib/domain/teams";
import { isNamedKey } from "@/lib/domain/team-holder";
import { answeredLine, dayOf, latestAnswer, mergedWords, raisesLine, recordedBy, roleWords } from "@/lib/requests/words";
import AnsweredWhere from "./AnsweredWhere";
import RefText from "./RefText";
import RefIcon from "./RefIcon";
import { stateWord } from "./IssueThread";
import { NOT_SIGNED_IN } from "@/lib/guest-words";
import { momentNearWords } from "@/lib/moment-words";
import { Badge } from "@/components/ui/badge";
import { footLine } from "./InboxAssign";
import { useKeptOwner } from "./OwnerLine";
import { PersonAvatar } from "./PersonAvatar";
import { REQUEST_KIND_TONE, REQUEST_TONE, REQUEST_TONE_ICON } from "./RequestParts";
import { TeamAssign } from "./TeamAssign";
import { lastConversationWords, TITLE_LINK } from "./TeamParts";
import { useYou } from "./you-context";

/* ---------------------------------------------------------------------------
 * The pieces of the pane of a team's Inbox item (AFK-14296), which `TeamPane`
 * lays out: the people line, the next conversation and the last, a stall
 * line, a request's row with its chip, what it unblocks and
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

/**
 * The next conversation and the last (AFK-14974): "Next conversation 18 Dec,
 * 10:00 · Change… · Last conversation 4 Dec, weekly sync", or "No next
 * conversation yet · Set a date…", Change… or Set a date… for whoever may
 * press.
 */
export function NextLine({ data, presses, onChange }: { data: TeamBrief; presses: boolean; onChange: () => void }) {
  const next = data.team.nextConversationAt;
  return (
    <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
      <CalendarDays aria-hidden className="size-3.5" />
      {next ? (
        <span>
          Next conversation <span className="font-medium text-foreground">{momentNearWords(next)}</span>
        </span>
      ) : (
        <span>No next conversation yet</span>
      )}
      {presses && (
        <Button variant="link" size="sm" className="h-auto min-h-11 px-0 text-xs lg:min-h-0" onClick={onChange}>
          {next ? "Change…" : "Set a date…"}
        </Button>
      )}
      <span aria-hidden>·</span>
      <span>{lastConversationWords(data.lastMet)}</span>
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

/** Where a request stands, as its tone on the request page's `Badge` (AFK-14974): Not raised, Raised, Answered or Closed: they said no. */
function chipOf(r: BriefRequest): [tone: keyof typeof REQUEST_TONE, word: string] {
  if (r.state === "closed") return r.closed?.how === "no" ? ["destructive", "Closed: they said no"] : ["success", "Answered"];
  return r.events.raises.length > 0 || r.tracker !== null ? ["info", "Raised"] : ["muted", "Not raised"];
}

/** A request's chip, the request page's own `Badge` in the same tone and glyph. */
function Chip({ r }: { r: BriefRequest }) {
  return <StateBadge tone={chipOf(r)[0]} word={chipOf(r)[1]} />;
}

/** One state as a `Badge`, in its tone with its glyph. */
function StateBadge({ tone, word }: { tone: keyof typeof REQUEST_TONE; word: string }) {
  const Icon = REQUEST_TONE_ICON[tone];
  return (
    <Badge className={REQUEST_TONE[tone]}>
      <Icon aria-hidden />
      {word}
    </Badge>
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
        <Badge className={REQUEST_KIND_TONE}>
          <MessageCircleQuestion aria-hidden />
          {REQUEST_KIND_WORD[r.kind]}
        </Badge>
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
        <StateBadge tone="info" word="Raised" />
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
      {/* A head in the type of Open requests · N, which opens and folds what it heads (AFK-14974). */}
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="-my-2.5 inline-flex min-h-11 w-fit items-center gap-1 rounded-sm text-2xs tracking-wide text-muted-foreground uppercase outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring lg:my-0 lg:min-h-6"
      >
        {open ? <ChevronDown aria-hidden className="size-3.5" /> : <ChevronRight aria-hidden className="size-3.5" />}
        Answered · {data.answered.length}
      </button>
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

/**
 * The foot (AFK-14974), the Inbox's shared one as `InboxAssign` draws it:
 * the faces of whom the Team waits on, its holder or else the client's
 * Admins, a line naming them, who of them has seen it and how long it has
 * waited, counted from its oldest open request, and Assign… at the right,
 * which names a new holder. A holder named but not signed in yet is named
 * there, as the team's page names them, since the Team waits on the Admins
 * until they sign in.
 */
export function Foot({ item, data }: { item: LeanInboxItem; data: TeamBrief }) {
  const you = useYou();
  const { shown, keep } = useKeptOwner(data.team.holder ?? data.named ?? null);
  const faces = facesOf(shown, item);
  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3 text-xs text-muted-foreground">
      {faces.length > 0 && (
        <span className="flex shrink-0 -space-x-1">
          {faces.map((p) => (
            <PersonAvatar key={p.id} name={p.name} id={p.id} size="xs" />
          ))}
        </span>
      )}
      <span className="min-w-0 flex-1">{`${footLine({ ...item, at: item.team?.oldestAt ?? item.at }, null, you?.id ?? null)}${namedWords(shown)}`}</span>
      <TeamAssign team={data.team} client={data.client} current={shown} onChanged={keep} />
    </div>
  );
}

/** The foot's faces: whom the press names, drawn at once (AFK-13835), where they are in afk; else those it waits on, at most 3. */
function facesOf(shown: Actor | null, item: LeanInboxItem): Actor[] {
  return shown && !isNamedKey(shown.id) ? [shown] : (item.to?.who ?? []).slice(0, 3);
}

/** A holder named before sign-in, as the team's page names them (`holderWords`); nothing for anyone else. */
function namedWords(shown: Actor | null): string {
  return shown && isNamedKey(shown.id) ? ` ${shown.name} · Guest · ${NOT_SIGNED_IN}.` : "";
}
