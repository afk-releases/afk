"use client";

import { useState, type ReactNode } from "react";
import { format } from "date-fns/format";
import { MessageSquare, UsersRound } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useDetail } from "@/lib/client-data";
import type { LeanInboxItem } from "@/lib/domain/activity";
import type { RoleScope } from "@/lib/domain/jobs";
import type { BriefRequest, TeamBrief } from "@/lib/domain/teams";
import { HOW_LABEL } from "@/lib/domain/requests";
import Loading, { ReadFailed } from "./Loading";
import PressRefusal from "./PressRefusal";
import { HolderPicker, NOBODY, NOT_IN_AFK, NotInAfkFields } from "./TeamParts";
import { useChoices, useTeamWrite } from "./TeamDialogs";
import { Answered, AskRow, Foot, IssueRow, NextLine, peopleLine, positionLine, RequestRow, StallLine } from "./TeamPaneParts";
import { MarkRaisedDialog, RecordAnswerDialog, type PressRequest, type PressTeam } from "./RequestPresses";
import { FileConversationDialog, ReadAgain } from "./ConversationDialog";
import { useInboxReadOnly } from "./inbox-read-only";
import { useWrite } from "./useWrite";

/* ---------------------------------------------------------------------------
 * A team's Inbox item's pane (AFK-14296, the team's Inbox item design): the
 * brief that is always current, read from `GET /api/teams/<id>/brief` as it
 * opens. Who the team's people are and what it runs; the next conversation
 * with Change… and when it was last met; the team's own stall lines; Mark
 * raised… and Record an answer… for whoever may press (its holder, or the
 * client's Admins while nobody holds it); its open requests, the soonest
 * needed first, each with what it unblocks, its raises, what we know and its
 * stall line; its linked issues, requests raised in its tracker (AFK-14305);
 * Answered, folded, with Correct it…; the conversations filed with it
 * that afk hasn't read, with Read it again (AFK-14460); and the foot, saying who
 * it waits on, with Assign… naming a new holder. A reader who may not press
 * reads it with the foot saying who acts.
 * ------------------------------------------------------------------------- */

const VIEWER_LINE = "You can read this, not change it.";

/** Which of the pane's dialogs is open, and what it opens on. */
type PaneDialog = { kind: "raise" } | { kind: "answer"; picked: string | null; correcting?: BriefRequest["events"]["answers"][number] } | { kind: "next" } | { kind: "assign" } | { kind: "file" };

export function TeamPane({ item, readOnly, onActed, back }: { item: LeanInboxItem; readOnly: boolean; onActed: () => Promise<unknown>; back?: ReactNode }) {
  const { data, missing, failure, refresh } = useDetail<TeamBrief>(`/api/teams/${encodeURIComponent(item.team!.id)}/brief`);
  const [dialog, setDialog] = useState<PaneDialog | null>(null);
  const backRow = back && <div className="flex shrink-0 items-center gap-2 border-b border-border px-4">{back}</div>;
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
        <Brief item={item} data={data} may={pressesOf(data, !readOnly && !item.settled)} onDialog={setDialog} onRead={done} />
      </div>
      {dialog && <PaneDialogs dialog={dialog} data={data} onClose={() => setDialog(null)} onDone={done} />}
    </div>
  );
}

