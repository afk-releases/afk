"use client";

import Link from "next/link";
import { format } from "date-fns/format";
import { useState } from "react";
import { Calendar, CircleCheck, CircleDashed, CircleDot, CircleX, FileText, Inbox, MessageCircleQuestion } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { HOW_WORDS, REQUEST_KIND_WORD, type RequestAnswer, type RequestClosing, type RequestView } from "@/lib/domain/requests";
import type { Todo } from "@/lib/domain/todos";
import { formatDay } from "@/lib/scheduled";
import { journeyWhen } from "@/lib/journey-steps";
import { momentNearWords, momentWords } from "@/lib/moment-words";
import { answeredLine, answerHowWords, dayOf, eventRows, latestAnswer, mergedWords, raisedPill, recordedBy } from "@/lib/requests/words";
import { tidyName } from "@/lib/conversation-words";
import AnsweredWhere from "./AnsweredWhere";
import IssueThread from "./IssueThread";
import RefText from "./RefText";
import { StateControl, usePersonState } from "./AskState";
import { BlockedBox } from "./AskStateBox";
import type { PersonState } from "@/lib/domain/person-state";
import { StallLine } from "./TeamPaneParts";
import { MarkRaisedDialog, RecordAnswerDialog, useRequestPresses, type PressTeam } from "./RequestPresses";

/**
 * A request's own pieces of its page (AFK-14295, part B of the request page
 * design, `request-before-c.html`): the kind and position pills, the byline
 * naming its team and holder, Needed by, What we need, Why and What we
 * already know, a tracker request's `IssueThread` lines, its Details rows
 * and History's rows. `TodoDetail` draws them in the places it gives every
 * hold's own part. With the team's Inbox item (AFK-14296, part C) it gains
 * the Raised and Answered positions, Mark raised… and Record an answer… at
 * its foot, the answer and no blocks with Correct it…, the amber stall line,
 * and History's raise, answer and correction rows.
 */

/** A request's position, as its pill says it. */
export function requestPosition(todo: Pick<Todo, "state">, view: RequestView): Position {
  if (todo.state === "closed") return answeredPosition(view) ?? closedPosition(view.closed, view.mergedInto);
  if (view.tracker) {
    const issue = view.tracker.need.issue!;
    return { word: `Raised ${journeyWhen(view.tracker.filedAt)} in their ${issue.tool} as ${issue.key}`, tone: "info", title: `afk filed it in ${view.tracker.need.productName}'s ${issue.tool}, which raised it` };
  }
  // Raised by whoever holds the team (AFK-14296): the latest raise.
  const latest = [...(view.events?.raises ?? [])].sort((a, b) => a.at.localeCompare(b.at)).at(-1);
  if (latest) return { word: raisedPill(latest), tone: "info", title: "Raised with the team; no answer in full yet" };
  return { word: "Not raised", tone: "muted", title: "Nobody has raised it with the team yet" };
}

type Position = { word: string; tone: "muted" | "info" | "success" | "destructive"; title: string };

/** A closed request's position: the team's no, closed because nothing needs it, or answered. */
function closedPosition(closed: RequestView["closed"], into?: RequestView["mergedInto"]): Position {
  if (closed?.how === "merged") return { word: `Closed: merged into ${mergedIntoWords(into)}`, tone: "muted", title: "A tidy before a conversation merged it into a request asking the same" };
  if (closed?.how === "no") return { word: "Closed: they said no", tone: "destructive", title: closed.reason ? `The team said no: ${closed.reason}` : "The team said no" };
  if (closed?.how === "unneeded") return { word: "Closed because no work needs it", tone: "muted", title: "No open work needed it any more, so it closed by itself" };
  if (closed?.how === "withdrawn") return { word: "Closed: withdrawn", tone: "muted", title: "Withdrawn: afk closed the issue it had filed in the team's tracker" };
  return { word: closed ? `Answered ${journeyWhen(closed.at)}` : "Closed", tone: "success", title: closed?.reason ?? "Answered in full" };
}

