"use client";

import { useState } from "react";
import type { Actor, RoleScope } from "@/lib/domain/jobs";
import type { PeoplePayload } from "@/lib/people-view";
import { useDetail } from "@/lib/client-data";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import Loading from "./Loading";
import { PersonAvatar } from "./PersonAvatar";
import { roleScopeOfKey } from "./SightProvider";
import PressRefusal from "./PressRefusal";
import { useWrite, type Sender } from "./useWrite";
import { usePressFailure } from "./usePressFailure";
import { useYou } from "./you-context";

/**
 * What the route answers: the default owner, the open work nobody owns that
 * setting one would move, and, for the person picked, the live sessions
 * that would wait for an account their product's pool won't run their work
 * on (AFK-1053), or null where it would.
 */
export interface DefaultOwnerRead {
  owner: Actor | null;
  unowned: { todos: number; sessions: number };
  held?: { sessions: number; why: string } | null;
}

/** The work a pick would move, as the confirmation counts it. */
export function movesWords(unowned: DefaultOwnerRead["unowned"]): string {
  const todos = `${unowned.todos} open ${unowned.todos === 1 ? "todo" : "todos"}`;
  const sessions = `${unowned.sessions} ${unowned.sessions === 1 ? "session" : "sessions"}`;
  return `${todos} and ${sessions}`;
}

/**
 * The people who steer at the product, read only while the menu is open:
 * only they can answer what agents ask there. Never Proof session, a
 * fixture identity that owns no work (AFK-9601). Nobody is offered while
 * someone is named.
 */
function Steering({ owner, scope, onPick }: { owner: Actor | null; scope: RoleScope; onPick: (personId: string | null, name: string | null) => void }) {
  const key = scope.kind === "all" ? "all" : `${scope.kind}:${scope.id}`;
  const { data, failure } = useDetail<PeoplePayload>(`/api/people?scope=${encodeURIComponent(key)}`, { pollMs: null });
  const steering = (data?.people ?? []).filter((p) => !p.pending && !p.fixture && (p.role?.role === "member" || p.role?.role === "admin"));
  return (
    <>
      {!data && <Loading failure={failure} className="px-2 py-1.5 text-xs" />}
      {steering.map((p) => (
        <DropdownMenuItem key={p.person.id} disabled={p.person.id === owner?.id} onClick={() => onPick(p.person.id, p.person.name)}>
          <PersonAvatar name={p.person.name} id={p.person.id} size="xs" />
          {p.person.name}
        </DropdownMenuItem>
      ))}
      {owner && <DropdownMenuItem onClick={() => onPick(null, null)}>Nobody</DropdownMenuItem>}
    </>
  );
}

/**
 * The People card's Default owner row where its scope has one (AFK-13838):
 * a product on a hub, whose answer names its default owner. Nothing at a
 * client, at All clients or on a Mac, whose one person owns everything.
 */
export function DefaultOwnerAt({
  scopeKey,
  name,
  payload,
  onChanged,
}: {
  scopeKey: string;
  name?: string;
  payload: Pick<PeoplePayload, "hub" | "defaultOwner">;
  onChanged: () => Promise<unknown>;
}) {
  const scope = roleScopeOfKey(scopeKey);
  if (scope.kind !== "product") return null;
  // A Mac's one person owns everything, and an answer from before AFK-13838 names no default owner.
  if (!payload.hub) return null;
  if (payload.defaultOwner === undefined) return null;
  return <DefaultOwnerRow productId={scope.id} name={name ?? "this product"} owner={payload.defaultOwner} onChanged={onChanged} />;
}

/** What the confirmation says where the product's pool won't run the person's work (AFK-1053). */
export function heldWords(held: { sessions: number; why: string }, who: string): string {
  const every = `each new session on work ${who} owns here`;
  if (held.sessions === 0) return `${every[0].toUpperCase()}${every.slice(1)} would wait for an account: ${held.why}.`;
  return `${held.sessions} ${held.sessions === 1 ? "session" : "sessions"} running here would wait for an account, and so would ${every}: ${held.why}.`;
}

/**
 * Settings › People's *Default owner* row at a product (AFK-13838): who
 * owns from the start what agents file there with no person behind it, a
 * role's findings, the ops manager's asks and the product's role sessions.
 * An Admin of the product changes it with *Change…*, OwnerLine's menu of
 * the people who steer there. Naming a person first confirms how much open
 * work nobody owns moves to them; naming nobody moves nothing back.
 */
