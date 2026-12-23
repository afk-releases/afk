"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { formatDistanceToNowStrict } from "date-fns/formatDistanceToNowStrict";
import { ArrowRight, FileText, UserRoundPlus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { newTeamSettled, type InboxSettled, type LeanInboxItem, type NewTeamOf } from "@/lib/domain/activity";
import { TEAM_REASON_MAX, type TeamProposal } from "@/lib/domain/teams";
import { settledLine } from "@/lib/inbox-format";
import InboxAssign from "./InboxAssign";
import InboxWhyChip from "./InboxWhyChip";
import { AssignWork, useKeptOwner } from "./OwnerLine";
import { PersonAvatar } from "./PersonAvatar";
import PressRefusal from "./PressRefusal";
import RefText from "./RefText";
import { AddTeam, teamHref, type AddFromProposal } from "./TeamsView";
import { useYou } from "./you-context";
import { useWrite, type Sender } from "./useWrite";

/* ---------------------------------------------------------------------------
 * A team a session proposed, its Inbox item's pane (AFK-14771, the design
 * *A session proposes a team, and a person adds it*, 76828010 version 3):
 * the New team chip and who it waits on, the team's name, their people,
 * who holds it and what it runs (a proposal runs nothing), where the session
 * read it, then Add the team, Change it… (Add a team, prefilled, over the
 * Inbox) and Don't add it… (a reason, optional). A name the client already
 * has locks Add the team from the start. Anyone who steers at the client
 * presses it, from Others' too; anyone else reads it, its foot saying so.
 * Settled, it says how, what was changed or why not, and opens the team.
 * ------------------------------------------------------------------------- */

const READ_ONLY = "You can read this, not change it.";

export default function NewTeamPane({
  item,
  readOnly,
  left = null,
  others = false,
  onActed,
  back,
}: {
  item: LeanInboxItem;
  readOnly: boolean;
  /** In the reader's Others', where its why chip is grey (AFK-14974). */
  others?: boolean;
  /** Where it stopped waiting on the reader while open on their screen, as a press settles it: the line every such pane says, in place of its presses. */
  left?: string | null;
  onActed: () => Promise<unknown>;
  back?: ReactNode;
}) {
  const proposal = item.newTeam!;
  const client = item.client!;
  // What a press here settled it as (AFK-14771): the pane says so at once, while the row waits for the reader to move on.
  const [here, setHere] = useState<TeamProposal | null>(null);
  const open = proposal.state === "open" && !item.settled && !here;
  const presses = open && !readOnly && proposal.steers !== false;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {back && <BackRow item={item} back={back} />}
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3">
        <p className="px-1 text-xs text-muted-foreground">{client.name}</p>
        <article className="flex flex-col gap-3 rounded-lg border border-border bg-card px-4 pt-3 pb-4" aria-label={`New team: ${proposal.draft.name}`}>
          <Head item={item} open={open} others={others} />
          <Facts proposal={proposal} client={client.name} />
          <Source proposal={proposal} />
          {presses && <Presses proposal={proposal} client={client} onActed={onActed} onSettled={setHere} />}
          <Ending item={item} here={here} left={left} open={open} presses={presses} />
        </article>
      </div>
    </div>
  );
}

/** The phone's way back, and who proposed it beside it. */
function BackRow({ item, back }: { item: LeanInboxItem; back: ReactNode }) {
  return (
    <div className="flex shrink-0 items-center gap-2 border-b border-border px-4">
      {back}
      <span className="min-w-0 shrink-[5] truncate text-[13px] font-semibold">
        {item.from.lead}
        {item.from.trail && <span className="ml-1.5 font-mono text-xs font-normal text-muted-foreground">{item.from.trail}</span>}
      </span>
    </div>
  );
}

/**
 * The pane's foot: how a press here settled it, the line a pane left open
 * says once it no longer waits on the reader, how it settled in History, or,
 * while it waits, the read-only line for a reader who can't press and who it
 * waits on with Assign….
 */
function Ending({ item, here, left, open, presses }: { item: LeanInboxItem; here: TeamProposal | null; left: string | null; open: boolean; presses: boolean }) {
  const proposal = item.newTeam!;
  if (here) return <Settled settled={newTeamSettled(here)} changes={here.changes} teamId={here.teamId} clientSlug={proposal.clientSlug} />;
  if (left) return <p className="border-t border-border pt-3 text-sm text-muted-foreground">{left}</p>;
  if (!open) return item.settled ? <Settled settled={item.settled} changes={proposal.changes} teamId={proposal.teamId} clientSlug={proposal.clientSlug} /> : null;
  return (
    <>
      {!presses && <p className="border-t border-border pt-3 text-sm text-muted-foreground">{READ_ONLY}</p>}
      <Foot item={item} proposal={proposal} />
    </>
  );
}