/** A closed request's pill where its answer is recorded (AFK-14296): "Answered 4 Dec at a meeting". */
function answeredPosition(view: RequestView): Position | null {
  const a = latestAnswer(view.events);
  if (view.closed?.how !== "answered") return null;
  if (!a || a.fullness !== "full") return null;
  return { word: `Answered ${dayOf(a.at)} ${answerHowWords(a.how)}`, tone: "success", title: answeredLine(a) };
}

/** The request a merged one went into (AFK-14298), as the reader may name it: "ACME-15", or "a request on a product you can't see". */
export function mergedIntoWords(into: RequestView["mergedInto"]): string {
  if (into?.ref) return into.ref;
  return into?.productName ? `a request on ${into.productName}` : "a request on a product you can't see";
}

/** Where a request stands as a `Badge` draws it, by tone: its fill and words, here and on a Team's rows (AFK-14974). */
export const REQUEST_TONE: Record<Position["tone"], string> = {
  muted: "bg-secondary text-muted-foreground",
  info: "bg-info-soft text-info",
  success: "bg-success-soft text-success",
  destructive: "bg-destructive-soft text-destructive",
};

/** The glyph beside each tone's words: Not raised, Raised, Answered and Closed: they said no. */
export const REQUEST_TONE_ICON = { muted: CircleDashed, info: CircleDot, success: CircleCheck, destructive: CircleX } as const;

/** A request's kind as a `Badge` draws it, in sky, the colour of a request to a team outside afk. */
export const REQUEST_KIND_TONE = "bg-person-sky/15 text-person-sky";