export function DefaultOwnerRow({
  productId,
  name,
  owner,
  onChanged,
}: {
  productId: string;
  /** The product's name, for the confirmation. */
  name: string;
  owner: Actor | null;
  /** Resolves once the card has read the owner back, so the press's word stands until then. */
  onChanged: () => Promise<unknown>;
}) {
  const endpoint = `/api/products/${productId}/default-owner`;
  const scope: RoleScope = { kind: "product", id: productId };
  const send = useWrite("PUT", endpoint, scope);
  const you = useYou();
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<{ id: string; name: string } | null>(null);
  const [changing, setChanging] = useState(false);
  const { failure, saying } = usePressFailure();

  async function clear() {
    if (!send) return;
    setChanging(true);
    try {
      const res = await saying("Couldn't change the default owner", send({ body: { personId: null } }));
      if (res.ok) await onChanged();
    } finally {
      setChanging(false);
    }
  }

  return (
    // Below lg the label sits over the rest, as People's rows do (AFK-8386); from lg it is the name column.
    <div className="flex min-h-11 flex-col gap-1 border-b border-border py-1.5 lg:flex-row lg:items-center lg:gap-2.5">
      <span className="text-sm lg:w-40 lg:shrink-0">Default owner</span>
      <span className="flex min-w-0 flex-1 items-center gap-2 text-sm">
        {owner ? (
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <PersonAvatar name={owner.name} id={owner.id} size="xs" />
            <span className="min-w-0 truncate">{owner.id === you?.id ? `${owner.name} (you)` : owner.name}</span>
          </span>
        ) : (
          <span className="min-w-0 flex-1 text-xs text-muted-foreground lg:flex-initial">Nobody: anyone who steers sees agents&rsquo; work, and the first to answer owns it</span>
        )}
        {send && (
          <DropdownMenu open={open} onOpenChange={setOpen}>
            <DropdownMenuTrigger
              render={<Button variant="link" size="xs" className="shrink-0 px-0 text-primary" disabled={changing} focusableWhenDisabled data-usage="Change the default owner" />}
            >
              {changing ? "Changing…" : "Change…"}
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="min-w-56">
              {open && (
                <Steering
                  owner={owner}
                  scope={scope}
                  onPick={(id, who) => {
                    setOpen(false);
                    if (id === null) return void clear();
                    setPicked({ id, name: who ?? "" });
                  }}
                />
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        <PressRefusal as="span" line={failure} className="min-w-0" />
      </span>
      {picked && send && (
        <ConfirmDefaultOwner
          endpoint={endpoint}
          person={picked}
          productName={name}
          send={send}
          onClose={() => setPicked(null)}
          onDone={async () => {
            await onChanged();
            setPicked(null);
          }}
        />
      )}
    </div>
  );
}

/** The confirmation of a pick: who it names, and the open work nobody owns that moves to them, read as it opens. */
function ConfirmDefaultOwner({
  endpoint,
  person,
  productName,
  send,
  onClose,
  onDone,
}: {
  endpoint: string;
  person: { id: string; name: string };
  productName: string;
  send: Sender;
  onClose: () => void;
  onDone: () => Promise<unknown>;
}) {
  const { data, failure } = useDetail<DefaultOwnerRead>(`${endpoint}?personId=${encodeURIComponent(person.id)}`, { pollMs: null });
  const who = person.name;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    setBusy(true);
    setError(null);
    const res = await send({ body: { personId: person.id } });
    if (!res.ok) {
      setBusy(false);
      return setError(res.line);
    }
    await onDone();
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Make {who} the default owner of {productName}?</DialogTitle>
          <DialogDescription>
            {who} will own what agents file on {productName} from the start: a role&rsquo;s findings, the ops manager&rsquo;s asks and the product&rsquo;s role sessions. Their questions go to {who}.
          </DialogDescription>
        </DialogHeader>
        {!data ? (
          <Loading failure={failure} className="text-sm" />
        ) : (
          <>
            <p className="text-sm">
              {data.unowned.todos + data.unowned.sessions === 0
                ? "Nothing here is open without an owner, so nothing moves now."
                : `${movesWords(data.unowned)} that nobody owns move to ${who} now, recorded on each todo as your change.`}
            </p>
            {data.held && <p className="text-sm text-warning">{heldWords(data.held, who)}</p>}
          </>
        )}
        <PressRefusal line={error} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={save} disabled={busy || !data} focusableWhenDisabled data-usage="Set the default owner">
            {busy ? "Setting…" : "Make default owner"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
