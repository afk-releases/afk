"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { format } from "date-fns/format";
import PageHeader from "./PageHeader";
import Loading, { ReadFailed } from "./Loading";
import PressRefusal from "./PressRefusal";
import { PEOPLE_NOTE, RunsList, holderWords, nextWords } from "./TeamParts";
import { GiveSeat, TeamDialog, useTeamWrite, type TeamDialogKind } from "./TeamDialogs";
import { FileConversationDialog } from "./ConversationDialog";
import { MessageSquare } from "lucide-react";
import { GUEST_IN_AFK, NOT_SIGNED_IN } from "@/lib/guest-words";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useDetail, useReadOnce } from "@/lib/client-data";
import type { RoleScope } from "@/lib/domain/jobs";
import { HOW_LABEL, HOW_WORDS } from "@/lib/domain/requests";
import { HOW_NOUN } from "@/lib/conversation-words";
import type { Team, TeamConversation, TeamNote, TeamPayload, TeamRecordView, TeamSeat } from "@/lib/domain/teams";
import { useWrite } from "./useWrite";

/* ---------------------------------------------------------------------------
 * A team's record (AFK-14294, the board *Payments platform's record* of the
 * team record design, 9901a8d7 version 5): who holds it, their people by
 * name and role, how they work, what they run, and the next conversation.
 * A team is a record, never work: no Start, no stages.
 *
 * Whoever steers at the client edits it, and so does whoever holds the team,
 * whatever their role (`addressed`); naming its holder is a steerer's, and
 * tying a product to it or removing it an Admin's. A reader who may do none
 * of it reads it with no presses, and the foot says so, as a Viewer's does.
 * The open requests and conversations the design draws are later parts'.
 * ------------------------------------------------------------------------- */

export default function TeamRecord({ teamId, clientSlug }: { teamId: string; clientSlug: string }) {
  const { data, failure, missing, setData, refresh } = useDetail<TeamPayload>(`/api/teams/${encodeURIComponent(teamId)}`);
  const parent = { href: `/c/${encodeURIComponent(clientSlug)}/teams`, label: "Teams" };
  if (data) return <Record data={data} parent={parent} setData={setData} refresh={refresh} />;
  return (
    <div className="flex h-full flex-col overflow-hidden">
      <PageHeader parent={parent} title="Team" />
      <div className="px-4 py-4 lg:px-6">
        {missing ? <p className="text-sm text-muted-foreground">This team is no longer there.</p> : <Loading failure={failure} name="The team" />}
      </div>
    </div>
  );
}

/** Which of the record's dialogs a reader is offered, by what they may do (`TeamPayload`). */
function offered(data: TeamPayload): Record<TeamDialogKind, boolean> {
  return { rename: data.edits, people: data.edits, next: data.edits, holder: data.steers, tie: data.admin, remove: data.admin };
}

/** The team as it now stands, in the read it was drawn from: afk's answer to a press, drawn at once. */
function withTeam(had: TeamPayload | null, next: TeamRecordView): TeamPayload | null {
  return had && { ...had, team: next };
}

