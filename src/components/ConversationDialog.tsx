"use client";

import { useRef, useState } from "react";
import { MessageSquare, Paperclip, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Segmented } from "@/components/ui/segmented";
import { Textarea } from "@/components/ui/textarea";
import { useReadOnce } from "@/lib/client-data";
import type { RoleScope } from "@/lib/domain/jobs";
import { HOW_LABEL, RAISE_HOWS, type ConversationHow } from "@/lib/domain/requests";
import type { TeamsPayload } from "@/lib/domain/teams";
import { teamsWords } from "@/lib/conversation-words";
import Loading from "./Loading";
import PressRefusal from "./PressRefusal";
import { days, useSend, WhenPicker, whenOf } from "./RequestPresses";
import { useWrite } from "./useWrite";

/* ---------------------------------------------------------------------------
 * File a conversation… (AFK-14297, the board *File a conversation* of the
 * team record design, 9901a8d7 version 5): when, how, the teams there, a
 * title where there is one, and the transcript or notes, pasted or attached.
 * The team's record and its Inbox item both open it, for whoever holds the
 * team or steers at its client; filing keeps the text under the client's
 * `conversations/` and starts afk reading it. A text file is read into the
 * box as it is attached, so the person sees what they file; Word and PDF are
 * read by afk as they are filed.
 * ------------------------------------------------------------------------- */

/** A file afk reads into the box as it is attached; any other is sent whole, for afk to read. */
const TEXT_FILE = /\.(txt|md|vtt|srt|log|csv)$/i;

/** What a filed file is sent as: its name, type and bytes in base64. */
type Attached = { name: string; type: string; data: string };

/** The team a filing is made from, as its record or item has it. */
export interface FilingTeam {
  id: string;
  name: string;
  clientId: string;
  clientName: string;
}