/** The pill line's two pills: Request with its kind, and where it stands. */
export function RequestPills({ todo, view }: { todo: Pick<Todo, "state">; view: RequestView }) {
  const at: Position = requestPosition(todo, view);
  const Icon = REQUEST_TONE_ICON[at.tone];
  return (
    <>
      <Badge className={REQUEST_KIND_TONE} title="A request to a team outside afk: no Do picks it up">
        <MessageCircleQuestion aria-hidden />
        Request · {REQUEST_KIND_WORD[view.kind]}
      </Badge>
      {/* It wraps rather than cutting: a tracker's key in its words is never clipped (AFK-14295). */}
      <Badge className={cn("h-auto min-h-5 max-w-full whitespace-normal", REQUEST_TONE[at.tone])} title={at.title}>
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
        <Link href={view.team.href} className="underline underline-offset-2 hover:text-foreground">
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

/** Needed by, in the scheduled line's place and colour: now, a date the team set, or Plan's start for the waiting work; and under it the daily check's amber line (AFK-14296). */
export function RequestNeededBy({ view }: { view: RequestView }) {
  return (
    <>
      <NeededByLine view={view} />
      <RequestStall view={view} />
    </>
  );
}

/** Needed by's own line. */
function NeededByLine({ view }: { view: RequestView }) {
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

/** The daily check's amber line on it (AFK-14296), drawn as a Team draws its stall lines, with the next conversation under it where its holder set one. */
export function RequestStall({ view }: { view: RequestView }) {
  if (!view.stall) return null;
  return (
    <div className="mt-2 flex flex-col gap-1">
      <StallLine words={`${view.stall}.`} />
      {view.nextConversationAt && <p className="text-xs text-muted-foreground">{`Next conversation with ${view.team?.name ?? "the team"}: ${momentNearWords(view.nextConversationAt)}.`}</p>}
    </div>
  );
}

/** A section's small heading, as the page's others read. */
function Heading({ children }: { children: string }) {
  return <p className="text-2xs uppercase tracking-wide text-muted-foreground">{children}</p>;
}

/** The request's body: its tracker lines where it has them, then What we need, Why and What we already know. */
export function RequestBody({ todo, view }: { todo: Pick<Todo, "id" | "state" | "title">; view: RequestView }) {
  return (
    <div className="flex flex-col gap-3">
      {todo.state === "closed" && <AnswerBlock todo={todo} view={view} />}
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
        {view.mergedFrom && (
          <p className="mt-1 text-xs text-muted-foreground">
            <RefText text={mergedWords(view.mergedFrom)} />
          </p>
        )}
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
      <RequestFoot todo={todo} view={view} />
    </div>
  );
}

/** Where a request's presses go: its team at its client, for its holder too (`addressed`); null where it has no team. */
function pressTeamOf(view: RequestView): PressTeam | null {
  const t = view.team;
  if (!t?.clientId) return null;
  return { id: t.id, name: t.name, people: [], at: { kind: "client", id: t.clientId }, holds: t.holds === true };
}

/** Whether the reader may press: the team's holder, or, while nobody holds it, an Admin of its client, as on the team's item. */
function usePresses(view: RequestView) {
  const team = pressTeamOf(view);
  // Hooks run whatever the team, so one with none asks for a press at a team that is no one's, which nothing draws.
  const sends = useRequestPresses(team ?? { id: "none", at: { kind: "all" }, holds: false });
  const mayPress = !!team && (team.holds || !view.team?.holderId);
  return { team, raise: mayPress ? sends.raise : null, answer: mayPress ? sends.answer : null };
}

/**
 * The foot of an open request's page (AFK-14296): Mark raised… and Record
 * an answer… for whoever may press, and Open the team's Inbox item.
 */
function RequestFoot({ todo, view }: { todo: Pick<Todo, "id" | "state" | "title">; view: RequestView }) {
  const { team, raise, answer } = usePresses(view);
  const [open, setOpen] = useState<"raise" | "answer" | null>(null);
  if (todo.state !== "open" && !view.team?.inboxHref) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
      {todo.state === "open" && <FootPresses view={view} raise={raise !== null} answer={answer !== null} onOpen={setOpen} />}
      <InboxLink href={view.team?.inboxHref} />
      {team && open && <FootDialog kind={open} team={team} todo={todo} view={view} onClose={() => setOpen(null)} />}
    </div>
  );
}

/** The dialog a foot's press opened, on this request alone; afk's nudge after the write reads the page again. */
function FootDialog({ kind, team, todo, view, onClose }: { kind: "raise" | "answer"; team: PressTeam; todo: Pick<Todo, "id" | "title">; view: RequestView; onClose: () => void }) {
  const one = [{ id: todo.id, title: todo.title, line: isRaised(view) ? "Raised" : "Not raised", tracker: view.tracker !== null }];
  if (kind === "raise") return <MarkRaisedDialog team={team} requests={one} picked={[todo.id]} onClose={onClose} onDone={onClose} />;
  return <RecordAnswerDialog team={team} requests={one} picked={todo.id} onClose={onClose} onDone={onClose} />;
}

/**
 * The State row on a request's page (AFK-14300, the State control in Details
 * on *A request's page*): Not started until it is raised, Raised after, and
 * Blocked on one of our people, for its holder; Raised opens Mark raised….
 * A closed request reads Done. A reader who isn't its holder reads it alone.
 */
export function RequestState({ todo, view, read }: { todo: Pick<Todo, "id" | "ref" | "title" | "productId" | "state">; view: RequestView; read: PersonState | null }) {
  const { team, raise } = usePresses(view);
  const [raising, setRaising] = useState(false);
  const { person, setPerson, statePatch } = usePersonState(todo, read);
  if (todo.state === "closed") return <ClosedState />;
  const send = view.team?.holds === true ? statePatch : null;
  return (
    <>
      <StateControl todo={todo} person={person} mode="request" send={send} raised={isRaised(view)} onSaved={setPerson} onRaise={raise ? () => setRaising(true) : undefined} />
      <BlockedBox todo={todo} person={person} mode="request" send={send} onSaved={setPerson} />
      {raising && team && <FootDialog kind="raise" team={team} todo={todo} view={view} onClose={() => setRaising(false)} />}
    </>
  );
}

/** A closed request's state: Done, answered or not, as the design draws it. */
function ClosedState() {
  return (
    <span className="inline-flex items-center gap-1.5">
      <CircleCheck aria-hidden className="size-3.5 text-success" />
      Done
    </span>
  );
}

/** Raised by its holder, or by filing it in a tracker. */
const isRaised = (view: RequestView): boolean => (view.events?.raises.length ?? 0) > 0 || view.tracker !== null;

/**
 * The foot's presses, Mark raised… first while it is not raised and Record
 * an answer… first once it is; a request raised in a tracker takes no Mark
 * raised…. A reader who may press neither reads the Viewer's line.
 */
function FootPresses({ view, raise, answer, onOpen }: { view: RequestView; raise: boolean; answer: boolean; onOpen: (kind: "raise" | "answer") => void }) {
  if (!raise && !answer) return <ReadOnlyFoot view={view} />;
  const raised = isRaised(view);
  const presses = [
    answer && <FootPress key="answer" primary={raised} label="Record an answer…" onPress={() => onOpen("answer")} />,
    raise && !view.tracker && <FootPress key="raise" primary={!raised} label="Mark raised…" onPress={() => onOpen("raise")} />,
  ];
  return <>{raised ? presses : presses.reverse()}</>;
}

function FootPress({ primary, label, onPress }: { primary: boolean; label: string; onPress: () => void }) {
  return (
    <Button variant={primary ? "default" : "outline"} onClick={onPress}>
      {label}
    </Button>
  );
}

/** What a reader who may press neither reads in the presses' place, where the request has a team. */
function ReadOnlyFoot({ view }: { view: RequestView }) {
  return view.team ? <p className="text-xs text-muted-foreground">You can read this, not change it.</p> : null;
}

/** Open the team's Inbox item, where the request's team has one. */
function InboxLink({ href }: { href: string | undefined }) {
  if (!href) return null;
  return (
    <Link href={href} className="ml-auto inline-flex items-center gap-1.5 text-xs font-medium hover:underline">
      <Inbox aria-hidden className="size-3.5" />
      Open the team&rsquo;s Inbox item
    </Link>
  );
}

/** How the block says each closing on the team's word: its heading, and what afk did with it. */
const ANSWER_WORDS: Record<"answered" | "no", { head: string; after: string }> = {
  answered: { head: "The answer", after: "The work that waited on it no longer waits on this request." },
  no: { head: "Their answer", after: "afk told the Do on each piece of work that waited on it, so it re-plans without it." },
};

/** Whether a request closed on the team's word: answered, or their no. */
const closedOnWord = (how: RequestClosing | undefined): how is "answered" | "no" => how === "answered" || how === "no";

/**
 * A closed request's answer or the team's no, in their words, who said it
 * and where, who recorded it, and Correct it… for whoever may press
 * (AFK-14296); then what afk did with it.
 */
function AnswerBlock({ todo, view }: { todo: Pick<Todo, "id" | "state" | "title">; view: RequestView }) {
  const a = latestAnswer(view.events);
  const { team, answer } = usePresses(view);
  const [correcting, setCorrecting] = useState<RequestAnswer | null>(null);
  const how = view.closed?.how;
  if (!a || !closedOnWord(how)) return null;
  const words = ANSWER_WORDS[how];
  const press = answer && team;
  return (
    <section aria-label={words.head} className="flex flex-col gap-1.5 rounded-lg border border-border bg-card px-3 py-2.5">
      <p className="text-2xs uppercase tracking-wide text-muted-foreground">{words.head}</p>
      <blockquote className="border-l-2 border-border pl-3 text-sm italic">{a.words}</blockquote>
      <div className="flex flex-wrap items-end gap-2">
        <AnswerSource a={a} />
        {press && (
          <Button variant="outline" size="sm" onClick={() => setCorrecting(a)}>
            Correct it…
          </Button>
        )}
      </div>
      <p className="text-xs text-muted-foreground">{words.after}</p>
      {press && correcting && (
        <RecordAnswerDialog team={team} requests={[{ id: todo.id, title: todo.title, line: "", tracker: view.tracker !== null }]} picked={todo.id} correcting={correcting} onClose={() => setCorrecting(null)} onDone={() => setCorrecting(null)} />
      )}
    </section>
  );
}

/** Who said an answer, how and when, and who recorded it. */
function AnswerSource({ a }: { a: RequestAnswer }) {
  // One a tidy found elsewhere (AFK-14298) names where, and that afk recorded it for which conversation.
  if (a.how === "elsewhere") {
    return (
      <p className="min-w-0 flex-1 text-xs text-muted-foreground">
        <AnsweredWhere a={a} />, {dayOf(a.at)}
        <span className="block">Recorded by {recordedBy(a, null)}</span>
      </p>
    );
  }
  return (
    <p className="min-w-0 flex-1 text-xs text-muted-foreground">
      <span className="font-medium text-foreground/80">{a.saidBy}</span> · {HOW_WORDS[a.how]}, {dayOf(a.at)}
      {a.by && <span className="block">Recorded by {a.by.name}</span>}
    </p>
  );
}

/** Details' rows a request has in place of a Do's: its holder, its team and, filed in a tracker, which. */
export function RequestDetails({ view, state }: { view: RequestView; state?: React.ReactNode }) {
  return (
    <>
      {state && (
        <>
          <dt className="text-muted-foreground">State</dt>
          <dd className="min-w-0">{state}</dd>
        </>
      )}
      <dt className="text-muted-foreground">Who holds it</dt>
      <dd className="min-w-0">{view.team?.holder ?? "Nobody yet"}</dd>
      <dt className="text-muted-foreground">Team</dt>
      <dd className="min-w-0">
        {view.team?.href ? (
          <Link href={view.team.href} className="underline underline-offset-2">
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
const CLOSED_ROW: Record<NonNullable<RequestView["closed"]>["how"], string> = { answered: "Closed: done", no: "Closed: they said no", unneeded: "Closed: no work needs it", withdrawn: "Closed: withdrawn", merged: "Closed: merged" };

/** History's closing row: a merge names what it went into and the tidy that made it (AFK-14298). */
function closedRow(view: RequestView): { what: string; by: string | null } {
  const closed = view.closed!;
  if (closed.how !== "merged") return { what: CLOSED_ROW[closed.how], by: closed.reason };
  return { what: `Closed: merged into ${mergedIntoWords(view.mergedInto)}`, by: closed.tidiedFor ? `by afk, tidying for ${tidyName(closed.tidiedFor)}` : "by afk" };
}

/** History: the filing, a tracker's raise, and the closing, newest first. */
export function RequestHistory({ todo, view, filedBy }: { todo: Pick<Todo, "createdAt" | "state">; view: RequestView; filedBy: string | null }) {
  const rows: { at: string; what: string; by: string | null }[] = [{ at: todo.createdAt, what: view.tracker || view.events?.raises.length ? "Filed" : "Filed, not raised", by: filedBy ? `by ${filedBy}` : null }];
  if (view.tracker) rows.push({ at: view.tracker.filedAt, what: `Raised in their ${view.tracker.need.issue!.tool} as ${view.tracker.need.issue!.key}`, by: "afk filed it" });
  // Each raise, answer and correction (AFK-14296), with who recorded it.
  if (view.events) rows.push(...eventRows(view.events, null));
  if (todo.state === "closed" && view.closed) rows.push({ at: view.closed.at, ...closedRow(view) });
  rows.sort((a, b) => b.at.localeCompare(a.at));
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
