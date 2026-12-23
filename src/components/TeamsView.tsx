"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ChevronRight, Plus, UserRoundPlus } from "lucide-react";
import PageHeader from "./PageHeader";
import Loading from "./Loading";
import PressRefusal from "./PressRefusal";
import { useChoices } from "./TeamDialogs";
import { HolderPicker, NOBODY, PeopleRows, RunsList, holderWords, nextWords, peopleLine } from "./TeamParts";
import { PersonAvatar } from "./PersonAvatar";
import RefText from "./RefText";
import { momentNearWords } from "@/lib/moment-words";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useDetail } from "@/lib/client-data";
import { useWrite } from "./useWrite";
import type { Team, TeamChoices, TeamPerson, TeamProposal, TeamsPayload } from "@/lib/domain/teams";
import type { Scope } from "@/lib/scope";

/* ---------------------------------------------------------------------------
 * A client's Teams (AFK-14294, the board *Teams at Acme Ltd* of the team
 * record design, 9901a8d7 version 5): the teams outside afk that the
 * client's work waits on, one row each, read by anyone with a role at the
 * client or at any of its products. Whoever steers at the client adds a team
 * (*Add a team*); a row opens the team's record. The open requests, waiting
 * todos and last conversation the design draws beside each row are later
 * parts' (B and C), so this draws who holds it, their people, what they run
 * and the next conversation.
 * ------------------------------------------------------------------------- */

export default function TeamsView({ client }: { client: Extract<Scope, { kind: "client" }> }) {
  const { data, failure } = useDetail<TeamsPayload>(`/api/clients/${encodeURIComponent(client.id)}/teams`);
  const [adding, setAdding] = useState(false);
  const router = useRouter();
  const n = data?.teams.length ?? 0;
  return (
    <div className="flex h-full flex-col overflow-hidden">
      <PageHeader
        title="Teams"
        meta={data && <span className="truncate text-xs text-muted-foreground">{`${n} ${n === 1 ? "team" : "teams"}`}</span>}
        controls={
          data?.steers && (
            <Button variant="outline" size="sm" onClick={() => setAdding(true)}>
              <Plus />
              Add a team…
            </Button>
          )
        }
      />
      <div className="@container min-h-0 flex-1 overflow-y-auto px-4 py-4 lg:px-6">{data ? <TeamsList data={data} client={client} /> : <Loading failure={failure} name="Teams" />}</div>
      {adding && data && <AddTeam client={data.client} onAdded={(team) => router.push(teamHref(data.client, team))} onClose={() => setAdding(false)} />}
    </div>
  );
}

/** The teams, read: what they are, a row each, and the foot a reader who doesn't steer there reads. */
function TeamsList({ data, client }: { data: TeamsPayload; client: { slug: string; name: string } }) {
  return (
    <div className="flex flex-col gap-4">
      <p className="max-w-3xl text-sm text-muted-foreground">
        The teams outside afk that {client.name}&apos;s work waits on. afk keeps their people by name and role, and never contacts them: whoever holds a team does.
      </p>
      {data.teams.length === 0 ? (
        <p className="text-sm text-muted-foreground">{client.name} has no teams yet.</p>
      ) : (
        <>
          <TeamTable teams={data.teams} client={client} />
          <TeamBlocks teams={data.teams} client={client} />
        </>
      )}
      {!data.steers && <p className="text-xs text-muted-foreground">You can read this, not change it.</p>}
    </div>
  );
}

/** Where a team's record is. */
export function teamHref(client: { slug: string }, team: { id: string }): string {
  return `/c/${encodeURIComponent(client.slug)}/teams/${encodeURIComponent(team.id)}`;
}

/** The table's tracks: team, who holds it, their people, runs, next conversation. */
const TRACKS = { gridTemplateColumns: "minmax(10rem,1.2fr) minmax(9rem,1fr) minmax(10rem,1.4fr) minmax(8rem,1fr) minmax(8rem,10rem)" };

