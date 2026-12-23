"use client";

import { useState, type ReactNode } from "react";
import { format } from "date-fns/format";
import { MessageSquare, UsersRound } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useDetail } from "@/lib/client-data";
import type { LeanInboxItem } from "@/lib/domain/activity";
import type { RoleScope } from "@/lib/domain/jobs";
import type { BriefRequest, TeamBrief } from "@/lib/domain/teams";
import { HOW_LABEL } from "@/lib/domain/requests";
import InboxWhyChip from "./InboxWhyChip";
import Loading from "./Loading";
import { ChangeNext } from "./TeamDialogs";
import { Answered, AskRow, Foot, IssueRow, NextLine, peopleLine, positionLine, RequestRow, StallLine } from "./TeamPaneParts";
import { MarkRaisedDialog, RecordAnswerDialog, type PressRequest, type PressTeam } from "./RequestPresses";
import { FileConversationDialog, ReadAgain } from "./ConversationDialog";
import { useInboxReadOnly } from "./inbox-read-only";

/* ---------------------------------------------------------------------------
 * A team's Inbox item's pane (AFK-14296, the team's Inbox item design): the
 * brief that is always current, read from `GET /api/teams/<id>/brief` as it
 * opens. Who the team's people are and what it runs; the next conversation
 * with Change… and the last; the team's own stall lines; Mark raised… and
 * Record an answer… for whoever may press (its holder, or the client's
 * Admins while nobody holds it); its open requests, the soonest needed
 * first, each with what it unblocks, its raises, what we know and its stall
 * line; its linked issues, requests raised in its tracker (AFK-14305);
 * Answered, folded, with Correct it…; the conversations filed with it that
 * afk hasn't read, with Read it again (AFK-14460); and the Inbox's shared
 * foot, saying who it waits on, with the shared Assign… naming a new holder
 * (AFK-14974). A reader who may not press reads it with a line saying who
 * acts; one it stopped waiting on while open reads that in place of its
 * presses and foot, as every item's pane does.
 * ------------------------------------------------------------------------- */

const VIEWER_LINE = "You can read this, not change it.";

/** Which of the pane's dialogs is open, and what it opens on. */
type PaneDialog = { kind: "raise" } | { kind: "answer"; picked: string | null; correcting?: BriefRequest["events"]["answers"][number] } | { kind: "next" } | { kind: "file" };

export function TeamPane({
  item,
  readOnly,
  left = null,
  others = false,
  onActed,
  back,
  from,
}: {
  item: LeanInboxItem;
  readOnly: boolean;
  /** Where it stopped waiting on the reader while open on their screen: the line every such pane says, in place of its presses and foot. */
  left?: string | null;
  /** In the reader's Others', where its why chip is grey. */
  others?: boolean;
  onActed: () => Promise<unknown>;
  /** The phone's back row: the way back to the list, then `from`, whom it is from. */
  back?: ReactNode;
  from?: ReactNode;
}) {
  const { data, missing, failure, refresh } = useDetail<TeamBrief>(`/api/teams/${encodeURIComponent(item.team!.id)}/brief`);
  const [dialog, setDialog] = useState<PaneDialog | null>(null);
  const backRow = back && (
    <div className="flex shrink-0 items-center gap-2 border-b border-border px-4">
      {back}
      <span className="min-w-0 shrink-[5] truncate text-[13px] font-semibold">{from}</span>
    </div>
  );
  if (!data) return <PaneWaiting backRow={backRow} failure={failure} missing={missing} />;
  const done = async () => {
    setDialog(null);
    await refresh();
    await onActed();
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {backRow}
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3">
        <p className="px-1 text-xs text-muted-foreground">{data.client.name}</p>
        <Brief item={item} data={data} left={left} others={others} may={pressesOf(data, !readOnly && !left && !item.settled)} onDialog={setDialog} onRead={done} />
      </div>
      {dialog && <PaneDialogs dialog={dialog} data={data} onClose={() => setDialog(null)} onDone={done} />}
    </div>
  );
}

/** The pane while its brief is on its way, gone, or couldn't be read. */
function PaneWaiting({ backRow, failure, missing }: { backRow: ReactNode; failure: string | null; missing: boolean }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {backRow}
      {missing ? <p className="p-4 text-sm text-muted-foreground">This team is gone.</p> : <Loading failure={failure} name="This team's item" className="p-4" />}
    </div>
  );
}

/**
 * Which presses the pane draws, where the item is live for its reader: the
 * holder's on requests (`presses`), and File a conversation… (AFK-14297)
 * and Read it again for whoever holds the team, a Guest among them
 * (AFK-14460), or steers at its client.
 */
function pressesOf(data: TeamBrief, live: boolean): { requests: boolean; files: boolean; answers: boolean } {
  return { requests: live && data.presses, files: live && (data.holds || data.steers), answers: live && !!data.answersTyped };
}

/** Whoever holds the team, as the raises lines name the reader "you". */
const meOf = (data: TeamBrief): string | null => (data.holds ? (data.team.holder?.id ?? null) : null);

