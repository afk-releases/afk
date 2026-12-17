"use client";

import Link from "next/link";
import { format } from "date-fns/format";
import { Calendar, CircleCheck, CircleDashed, CircleDot, CircleX, FileText, MessageCircleQuestion } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { REQUEST_KIND_WORD, type RequestView } from "@/lib/domain/requests";
import type { Todo } from "@/lib/domain/todos";
import { formatDay } from "@/lib/scheduled";
import { journeyWhen } from "@/lib/journey-steps";
import { momentWords } from "@/lib/moment-words";
import IssueThread from "./IssueThread";
import RefText from "./RefText";

/**
 * A request's own pieces of its page (AFK-14295, part B of the request page
 * design, `request-before-c.html`): the kind and position pills, the byline
 * naming its team and holder, Needed by, What we need, Why and What we
 * already know, a tracker request's `IssueThread` lines, its Details rows
 * and History's rows. `TodoDetail` draws them in the places it gives every
 * hold's own part. The Raised and Answered positions, the holder's presses
 * and the amber stall line come with the team's Inbox item (part C).
 */

/** A request's position, as its pill says it. */
export function requestPosition(todo: Pick<Todo, "state">, view: RequestView): Position {
  if (todo.state === "closed") return closedPosition(view.closed);
  if (view.tracker) {
    const issue = view.tracker.need.issue!;
    return { word: `Raised ${journeyWhen(view.tracker.filedAt)} in their ${issue.tool} as ${issue.key}`, tone: "info", title: `afk filed it in ${view.tracker.need.productName}'s ${issue.tool}, which raised it` };
  }
  return { word: "Not raised", tone: "muted", title: "Nobody has raised it with the team yet" };
}

type Position = { word: string; tone: "muted" | "info" | "success" | "destructive"; title: string };

/** A closed request's position: the team's no, closed because nothing needs it, or answered. */
function closedPosition(closed: RequestView["closed"]): Position {
  if (closed?.how === "no") return { word: "Closed: they said no", tone: "destructive", title: closed.reason ? `The team said no: ${closed.reason}` : "The team said no" };
  if (closed?.how === "unneeded") return { word: "Closed because no work needs it", tone: "muted", title: "No open work needed it any more, so it closed by itself" };
  if (closed?.how === "withdrawn") return { word: "Closed: withdrawn", tone: "muted", title: "Withdrawn: afk closed the issue it had filed in the team's tracker" };
  return { word: closed ? `Answered ${journeyWhen(closed.at)}` : "Closed", tone: "success", title: closed?.reason ?? "Answered in full" };
}

const TONE: Record<Position["tone"], string> = {
  muted: "bg-secondary text-muted-foreground",
  info: "bg-info-soft text-info",
  success: "bg-success-soft text-success",
  destructive: "bg-destructive-soft text-destructive",
};

const TONE_ICON = { muted: CircleDashed, info: CircleDot, success: CircleCheck, destructive: CircleX } as const;

/** The pill line's two pills: Request with its kind, and where it stands. */
export function RequestPills({ todo, view }: { todo: Pick<Todo, "state">; view: RequestView }) {
  const at: Position = requestPosition(todo, view);
  const Icon = TONE_ICON[at.tone];
  return (
    <>
      <Badge className="bg-person-sky/15 text-person-sky" title="A request to a team outside afk: no Do picks it up">
        <MessageCircleQuestion aria-hidden />
        Request · {REQUEST_KIND_WORD[view.kind]}
      </Badge>
      {/* It wraps rather than cutting: a tracker's key in its words is never clipped (AFK-14295). */}
      <Badge className={cn("h-auto min-h-5 max-w-full whitespace-normal", TONE[at.tone])} title={at.title}>
        <Icon aria-hidden />
        <span className="min-w-0 wrap-anywhere">{at.word}</span>
      </Badge>
    </>
  );
}

/** "For Payments platform · held by Jo Bell", the team linking to its record. */
export function RequestByline({ view }: { view: RequestView }) {
  if (!view.team) return <p className="mt-1 text-xs text-muted-foreground">For a team that has since been removed</p>;
  return (
    <p className="mt-1 text-xs text-muted-foreground">
      For{" "}
      {view.team.href ? (
        <Link href={view.team.href} className="text-foreground/80 underline decoration-dotted underline-offset-2 hover:decoration-solid">
          {view.team.name}
        </Link>
      ) : (
        view.team.name
      )}{" "}
      · {view.team.holder ? <>held by <span className="font-medium text-foreground/80">{view.team.holder}</span></> : "no holder in afk yet"}
    </p>
  );
}

/** A plan start as the line says it: "19 Dec". */
const startWords = (iso: string): string => format(new Date(iso), "d MMM");

