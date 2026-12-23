"use client";

import { useEffect, useState } from "react";
import { Check } from "lucide-react";
import type { Actor, RoleScope } from "@/lib/domain/jobs";
import type { AssignMenu, AssignPerson } from "@/lib/assign";
import { ATTEMPT_DEADLINE_MS, useDetail } from "@/lib/client-data";
import Loading from "./Loading";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { PersonAvatar } from "./PersonAvatar";
import { useYou } from "./you-context";
import { useWrite, type Sender } from "./useWrite";
import { usePressFailure } from "./usePressFailure";
import PressRefusal from "./PressRefusal";

/**
 * Who owns a piece of work (AFK-1040): a todo's, on its page, or a session's,
 * in its Details. The owner gets its questions and settles a disagreement;
 * unowned work waits for everyone who can steer at its scope, and the first
 * to answer owns it. Anyone who steers there assigns it with *Assign…*
 * (AFK-13841), to anyone who steers there, or to nobody. The server checks
 * the same, and a running session is told on its next turn. The line draws
 * the owner afk answers a change with at once, until the page's own read
 * moves (AFK-13835).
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

/** afk's answer to an assign, kept over the page's read: whom it answered, whom the press was made on, and when. */
interface Kept {
  owner: Actor | null;
  /** The owner the press was made on, by id; null for nobody. */
  from: string | null;
  at: number;
}

/**
 * The owner to draw (AFK-13835, AFK-13841): afk's answer to an assign over
 * the page's read, keyed on the owner's id and the press's time, never on
 * the read's object, which any refetch replaces. A read that still names
 * the owner the press was made on, within a request's deadline of the
 * press, started before it and is passed over; any other read is newer and
 * replaces the answer, and one naming the answered owner lets it go.
 */
export function useKeptOwner(owner: Actor | null): { shown: Actor | null; keep: (answer: Actor | null, from: string | null, at: number) => void } {
  const [kept, setKept] = useState<Kept | null>(null);
  const read = owner?.id ?? null;
  const stale = !!kept && read === kept.from && read !== (kept.owner?.id ?? null) && Date.now() - kept.at < ATTEMPT_DEADLINE_MS;
  useEffect(() => {
    if (kept && !stale) setKept(null);
  }, [kept, stale]);
  return { shown: stale ? kept!.owner : owner, keep: (answer, from, at) => setKept({ owner: answer, from, at }) };
}

export default function OwnerLine({
  owner,
  scope,
  endpoint,
}: {
  owner: Actor | null;
  /** Where its people steer, and whose people may own it. */
  scope: RoleScope;
  /** The route that assigns it: `/api/todos/<id>/owner` or `/api/sessions/<id>/owner`. */
  endpoint: string;
}) {
  const { shown, keep } = useKeptOwner(owner);
  return (
    <span className="inline-flex max-w-full min-w-0 items-center gap-2">
      <OwnerName owner={shown} />
      <AssignWork owner={shown} scope={scope} endpoint={endpoint} onChanged={keep} look="link" />
    </span>
  );
}

/**
 * *Assign…* on a piece of work (AFK-13841): on the todo page and in Details
 * as a link, and in a question's footer, where *Reassign…* was, as a small
 * button. For anyone who steers at its scope; nothing for anyone else.
 */
export function AssignWork({
  owner,
  scope,
  endpoint,
  onChanged,
  look = "button",
}: {
  owner: Actor | null;
  scope: RoleScope;
  endpoint: string;
  /** Draws afk's answer, the new owner, at once, with whom the press was made on and when. */
  onChanged: (owner: Actor | null, from: string | null, at: number) => void;
  look?: "link" | "button";
}) {
  const send = useWrite("PATCH", endpoint, scope);
  if (!send) return null;
  return (
    <AssignPress
      current={owner}
      menuUrl={endpoint}
      send={send}
      answer="owner"
      nobody="Nobody: the first to answer owns it"
      onChanged={onChanged}
      look={look}
    />
  );
}

/**
 * The press and its menu (AFK-13841), for work, for an approval or an
 * ask, and for a team's holder (AFK-14974) alike: "Assign to me" first, then everyone afk says can act on it with
 * the role that lets them, whoever has it now marked, and *Nobody* last.
 * The menu closes at the pick, and the trigger reads *Assigning…* and locks
 * until afk answers (AFK-4644). A refusal reads beside it, and where someone
 * else assigned it first, afk's answer names who has it, which is drawn.
 */