function TeamTable({ teams, client }: { teams: Team[]; client: { slug: string } }) {
  return (
    <div role="table" aria-label="Teams" className="hidden overflow-hidden rounded-lg border border-border bg-card @min-[860px]:block">
      <div role="row" style={TRACKS} className="grid gap-x-3 border-b border-border px-3 py-2 text-2xs font-medium tracking-wide text-muted-foreground uppercase">
        <span role="columnheader">Team</span>
        <span role="columnheader">Who holds it</span>
        <span role="columnheader">Their people</span>
        <span role="columnheader">Runs</span>
        <span role="columnheader">Next conversation</span>
      </div>
      {teams.map((t) => (
        <div role="row" key={t.id} style={TRACKS} className="grid items-baseline gap-x-3 border-t border-border px-3 py-2.5 text-sm first-of-type:border-t-0">
          <span role="cell" className="min-w-0">
            <Link href={teamHref(client, t)} className="font-medium [overflow-wrap:anywhere] hover:underline">
              {t.name}
            </Link>
          </span>
          <span role="cell" className="min-w-0">
            <Holder team={t} />
          </span>
          <span role="cell" className="min-w-0 text-muted-foreground [overflow-wrap:anywhere]">
            {t.people.length > 0 ? peopleLine(t.people) : "None yet"}
          </span>
          <span role="cell" className="min-w-0 [overflow-wrap:anywhere]">
            <RunsList products={t.products} hidden={t.hiddenProducts} />
          </span>
          <span role="cell" className="text-muted-foreground">
            {nextWords(t.nextConversationAt)}
          </span>
        </div>
      ))}
    </div>
  );
}

/**
 * Who holds a team, with their avatar, or nobody yet with none. The avatar
 * sits centred on the line and the name gives the baseline, so the cell
 * lines up with the rest of the row.
 */
function Holder({ team, lead }: { team: Team; lead?: string }) {
  if (!team.holder) return <span className="text-muted-foreground">{lead ? `${lead} nobody yet` : holderWords(team)}</span>;
  return (
    <span className="inline-flex max-w-full items-baseline gap-1.5">
      {lead && <span className="text-muted-foreground">{lead}</span>}{" "}
      <span className="self-center">
        <PersonAvatar id={team.holder.id} name={team.holder.name} size="xs" />
      </span>
      <span className="min-w-0 [overflow-wrap:anywhere]">{holderWords(team)}</span>
    </span>
  );
}