/** The pane while its brief is on its way, gone, or couldn't be read. */
function PaneWaiting({ backRow, failure, missing }: { backRow: ReactNode; failure: string | null; missing: boolean }) {
  const words = missing ? "This team is gone." : "Opening the team's item…";
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {backRow}
      {failure && !missing ? <ReadFailed failure={failure} name="This team's item" className="p-4" /> : <p className="p-4 text-sm text-muted-foreground">{words}</p>}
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
function Brief({ item, data, may, onDialog, onRead }: { item: LeanInboxItem; data: TeamBrief; may: ReturnType<typeof pressesOf>; onDialog: (d: PaneDialog) => void; onRead: () => Promise<unknown> }) {
  const presses = may.requests;
  const foot = useInboxReadOnly();
  const me = meOf(data);
  // A reader who steers nowhere under the client reads a Viewer's foot (the plan's Viewer arm).
  const readLine = foot && (!data.steersUnder && !data.holds ? VIEWER_LINE : foot);
  return (
    <article className="flex flex-col gap-3 rounded-lg border border-border bg-card px-4 pt-3 pb-4">
      <BriefHead item={item} data={data} />
      <NextLine data={data} presses={presses} onChange={() => onDialog({ kind: "next" })} />
      {data.stalls.map((s) => (
        <StallLine key={s.key} words={s.words} press={presses && s.key === "kickoff" ? <Button size="sm" variant="secondary" onClick={() => onDialog({ kind: "next" })}>Set a date…</Button> : null} />
      ))}
      <Presses data={data} raises={presses && data.requests.length > 0} files={may.files} onDialog={onDialog} />
      {/* One of the team's people who holds Guest records answers typed in afk, and nothing else (AFK-14304). */}
      {!presses && may.answers && data.requests.length > 0 && (
        <div className="flex flex-wrap gap-2">
          <Button onClick={() => onDialog({ kind: "answer", picked: null })}>Record an answer…</Button>
        </div>
      )}
      <OpenRequests data={data} me={me} />
      {data.answered.length > 0 && <Answered data={data} me={me} presses={presses} onCorrect={(r, a) => onDialog({ kind: "answer", picked: r.id, correcting: a })} />}
      <Unread data={data} files={may.files} onRead={onRead} />
      <Foot item={item} data={data} readLine={readLine} onAssign={() => onDialog({ kind: "assign" })} />
    </article>
  );
}

/** The pane's head: the Team chip and the why, the team's name, and its people and what it runs. */
function BriefHead({ item, data }: { item: LeanInboxItem; data: TeamBrief }) {
  const tone = item.onlyReads ? "border-border text-muted-foreground" : "border-primary/40 text-primary";
  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-2">
        <UsersRound aria-hidden className="size-3.5 text-person-sky" />
        <span className="rounded-full bg-muted px-2 py-0.5 text-2xs font-medium text-muted-foreground">Team</span>
        {item.why && !item.settled && <span className={`w-fit rounded-full border px-2 py-0.5 text-2xs ${tone}`}>{item.why}</span>}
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
          <Button variant={anyUnraised ? "default" : "outline"} onClick={() => onDialog({ kind: "raise" })}>
            Mark raised…
          </Button>
          <Button variant={anyUnraised ? "outline" : "default"} onClick={() => onDialog({ kind: "answer", picked: null })}>
            Record an answer…
          </Button>
        </>
      )}
      {files && (
        <Button variant="outline" onClick={() => onDialog({ kind: "file" })}>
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
  if (dialog.kind === "next") return <NextDialog data={data} at={at} onClose={onClose} onDone={onDone} />;
  if (dialog.kind === "assign") return <AssignDialog data={data} at={at} onClose={onClose} onDone={onDone} />;
  if (dialog.kind === "file") return <FileConversationDialog team={{ id: data.team.id, name: data.team.name, clientId: data.client.id, clientName: data.client.name }} at={at} holds={data.holds} steers={data.steers} onClose={onClose} onDone={onDone} />;
  const corrected = dialog.correcting && [...data.requests, ...data.answered].filter((r) => r.id === dialog.picked).map((r) => ({ id: r.id, title: r.title, line: "", tracker: r.tracker !== null }));
  return <RecordAnswerDialog team={team} requests={corrected || open} picked={dialog.picked} correcting={dialog.correcting} onClose={onClose} onDone={onDone} />;
}

/** Change… on the next conversation: a date and time, or blank for none, through the record's own route. */
function NextDialog({ data, at, onClose, onDone }: { data: TeamBrief; at: RoleScope; onClose: () => void; onDone: () => void }) {
  const send = useWrite("PATCH", `/api/teams/${encodeURIComponent(data.team.id)}`, at, { holds: data.holds });
  const { saving, error, save } = useTeamWrite(send, onDone);
  const next = data.team.nextConversationAt;
  const [day, setDay] = useState(next ? format(new Date(next), "yyyy-MM-dd'T'HH:mm") : "");
  return (
    <SmallDialog title="Next conversation" description={`When you next meet or talk with ${data.team.name}. Leave it blank for none.`} saving={saving} error={error} onSave={() => save({ nextConversationAt: day ? new Date(day).toISOString() : null })} onClose={onClose}>
      <Input type="datetime-local" aria-label="Next conversation" value={day} onChange={(e) => setDay(e.target.value)} />
    </SmallDialog>
  );
}

/** Assign… names a new holder, from those who hold a role at the client or at one of its products (Laurence's answer 2). */
function AssignDialog({ data, at, onClose, onDone }: { data: TeamBrief; at: RoleScope; onClose: () => void; onDone: () => void }) {
  const send = useWrite("PUT", `/api/teams/${encodeURIComponent(data.team.id)}/holder`, at);
  const { saving, error, save } = useTeamWrite(send, onDone);
  const read = useChoices(data.client.id);
  const was = data.team.holder?.id ?? NOBODY;
  const [holder, setHolder] = useState(was);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  // To an Admin, the client's Guests too, and someone not in afk yet (AFK-14304).
  const naming = holder === NOT_IN_AFK;
  const ready = naming ? !!name.trim() && !!email.trim() : holder !== was;
  const candidates = read.data ? [...read.data.candidates, ...(read.data.guests ?? [])] : [];
  return (
    <SmallDialog
      title="Who holds it"
      description={`From those who hold a role at ${data.client.name}, or at a product of ${data.client.name}.${read.data?.guests ? " An Admin may also name a Guest, or someone not in afk yet." : ""}`}
      saving={saving}
      error={error}
      disabled={!ready}
      onSave={() => save(naming ? { pending: { name: name.trim(), email: email.trim() } } : { holderId: holder === NOBODY ? null : holder })}
      onClose={onClose}
    >
      {read.data ? (
        <>
          <HolderPicker candidates={candidates} value={holder} onChange={setHolder} pending={!!read.data.namesPending} />
          {naming && <NotInAfkFields name={name} email={email} onName={setName} onEmail={setEmail} />}
        </>
      ) : (
        <Loading failure={read.failure} name="Who may hold it" />
      )}
    </SmallDialog>
  );
}

/** A small dialog's frame, its press reading Saving… from the press until afk answers. */
function SmallDialog(props: { title: string; description: string; saving: boolean; error: string | null; disabled?: boolean; onSave: () => void; onClose: () => void; children: ReactNode }) {
  return (
    <Dialog open onOpenChange={(open) => !open && props.onClose()}>
      <DialogContent showCloseButton={false} className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{props.title}</DialogTitle>
          <DialogDescription>{props.description}</DialogDescription>
        </DialogHeader>
        {props.children}
        <PressRefusal line={props.error} />
        <DialogFooter>
          <Button variant="ghost" onClick={props.onClose}>
            Cancel
          </Button>
          <Button onClick={props.onSave} disabled={props.saving || props.disabled} focusableWhenDisabled>
            {props.saving ? "Saving…" : "Save"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
