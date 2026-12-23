"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { RadioList } from "@/components/ui/radio-list";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useReadOnce } from "@/lib/client-data";
import type { AssignMenu, AssignPerson } from "@/lib/assign";
import type { PersonState } from "@/lib/domain/person-state";
import type { TeamBrief, TeamsPayload } from "@/lib/domain/teams";
import type { Todo } from "@/lib/domain/todos";
import Loading from "./Loading";
import { PersonAvatar } from "./PersonAvatar";
import PressRefusal from "./PressRefusal";
import { useStatePress } from "./useStatePress";
import { useAppStatus } from "./StatusProvider";
import { useYou } from "./you-context";
import type { Sender } from "./useWrite";

/* ---------------------------------------------------------------------------
 * The two dialogs of a person's state (AFK-14300, boards *Blocked on one of
 * our people* and *Blocked on another team*): who and why; or the team, an
 * open request of theirs to link, or what the person needs in words.
 * ------------------------------------------------------------------------- */

/** What a dialog is handed: the todo, the sender its Save goes through, and what to do on Cancel and once afk wrote it. */
interface DialogProps {
  todo: Pick<Todo, "id" | "ref" | "title" | "productId">;
  send: Sender;
  onClose: () => void;
  onSaved: (person: PersonState | null) => void;
}

/** The client a product is under, as the nav names it. */
export function useClientOf(productId: string): { id: string; slug: string; name: string } | null {
  const client = useAppStatus()?.nav.clients.find((c) => c.products.some((p) => p.id === productId));
  return client ? { id: client.id, slug: client.slug, name: client.name } : null;
}