function Record({ data, parent, setData, refresh }: { data: TeamPayload; parent: { href: string; label: string }; setData: (next: (had: TeamPayload | null) => TeamPayload | null) => void; refresh: () => Promise<unknown> }) {
  const [open, setOpen] = useState<TeamDialogKind | null>(null);
  const [filing, setFiling] = useState(false);
  const { team } = data;
  const at: RoleScope = { kind: "client", id: data.client.id };
  const may = offered(data);
  const saved = (next: TeamRecordView) => {
    setData((had) => withTeam(had, next));
    setOpen(null);
  };
  // A Guest seat on a person row (AFK-14304): the row a dialog gives one for, and taking one back, an Admin's.
  const [seatFor, setSeatFor] = useState<string | null>(null);
  const untake = useWrite("DELETE", `/api/teams/${encodeURIComponent(team.id)}/guests`, at);
  const { error: seatError, saving: untaking, save: unseat } = useTeamWrite(untake, (next) => setData((had) => withTeam(had, next)));
  // The seat being taken back, whose press reads Taking back… until afk answers.
  const [taking, setTaking] = useState<TeamSeat | null>(null);
  const takeBack = (seat: TeamSeat) => {
    setTaking(seat);
    void unseat(seat.pendingId ? { pendingId: seat.pendingId } : { personId: seat.personId });
  };
  const press = (what: TeamDialogKind, label: string) =>
    may[what] && (
      <Button variant="ghost" size="sm" className="text-primary" onClick={() => setOpen(what)}>
        {label}
      </Button>
    );
  return (
    <div className="flex h-full flex-col overflow-hidden">
      <PageHeader parent={parent} title={team.name} controls={(may.rename || may.remove) && <span className="flex gap-2">{press("rename", "Rename…")}{press("remove", "Remove…")}</span>} />
      <div className="@container min-h-0 flex-1 overflow-y-auto px-4 py-4 lg:px-6">
        <div className="mx-auto grid max-w-5xl gap-4 @min-[860px]:grid-cols-2">
          <div className="flex flex-col gap-4">
            <Card head="Who holds it" action={press("holder", "Change…")}>
              <p className="text-sm">{holderWords(team, data.holds)}</p>
              <p className="text-xs text-muted-foreground">Raises what we need with them, and records what comes back.</p>
            </Card>
            <Card head="Their people" action={press("people", "Edit…")}>
              <PeopleList team={team} admin={data.admin} onSeat={setSeatFor} onTakeBack={takeBack} taking={untaking ? taking : null} />
              <PressRefusal line={seatError} />
            </Card>
            <Notes team={team} at={at} holds={data.holds} onSaved={(next) => setData((had) => withTeam(had, next))} />
            <Card head="Runs" action={press("tie", "Tie a product…")}>
              <div className="text-sm">
                <RunsList products={team.products} hidden={team.hiddenProducts} withAgreement />
              </div>
            </Card>
          </div>
          <div className="flex flex-col gap-4">
            <Card head="Next conversation" action={press("next", "Change…")}>
              <p className="text-sm">{nextWords(team.nextConversationAt)}</p>
            </Card>
            <Card
              head="Conversations"
              action={
                data.edits && (
                  <Button variant="outline" size="sm" onClick={() => setFiling(true)}>
                    <MessageSquare aria-hidden />
                    File a conversation…
                  </Button>
                )
              }
            >
              <Conversations data={data} at={at} onRead={refresh} />
            </Card>
          </div>
        </div>
        {!data.edits && <p className="mx-auto mt-4 max-w-5xl text-xs text-muted-foreground">You can read this, not change it.</p>}
      </div>
      {open && <TeamDialog kind={open} data={data} at={at} onClose={() => setOpen(null)} onSaved={saved} />}
      {filing && (
        <FileConversationDialog
          team={{ id: team.id, name: team.name, clientId: data.client.id, clientName: data.client.name }}
          at={at}
          holds={data.holds}
          steers={data.steers}
          onClose={() => setFiling(false)}
          onDone={() => {
            setFiling(false);
            void refresh();
          }}
        />
      )}
      {seatFor !== null && (
        <GiveSeat
          row={seatFor}
          data={data}
          at={at}
          onClose={() => setSeatFor(null)}
          onSaved={(next) => {
            setData((had) => withTeam(had, next));
            setSeatFor(null);
          }}
        />
      )}
    </div>
  );
}

/**
 * The team's conversations (AFK-14296), newest first: when, how, how it
 * reached afk and who recorded it, and what it gave, each opening onto the
 * answers and raises it recorded. The first says when they were last heard
 * from. A filed one (AFK-14297) links its transcript for a reader who opens
 * the client's documents, and says while afk reads it, or that it isn't
 * read yet, with Read it again for whoever may file one.
 */