/** The brief: who they are, the next conversation, the team's stall lines, the presses, the open requests, Answered and the foot. */
function Brief({ item, data, left, others, may, onDialog, onRead }: { item: LeanInboxItem; data: TeamBrief; left: string | null; others: boolean; may: ReturnType<typeof pressesOf>; onDialog: (d: PaneDialog) => void; onRead: () => Promise<unknown> }) {
  const presses = may.requests;
  const me = meOf(data);
  // A never-met team's first conversation is booked from its stall line, its one Set a date… (AFK-14974).
  const kickoff = data.stalls.some((s) => s.key === "kickoff");
  const setDate = () => onDialog({ kind: "next" });
  return (
    <article className="flex flex-col gap-3 rounded-lg border border-border bg-card px-4 pt-3 pb-4">
      <BriefHead item={item} data={data} others={others} />
      {!kickoff && <NextLine data={data} presses={presses} onChange={setDate} />}
      {data.stalls.map((s) => (
        <StallLine key={s.key} words={s.words} press={presses && s.key === "kickoff" ? <Button size="sm" variant="secondary" onClick={setDate}>Set a date…</Button> : null} />
      ))}
      {!left && <BriefPresses data={data} may={may} onDialog={onDialog} />}
      <OpenRequests data={data} me={me} />
      {data.answered.length > 0 && <Answered data={data} me={me} presses={presses} onCorrect={(r, a) => onDialog({ kind: "answer", picked: r.id, correcting: a })} />}
      <Unread data={data} files={may.files} onRead={onRead} />
      <BriefEnd item={item} data={data} left={left} />
    </article>
  );
}

/**
 * The brief's presses, for a reader the Team waits on: the holder's, a
 * Guest of its people's Record an answer…, or, read only, the line saying
 * who acts, on a line of its own as other items say it.
 */
function BriefPresses({ data, may, onDialog }: { data: TeamBrief; may: ReturnType<typeof pressesOf>; onDialog: (d: PaneDialog) => void }) {
  const readLine = readLineOf(data, useInboxReadOnly());
  const open = data.requests.length > 0;
  return (
    <>
      <Presses data={data} raises={may.requests && open} files={may.files} onDialog={onDialog} />
      {/* One of the team's people who holds Guest records answers typed in afk, and nothing else (AFK-14304). */}
      {open && !may.requests && may.answers && (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" onClick={() => onDialog({ kind: "answer", picked: null })}>Record an answer…</Button>
        </div>
      )}
      {readLine && <p className="text-xs text-muted-foreground">{readLine}</p>}
    </>
  );
}

/** Who acts, where the reader only reads the Team: a Viewer's line for a reader who steers nowhere under the client (the plan's Viewer arm), else the read-only line; null where they act. */
function readLineOf(data: TeamBrief, foot: string | null): string | null {
  if (!foot) return null;
  return !data.steersUnder && !data.holds ? VIEWER_LINE : foot;
}

/** The brief's end: the no-longer-waiting line once it stopped waiting on the reader, else the shared foot while it is open. */
function BriefEnd({ item, data, left }: { item: LeanInboxItem; data: TeamBrief; left: string | null }) {
  if (left) return <p className="border-t border-border pt-3 text-sm text-muted-foreground">{left}</p>;
  return item.settled ? null : <Foot item={item} data={data} />;
}

/** The pane's head: the Team chip and the Inbox's why chip, the team's name, and its people and what it runs. */
function BriefHead({ item, data, others }: { item: LeanInboxItem; data: TeamBrief; others: boolean }) {
  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-2">
        <UsersRound aria-hidden className="size-3.5 text-person-sky" />
        <span className="rounded-full bg-muted px-2 py-0.5 text-2xs font-medium text-muted-foreground">Team</span>
        {item.why && !item.settled && <InboxWhyChip why={item.why} others={others} />}
      </div>
      <h2 className="text-[15px] font-medium leading-snug">{data.team.name}</h2>
      <p className="text-xs text-muted-foreground">{peopleLine(data)}</p>
    </div>
  );
}

/**
 * Mark raised… and Record an answer…, the first of them Mark raised… while
 * any request is not raised; and File a conversation… (AFK-14297), for the
 * team's holder or anyone who steers at its client.
 */
function Presses({ data, raises, files, onDialog }: { data: TeamBrief; raises: boolean; files: boolean; onDialog: (d: PaneDialog) => void }) {
  if (!raises && !files) return null;
  const anyUnraised = data.requests.some((r) => r.events.raises.length === 0 && !r.tracker);
  return (
    <div className="flex flex-wrap gap-2">
      {raises && (
        <>
          <Button size="sm" variant={anyUnraised ? "default" : "outline"} onClick={() => onDialog({ kind: "raise" })}>
            Mark raised…
          </Button>
          <Button size="sm" variant={anyUnraised ? "outline" : "default"} onClick={() => onDialog({ kind: "answer", picked: null })}>
            Record an answer…
          </Button>
        </>
      )}
      {files && (
        <Button size="sm" variant="outline" onClick={() => onDialog({ kind: "file" })}>
          <MessageSquare aria-hidden />
          File a conversation…
        </Button>
      )}
    </div>
  );
}

