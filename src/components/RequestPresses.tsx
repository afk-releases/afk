"use client";

import { useState } from "react";
import { format } from "date-fns/format";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioList } from "@/components/ui/radio-list";
import { Segmented } from "@/components/ui/segmented";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { ANSWER_LIMITS, CONVERSATION_HOWS, HOW_LABEL, RAISE_HOWS, type AnswerFullness, type ConversationHow, type RequestAnswer } from "@/lib/domain/requests";
import type { RoleScope } from "@/lib/domain/jobs";
import type { TeamPerson } from "@/lib/domain/teams";
import { roleWords } from "@/lib/requests/words";
import PressRefusal from "./PressRefusal";
import { useWrite } from "./useWrite";

/* ---------------------------------------------------------------------------
 * The holder's presses on a team's requests (AFK-14296, boards *Mark raised*
 * and *Record an answer* of the team's Inbox item design): Mark raised…, one
 * or a batch, with when and how; Record an answer…, in the team's words,
 * who said them, when, where from, and whether it answers in full, in part,
 * or is a no; and Correct it…, the same dialog on an earlier answer. The
 * team's item and a request's page both open them. Each sends through
 * `useWrite` at the team's client, for the holder too (`addressed`); afk
 * sends nothing to the team and writes no message.
 * ------------------------------------------------------------------------- */

/** A request a dialog offers: its id and title, and a line on where it stands. */
export interface PressRequest {
  id: string;
  title: string;
  line: string;
  /** Raised in a tracker: it closes with its issue, so an answer here is in part alone. */
  tracker: boolean;
}

/** Where the presses go: the team, its client as the gate's scope, and whether the reader holds it. */
export interface PressTeam {
  id: string;
  name: string;
  people: TeamPerson[];
  at: RoleScope;
  holds: boolean;
  /** One of the team's people who holds Guest (AFK-14304): their answer is typed in afk, and they press nothing else. */
  typedOnly?: boolean;
}

/** The two presses' senders: null where the reader may not press. */
export function useRequestPresses(team: Pick<PressTeam, "id" | "at" | "holds" | "typedOnly">) {
  const base = `/api/teams/${encodeURIComponent(team.id)}`;
  return {
    raise: useWrite("POST", `${base}/raises`, team.at, { holds: team.holds }),
    // One of the team's people who holds Guest records answers on their own team's item (AFK-14304).
    answer: useWrite("POST", `${base}/answers`, team.at, { holds: team.holds, own: team.typedOnly === true }),
  };
}

/** The last two weeks, today first, as a When picker lists them: "Today, 16 Dec", "Yesterday, 15 Dec", "Mon 14 Dec". */
export function days(now = new Date()): [string, string][] {
  return Array.from({ length: 14 }, (_, n) => {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - n, 12);
    const label = n === 0 ? `Today, ${format(d, "d MMM")}` : n === 1 ? `Yesterday, ${format(d, "d MMM")}` : format(d, "EEE d MMM");
    return [format(d, "yyyy-MM-dd"), label];
  });
}

/** The time a picked day is sent as: now for today, noon on any other, so it is never later than now. */
export function whenOf(day: string): string {
  const today = format(new Date(), "yyyy-MM-dd");
  return day === today ? new Date().toISOString() : new Date(`${day}T12:00:00`).toISOString();
}