/** A dialog's frame: its title, the Ask it is on, what it asks, why afk refused it, and Cancel first, then Mark it blocked, locked until what it asks is given. */
function StateDialog({ title, todo, onClose, error, saving, canSave, onSave, note, children }: { title: string; todo: Pick<Todo, "ref" | "title">; onClose: () => void; error: string | null; saving: boolean; canSave: boolean; onSave: () => void; note: string; children: React.ReactNode }) {
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent showCloseButton={false} className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {todo.ref} · {todo.title}
          </DialogDescription>
        </DialogHeader>
        {children}
        <p className="text-xs text-muted-foreground">{note}</p>
        <PressRefusal line={error} />
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={saving || !canSave} focusableWhenDisabled onClick={onSave}>
            {saving ? "Marking it blocked…" : "Mark it blocked"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** What names the list of people it may be blocked on, seen and read alike. */
const WHO = "Who · people who can act on this product";

/** A person as the picker draws them, as the board *Blocked on one of our people* does: their avatar, their name, and their nearest role under it. */
function PersonRow({ person }: { person: AssignPerson }) {
  return (
    <span className="flex min-w-0 items-center gap-2.5 py-1.5">
      <PersonAvatar id={person.id} name={person.name} size="sm" />
      <span className="flex min-w-0 flex-col">
        <span>{person.name}</span>{" "}
        <span className="text-xs text-muted-foreground">{person.role}</span>
      </span>
    </span>
  );
}

/**
 * Blocked on one of our people (board *Blocked on one of our people*): who,
 * from the people who can act on its product, the presser left out, and why,
 * which goes to them word for word.
 */
export function BlockPersonDialog({ todo, send, onClose, onSaved }: DialogProps) {
  const { saving, error, press } = useStatePress(send, onSaved);
  const { data, failure } = useReadOnce<AssignMenu>(`/api/todos/${encodeURIComponent(todo.id)}/owner`);
  const me = useYou()?.id ?? null;
  const people = (data?.people ?? []).filter((p) => p.id !== me);
  const [picked, setPicked] = useState("");
  const [why, setWhy] = useState("");
  const person = people.find((p) => p.id === picked);
  return (
    <StateDialog
      title="Blocked on one of our people"
      todo={todo}
      onClose={onClose}
      error={error}
      saving={saving}
      canSave={!!person && why.trim() !== ""}
      onSave={() => void press({ set: "blocked", on: "person", person: person!.id, why })}
      note={`It stays yours. ${person ? `${person.name} sees` : "They see"} it in their Yours as blocked on them, with your reason, until they press Done my part or you set it back to On it.`}
    >
      <div className="flex flex-col gap-1.5">
        <Label>{WHO}</Label>
        {data && people.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nobody else can act on this product yet.</p>
        ) : data ? (
          <RadioList label={WHO} options={people.map((p) => p.id)} value={picked} onChange={setPicked} render={(id) => <PersonRow person={people.find((p) => p.id === id)!} />} />
        ) : (
          <Loading failure={failure} name="Who can act on it" />
        )}
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="blocked-why">Why</Label>
        <Textarea id="blocked-why" value={why} onChange={(e) => setWhy(e.target.value)} rows={3} />
      </div>
    </StateDialog>
  );
}

/** What "None of these" reads as in the list of a team's open requests. */
const NONE = "None of these: say what you need from them";

/** A request as the list to link names it: its title, then its ref. */
const requestLabel = (r: { ref: string; title: string }) => `${r.title} (${r.ref})`;

/**
 * Blocked on another team (board *Blocked on another team*): the team, its
 * open requests to link, or what the person needs in words, which afk writes
 * a request from. `start` opens it again from the box: at the words, or at
 * the requests to link.
 */
export function BlockTeamDialog({ todo, send, start, onClose, onSaved }: DialogProps & { start?: { team: string; words: string; linking: boolean } }) {
  const { saving, error, press } = useStatePress(send, onSaved);
  const first = startOf(start);
  const [team, setTeam] = useState(first.team);
  const [picked, setPicked] = useState(first.picked);
  const [words, setWords] = useState(first.words);
  const { teams, teamsFailure, open, openFailure } = useTeamChoices(todo.productId, team);
  const linked = open?.find((r) => requestLabel(r) === picked);
  const said = picked === NONE ? words.trim() : "";
  return (
    <StateDialog
      title="Blocked on another team"
      todo={todo}
      onClose={onClose}
      error={error}
      saving={saving}
      canSave={!!(linked ?? said)}
      onSave={() => void press(linked ? { set: "blocked", on: "team", team, request: linked.id } : { set: "blocked", on: "team", team, words })}
      note="afk writes the request from what you say and adds it to the team's Inbox item, or says on the Ask why it couldn't. Nothing goes to the team until someone raises it."
    >
      <TeamPicker teams={teams} failure={teamsFailure} value={team} onChange={(t) => (setTeam(t), setPicked(""))} />
      <OpenRequests team={team} open={open} failure={openFailure} picked={picked} onPick={setPicked} />
      {picked === NONE && <NeedWords team={teamName(teams, team)} words={words} onChange={setWords} />}
    </StateDialog>
  );
}

/** Where the dialog opens: fresh, or again from the box at the words, or at the requests to link. */
function startOf(start: { team: string; words: string; linking: boolean } | undefined): { team: string; picked: string; words: string } {
  if (!start) return { team: "", picked: "", words: "" };
  return { team: start.team, picked: start.linking ? "" : NONE, words: start.words };
}

/** The picked team's name, or "them" while none is picked or read. */
function teamName(teams: TeamsPayload | null, id: string): string {
  return teams?.teams.find((t) => t.id === id)?.name ?? "them";
}

/** What names the list of the team's open requests, seen and read alike. */
const THEIR_OPEN = "Their open requests to link";

/** The team's open requests to link, and None of these, once a team is picked and they are read. */
function OpenRequests({ team, open, failure, picked, onPick }: { team: string; open: { ref: string; title: string }[] | null; failure: string | null; picked: string; onPick: (v: string) => void }) {
  if (!team) return null;
  return (
    <div className="flex flex-col gap-1.5">
      <Label>{THEIR_OPEN}</Label>
      {open ? <RadioList label={THEIR_OPEN} options={[...open.map(requestLabel), NONE]} value={picked} onChange={onPick} /> : <Loading inline failure={failure} name="Their open requests" />}
    </div>
  );
}

/** What the person needs from the team, in their own words, which afk writes the request from. */
function NeedWords({ team, words, onChange }: { team: string; words: string; onChange: (v: string) => void }) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor="blocked-need">What you need from {team}</Label>
      <Textarea id="blocked-need" value={words} onChange={(e) => onChange(e.target.value)} rows={3} />
    </div>
  );
}

/** The client's teams, and the open requests of the team picked, each read as the dialog needs it, with why each read failed. */
function useTeamChoices(productId: string, team: string) {
  const client = useClientOf(productId);
  const { data: teams, failure: teamsFailure } = useReadOnce<TeamsPayload>(client ? `/api/clients/${encodeURIComponent(client.id)}/teams` : null);
  const { data: brief, failure: openFailure } = useReadOnce<TeamBrief>(team ? `/api/teams/${encodeURIComponent(team)}/brief` : null);
  return { teams, teamsFailure, open: brief ? brief.requests : null, openFailure };
}

/** The team a block is on, from the client's teams: waiting on their read, or why it failed, under the picker. */
function TeamPicker({ teams, failure, value, onChange }: { teams: TeamsPayload | null; failure: string | null; value: string; onChange: (team: string) => void }) {
  const items = Object.fromEntries((teams?.teams ?? []).map((t) => [t.id, t.name]));
  return (
    <div className="flex flex-col gap-1.5">
      <Label>Team</Label>
      <Select items={items} value={value} onValueChange={(v) => onChange(v as string)}>
        <SelectTrigger className="w-full" aria-label="Team">
          <SelectValue placeholder="Pick a team" />
        </SelectTrigger>
        <SelectContent>
          {Object.entries(items).map(([id, name]) => (
            <SelectItem key={id} value={id}>
              {name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {!teams && <Loading inline failure={failure} name="The client's teams" className="text-xs" />}
    </div>
  );
}
