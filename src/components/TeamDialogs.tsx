"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { format } from "date-fns/format";
import { goingUp } from "@/lib/back";
import { useReadOnce } from "@/lib/client-data";
import Loading from "./Loading";
import PressRefusal from "./PressRefusal";
import { HolderPicker, NOBODY, NOT_IN_AFK, NotInAfkFields, PeopleRows } from "./TeamParts";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { RoleScope } from "@/lib/domain/jobs";
import type { TeamChoices, TeamPayload, TeamPerson, TeamRecordView } from "@/lib/domain/teams";
import { useWrite, type Sender } from "./useWrite";

/* ---------------------------------------------------------------------------
 * The dialogs a team's record opens (AFK-14294): rename it, its people, its
 * next conversation, who holds it, tie a product to it, and remove it. Each
 * draws its press through `useWrite` at the team's client, the holder's
 * presses for its holder too (`addressed`), and hands afk's answer, the team
 * as it now stands, back to the record.
 * ------------------------------------------------------------------------- */

/** The dialogs, by what each changes. */
export type TeamDialogKind = "rename" | "holder" | "people" | "next" | "tie" | "remove";

/** What a dialog is handed: the record's read, where its team is, and what to do with afk's answer. */
type DialogProps = { data: TeamPayload; at: RoleScope; onClose: () => void; onSaved: (team: TeamRecordView) => void };

/** The dialog the record opened. */
export function TeamDialog({ kind, ...props }: DialogProps & { kind: TeamDialogKind }) {
  const Kind = DIALOGS[kind];
  return <Kind {...props} />;
}

/**
 * A press's one write to a team: its word while afk answers, why afk
 * refused it, and afk's answer, the team as it now stands, handed on.
 */
export function useTeamWrite(send: Sender | null, onSaved: (team: TeamRecordView) => void) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function save(body?: unknown) {
    if (!send) return;
    setSaving(true);
    setError(null);
    const res = await send<{ team: TeamRecordView }>({ body });
    if (!res.ok) {
      setSaving(false);
      return setError(res.line);
    }
    onSaved(res.data.team);
  }
  return { saving, error, save };
}

/**
 * A dialog's frame: its title and words, what it asks, why afk refused it,
 * and its footer, the dismiss press first and the act last, as the UX
 * standard's *A dialog's footer opens with its dismiss press and ends with
 * its act* has it. The dismiss reads Cancel, or `dismiss` where the act
 * removes (Keep it), and stays live while a write is out, as ✕ and Escape do.
 */