/** The chip, who it waits on while it waits, and the team's name. */
function Head({ item, open, others }: { item: LeanInboxItem; open: boolean; others: boolean }) {
  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-2">
        <UserRoundPlus aria-hidden className="size-3.5 text-person-sky" />
        <span className="rounded-full bg-muted px-2 py-0.5 text-2xs font-medium text-muted-foreground">New team</span>
        {open && item.why && <InboxWhyChip why={item.why} others={others} />}
      </div>
      <h2 className="text-[15px] font-medium leading-snug [overflow-wrap:anywhere]">{item.newTeam!.draft.name}</h2>
    </div>
  );
}

/** Their people, who holds it and what it runs, as a definition list. */
function Facts({ proposal, client }: { proposal: NewTeamOf; client: string }) {
  const { people, holder } = proposal.draft;
  return (
    <dl className="grid grid-cols-[104px_1fr] gap-x-3 gap-y-2.5 text-sm">
      <dt className="pt-px text-xs text-muted-foreground">Their people</dt>
      <dd className="flex min-w-0 flex-col gap-0.5">
        {people.length > 0 ? (
          <ul>
            {people.map((p, i) => (
              <li key={i} className="[overflow-wrap:anywhere]">{p.role ? `${p.name}, ${p.role}` : p.name}</li>
            ))}
          </ul>
        ) : (
          <span className="text-muted-foreground">Nobody named</span>
        )}
        <span className="text-xs text-muted-foreground">Name and role only. afk never contacts them.</span>
      </dd>
      <dt className="pt-px text-xs text-muted-foreground">Who holds it</dt>
      <dd className="min-w-0">
        {holder ? (
          <span className="flex flex-wrap items-center gap-2">
            <PersonAvatar id={holder.id} name={holder.name} size="xs" />
            <span>{holder.name}</span>
            {proposal.holderRole && <span className="text-xs text-muted-foreground">{proposal.holderRole}</span>}
          </span>
        ) : (
          <span className="text-muted-foreground">No holder yet: an Admin of {client} names one when adding it</span>
        )}
      </dd>
      <dt className="pt-px text-xs text-muted-foreground">Runs</dt>
      <dd className="text-muted-foreground">None</dd>
    </dl>
  );
}

/** Where the session read it, the document a link only for a reader who opens it, and who proposed it. */
function Source({ proposal }: { proposal: NewTeamOf }) {
  const { where } = proposal.draft.source;
  const doc = proposal.doc;
  return (
    <p className="flex items-start gap-2 text-sm text-muted-foreground">
      <FileText aria-hidden className="mt-0.5 size-3.5 shrink-0" />
      <span className="min-w-0 [overflow-wrap:anywhere]">
        Read in{" "}
        {doc ? (
          <>
            {doc.id ? (
              <Link href={`/docs/${encodeURIComponent(doc.id)}`} className="underline underline-offset-2 hover:text-foreground">
                {doc.title}
              </Link>
            ) : (
              doc.title
            )}
            , {where}
          </>
        ) : (
          where
        )}{" "}
        · <RefText text={`proposed by ${proposal.by}`} />
      </span>
    </p>
  );
}

/** The line saying what each press does: with a holder, or without one. */
function pressLine(proposal: NewTeamOf, client: string): string {
  const add = proposal.draft.holder ? `Add the team adds it to ${client}'s Teams as it reads here.` : "Add the team adds it as it reads here, with nobody holding it.";
  const change = proposal.draft.holder ? "Change it… opens it in Add a team first." : "Change it… opens it in Add a team, to name a holder first.";
  return `${add} ${change} Don't add it… leaves it out, with your reason if you give one. ${proposal.by} is told which.`;
}

/** Add the team, Change it… and Don't add it…, or the reason box Don't add it… opens. */
function Presses({ proposal, client, onActed, onSettled }: { proposal: NewTeamOf; client: { id: string; name: string }; onActed: () => Promise<unknown>; onSettled: (p: TeamProposal) => void }) {
  const add = useWrite("POST", `/api/clients/${encodeURIComponent(client.id)}/teams`, { kind: "client", id: client.id });
  const decline = useWrite("POST", `/api/clients/${encodeURIComponent(client.id)}/team-proposals/${encodeURIComponent(proposal.id)}/decline`, { kind: "client", id: client.id });
  const [mode, setMode] = useState<"presses" | "declining" | "changing">("presses");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const taken = proposal.taken;

  async function press(send: Sender | null, body: unknown) {
    if (!send) return;
    setBusy(true);
    setError(null);
    const sent = await send<{ proposal?: TeamProposal }>({ body });
    if (!sent.ok) {
      setBusy(false);
      return setError(sent.line);
    }
    if (sent.data.proposal) onSettled(sent.data.proposal);
    await onActed();
    setBusy(false);
  }
  const asProposed = () => press(add, { name: proposal.draft.name, holderId: proposal.draft.holder?.id ?? null, people: proposal.draft.people, productIds: [], proposal: proposal.id });

  if (mode === "declining") {
    return <DeclineBox proposal={proposal} busy={busy} error={error} onDecline={(reason) => void press(decline, { reason })} onCancel={() => setMode("presses")} />;
  }
  return (
    <>
      <p className="text-sm text-muted-foreground">
        <RefText text={pressLine(proposal, client.name)} />
      </p>
      <div className="flex flex-wrap items-center gap-2 max-lg:grid max-lg:grid-cols-2">
        <Button className="max-lg:col-span-2" onClick={() => void asProposed()} disabled={busy || taken} focusableWhenDisabled>
          {busy ? "Adding…" : "Add the team"}
        </Button>
        <Button variant="outline" onClick={() => setMode("changing")} disabled={busy} focusableWhenDisabled>
          Change it…
        </Button>
        <Button variant="outline" onClick={() => setMode("declining")} disabled={busy} focusableWhenDisabled>
          Don&apos;t add it…
        </Button>
      </div>
      {taken && (
        <p className="text-xs text-destructive" role="status">
          {client.name} already has a team named {proposal.draft.name}, so it can&apos;t be added as it reads. Change it… to give it another name, or don&apos;t add it.
        </p>
      )}
      <PressRefusal line={error} />
      {mode === "changing" && (
        <AddTeam
          client={client}
          proposal={prefillOf(proposal)}
          onAdded={(_team, settled) => {
            if (settled) onSettled(settled);
            void onActed();
          }}
          onClose={() => setMode("presses")}
        />
      )}
    </>
  );
}