export function WhenPicker({ value, onChange }: { value: string; onChange: (day: string) => void }) {
  // A corrected answer's day further back than the list keeps its own row.
  const list = days();
  if (!list.some(([v]) => v === value)) list.push([value, format(new Date(`${value}T12:00:00`), "EEE d MMM")]);
  return (
    <Select items={Object.fromEntries(list)} value={value} onValueChange={(v) => onChange(v as string)}>
      <SelectTrigger className="w-full" aria-label="When">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {list.map(([v, label]) => (
          <SelectItem key={v} value={v}>
            {label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** A press dialog's frame: its title and words, what it asks, why afk refused it, and Cancel beside its press. */
function Frame(props: { title: string; description: string; note: string; error: string | null; onClose: () => void; press: React.ReactNode; children: React.ReactNode }) {
  return (
    <Dialog open onOpenChange={(open) => !open && props.onClose()}>
      <DialogContent showCloseButton={false} className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{props.title}</DialogTitle>
          <DialogDescription>{props.description}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">{props.children}</div>
        <PressRefusal line={props.error} />
        <DialogFooter className="items-center sm:justify-between">
          <p className="text-xs text-muted-foreground">{props.note}</p>
          <div className="flex gap-2">
            <Button variant="ghost" onClick={props.onClose}>
              Cancel
            </Button>
            {props.press}
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** One send: its word while afk answers, why it refused, and what follows a yes. */
export function useSend(send: ReturnType<typeof useWrite>, onDone: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function go(body: unknown) {
    if (!send) return;
    setBusy(true);
    setError(null);
    const res = await send({ body });
    if (!res.ok) {
      setBusy(false);
      return setError(res.line);
    }
    // The word holds until the dialog closes on the result.
    onDone();
  }
  return { busy, error, go };
}

/** Mark raised…: every open request to the team, those picked ticked, one when and one how for the batch. */
export function MarkRaisedDialog({ team, requests, picked, onClose, onDone }: { team: PressTeam; requests: PressRequest[]; picked: string[]; onClose: () => void; onDone: () => void }) {
  const { raise } = useRequestPresses(team);
  const [ticked, setTicked] = useState<Set<string>>(new Set(picked));
  const [day, setDay] = useState(days()[0][0]);
  const [how, setHow] = useState<ConversationHow>("teams");
  const { busy, error, go } = useSend(raise, onDone);
  const n = ticked.size;
  const flip = (id: string) => setTicked((t) => (t.has(id) ? new Set([...t].filter((x) => x !== id)) : new Set([...t, id])));
  return (
    <Frame
      title="Mark raised"
      description={`${team.name} · what you asked them, and when and how.`}
      note="Recorded as raised by you."
      error={error}
      onClose={onClose}
      press={
        <Button onClick={() => go({ requests: [...ticked], at: whenOf(day), how })} disabled={busy || n === 0} focusableWhenDisabled>
          {busy ? "Marking…" : `Mark ${n} raised`}
        </Button>
      }
    >
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-xs text-muted-foreground">Requests</legend>
        {requests.map((r) => (
          <label key={r.id} className="flex min-h-11 cursor-pointer items-start gap-3 rounded-lg border border-border px-3 py-2 has-data-checked:border-primary has-data-checked:bg-primary-soft lg:min-h-0">
            <Checkbox checked={ticked.has(r.id)} onCheckedChange={() => flip(r.id)} className="mt-0.5" />
            <span className="min-w-0">
              <span className="block text-sm">{r.title}</span>
              <span className="block text-xs text-muted-foreground">{r.line}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1">
          <Label>When</Label>
          <WhenPicker value={day} onChange={setDay} />
        </div>
        <div className="flex flex-col gap-1">
          <Label>How</Label>
          <Segmented label="How" options={RAISE_HOWS.map((h) => [h, HOW_LABEL[h]] as const)} value={how} onChange={setHow} />
        </div>
      </div>
    </Frame>
  );
}

const FULLNESS: [AnswerFullness, string][] = [
  ["full", "In full: the request closes as answered"],
  ["part", "In part: it stays open, with what they said so far"],
  ["no", "No, they said no: it closes as Closed: they said no"],
];

/**
 * Record an answer…: the request, their words, who said them, when, where
 * from, and whether it answers. With `correcting`, Correct it… on that
 * answer: the same, filled from it, and History keeps the first.
 */
export function RecordAnswerDialog({ team, requests, picked, correcting, onClose, onDone }: { team: PressTeam; requests: PressRequest[]; picked: string | null; correcting?: RequestAnswer; onClose: () => void; onDone: () => void }) {
  const { answer } = useRequestPresses(team);
  const [start] = useState(() => answerStart(requests, picked, correcting));
  const [request, setRequest] = useState(start.request);
  const [words, setWords] = useState(start.words);
  const [saidBy, setSaidBy] = useState(start.saidBy);
  const [day, setDay] = useState(start.day);
  const [how, setHow] = useState<ConversationHow>(team.typedOnly ? "typed" : start.how);
  const tracker = trackerOf(requests, request);
  const [fullness, setFullness] = useState<AnswerFullness>(start.fullness);
  const { busy, error, go } = useSend(answer, onDone);
  const ready = Boolean(request && words.trim() && saidBy.trim());
  const send = () => go({ request, words, saidBy, how, fullness, ...answerAt(day, start.day, correcting) });
  const text = correcting ? CORRECT_WORDS : RECORD_WORDS;
  return (
    <Frame
      title={text.title}
      description={`${team.name} · in their words, with where it came from.`}
      note={text.note}
      error={error}
      onClose={onClose}
      press={
        <Button onClick={send} disabled={busy || !ready} focusableWhenDisabled>
          {busy ? text.word : text.press}
        </Button>
      }
    >
      {!correcting && <RequestPicker requests={requests} value={request} onChange={setRequest} />}
      <div className="flex flex-col gap-1">
        <Label htmlFor="answer-words">Their answer, in their words</Label>
        <Textarea id="answer-words" rows={3} maxLength={ANSWER_LIMITS.words} value={words} onChange={(e) => setWords(e.target.value)} />
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <SaidBy people={team.people} value={saidBy} onChange={setSaidBy} />
        <div className="flex flex-col gap-1">
          <Label>When</Label>
          <WhenPicker value={day} onChange={setDay} />
        </div>
      </div>
      <div className="flex flex-col gap-1">
        <Label>Where it came from</Label>
        {team.typedOnly ? (
          // One of the team's own people types it in afk (AFK-14304, Laurence's answer 3).
          <p className="text-sm">{HOW_LABEL.typed}</p>
        ) : (
          <Segmented label="Where it came from" options={CONVERSATION_HOWS.map((h) => [h, HOW_LABEL[h]] as const)} value={how} onChange={setHow} />
        )}
      </div>
      <FullnessPicker tracker={tracker} value={fullness} onChange={setFullness} />
    </Frame>
  );
}

/** What Record an answer… and Correct it… say. */
const RECORD_WORDS = { title: "Record an answer", note: "Recorded by you. It can be corrected later.", press: "Record it", word: "Recording…" };
const CORRECT_WORDS = { title: "Correct the answer", note: "History keeps the answer you correct.", press: "Correct it", word: "Correcting…" };

/** When the answer was given, and the answer it corrects: a correction keeps that answer's own time while its day stands. */
function answerAt(day: string, startDay: string, correcting: RequestAnswer | undefined): { at: string; corrects?: string } {
  if (!correcting) return { at: whenOf(day) };
  return { at: day === startDay ? correcting.at : whenOf(day), corrects: correcting.id };
}

/** Whether the picked request was raised in a tracker. */
const trackerOf = (requests: PressRequest[], id: string): boolean => requests.find((r) => r.id === id)?.tracker ?? false;

/** What Record an answer… starts from: the picked request, and the answer it corrects where it corrects one. */
function answerStart(requests: PressRequest[], picked: string | null, correcting: RequestAnswer | undefined) {
  const request = picked ?? requests[0]?.id ?? "";
  // An answer a tidy found elsewhere (AFK-14298) names no one who said it: the person correcting it says who, and how.
  if (correcting?.how === "elsewhere") return { request, words: correcting.words, saidBy: "", how: "teams" as ConversationHow, fullness: correcting.fullness, day: days()[0][0] };
  if (correcting) return { request, words: correcting.words, saidBy: correcting.saidBy, how: correcting.how, fullness: correcting.fullness, day: format(new Date(correcting.at), "yyyy-MM-dd") };
  return { request, words: "", saidBy: "", how: "teams" as ConversationHow, fullness: (trackerOf(requests, request) ? "part" : "full") as AnswerFullness, day: days()[0][0] };
}

/** Which open request an answer answers. */
function RequestPicker({ requests, value, onChange }: { requests: PressRequest[]; value: string; onChange: (id: string) => void }) {
  return (
    <div className="flex flex-col gap-1">
      <Label>Request</Label>
      <Select items={Object.fromEntries(requests.map((r) => [r.id, r.title]))} value={value} onValueChange={(v) => onChange(v as string)}>
        <SelectTrigger className="w-full" aria-label="Request">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {requests.map((r) => (
            <SelectItem key={r.id} value={r.id}>
              {r.title}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

/** Who said it: in words, with the team's people offered. */
function SaidBy({ people, value, onChange }: { people: TeamPerson[]; value: string; onChange: (v: string) => void }) {
  return (
    <div className="flex flex-col gap-1">
      <Label htmlFor="answer-said-by">Who said it</Label>
      <Input id="answer-said-by" list="answer-people" maxLength={ANSWER_LIMITS.saidBy} value={value} onChange={(e) => onChange(e.target.value)} />
      <datalist id="answer-people">
        {people.map((p) => (
          <option key={p.name} value={p.role ? `${p.name}, ${roleWords(p.role)}` : p.name} />
        ))}
      </datalist>
    </div>
  );
}

/** Whether it answers the request: in full, in part or a no; in part alone on a request raised in a tracker. */
function FullnessPicker({ tracker, value, onChange }: { tracker: boolean; value: AnswerFullness; onChange: (f: AnswerFullness) => void }) {
  const offered = tracker ? FULLNESS.filter(([f]) => f === "part") : FULLNESS;
  return (
    <div className="flex flex-col gap-1">
      <Label>Does it answer the request?</Label>
      <RadioList label="Does it answer the request?" options={offered.map(([, label]) => label)} value={offered.find(([f]) => f === value)?.[1] ?? ""} onChange={(label) => onChange(FULLNESS.find(([, l]) => l === label)![0])} />
      {tracker && <p className="text-xs text-muted-foreground">It was raised in their tracker, so it closes when the issue there does.</p>}
    </div>
  );
}