export function AssignPress({
  current,
  menuUrl,
  send,
  body = {},
  answer,
  nobody,
  onChanged,
  look = "button",
  personKey = "personId",
  readMenu,
  notInAfk,
}: {
  /** Whom it is with now, as the region draws it: what the write holds to (`from`). */
  current: Actor | null;
  /** The GET that answers the menu (`AssignMenu`, or what `readMenu` turns into one). */
  menuUrl: string;
  send: Sender;
  /** What else the write carries, as an Inbox item's key. */
  body?: Record<string, unknown>;
  /** The field afk's answer names whom it is with in: a team's `holder` too (AFK-14974). */
  answer: AssignAnswer;
  /** What the last row says. */
  nobody: string;
  onChanged: (now: Actor | null, from: string | null, at: number) => void;
  /** A button in a pane's foot, an outline one on a box's head (AFK-14974), or a link in a line. */
  look?: "link" | "button" | "outline";
  /** The field the write names the person in: a team's holder route reads `holderId`. */
  personKey?: string;
  /** Turns the menu's read into the menu, where its GET answers something else: a team's choices. */
  readMenu?: (read: never) => AssignMenu;
  /** *Someone not in afk yet…*, the menu's last row where the read says names may be pending (AFK-14974). */
  notInAfk?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [assigning, setAssigning] = useState(false);
  // A refusal reads beside the trigger, on the line it would change (AFK-11246).
  const { failure, saying } = usePressFailure();
  const set = async (personId: string | null) => {
    setOpen(false);
    setAssigning(true);
    const from = current?.id ?? null;
    const at = Date.now();
    try {
      const res = await saying("Couldn't assign", send<Partial<Record<AssignAnswer, Actor | null>>>({ body: { ...body, [personKey]: personId, from } }));
      // A 409 names whom it is with now: drawn, with the refusal beside it.
      if (res.ok || res.status === 409) onChanged(res.data[answer] ?? null, from, at);
    } finally {
      setAssigning(false);
    }
  };
  const trigger =
    look === "link" ? (
      <Button variant="link" size="xs" className="px-0 text-primary" disabled={assigning} focusableWhenDisabled />
    ) : (
      <Button variant={look === "outline" ? "outline" : "secondary"} size="sm" disabled={assigning} focusableWhenDisabled />
    );
  return (
    <>
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <DropdownMenuTrigger render={trigger}>{assigning ? "Assigning…" : "Assign…"}</DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="min-w-64">
          {open && (
            <AssignItems
              url={menuUrl}
              current={current}
              answer={answer}
              nobody={nobody}
              readMenu={readMenu}
              onPick={(id) => void set(id)}
              notInAfk={
                notInAfk &&
                (() => {
                  setOpen(false);
                  notInAfk();
                })
              }
            />
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <PressRefusal as="span" line={failure} className="min-w-0" />
    </>
  );
}

/** The menu's rows, read only while it is open. */
function AssignItems({
  url,
  current,
  answer,
  nobody,
  readMenu,
  onPick,
  notInAfk,
}: {
  url: string;
  current: Actor | null;
  answer: AssignAnswer;
  nobody: string;
  readMenu?: (read: never) => AssignMenu;
  onPick: (personId: string | null) => void;
  notInAfk?: () => void;
}) {
  const you = useYou();
  const read = useDetail<unknown>(url, { pollMs: null });
  const data = menuOf(read.data, readMenu);
  if (!data) return <Loading failure={read.failure} className="px-2 py-1.5 text-xs" />;
  const mine = data.people.find((p) => p.id === you?.id);
  return (
    <>
      {mine && mine.id !== current?.id && (
        <>
          <DropdownMenuItem onClick={() => onPick(mine.id)}>
            <Person person={mine} name="Assign to me" />
          </DropdownMenuItem>
          <DropdownMenuSeparator />
        </>
      )}
      <DropdownMenuGroup>
        <DropdownMenuLabel>{data.heading}</DropdownMenuLabel>
        {data.people.map((p) => (
          <DropdownMenuItem key={p.id} disabled={p.id === current?.id} onClick={() => onPick(p.id)}>
            <Person person={p} name={p.name} />
            {p.id === current?.id && (
              <span className="ml-auto inline-flex shrink-0 items-center gap-1 text-2xs text-muted-foreground">
                <Check aria-hidden className="size-3" />
                {MARK[answer]}
              </span>
            )}
          </DropdownMenuItem>
        ))}
      </DropdownMenuGroup>
      {current && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={() => onPick(null)}>{nobody}</DropdownMenuItem>
        </>
      )}
      {data.pending && <NotInAfkRow onPick={notInAfk} />}
    </>
  );
}

/** The menu from its read, turned where the read answers something else; null while it waits. */
function menuOf(read: unknown, readMenu: ((read: never) => AssignMenu) | undefined): AssignMenu | null {
  if (!read) return null;
  return readMenu ? readMenu(read as never) : (read as AssignMenu);
}

/** *Someone not in afk yet…*, last, where the press offers it (AFK-14974). */
function NotInAfkRow({ onPick }: { onPick?: () => void }) {
  if (!onPick) return null;
  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuItem onClick={onPick}>Someone not in afk yet…</DropdownMenuItem>
    </>
  );
}

/** The field afk's answer to an assign names whom it is with in. */
type AssignAnswer = "owner" | "assigned" | "holder";

/** What the menu says beside whom it is with now. */
const MARK: Record<AssignAnswer, string> = { owner: "Owner", assigned: "Assigned", holder: "Holds it" };

/** A person's row: their avatar, name, the role that lets them act, and what assigning them would hold. */
function Person({ person, name }: { person: AssignPerson; name: string }) {
  return (
    <>
      <PersonAvatar name={person.name} id={person.id} size="xs" />
      <span className="flex min-w-0 flex-col">
        <span className="truncate">{name}</span>
        <span className="text-2xs text-muted-foreground">{person.role}</span>
        {person.holds && <span className="text-2xs text-warning">{person.holds}</span>}
      </span>
    </>
  );
}
