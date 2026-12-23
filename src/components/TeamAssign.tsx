"use client";

import { useState } from "react";
import type { AssignMenu } from "@/lib/assign";
import type { Actor, RoleScope } from "@/lib/domain/jobs";
import type { TeamChoices } from "@/lib/domain/teams";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { AssignPress } from "./OwnerLine";
import PressRefusal from "./PressRefusal";
import { NotInAfkFields } from "./TeamParts";
import { failureOf } from "./usePressFailure";
import { useWrite, type Sender } from "./useWrite";

/**
 * *Assign…* on a team (AFK-14974): the Inbox's shared press, `AssignPress`,
 * at a Team's foot and on the team page's *Who holds it* box alike. Its menu
 * lists who may hold the team, read from the client's team choices as it
 * opens: those who hold a role at the client or at one of its products, and,
 * to an Admin, its Guests and *Someone not in afk yet…*. A pick writes the
 * holder through `PUT /api/teams/<id>/holder` with `from`, so a change made
 * first is refused, naming whom the team is with now, which the press draws.
 * For whoever steers at the client; nothing for anyone else.
 */
export function TeamAssign({
  team,
  client,
  current,
  look = "button",
  onChanged,
}: {
  team: { id: string; name: string };
  client: { id: string; name: string };
  /** Whom the team is with as the region draws it: its holder, or one named before sign-in (`holderKey`). */
  current: Actor | null;
  look?: "button" | "outline";
  onChanged: (now: Actor | null, from: string | null, at: number) => void;
}) {
  const at: RoleScope = { kind: "client", id: client.id };
  const send = useWrite("PUT", `/api/teams/${encodeURIComponent(team.id)}/holder`, at);
  const [naming, setNaming] = useState(false);
  if (!send) return null;
  return (
    <>
      <AssignPress
        current={current}
        menuUrl={`/api/clients/${encodeURIComponent(client.id)}/teams/choices`}
        readMenu={teamMenu}
        send={send}
        personKey="holderId"
        answer="holder"
        nobody={`Nobody: back to ${client.name}'s Admins`}
        onChanged={onChanged}
        look={look}
        notInAfk={() => setNaming(true)}
      />
      {naming && <NotInAfkDialog team={team} send={send} from={current?.id ?? null} onClose={() => setNaming(false)} onChanged={onChanged} />}
    </>
  );
}

/** The team's choices as the menu lists them: who may hold it, the client's Guests to an Admin, and whether names may be pending. */
export function teamMenu(choices: TeamChoices): AssignMenu {
  const people = new Map([...choices.candidates, ...(choices.guests ?? [])].map((c) => [c.id, { id: c.id, name: c.name, role: c.role }]));
  return { current: null, heading: "Who may hold it", people: [...people.values()], pending: !!choices.namesPending };
}

/**
 * *Someone not in afk yet* (AFK-14974): who holds the team, by name and
 * email address, an Admin's act. They hold it as a Guest from their first
 * sign-in. A change made first is refused as the menu's pick is, and the
 * press beneath draws whom the team is with now.
 */
function NotInAfkDialog({ team, send, from, onClose, onChanged }: { team: { name: string }; send: Sender; from: string | null; onClose: () => void; onChanged: (now: Actor | null, from: string | null, at: number) => void }) {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [naming, setNaming] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const ready = !!name.trim() && !!email.trim();
  async function nameThem() {
    setNaming(true);
    setFailure(null);
    const at = Date.now();
    const res = await send<{ holder?: Actor | null }>({ body: { pending: { name: name.trim(), email: email.trim() }, from } });
    setNaming(false);
    if (res.ok || res.status === 409) onChanged(res.data.holder ?? null, from, at);
    if (res.ok) return onClose();
    setFailure(failureOf("Couldn't name them", res));
  }
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>Someone not in afk yet</DialogTitle>
          <DialogDescription>Who holds {team.name}, by name and email address.</DialogDescription>
        </DialogHeader>
        <NotInAfkFields name={name} email={email} onName={setName} onEmail={setEmail} />
        <PressRefusal line={failure} />
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={() => void nameThem()} disabled={naming || !ready} focusableWhenDisabled>
            {naming ? "Naming them…" : "Name them"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