/** Add a team, opened by Change it…: as the session proposed it, with the line naming the proposal. */
function prefillOf(proposal: NewTeamOf): AddFromProposal {
  const from = proposal.doc ? `${proposal.doc.title}, ${proposal.draft.source.where}` : proposal.draft.source.where;
  return {
    id: proposal.id,
    line: `As ${proposal.by} proposed it, from ${from}. What you change here is told to ${proposal.by}.`,
    name: proposal.draft.name,
    holderId: proposal.draft.holder?.id ?? null,
    people: proposal.draft.people,
  };
}

/** Don't add it…'s reason box: the reason, optional, then Cancel, live while the write is out, and Don't add it last. */
function DeclineBox({ proposal, busy, error, onDecline, onCancel }: { proposal: NewTeamOf; busy: boolean; error: string | null; onDecline: (reason: string | null) => void; onCancel: () => void }) {
  const [reason, setReason] = useState("");
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={`why-not-${proposal.id}`} className="text-xs font-normal text-muted-foreground">Why not? (optional)</Label>
      <Textarea id={`why-not-${proposal.id}`} autoFocus rows={2} maxLength={TEAM_REASON_MAX} value={reason} onChange={(e) => setReason(e.target.value)} />
      <p className="text-xs text-muted-foreground">
        <RefText text={`${proposal.by} reads it, and the item keeps it.`} />
      </p>
      <PressRefusal line={error} />
      <div className="mt-0.5 flex flex-wrap gap-2">
        <Button variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button onClick={() => onDecline(reason.trim() || null)} disabled={busy} focusableWhenDisabled>
          {busy ? "Leaving it out…" : "Don't add it"}
        </Button>
      </div>
    </div>
  );
}

/** How it settled, by whom and when, "you" to the reader; what was changed, or why not; and Open the team once added. */
function Settled({ settled, changes, teamId, clientSlug }: { settled: InboxSettled; changes: string[]; teamId: string | null; clientSlug: string }) {
  const you = useYou();
  const line = settledLine(settled, you?.id ?? null);
  return (
    <div className="flex flex-col gap-2 border-t border-border pt-3" role="status">
      <p className="text-sm text-muted-foreground">{line}{/[.!?]$/.test(line) ? "" : "."}</p>
      {changes.length > 0 && (
        <div className="flex flex-col gap-0.5 border-l-2 border-border pl-2.5 text-sm text-muted-foreground">
          {changes.map((c, i) => (
            <p key={i} className="[overflow-wrap:anywhere]">{c}</p>
          ))}
        </div>
      )}
      {teamId && (
        <div>
          <Button variant="outline" size="sm" nativeButton={false} render={<Link href={teamHref({ slug: clientSlug }, { id: teamId })} />}>
            Open the team
            <ArrowRight />
          </Button>
        </div>
      )}
    </div>
  );
}

/**
 * Who it waits on and how long, and Assign…: one waiting on the asking
 * session's owner changes that work's owner, as a question's does; one
 * waiting on the client's Admins marks whom of them it is assigned to.
 */
function Foot({ item, proposal }: { item: LeanInboxItem; proposal: NewTeamOf }) {
  const { shown, keep } = useKeptOwner(item.to?.owner ?? null);
  if (item.to?.kind !== "owner") return <InboxAssign item={item} />;
  const scope = proposal.productId ? { kind: "product" as const, id: proposal.productId } : { kind: "client" as const, id: item.client!.id };
  const waited = formatDistanceToNowStrict(new Date(item.at));
  const anyone = proposal.steers !== false ? ` Anyone who steers at ${item.client!.name} can answer it.` : "";
  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3 text-xs text-muted-foreground">
      {shown && <PersonAvatar id={shown.id} name={shown.name} size="xs" />}
      <span className="min-w-0 flex-1">{`${item.why ?? ""}; waiting ${waited}.${anyone}`}</span>
      <AssignWork owner={shown} scope={scope} endpoint={`/api/sessions/${encodeURIComponent(proposal.sessionId)}/owner`} onChanged={keep} />
    </div>
  );
}