function DialogFrame({ title, description, onClose, error, children, press, dismiss = "Cancel" }: { title: string; description?: string; onClose: () => void; error: string | null; children?: React.ReactNode; press: React.ReactNode; dismiss?: string }) {
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent showCloseButton={false} className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description && <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>
        {children}
        <PressRefusal line={error} />
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            {dismiss}
          </Button>
          {press}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** A dialog's press: its word while afk answers, and its label otherwise. */
function Press({ busy, word, label, disabled, onPress, destructive }: { busy: boolean; word: string; label: string; disabled?: boolean; onPress: () => void; destructive?: boolean }) {
  return (
    <Button variant={destructive ? "destructive" : "default"} onClick={onPress} disabled={busy || disabled} focusableWhenDisabled>
      {busy ? word : label}
    </Button>
  );
}

/** A change to the team's record, its holder's press too (`addressed`): `PATCH /api/teams/<id>`. */
function usePatch({ data, at, onSaved }: DialogProps) {
  const send = useWrite("PATCH", `/api/teams/${encodeURIComponent(data.team.id)}`, at, { holds: data.holds });
  return useTeamWrite(send, onSaved);
}

function RenameTeam(props: DialogProps) {
  const team = props.data.team;
  const [name, setName] = useState(team.name);
  const { saving, error, save } = usePatch(props);
  return (
    <DialogFrame title="Rename the team" onClose={props.onClose} error={error} press={<Press busy={saving} word="Renaming…" label="Rename" disabled={!name.trim() || name.trim() === team.name} onPress={() => save({ name: name.trim() })} />}>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="team-rename">Name</Label>
        <Input id="team-rename" autoFocus value={name} onChange={(e) => setName(e.target.value)} />
      </div>
    </DialogFrame>
  );
}

function EditPeople(props: DialogProps) {
  const [people, setPeople] = useState<TeamPerson[]>(props.data.team.people);
  const { saving, error, save } = usePatch(props);
  return (
    <DialogFrame title="Their people" onClose={props.onClose} error={error} press={<Press busy={saving} word="Saving…" label="Save" onPress={() => save({ people })} />}>
      <PeopleRows people={people} onChange={setPeople} />
    </DialogFrame>
  );
}

/**
 * The next conversation's date, as a date input reads it in the reader's
 * zone, or blank for none. Set the date sets it; where a date was set and
 * the box is left blank, the press takes it off; and it is locked while the
 * box reads as it opened.
 */
function ChangeNext(props: DialogProps) {
  const at = props.data.team.nextConversationAt;
  const was = at ? format(new Date(at), "yyyy-MM-dd'T'HH:mm") : "";
  const [day, setDay] = useState(was);
  const { saving, error, save } = usePatch(props);
  const [label, word] = nextPress(was, day);
  return (
    <DialogFrame
      title="Next conversation"
      description="When you next meet or talk with them. Leave it blank for none."
      onClose={props.onClose}
      error={error}
      press={<Press busy={saving} word={word} label={label} disabled={day === was} onPress={() => save({ nextConversationAt: day ? new Date(day).toISOString() : null })} />}
    >
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="team-next">When</Label>
        <Input id="team-next" type="datetime-local" value={day} onChange={(e) => setDay(e.target.value)} />
      </div>
    </DialogFrame>
  );
}

/** Next conversation's press, and its word while afk answers: it takes the date off where one was set and the box is blank. */
function nextPress(was: string, day: string): [label: string, word: string] {
  return was && !day ? ["Take the date off", "Taking the date off…"] : ["Set the date", "Setting the date…"];
}

function ChangeHolder({ data, at, onClose, onSaved }: DialogProps) {
  const send = useWrite("PUT", `/api/teams/${encodeURIComponent(data.team.id)}/holder`, at);
  const read = useChoices(data.client.id);
  const choices = read.data;
  const was = data.team.holder?.id ?? NOBODY;
  const [holder, setHolder] = useState(was);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const { saving, error, save } = useTeamWrite(send, onSaved);
  // To an Admin, the client's Guests too, and someone not in afk yet (AFK-14304).
  const candidates = choices ? [...choices.candidates, ...(choices.guests ?? [])] : [];
  const naming = holder === NOT_IN_AFK;
  const ready = naming ? !!name.trim() && !!email.trim() : holder !== was;
  return (
    <DialogFrame
      title="Who holds it"
      description={`From those who hold a role at ${data.client.name}, or at a product of ${data.client.name}.${choices?.guests ? " An Admin may also name a Guest, or someone not in afk yet." : ""}`}
      onClose={onClose}
      error={error}
      press={<Press busy={saving} word="Saving…" label="Save" disabled={!ready} onPress={() => save(naming ? { pending: { name: name.trim(), email: email.trim() } } : { holderId: holder === NOBODY ? null : holder })} />}
    >
      {choices ? (
        <>
          <HolderPicker candidates={candidates} value={holder} onChange={setHolder} pending={!!choices.namesPending} />
          {naming && <NotInAfkFields name={name} email={email} onName={setName} onEmail={setEmail} />}
        </>
      ) : (
        <Loading failure={read.failure} name="Who may hold it" />
      )}
    </DialogFrame>
  );
}

/** A Guest seat on one of the team's person rows (AFK-14304), an Admin's: a Guest at the client, or someone not in afk yet. */
export function GiveSeat({ data, at, row, onClose, onSaved }: DialogProps & { row: string }) {
  const send = useWrite("POST", `/api/teams/${encodeURIComponent(data.team.id)}/guests`, at);
  const read = useChoices(data.client.id);
  const guests = read.data?.guests ?? [];
  const [pick, setPick] = useState(NOT_IN_AFK);
  const [name, setName] = useState(row);
  const [email, setEmail] = useState("");
  const { saving, error, save } = useTeamWrite(send, onSaved);
  const items: Record<string, string> = Object.fromEntries(guests.map((g) => [g.id, `${g.name} · ${g.role}`]));
  if (read.data?.namesPending) items[NOT_IN_AFK] = "Someone not in afk yet…";
  const chosen = items[pick] ? pick : (Object.keys(items)[0] ?? "");
  return (
    <DialogFrame
      title={`A Guest seat for ${row}`}
      description={`They see ${data.team.name}'s Inbox item and record answers typed in afk, and nothing else.`}
      onClose={onClose}
      error={error}
      press={
        <Press
          busy={saving}
          word="Giving…"
          label="Give the seat"
          disabled={!chosen || (chosen === NOT_IN_AFK && (!name.trim() || !email.trim()))}
          onPress={() => save(chosen === NOT_IN_AFK ? { rowName: row, pending: { name: name.trim(), email: email.trim() } } : { rowName: row, personId: chosen })}
        />
      }
    >
      {!read.data ? (
        <Loading failure={read.failure} name="The client's Guests" />
      ) : Object.keys(items).length === 0 ? (
        <p className="text-sm text-muted-foreground">Nobody holds Guest at {data.client.name}, and Roles from your sign-in provider only is on, so add them there.</p>
      ) : (
        <>
          <div className="flex flex-col gap-1.5">
            <Label>Who</Label>
            <Select items={items} value={chosen} onValueChange={(v) => setPick(v as string)}>
              <SelectTrigger className="w-full" aria-label="Who">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {Object.entries(items).map(([id, label]) => (
                  <SelectItem key={id} value={id}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {chosen === NOT_IN_AFK && <NotInAfkFields name={name} email={email} onName={setName} onEmail={setEmail} />}
        </>
      )}
    </DialogFrame>
  );
}

/** What a team's dialogs choose from, read as one opens (`GET /api/clients/<id>/teams/choices`): its data once it answers, and why it couldn't be read. */
export function useChoices(clientId: string): { data: TeamChoices | null; failure: string | null } {
  return useReadOnce<TeamChoices>(`/api/clients/${encodeURIComponent(clientId)}/teams/choices`);
}

function TieProduct({ data, at, onClose, onSaved }: DialogProps) {
  const send = useWrite("POST", `/api/teams/${encodeURIComponent(data.team.id)}/products`, at);
  const read = useChoices(data.client.id);
  // The client's unmanaged products this team doesn't run yet.
  const choices = read.data && (read.data.unmanaged ?? []).filter((p) => p.teamId !== data.team.id);
  const [chosen, setPick] = useState("");
  const pick = chosen || (choices?.[0]?.id ?? "");
  const { saving, error, save } = useTeamWrite(send, onSaved);
  return (
    <DialogFrame
      title="Tie a product"
      description={`An unmanaged product that ${data.team.name} runs. It moves off the team it ran under.`}
      onClose={onClose}
      error={error}
      press={<Press busy={saving} word="Tying…" label="Tie it" disabled={!pick} onPress={() => save({ productIds: [pick] })} />}
    >
      {!choices ? (
        <Loading failure={read.failure} name="The unmanaged products" />
      ) : choices.length === 0 ? (
        <p className="text-sm text-muted-foreground">{data.client.name} has no other unmanaged product to tie.</p>
      ) : (
        <ProductPicker choices={choices} pick={pick} onPick={setPick} />
      )}
    </DialogFrame>
  );
}

/** The unmanaged products a team may be tied to, one picked. */
function ProductPicker({ choices, pick, onPick }: { choices: { id: string; name: string }[]; pick: string; onPick: (id: string) => void }) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label>Product</Label>
      <Select items={Object.fromEntries(choices.map((p) => [p.id, p.name]))} value={pick} onValueChange={(v) => onPick(v as string)}>
        <SelectTrigger className="w-full" aria-label="Product">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {choices.map((p) => (
            <SelectItem key={p.id} value={p.id}>
              {p.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

function RemoveTeam({ data, at, onClose }: DialogProps) {
  const router = useRouter();
  const send = useWrite("DELETE", `/api/teams/${encodeURIComponent(data.team.id)}`, at);
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function remove() {
    if (!send) return;
    setRemoving(true);
    setError(null);
    const res = await send();
    if (!res.ok) {
      setRemoving(false);
      return setError(res.line);
    }
    // Up to Teams, as the back's up-link goes (AFK-14416): a push recording
    // where it came from would name the team just removed.
    goingUp();
    router.push(`/c/${encodeURIComponent(data.client.slug)}/teams`);
  }
  return (
    <DialogFrame
      title={`Remove ${data.team.name}`}
      description="The team's people and notes go with it. A team that runs a product stays until another team runs that product, and one with an open request until the request is closed or the waiting work moves to another team."
      onClose={onClose}
      error={error}
      dismiss="Keep it"
      press={<Press busy={removing} word="Removing…" label="Remove" destructive onPress={remove} />}
    />
  );
}

const DIALOGS: Record<TeamDialogKind, (props: DialogProps) => React.ReactNode> = {
  rename: RenameTeam,
  people: EditPeople,
  next: ChangeNext,
  holder: ChangeHolder,
  tie: TieProduct,
  remove: RemoveTeam,
};