/** Below the table's floors, a block per team, with the same facts in the same words. */
function TeamBlocks({ teams, client }: { teams: Team[]; client: { slug: string } }) {
  return (
    <ul className="mx-auto w-full max-w-3xl overflow-hidden rounded-xl border border-border bg-card @min-[860px]:hidden">
      {teams.map((t) => (
        <li key={t.id} className="border-t border-border first:border-t-0">
          <Link href={teamHref(client, t)} className="flex min-h-11 items-center gap-2 px-4 py-3">
            <span className="flex min-w-0 flex-1 flex-col gap-1">
              <span className="font-medium [overflow-wrap:anywhere]">{t.name}</span>
              <span className="text-xs">
                <Holder team={t} lead="Held by" />
              </span>
              <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{t.people.length > 0 ? peopleLine(t.people) : "No people named yet"}</span>
              {t.products.length > 0 && <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">Runs {t.products.map((p) => p.name).join(", ")}</span>}
              <span className="text-xs text-muted-foreground">{t.nextConversationAt ? `Next conversation ${momentNearWords(t.nextConversationAt)}` : "No next conversation yet"}</span>
            </span>
            <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
          </Link>
        </li>
      ))}
    </ul>
  );
}

/** A team a session proposed, which Add a team opens prefilled (AFK-14771): its id, the line naming it, and what it proposed. */
export interface AddFromProposal {
  id: string;
  /** "As ACME-170 proposed it, from Teams we work with, row 3. What you change here is told to ACME-170." */
  line: string;
  name: string;
  holderId: string | null;
  people: TeamPerson[];
}

/**
 * Add a team (the board *Add a team*): its name, who holds it, their
 * people, and, for an Admin, the client's unmanaged products it runs. A
 * holder named before their first sign-in is part I's, so this offers
 * only those who already hold a role at the client or its products.
 * Opened from a proposed team (AFK-14771), as its Change it…, it starts as
 * proposed, says so at the top, and adds it with the proposal's id, which
 * settles the proposal; `onAdded` then stays where it was opened.
 */
export function AddTeam({ client, proposal, onAdded, onClose }: { client: { id: string; name: string }; proposal?: AddFromProposal; onAdded: (team: Team, proposal?: TeamProposal) => void; onClose: () => void }) {
  const send = useWrite("POST", `/api/clients/${encodeURIComponent(client.id)}/teams`, { kind: "client", id: client.id });
  // Who may hold it, and to an Admin the unmanaged products, read as the dialog opens.
  const read = useChoices(client.id);
  const choices = read.data;
  const start = startOf(proposal);
  const [name, setName] = useState(start.name);
  const [holder, setHolder] = useState(start.holder);
  const [people, setPeople] = useState<TeamPerson[]>(start.people);
  const [products, setProducts] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    if (!send) return;
    setSaving(true);
    setError(null);
    const body = { name: name.trim(), holderId: holder === NOBODY ? null : holder, people, productIds: products, proposal: start.proposal };
    const sent = await send<{ team: Team; proposal?: TeamProposal }>({ body });
    if (!sent.ok) {
      setError(sent.line);
      setSaving(false);
      return;
    }
    onAdded(sent.data.team, sent.data.proposal);
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent showCloseButton={false} className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Add a team</DialogTitle>
          <DialogDescription>A team outside afk that {client.name}&apos;s work waits on.</DialogDescription>
        </DialogHeader>
        {proposal && <ProposedLine line={proposal.line} />}
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="team-name">Name</Label>
          <Input id="team-name" autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Payments platform" />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label>Who holds it</Label>
          {choices ? <HolderPicker candidates={choices.candidates} value={holder} onChange={setHolder} /> : <Loading failure={read.failure} name="Who may hold it" />}
          <p className="text-xs text-muted-foreground">Whoever holds a team raises what we need with them, and records what comes back.</p>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label>Their people</Label>
          <PeopleRows people={people} onChange={setPeople} />
        </div>
        {choices?.unmanaged && <ProductsTheyRun unmanaged={choices.unmanaged} products={products} onChange={setProducts} />}
        <PressRefusal line={error} />
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={save} disabled={saving || !name.trim()} focusableWhenDisabled>
            {saving ? "Adding…" : "Add"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** What Add a team starts from: blank, or a proposed team as the session proposed it (AFK-14771), with the proposal its Add settles. */
function startOf(proposal: AddFromProposal | undefined): { name: string; holder: string; people: TeamPerson[]; proposal?: string } {
  if (!proposal) return { name: "", holder: NOBODY, people: [] };
  return { name: proposal.name, holder: proposal.holderId ?? NOBODY, people: proposal.people, proposal: proposal.id };
}

/** The line Add a team opens with where a session proposed the team (AFK-14771): whose proposal it is, and that what changes is told. */
function ProposedLine({ line }: { line: string }) {
  return (
    <p className="flex items-start gap-2 rounded-md bg-secondary px-3 py-2 text-sm text-muted-foreground">
      <UserRoundPlus aria-hidden className="mt-0.5 size-3.5 shrink-0 text-person-sky" />
      <span>
        <RefText text={line} />
      </span>
    </p>
  );
}

/** To an Admin, the client's unmanaged products, any of which the new team may run. */
function ProductsTheyRun({ unmanaged, products, onChange }: { unmanaged: NonNullable<TeamChoices["unmanaged"]>; products: string[]; onChange: (next: (had: string[]) => string[]) => void }) {
  if (unmanaged.length === 0) return null;
  return (
    <fieldset className="flex flex-col gap-1.5">
      <legend className="mb-1.5 text-sm font-medium">The products they run</legend>
      {unmanaged.map((p) => (
        <label key={p.id} className="flex min-h-11 items-center gap-2 text-sm lg:min-h-8">
          <Checkbox checked={products.includes(p.id)} onCheckedChange={(on) => onChange((had) => (on ? [...had, p.id] : had.filter((x) => x !== p.id)))} />
          {p.name}
          <span className="text-xs text-muted-foreground">Unmanaged</span>
        </label>
      ))}
    </fieldset>
  );
}