function Conversations({ data, at, onRead }: { data: TeamPayload; at: RoleScope; onRead: () => Promise<unknown> }) {
  const talks = data.team.conversations ?? [];
  const [open, setOpen] = useState<string | null>(null);
  if (talks.length === 0) return <p className="text-sm text-muted-foreground">Never met. A conversation shows here once one is filed, an answer is recorded or a request is raised at a meeting or on a call.</p>;
  const last = talks[0];
  return (
    <>
      <p className="text-sm">
        Last heard from {format(new Date(last.at), "d MMM")} {HOW_WORDS[last.how]}
      </p>
      <ul className="flex flex-col divide-y divide-border">
        {talks.map((c) => {
          const shown = open === c.id;
          return (
            <li key={c.id} className="py-1.5">
              <Button variant="ghost" aria-expanded={shown} onClick={() => setOpen(shown ? null : c.id)} className="grid h-auto min-h-11 w-full grid-cols-[3.5rem_minmax(0,1fr)_auto] items-center gap-x-3 px-1 text-left font-normal whitespace-normal lg:min-h-8">
                <span className="text-muted-foreground">{format(new Date(c.at), "d MMM")}</span>
                <span className="min-w-0">
                  {HOW_LABEL[c.how]}
                  {c.title ? ` · ${c.title}` : ""}
                  <span className="block text-xs text-muted-foreground">{howRecorded(c)}</span>
                </span>
                <span className="text-xs text-muted-foreground">{gaveWords(c)}</span>
              </Button>
              {shown && <ConversationGave c={c} data={data} at={at} onRead={onRead} />}
            </li>
          );
        })}
      </ul>
    </>
  );
}

/** How a conversation reached afk: typed in, or filed, and by whom. */
function howRecorded(c: TeamConversation): string {
  const by = c.by ? ` by ${c.by.name}` : "";
  return c.recorded === "typed" ? `Typed in afk${by}` : `Transcript · filed${by}`;
}

/** How far afk has read a filed conversation, where it hasn't yet. */
const READ_WORDS: Partial<Record<NonNullable<TeamConversation["read"]>, string>> = { reading: "afk is reading it…", not_read: "Not read yet" };

/** A count with its noun, or nothing at none: "2 answers", "1 request raised". */
const counted = (n: number, one: string, many: string, after = ""): string => (n === 0 ? "" : `${n} ${n === 1 ? one : many}${after}`);

/** What a conversation gave, on its row: its answers and raises, or how far afk has read a filed one. */
function gaveWords(c: TeamConversation): string {
  const reading = c.read && READ_WORDS[c.read];
  if (reading) return reading;
  const answers = c.gave.filter((g) => g.kind === "answer").length;
  const raises = c.gave.length - answers;
  // A filed one says what afk recorded from it, as the design's filed board does.
  const filed = c.recorded === "filed";
  const words = [counted(answers, "answer", "answers", filed ? " recorded" : ""), filed ? counted(raises, "request", "requests", " raised") : counted(raises, "raised", "raised")].filter(Boolean).join(" · ");
  return words || (filed ? "Nothing on a request" : "");
}