/** Needed by, in the scheduled line's place and colour: now, a date the team set, or Plan's start for the waiting work. */
export function RequestNeededBy({ view }: { view: RequestView }) {
  const by = view.neededBy;
  if (!by) return null;
  const [lead, rest] =
    "now" in by
      ? ["Needed now", by.work ? `the Do on ${by.work} is parked on it` : "a Do on the work waiting is parked on it"]
      : by.set === "team"
        ? [`Needed by ${formatDay(by.date)}`, `a date the team set (${by.source})`]
        : [`Needed by ${startWords(by.date)}`, by.work ? `from when ${by.work} is due to start` : "from when the work waiting is due to start"];
  return (
    <p className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
      <Calendar aria-hidden className="size-3.5 shrink-0 text-info" />
      <span>
        <span className="font-medium text-info">{lead}</span> · <RefText text={rest} />
      </span>
    </p>
  );
}

/** A section's small heading, as the page's others read. */
function Heading({ children }: { children: string }) {
  return <p className="text-2xs uppercase tracking-wide text-muted-foreground">{children}</p>;
}

/** The request's body: its tracker lines where it has them, then What we need, Why and What we already know. */
export function RequestBody({ todo, view }: { todo: Pick<Todo, "state">; view: RequestView }) {
  return (
    <div className="flex flex-col gap-3">
      {view.tracker && (
        <section aria-label="In their tracker" className="border-t border-border pt-2">
          <Heading>In their tracker</Heading>
          <div className="mt-1.5 -ml-7">
            <IssueThread need={view.tracker.need} />
          </div>
        </section>
      )}
      <section aria-label="What we need" className="border-t border-border pt-2">
        <Heading>What we need</Heading>
        <p className="mt-1 text-sm whitespace-pre-wrap">{view.need}</p>
        <div className="mt-2">
          <Heading>Why</Heading>
        </div>
        <p className="mt-1 text-sm whitespace-pre-wrap">
          <RefText text={view.why} />
        </p>
      </section>
      <section aria-label={todo.state === "closed" ? "What we knew before" : "What we already know"} className="border-t border-border pt-2">
        <Heading>{todo.state === "closed" ? "What we knew before" : "What we already know"}</Heading>
        {view.known.length === 0 ? (
          <p className="mt-1 text-sm text-muted-foreground">Nothing yet.</p>
        ) : (
          <ul className="mt-1 flex flex-col divide-y divide-border">
            {view.known.map((k, i) => (
              <li key={i} className="py-1.5">
                <p className="text-sm">{k.line}</p>
                <p className="mt-0.5 flex items-center gap-1 text-2xs text-muted-foreground">
                  <FileText aria-hidden className="size-3 shrink-0" />
                  <span>
                    From <RefText text={k.source} />
                  </span>
                </p>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

/** Details' rows a request has in place of a Do's: its holder, its team and, filed in a tracker, which. */
export function RequestDetails({ view }: { view: RequestView }) {
  return (
    <>
      <dt className="text-muted-foreground">Holder</dt>
      <dd className="min-w-0">{view.team?.holder ?? "Nobody yet"}</dd>
      <dt className="text-muted-foreground">Team</dt>
      <dd className="min-w-0">
        {view.team?.href ? (
          <Link href={view.team.href} className="underline decoration-dotted underline-offset-2 hover:decoration-solid">
            {view.team.name}
          </Link>
        ) : (
          (view.team?.name ?? "Removed")
        )}
      </dd>
      {view.tracker && (
        <>
          <dt className="text-muted-foreground">Tracker</dt>
          <dd className="min-w-0">
            {view.tracker.need.productName}&rsquo;s {view.tracker.need.issue!.tool}
          </dd>
        </>
      )}
    </>
  );
}

/** How History says each closing. */
const CLOSED_ROW: Record<NonNullable<RequestView["closed"]>["how"], string> = { answered: "Closed: done", no: "Closed: they said no", unneeded: "Closed: no work needs it", withdrawn: "Closed: withdrawn" };

/** History: the filing, a tracker's raise, and the closing, newest first. */
export function RequestHistory({ todo, view, filedBy }: { todo: Pick<Todo, "createdAt" | "state">; view: RequestView; filedBy: string | null }) {
  const rows: { at: string; what: string; by: string | null }[] = [{ at: todo.createdAt, what: view.tracker ? "Filed" : "Filed, not raised", by: filedBy ? `by ${filedBy}` : null }];
  if (view.tracker) rows.push({ at: view.tracker.filedAt, what: `Raised in their ${view.tracker.need.issue!.tool} as ${view.tracker.need.issue!.key}`, by: "afk filed it" });
  if (todo.state === "closed" && view.closed) rows.push({ at: view.closed.at, what: CLOSED_ROW[view.closed.how], by: view.closed.reason });
  rows.reverse();
  return (
    <section aria-label="History" className="mt-3 border-t border-border pt-2">
      <p className="text-2xs uppercase tracking-wide text-muted-foreground">
        History <span className="ml-1">{rows.length}</span>
      </p>
      <ol className="mt-1.5 flex flex-col gap-2 text-xs">
        {rows.map((r, i) => (
          <li key={i} className="grid grid-cols-[3.5rem_minmax(0,1fr)] gap-x-3">
            <span className="text-muted-foreground" title={momentWords(r.at)}>
              {journeyWhen(r.at)}
            </span>
            <span className="min-w-0">
              {r.what}
              {r.by && <span className="block text-muted-foreground">{r.by}</span>}
            </span>
          </li>
        ))}
      </ol>
    </section>
  );
}
