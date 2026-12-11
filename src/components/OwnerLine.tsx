"use client";

import { useState } from "react";
import type { Actor, RoleScope } from "@/lib/domain/jobs";
import type { PeoplePayload } from "@/lib/people-view";
import { useDetail } from "@/lib/client-data";
import Loading from "./Loading";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { PersonAvatar } from "./PersonAvatar";
import { useYou } from "./you-context";
import { useWrite, type Sender } from "./useWrite";
import { usePressFailure } from "./usePressFailure";
import PressRefusal from "./PressRefusal";

/**
 * Who owns a piece of work (AFK-1040): a todo's, on its page, or a session's,
 * in its Details. The owner gets its questions and settles a disagreement;
 * unowned work waits for everyone who can steer at its scope, and the first
 * to answer owns it. An Admin of the scope reassigns it with *Change…*, to
 * anyone who steers there, or to nobody. The server checks the same, and a
 * running session is told on its next turn. The line draws the owner afk
 * answers a change with at once, until the page's own read moves (AFK-13835).
 */
export function OwnerName({ owner }: { owner: Actor | null }) {
  const you = useYou();
  if (!owner) return <span className="text-muted-foreground">Unowned · the first to answer owns it</span>;
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      <PersonAvatar name={owner.name} id={owner.id} size="xs" />
      <span className="min-w-0 truncate">{owner.id === you?.id ? `${owner.name} (you)` : owner.name}</span>
    </span>
  );
}

export default function OwnerLine({
  owner,
  scope,
  endpoint,
}: {
  owner: Actor | null;
  /** Where its Admin is, and whose people may own it. */
  scope: RoleScope;
  /** The route that reassigns it: `/api/todos/<id>/owner` or `/api/sessions/<id>/owner`. */
  endpoint: string;
}) {
  const send = useWrite("PATCH", endpoint, scope);
  // afk's answer to a change, over the read it was made on: drawn until that read is replaced.
  const [moved, setMoved] = useState<{ on: Actor | null; owner: Actor | null } | null>(null);
  const shown = moved && moved.on === owner ? moved.owner : owner;
  return (
    <span className="inline-flex max-w-full min-w-0 items-center gap-2">
      <OwnerName owner={shown} />
      {send && <ChangeOwner owner={shown} scope={scope} send={send} onChanged={(next) => setMoved({ on: owner, owner: next })} />}
    </span>
  );
}

/**
 * A card's *Reassign…* (AFK-1132), as *A session two people are steering*
 * draws it: the same menu as Details' *Change…*, on the same route, for an
 * Admin of the scope reading a card someone else owns. Nothing for anyone else.
 */
export function Reassign({
  owner,
  scope,
  endpoint,
  onChanged,
}: {
  owner: Actor | null;
  scope: RoleScope;
  endpoint: string;
  onChanged: (owner: Actor | null) => void;
}) {
  const send = useWrite("PATCH", endpoint, scope);
  if (!send) return null;
  return <ChangeOwner owner={owner} scope={scope} send={send} onChanged={onChanged} label="Reassign…" />;
}

function ChangeOwner({
  owner,
  scope,
  send,
  onChanged,
  label = "Change…",
}: {
  owner: Actor | null;
  scope: RoleScope;
  send: Sender;
  /** Draws afk's answer, the new owner, in the region at once: the press's word holds until it does. */
  onChanged: (owner: Actor | null) => void;
  label?: "Change…" | "Reassign…";
}) {
  const [open, setOpen] = useState(false);
  // The menu closes at the pick, so its trigger reads Changing… and locks until afk answers (AFK-4644).
  const [changing, setChanging] = useState(false);
  // A refusal reads beside the trigger, on the line it would change (AFK-11246).
  const { failure, saying } = usePressFailure();
  const set = async (personId: string | null) => {
    setOpen(false);
    setChanging(true);
    try {
      const res = await saying("Couldn't change the owner", send<{ owner?: Actor | null }>({ body: { personId } }));
      if (res.ok) onChanged(res.data.owner ?? null);
    } finally {
      setChanging(false);
    }
  };
  const trigger =
    label === "Reassign…" ? (
      <Button variant="secondary" size="sm" disabled={changing} focusableWhenDisabled />
    ) : (
      <Button variant="link" size="xs" className="px-0 text-primary" disabled={changing} focusableWhenDisabled />
    );
  return (
    <>
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <DropdownMenuTrigger render={trigger}>{changing ? "Changing…" : label}</DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="min-w-56">
          {open && <Steering owner={owner} scope={scope} onPick={(id) => void set(id)} />}
        </DropdownMenuContent>
      </DropdownMenu>
      <PressRefusal as="span" line={failure} className="min-w-0" />
    </>
  );
}

/** The people who steer at the scope, read only while the menu is open: only they can answer its questions. */
function Steering({ owner, scope, onPick }: { owner: Actor | null; scope: RoleScope; onPick: (personId: string | null) => void }) {
  const key = scope.kind === "all" ? "all" : `${scope.kind}:${scope.id}`;
  const { data, failure } = useDetail<PeoplePayload>(`/api/people?scope=${encodeURIComponent(key)}`, { pollMs: null });
  // Never Proof session, a fixture identity that owns no work (AFK-9601).
  const steering = (data?.people ?? []).filter((p) => !p.pending && !p.fixture && (p.role?.role === "member" || p.role?.role === "admin"));
  return (
    <>
      {!data && <Loading failure={failure} className="px-2 py-1.5 text-xs" />}
      {steering.map((p) => (
        <DropdownMenuItem key={p.person.id} disabled={p.person.id === owner?.id} onClick={() => onPick(p.person.id)}>
          <PersonAvatar name={p.person.name} id={p.person.id} size="xs" />
          {p.person.name}
        </DropdownMenuItem>
      ))}
      {owner && <DropdownMenuItem onClick={() => onPick(null)}>Nobody: the first to answer owns it</DropdownMenuItem>}
    </>
  );
}