/**
 * The conversations filed with the team that afk hasn't read (AFK-14460),
 * as the Guest design's Conversations row draws one: when, how and its
 * title, and afk reading it, or Not read yet with Read it again where the
 * reader may file, in the place of Read the notes. Nothing where afk has
 * read them all.
 */
function Unread({ data, files, onRead }: { data: TeamBrief; files: boolean; onRead: () => Promise<unknown> }) {
  if (data.unread.length === 0) return null;
  const at: RoleScope = { kind: "client", id: data.client.id };
  return (
    <section aria-label="Conversations afk hasn't read" className="flex flex-col gap-1">
      <p className="text-2xs uppercase tracking-wide text-muted-foreground">Conversations afk hasn&rsquo;t read · {data.unread.length}</p>
      <ul className="flex flex-col divide-y divide-border">
        {data.unread.map((c) => (
          <li key={c.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-1.5 text-sm">
            <MessageSquare aria-hidden className="size-3.5 text-muted-foreground" />
            <span className="text-muted-foreground">{format(new Date(c.at), "d MMM")}</span>
            <span className="min-w-0 flex-1 wrap-anywhere">
              {HOW_LABEL[c.how]}
              {c.title ? ` · ${c.title}` : ""}
            </span>
            {c.read === "reading" ? (
              <span className="text-xs text-muted-foreground">afk is reading it…</span>
            ) : (
              <>
                <span className="text-xs text-muted-foreground">Not read yet</span>
                {files && <ReadAgain teamId={data.team.id} conversationId={c.id} at={at} holds={data.holds} onRead={onRead} />}
              </>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The caption beside the open requests' count: a tidy's order while it holds (AFK-14298), else needed soonest first. */
export function orderCaption(order: TeamBrief["order"]): string {
  if (!order) return "needed soonest first";
  return `afk's order for the ${format(new Date(order.for), "d MMM")} conversation${order.later ? ", then needed soonest first" : ""}`;
}

/**
 * The open requests, in a tidy's order or the soonest needed first, then
 * the linked issues in the team's tracker, which are requests raised there
 * (AFK-14305), then the Asks naming the team (AFK-14303), and a count of
 * those on products a client keeps apart.
 */
function OpenRequests({ data, me }: { data: TeamBrief; me: string | null }) {
  const hidden = data.hiddenRequests;
  const asks = data.asks.length;
  return (
    <section aria-label="Open requests" className="flex flex-col gap-2">
      <p className="text-2xs uppercase tracking-wide text-muted-foreground">
        Open requests · {data.requests.length + data.issues.length + hidden}
        {asks > 0 && ` · ${asks} ${asks === 1 ? "Ask" : "Asks"}`} <span className="ml-1 normal-case tracking-normal">{orderCaption(data.order)}</span>
      </p>
      {data.requests.map((r) => (
        <RequestRow key={r.id} r={r} me={me} />
      ))}
      {data.issues.map((i) => (
        <IssueRow key={i.id} i={i} />
      ))}
      {data.asks.map((a) => (
        <AskRow key={a.id} a={a} />
      ))}
      {hidden > 0 && (
        <p className="text-xs text-muted-foreground">
          And {hidden} on {hidden === 1 ? "a product" : "products"} of {data.client.name} you can&rsquo;t open.
        </p>
      )}
    </section>
  );
}

/** The dialog the pane opened, each sending as the team's holder or an Admin of its client. */
function PaneDialogs({ dialog, data, onClose, onDone }: { dialog: PaneDialog; data: TeamBrief; onClose: () => void; onDone: () => void }) {
  const at: RoleScope = { kind: "client", id: data.client.id };
  const team: PressTeam = { id: data.team.id, name: data.team.name, people: data.team.people, at, holds: data.holds, typedOnly: !!data.answersTyped };
  const open: PressRequest[] = data.requests.map((r) => ({ id: r.id, title: r.title, line: positionLine(r, meOf(data)), tracker: r.tracker !== null }));
  if (dialog.kind === "raise") return <MarkRaisedDialog team={team} requests={open.filter((r) => !r.tracker)} picked={[]} onClose={onClose} onDone={onDone} />;
  if (dialog.kind === "next") return <ChangeNext team={data.team} at={at} holds={data.holds} onClose={onClose} onSaved={onDone} />;
  if (dialog.kind === "file") return <FileConversationDialog team={{ id: data.team.id, name: data.team.name, clientId: data.client.id, clientName: data.client.name }} at={at} holds={data.holds} steers={data.steers} onClose={onClose} onDone={onDone} />;
  const corrected = dialog.correcting && [...data.requests, ...data.answered].filter((r) => r.id === dialog.picked).map((r) => ({ id: r.id, title: r.title, line: "", tracker: r.tracker !== null }));
  return <RecordAnswerDialog team={team} requests={corrected || open} picked={dialog.picked} correcting={dialog.correcting} onClose={onClose} onDone={onDone} />;
}