async function base64Of(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** The client's other teams, for a reader who steers there and so may file with any of them; whether that read is still out, and why it failed. */
function useOtherTeams(team: FilingTeam, steers: boolean) {
  const read = useReadOnce<TeamsPayload>(steers ? `/api/clients/${encodeURIComponent(team.clientId)}/teams` : null);
  const teams = (read.data?.teams ?? []).filter((t) => t.id !== team.id).map((t) => ({ id: t.id, name: t.name }));
  return { teams, waiting: steers && !read.data, failure: read.failure };
}

export function FileConversationDialog({ team, at, holds, steers, onClose, onDone }: { team: FilingTeam; at: RoleScope; holds: boolean; steers: boolean; onClose: () => void; onDone: () => void }) {
  const send = useWrite("POST", `/api/teams/${encodeURIComponent(team.id)}/conversations`, at, { holds });
  const { busy, error, go } = useSend(send, onDone);
  const [day, setDay] = useState(days()[0][0]);
  const [how, setHow] = useState<ConversationHow>("meeting");
  const [title, setTitle] = useState("");
  const teams = useTeamsThere(team, steers);
  const transcript = useTranscript();
  const ready = !busy && transcript.ready;
  const body = () => ({ at: whenOf(day), how, teams: [team.id, ...teams.also], ...(title.trim() ? { title: title.trim() } : {}), ...transcript.sent() });
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent showCloseButton={false} className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>File a conversation</DialogTitle>
          <DialogDescription>A meeting, a call or a thread with one or more teams.</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          <div className="grid gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
            <div className="flex flex-col gap-1">
              <Label>When</Label>
              <WhenPicker value={day} onChange={setDay} />
            </div>
            <div className="flex flex-col gap-1">
              <Label>How</Label>
              <Segmented label="How" options={RAISE_HOWS.map((h) => [h, HOW_LABEL[h]] as const)} value={how} onChange={setHow} />
            </div>
          </div>
          <TeamsThere team={team} teams={teams} />
          <div className="flex flex-col gap-1">
            <Label htmlFor="conversation-title">
              Title <span className="font-normal text-muted-foreground">(optional)</span>
            </Label>
            <Input id="conversation-title" value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} placeholder="Weekly sync" />
          </div>
          <TranscriptField transcript={transcript} />
          <p className="flex gap-2 rounded-lg bg-secondary px-3 py-2 text-xs text-muted-foreground">
            <MessageSquare aria-hidden className="mt-0.5 size-4 shrink-0" />
            <span>
              afk reads it against {teamsWords(teams.there)}&rsquo;s open requests and records each answer with the words it came from. A request asked but not answered is marked raised, and whoever spoke joins their people. Anyone can correct what it recorded.
            </span>
          </p>
        </div>
        <PressRefusal line={error} />
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={() => go(body())} disabled={!ready} focusableWhenDisabled>
            {busy ? "Filing…" : "File it"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The teams there: the one filed from, always, and those of the client's others ticked; with their names for the line under the box. */
function useTeamsThere(team: FilingTeam, steers: boolean) {
  const { teams: others, waiting, failure } = useOtherTeams(team, steers);
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const flip = (id: string) => setTicked((s) => (s.has(id) ? new Set([...s].filter((x) => x !== id)) : new Set([...s, id])));
  const also = others.filter((t) => ticked.has(t.id));
  return { others, waiting, failure, ticked, flip, also: also.map((t) => t.id), there: [team.name, ...also.map((t) => t.name)] };
}

/** The read of the client's other teams, as its wait and failure name it. */
const OTHER_TEAMS = "The client's other teams";

/** Teams there, as checkboxes: the team filed from ticked and fixed, and the client's others for a steerer. */
function TeamsThere({ team, teams }: { team: FilingTeam; teams: ReturnType<typeof useTeamsThere> }) {
  return (
    <fieldset className="flex flex-col gap-1">
      <legend className="mb-1 text-sm font-medium">Teams there</legend>
      <div className="grid gap-x-4 gap-y-1 sm:grid-cols-2">
        <label className="flex min-h-11 items-center gap-2 text-sm lg:min-h-8">
          <Checkbox checked disabled />
          {team.name}
        </label>
        {teams.others.map((t) => (
          <label key={t.id} className="flex min-h-11 cursor-pointer items-center gap-2 text-sm lg:min-h-8">
            <Checkbox checked={teams.ticked.has(t.id)} onCheckedChange={() => teams.flip(t.id)} />
            {t.name}
          </label>
        ))}
      </div>
      {teams.waiting && <Loading inline name={OTHER_TEAMS} failure={teams.failure} className="text-xs" />}
    </fieldset>
  );
}

/** The transcript or notes: pasted, a text file read into the box as it is attached, or a Word file or PDF kept whole for afk to read. */
function useTranscript() {
  const [text, setText] = useState("");
  const [file, setFile] = useState<Attached | null>(null);
  const [reading, setReading] = useState<string | null>(null);
  async function attach(f: File | undefined) {
    if (!f) return;
    setReading(`Reading ${f.name}…`);
    if (TEXT_FILE.test(f.name)) {
      setText(await f.text());
      setFile(null);
    } else setFile({ name: f.name, type: f.type, data: await base64Of(f) });
    setReading(null);
  }
  const ready = !reading && (file !== null || text.trim() !== "");
  return { text, setText, file, setFile, reading, attach, ready, sent: () => (file ? { file } : { text }) };
}

function TranscriptField({ transcript: t }: { transcript: ReturnType<typeof useTranscript> }) {
  const picker = useRef<HTMLInputElement>(null);
  return (
    <div className="flex flex-col gap-1">
      <Label htmlFor="conversation-text">The transcript or notes</Label>
      {t.file ? (
        <div className="flex items-center gap-2 rounded-lg border border-border px-3 py-2 text-sm">
          <Paperclip aria-hidden className="size-4 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">{t.file.name}</span>
          <span className="text-xs text-muted-foreground">afk reads it as you file it</span>
          <Button variant="ghost" size="icon-sm" aria-label={`Take ${t.file.name} off`} onClick={() => t.setFile(null)}>
            <X aria-hidden />
          </Button>
        </div>
      ) : (
        <Textarea id="conversation-text" value={t.text} onChange={(e) => t.setText(e.target.value)} className="min-h-48 max-h-72 font-mono md:text-xs" placeholder="Paste the transcript or your notes" />
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="outline" size="sm" onClick={() => picker.current?.click()} disabled={t.reading !== null} focusableWhenDisabled>
          <Paperclip aria-hidden />
          Attach a file
        </Button>
        <span className="text-xs text-muted-foreground">{t.reading ?? "A transcript or notes as text, Word or PDF"}</span>
        <input ref={picker} type="file" hidden accept=".txt,.md,.vtt,.srt,.log,.csv,.docx,.pdf,text/plain,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document" onChange={(e) => void t.attach(e.target.files?.[0])} />
      </div>
    </div>
  );
}

/**
 * Read it again (AFK-14297) on a filed conversation afk stopped reading
 * before it recorded, for whoever may file one with the team: its holder, a
 * Guest among them (AFK-14460), or anyone who steers at its client. afk
 * starts reading it afresh, and the word holds until the reader's own
 * refresh takes the press away. Nothing where the reader may not press it.
 */
export function ReadAgain({ teamId, conversationId, at, holds, onRead }: { teamId: string; conversationId: string; at: RoleScope; holds: boolean; onRead: () => Promise<unknown> }) {
  const send = useWrite("POST", `/api/teams/${encodeURIComponent(teamId)}/conversations/${encodeURIComponent(conversationId)}/read`, at, { holds });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!send) return null;
  async function go() {
    setBusy(true);
    setError(null);
    const res = await send!({});
    if (!res.ok) {
      setBusy(false);
      return setError(res.line);
    }
    await onRead();
  }
  return (
    <>
      <Button variant="outline" size="sm" className="self-start" onClick={go} disabled={busy} focusableWhenDisabled>
        {busy ? "Starting…" : "Read it again"}
      </Button>
      <PressRefusal line={error} />
    </>
  );
}