/** A conversation opened: its transcript, Read it again where afk hasn't read it, and each answer and raise it gave, with its words. */
function ConversationGave({ c, data, at, onRead }: { c: TeamConversation; data: TeamPayload; at: RoleScope; onRead: () => Promise<unknown> }) {
  return (
    <div className="mt-1 ml-[4.25rem] flex flex-col gap-1.5 text-xs">
      {c.recorded === "filed" && (
        <p className="text-muted-foreground">
          Filed{c.by ? ` by ${c.by.name}` : ""}
          {c.transcriptDocId && data.readsDocs && (
            <>
              {" · "}
              <Link className="text-primary underline" href={`/docs/${encodeURIComponent(c.transcriptDocId)}`}>
                Open the transcript
              </Link>
            </>
          )}
        </p>
      )}
      {c.read === "not_read" && <ReadAgain c={c} data={data} at={at} onRead={onRead} />}
      <ul className="flex flex-col gap-1.5">
        {c.gave.map((g, i) => (
          <li key={i}>
            <span className="font-medium">{g.kind === "answer" ? "Answered" : "Raised"}</span> {g.requestTitle}
            {g.words && <span className="block text-muted-foreground">&ldquo;{g.words}&rdquo;{g.saidBy ? ` · ${g.saidBy}` : ""}</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Not read yet, and Read it again for whoever may file a conversation: afk starts reading it afresh. */
function ReadAgain({ c, data, at, onRead }: { c: TeamConversation; data: TeamPayload; at: RoleScope; onRead: () => Promise<unknown> }) {
  const send = useWrite("POST", `/api/teams/${encodeURIComponent(data.team.id)}/conversations/${encodeURIComponent(c.id)}/read`, at, { holds: data.holds });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function go() {
    if (!send) return;
    setBusy(true);
    setError(null);
    const res = await send({});
    if (!res.ok) {
      setBusy(false);
      return setError(res.line);
    }
    // The word holds until the record reads afk reading it, which takes this press away.
    await onRead();
  }
  return (
    <div className="flex flex-col gap-1">
      <p className="text-muted-foreground">afk stopped before it recorded what this conversation gave.</p>
      {send && (
        <Button variant="outline" size="sm" className="self-start" onClick={go} disabled={busy} focusableWhenDisabled>
          {busy ? "Starting…" : "Read it again"}
        </Button>
      )}
      <PressRefusal line={error} />
    </div>
  );
}

/**
 * A team's people, a name and a role to a row, and the words that say that
 * is all afk keeps. A row a Guest stands for says so (AFK-14304), and an
 * Admin of the client gives a row a Guest seat or takes one back.
 */
function PeopleList({ team, admin, onSeat, onTakeBack, taking }: { team: TeamRecordView; admin: boolean; onSeat: (row: string) => void; onTakeBack: (seat: TeamSeat) => void; taking: TeamSeat | null }) {
  const seats = (team.seats ?? []).filter((s) => !s.asHolder);
  const same = (a: string | null, b: string) => a?.trim().toLowerCase() === b.trim().toLowerCase();
  const seatOf = (name: string) => seats.find((s) => same(s.rowName, name));
  // A seat whose row has since been renamed or taken off still stands: listed after the rows, by the Guest's name.
  const loose = seats.filter((s) => !team.people.some((p) => same(s.rowName, p.name)));
  return (
    <>
      {team.people.length === 0 && loose.length === 0 ? (
        <p className="text-sm text-muted-foreground">None yet.</p>
      ) : (
        <ul className="flex flex-col divide-y divide-border">
          {team.people.map((p, i) => {
            const seat = seatOf(p.name);
            return (
              <li key={i} className="flex min-h-9 flex-wrap items-center gap-x-2 py-1.5 text-sm">
                <span>{p.name}</span>
                {p.role && <span className="text-muted-foreground">{p.role}</span>}
                {seat && <span className="text-xs text-muted-foreground">· {seatWords(seat)}</span>}
                {admin && <SeatPress seat={seat} row={p.name} onSeat={onSeat} onTakeBack={onTakeBack} busy={!!seat && seat === taking} />}
              </li>
            );
          })}
          {loose.map((seat) => (
            <li key={seat.personId ?? seat.pendingId} className="flex min-h-9 flex-wrap items-center gap-x-2 py-1.5 text-sm">
              <span>{seat.name}</span>
              <span className="text-xs text-muted-foreground">· {seatWords(seat)}</span>
              {admin && <SeatPress seat={seat} row={seat.name} onSeat={onSeat} onTakeBack={onTakeBack} busy={seat === taking} />}
            </li>
          ))}
        </ul>
      )}
      <p className="text-xs text-muted-foreground">{PEOPLE_NOTE}</p>
    </>
  );
}

/** "Guest in afk", or "Guest, hasn't signed in yet" while its entry waits. */
function seatWords(seat: TeamSeat): string {
  return seat.pendingId ? `Guest, ${NOT_SIGNED_IN}` : GUEST_IN_AFK;
}

/** An Admin's press on a person row: Give a Guest seat…, or Take the seat back where one stands. */
function SeatPress({ seat, row, onSeat, onTakeBack, busy }: { seat: TeamSeat | undefined; row: string; onSeat: (row: string) => void; onTakeBack: (seat: TeamSeat) => void; busy: boolean }) {
  return seat ? (
    <Button variant="ghost" size="sm" className="ml-auto text-primary" onClick={() => onTakeBack(seat)} disabled={busy} focusableWhenDisabled>
      {busy ? "Taking back…" : "Take the seat back"}
    </Button>
  ) : (
    <Button variant="ghost" size="sm" className="ml-auto text-primary" onClick={() => onSeat(row)}>
      Give a Guest seat…
    </Button>
  );
}

/** A section of the record, under the page's uppercase card head, with its press at the right. */
function Card({ head, action, children }: { head: string; action?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-2 rounded-xl border border-border bg-card p-4">
      <div className="flex min-h-8 items-center justify-between gap-2">
        <h2 className="text-2xs font-medium tracking-wide text-muted-foreground uppercase">{head}</h2>
        {action || null}
      </div>
      {children}
    </section>
  );
}

/**
 * The notes a record shows: the newest page as each read and write answers
 * it, and, once Show older is pressed, each page before the oldest shown,
 * read by its cursor (`?before=<note id>`) and kept above. Notes are only
 * ever added, so a newer page that meets those kept adds its new ones below;
 * one that doesn't, after more than a page was added elsewhere, starts again
 * from itself.
 */
function useOlderNotes(team: TeamRecordView) {
  const [kept, setKept] = useState<{ notes: TeamNote[]; older: number } | null>(null);
  const [before, setBefore] = useState<string | null>(null);
  const [drawn, setDrawn] = useState<string | null>(null);
  const page = useReadOnce<TeamPayload>(before && `/api/teams/${encodeURIComponent(team.id)}?before=${encodeURIComponent(before)}`);
  const ids = new Set(kept?.notes.map((n) => n.id));
  const meets = kept !== null && (team.notes.length === 0 || ids.has(team.notes[0].id));
  const shown = meets ? { notes: [...kept.notes, ...team.notes.filter((n) => !ids.has(n.id))], older: kept.older } : { notes: team.notes, older: team.notesOlder };
  const read = page.data;
  useEffect(() => {
    if (!read) return;
    setKept({ notes: [...read.team.notes, ...shown.notes], older: read.team.notesOlder });
    setDrawn(read.team.notes[0]?.id ?? null);
    setBefore(null);
    // Once a page answers, above the notes shown as it did.
  }, [read]);
  return { ...shown, drawn, waiting: before !== null, failure: page.failure, more: () => setBefore(shown.notes[0]?.id ?? null) };
}

/** How the team works, a note at a time, the newest page of them with Show older, and Add a note for whoever edits the record. */
function Notes({ team, at, holds, onSaved }: { team: TeamRecordView; at: RoleScope; holds: boolean; onSaved: (team: TeamRecordView) => void }) {
  const send = useWrite("POST", `/api/teams/${encodeURIComponent(team.id)}/notes`, at, { holds });
  const [text, setText] = useState("");
  const { saving, error, save } = useTeamWrite(send, (next) => {
    onSaved(next);
    setText("");
  });
  const notes = useOlderNotes(team);
  return (
    <Card head="How they work">
      <OlderPress notes={notes} />
      {notes.notes.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nothing noted yet.</p>
      ) : (
        <ul className="flex flex-col divide-y divide-border">
          {notes.notes.map((n) => (
            <NoteRow key={n.id} note={n} focus={n.id === notes.drawn} />
          ))}
        </ul>
      )}
      {send && (
        <div className="flex flex-col gap-2">
          <Textarea aria-label="A note on how they work" value={text} onChange={(e) => setText(e.target.value)} placeholder="How they like requests, who answers what…" />
          <PressRefusal line={error} />
          <Button size="sm" className="self-end" onClick={() => save({ text: text.trim() })} disabled={saving || !text.trim()} focusableWhenDisabled>
            {saving ? "Adding…" : "Add a note"}
          </Button>
        </div>
      )}
    </Card>
  );
}

/** Show older, with how many it would show, its word while the page is read, and why it couldn't be. */
function OlderPress({ notes }: { notes: ReturnType<typeof useOlderNotes> }) {
  if (notes.older === 0) return null;
  return (
    <>
      <Button variant="ghost" size="sm" className="self-start text-primary" onClick={notes.more} disabled={notes.waiting} focusableWhenDisabled>
        {notes.waiting ? "Reading older notes…" : `Show older (${notes.older})`}
      </Button>
      {notes.failure && <ReadFailed failure={notes.failure} name="Older notes" then="afk tries again." />}
    </>
  );
}

/** One note, who wrote it and when; the first of a page Show older drew takes focus, so a keyboard reader goes on from there. */
function NoteRow({ note, focus }: { note: TeamNote; focus: boolean }) {
  const row = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (focus) row.current?.focus();
  }, [focus]);
  return (
    <li ref={row} tabIndex={focus ? -1 : undefined} className="flex flex-col gap-0.5 py-2 outline-none focus-visible:ring-2 focus-visible:ring-ring">
      <p className="text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">{note.text}</p>
      <p className="text-xs text-muted-foreground">
        {note.from ? `From the ${format(new Date(note.from.at), "d MMM")} ${HOW_NOUN[note.from.how]}` : `${note.by ? `${note.by.name}, ` : ""}${format(new Date(note.at), "d MMM")}`}
      </p>
    </li>
  );
}
